// Package trace provides lightweight per-session JSONL operation logging and
// failure-evidence helpers under ~/.open-webbridge/traces/.
package trace

import (
	"bufio"
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"sync"
	"time"
	"unicode/utf8"

	"github.com/zhizuzhefu/open-webbridge/open-webbridge-daemon/internal/config"
)

const (
	maxArgsSummaryBytes = 512
	maxScanTokenBytes   = 1024 * 1024
	dirPerm             = 0o700
	filePerm            = 0o600
)

var (
	mu                 sync.Mutex
	unsafeSessionChars = regexp.MustCompile(`[^a-zA-Z0-9._-]+`)
)

// State persists which sessions (or all sessions globally) have tracing enabled.
type State struct {
	Enabled   bool            `json:"enabled"`
	Sessions  map[string]bool `json:"sessions,omitempty"`
	UpdatedAt string          `json:"updated_at,omitempty"`
}

// Entry is a single recorded tool invocation in a session's JSONL trace log.
type Entry struct {
	Seq             int64  `json:"seq"`
	Timestamp       string `json:"timestamp"`
	Session         string `json:"session"`
	Action          string `json:"action"`
	Args            string `json:"args,omitempty"`
	OK              bool   `json:"ok"`
	Error           string `json:"error,omitempty"`
	DurationMs      int64  `json:"duration_ms"`
	Remote          bool   `json:"remote,omitempty"`
	ScreenshotPath  string `json:"screenshot_path,omitempty"`
	ScreenshotError string `json:"screenshot_error,omitempty"`
}

// Dir returns the trace storage directory (~/.open-webbridge/traces).
func Dir() string {
	return filepath.Join(config.BaseDir(), "traces")
}

// Start enables tracing globally when session is empty, or only for the named
// session otherwise.
func Start(session string) error {
	mu.Lock()
	defer mu.Unlock()

	st, err := loadStateLocked()
	if err != nil {
		return err
	}
	s := strings.TrimSpace(session)
	if s == "" {
		st.Enabled = true
	} else {
		if st.Sessions == nil {
			st.Sessions = make(map[string]bool)
		}
		st.Sessions[s] = true
	}
	st.UpdatedAt = nowTimestamp()
	return saveStateLocked(st)
}

// Stop disables tracing globally (clearing per-session overrides) when session
// is empty, or disables only the named session otherwise.
func Stop(session string) error {
	mu.Lock()
	defer mu.Unlock()

	st, err := loadStateLocked()
	if err != nil {
		return err
	}
	s := strings.TrimSpace(session)
	if s == "" {
		st.Enabled = false
		st.Sessions = nil
	} else if st.Sessions != nil {
		delete(st.Sessions, s)
	}
	st.UpdatedAt = nowTimestamp()
	return saveStateLocked(st)
}

// Status returns the current trace configuration. When session is non-empty,
// Enabled reflects whether tracing is active for that session.
func Status(session string) (State, error) {
	mu.Lock()
	defer mu.Unlock()

	st, err := loadStateLocked()
	if err != nil {
		return State{}, err
	}
	out := State{
		Enabled:   st.Enabled,
		Sessions:  make(map[string]bool, len(st.Sessions)),
		UpdatedAt: st.UpdatedAt,
	}
	for k, v := range st.Sessions {
		out.Sessions[k] = v
	}
	if s := strings.TrimSpace(session); s != "" {
		out.Enabled = out.Enabled || out.Sessions[s]
	}
	return out, nil
}

// IsEnabled reports whether tracing is active for session, honoring flagOverride.
func IsEnabled(session string, flagOverride bool) bool {
	if flagOverride {
		return true
	}
	mu.Lock()
	defer mu.Unlock()

	st, err := loadStateLocked()
	if err != nil {
		return false
	}
	if st.Enabled {
		return true
	}
	return st.Sessions[normalizeSession(session)]
}

// Record appends a trace entry to the session's JSONL log file.
func Record(entry Entry) error {
	mu.Lock()
	defer mu.Unlock()

	dir, err := ensureDirLocked()
	if err != nil {
		return err
	}
	entry.Session = normalizeSession(entry.Session)
	if entry.Timestamp == "" {
		entry.Timestamp = nowTimestamp()
	}

	path := sessionLogPath(dir, entry.Session)
	if entry.Seq == 0 {
		nextSeq, err := nextSeqLocked(path)
		if err != nil {
			return err
		}
		entry.Seq = nextSeq
	}

	line, err := json.Marshal(entry)
	if err != nil {
		return fmt.Errorf("marshal trace entry: %w", err)
	}
	line = append(line, '\n')

	f, err := os.OpenFile(path, os.O_CREATE|os.O_WRONLY|os.O_APPEND, filePerm)
	if err != nil {
		return fmt.Errorf("open trace log %s: %w", path, err)
	}
	defer f.Close()

	if _, err := f.Write(line); err != nil {
		return fmt.Errorf("write trace log %s: %w", path, err)
	}
	return nil
}

// List returns trace entries for session (or across all sessions when empty),
// ordered chronologically and capped to the newest limit entries when limit > 0.
func List(session string, limit int) ([]Entry, error) {
	mu.Lock()
	defer mu.Unlock()

	dir := Dir()
	s := strings.TrimSpace(session)
	var entries []Entry
	if s != "" {
		var err error
		entries, err = readLogFileLocked(sessionLogPath(dir, normalizeSession(s)))
		if err != nil {
			return nil, err
		}
	} else {
		items, err := os.ReadDir(dir)
		if err != nil {
			if errors.Is(err, os.ErrNotExist) {
				return []Entry{}, nil
			}
			return nil, fmt.Errorf("read traces dir: %w", err)
		}
		entries = []Entry{}
		for _, item := range items {
			if item.IsDir() || !strings.HasSuffix(item.Name(), ".jsonl") {
				continue
			}
			part, err := readLogFileLocked(filepath.Join(dir, item.Name()))
			if err != nil {
				return nil, err
			}
			entries = append(entries, part...)
		}
		sort.SliceStable(entries, func(i, j int) bool {
			ti, okI := parseTimestamp(entries[i].Timestamp)
			tj, okJ := parseTimestamp(entries[j].Timestamp)
			if okI && okJ && !ti.Equal(tj) {
				return ti.Before(tj)
			}
			if entries[i].Timestamp != entries[j].Timestamp {
				return entries[i].Timestamp < entries[j].Timestamp
			}
			if entries[i].Seq != entries[j].Seq {
				return entries[i].Seq < entries[j].Seq
			}
			return entries[i].Session < entries[j].Session
		})
	}

	if limit > 0 && len(entries) > limit {
		entries = entries[len(entries)-limit:]
	}
	return entries, nil
}

// Clear deletes trace logs for session (or all sessions when empty) and returns
// the number of removed entries.
func Clear(session string) (int, error) {
	mu.Lock()
	defer mu.Unlock()

	dir := Dir()
	s := strings.TrimSpace(session)
	if s != "" {
		return clearLogFileLocked(sessionLogPath(dir, normalizeSession(s)))
	}

	items, err := os.ReadDir(dir)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return 0, nil
		}
		return 0, fmt.Errorf("read traces dir: %w", err)
	}
	total := 0
	for _, item := range items {
		if item.IsDir() || !strings.HasSuffix(item.Name(), ".jsonl") {
			continue
		}
		n, err := clearLogFileLocked(filepath.Join(dir, item.Name()))
		if err != nil {
			return total, err
		}
		total += n
	}
	return total, nil
}

// SummarizeArgs redacts sensitive top-level keys (token, password, secret,
// authorization) and truncates the serialized summary to at most 512 bytes.
func SummarizeArgs(raw json.RawMessage) string {
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 {
		return ""
	}

	var obj map[string]any
	if err := json.Unmarshal(trimmed, &obj); err == nil && obj != nil {
		for k := range obj {
			if isSensitiveKey(k) {
				obj[k] = "[REDACTED]"
			}
		}
		if b, err := json.Marshal(obj); err == nil {
			return truncateUTF8(string(b), maxArgsSummaryBytes)
		}
	}

	var compact bytes.Buffer
	if err := json.Compact(&compact, trimmed); err == nil {
		return truncateUTF8(compact.String(), maxArgsSummaryBytes)
	}
	return truncateUTF8(string(trimmed), maxArgsSummaryBytes)
}

// ShouldAutoScreenshot reports whether a failed call for action with errMsg
// should trigger an automatic failure screenshot.
func ShouldAutoScreenshot(action, errMsg string) bool {
	switch strings.ToLower(strings.TrimSpace(action)) {
	case "screenshot", "save_as_pdf", "trace", "status", "list_tabs", "list_sessions", "close_tab", "close_session":
		return false
	}

	lowerErr := strings.ToLower(errMsg)
	for _, pattern := range []string{
		"no open tab",
		"no browser extension connected",
		"invalid or missing token",
	} {
		if strings.Contains(lowerErr, pattern) {
			return false
		}
	}
	return true
}

func nowTimestamp() string {
	return time.Now().UTC().Format(time.RFC3339Nano)
}

func parseTimestamp(ts string) (time.Time, bool) {
	if ts == "" {
		return time.Time{}, false
	}
	if t, err := time.Parse(time.RFC3339Nano, ts); err == nil {
		return t, true
	}
	if t, err := time.Parse(time.RFC3339, ts); err == nil {
		return t, true
	}
	return time.Time{}, false
}

func normalizeSession(session string) string {
	s := strings.TrimSpace(session)
	if s == "" {
		return "default"
	}
	return s
}

func safeSession(session string) string {
	s := normalizeSession(session)
	s = unsafeSessionChars.ReplaceAllString(s, "-")
	s = strings.Trim(s, ".-")
	if s == "" {
		return "default"
	}
	return s
}

func statePath() string {
	return filepath.Join(Dir(), "state.json")
}

func sessionLogPath(dir, session string) string {
	return filepath.Join(dir, safeSession(session)+".jsonl")
}

func ensureDirLocked() (string, error) {
	if err := os.MkdirAll(config.BaseDir(), 0o755); err != nil {
		return "", fmt.Errorf("mkdir %s: %w", config.BaseDir(), err)
	}
	dir := Dir()
	if err := os.MkdirAll(dir, dirPerm); err != nil {
		return "", fmt.Errorf("mkdir %s: %w", dir, err)
	}
	return dir, nil
}

func loadStateLocked() (State, error) {
	b, err := os.ReadFile(statePath())
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return State{}, nil
		}
		return State{}, fmt.Errorf("read trace state: %w", err)
	}
	var st State
	if err := json.Unmarshal(b, &st); err != nil {
		return State{}, fmt.Errorf("parse trace state: %w", err)
	}
	return st, nil
}

func saveStateLocked(st State) error {
	dir, err := ensureDirLocked()
	if err != nil {
		return err
	}
	b, err := json.MarshalIndent(st, "", "  ")
	if err != nil {
		return fmt.Errorf("marshal trace state: %w", err)
	}
	tmp, err := os.CreateTemp(dir, "state-*.tmp")
	if err != nil {
		return fmt.Errorf("create temp state: %w", err)
	}
	tmpName := tmp.Name()
	cleanup := true
	defer func() {
		if cleanup {
			_ = os.Remove(tmpName)
		}
	}()

	if _, err := tmp.Write(b); err != nil {
		_ = tmp.Close()
		return fmt.Errorf("write temp state: %w", err)
	}
	if err := tmp.Chmod(filePerm); err != nil {
		_ = tmp.Close()
		return fmt.Errorf("chmod temp state: %w", err)
	}
	if err := tmp.Close(); err != nil {
		return fmt.Errorf("close temp state: %w", err)
	}
	if err := os.Rename(tmpName, filepath.Join(dir, "state.json")); err != nil {
		return fmt.Errorf("rename trace state: %w", err)
	}
	cleanup = false
	return nil
}

func nextSeqLocked(path string) (int64, error) {
	entries, err := readLogFileLocked(path)
	if err != nil {
		return 0, err
	}
	var maxSeq int64
	for _, e := range entries {
		if e.Seq > maxSeq {
			maxSeq = e.Seq
		}
	}
	return maxSeq + 1, nil
}

func readLogFileLocked(path string) ([]Entry, error) {
	f, err := os.Open(path)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return []Entry{}, nil
		}
		return nil, fmt.Errorf("open trace log %s: %w", path, err)
	}
	defer f.Close()

	entries := []Entry{}
	sc := bufio.NewScanner(f)
	sc.Buffer(make([]byte, 0, 64*1024), maxScanTokenBytes)
	for sc.Scan() {
		line := bytes.TrimSpace(sc.Bytes())
		if len(line) == 0 {
			continue
		}
		var e Entry
		if err := json.Unmarshal(line, &e); err != nil {
			return nil, fmt.Errorf("parse trace log %s: %w", path, err)
		}
		entries = append(entries, e)
	}
	if err := sc.Err(); err != nil {
		return nil, fmt.Errorf("scan trace log %s: %w", path, err)
	}
	return entries, nil
}

func clearLogFileLocked(path string) (int, error) {
	entries, err := readLogFileLocked(path)
	if err != nil {
		return 0, err
	}
	if err := os.Remove(path); err != nil && !errors.Is(err, os.ErrNotExist) {
		return 0, fmt.Errorf("remove trace log %s: %w", path, err)
	}
	return len(entries), nil
}

func isSensitiveKey(k string) bool {
	lower := strings.ToLower(k)
	for _, sub := range []string{"token", "password", "secret", "authorization"} {
		if strings.Contains(lower, sub) {
			return true
		}
	}
	return false
}

func truncateUTF8(s string, maxBytes int) string {
	if len(s) <= maxBytes {
		return s
	}
	const suffix = "..."
	if maxBytes <= len(suffix) {
		return s[:maxBytes]
	}
	limit := maxBytes - len(suffix)
	for limit > 0 && !utf8.RuneStart(s[limit]) {
		limit--
	}
	return s[:limit] + suffix
}
