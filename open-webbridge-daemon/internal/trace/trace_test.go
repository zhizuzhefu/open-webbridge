package trace

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"unicode/utf8"
)

func setupTestHome(t *testing.T) string {
	t.Helper()
	home := t.TempDir()
	t.Setenv("HOME", home)
	t.Setenv("USERPROFILE", home)
	return home
}

func TestStartStopStatusIsolation(t *testing.T) {
	setupTestHome(t)

	st, err := Status("")
	if err != nil {
		t.Fatalf("Status initial: %v", err)
	}
	if st.Enabled {
		t.Fatal("initial global trace should be disabled")
	}
	if IsEnabled("", false) || IsEnabled("work", false) {
		t.Fatal("IsEnabled should be false initially")
	}
	if !IsEnabled("work", true) {
		t.Fatal("IsEnabled with flagOverride=true should be true")
	}

	if err := Start("work"); err != nil {
		t.Fatalf("Start(work): %v", err)
	}
	if !IsEnabled("work", false) {
		t.Fatal("IsEnabled(work) should be true after Start(work)")
	}
	if IsEnabled("other", false) {
		t.Fatal("IsEnabled(other) should remain false")
	}
	if IsEnabled("", false) {
		t.Fatal("IsEnabled(default) should remain false")
	}

	stGlobal, err := Status("")
	if err != nil {
		t.Fatalf("Status(''): %v", err)
	}
	if stGlobal.Enabled {
		t.Fatal("global Enabled should be false when only session 'work' was started")
	}
	if !stGlobal.Sessions["work"] {
		t.Fatal("Sessions[work] should be true")
	}

	stWork, err := Status("work")
	if err != nil {
		t.Fatalf("Status(work): %v", err)
	}
	if !stWork.Enabled {
		t.Fatal("Status(work).Enabled should be true")
	}

	stOther, err := Status("other")
	if err != nil {
		t.Fatalf("Status(other): %v", err)
	}
	if stOther.Enabled {
		t.Fatal("Status(other).Enabled should be false")
	}

	if err := Stop("work"); err != nil {
		t.Fatalf("Stop(work): %v", err)
	}
	if IsEnabled("work", false) {
		t.Fatal("IsEnabled(work) should be false after Stop(work)")
	}

	if err := Start(""); err != nil {
		t.Fatalf("Start(''): %v", err)
	}
	if !IsEnabled("", false) || !IsEnabled("work", false) || !IsEnabled("any", false) {
		t.Fatal("global Start('') should enable all sessions")
	}

	if err := Stop(""); err != nil {
		t.Fatalf("Stop(''): %v", err)
	}
	if IsEnabled("", false) || IsEnabled("work", false) {
		t.Fatal("global Stop('') should disable all sessions")
	}
}

func TestPermissions(t *testing.T) {
	home := setupTestHome(t)

	if err := Start("sec"); err != nil {
		t.Fatalf("Start: %v", err)
	}
	if err := Record(Entry{Session: "sec", Action: "navigate", OK: true, DurationMs: 12}); err != nil {
		t.Fatalf("Record: %v", err)
	}

	tracesDir := filepath.Join(home, ".open-webbridge", "traces")
	dirInfo, err := os.Stat(tracesDir)
	if err != nil {
		t.Fatalf("stat traces dir: %v", err)
	}
	if perm := dirInfo.Mode().Perm(); perm != 0o700 {
		t.Fatalf("traces dir perm = %o, want 0700", perm)
	}

	stateInfo, err := os.Stat(filepath.Join(tracesDir, "state.json"))
	if err != nil {
		t.Fatalf("stat state.json: %v", err)
	}
	if perm := stateInfo.Mode().Perm(); perm != 0o600 {
		t.Fatalf("state.json perm = %o, want 0600", perm)
	}

	logInfo, err := os.Stat(filepath.Join(tracesDir, "sec.jsonl"))
	if err != nil {
		t.Fatalf("stat sec.jsonl: %v", err)
	}
	if perm := logInfo.Mode().Perm(); perm != 0o600 {
		t.Fatalf("sec.jsonl perm = %o, want 0600", perm)
	}
}

func TestRecordListClearAndSessionIsolation(t *testing.T) {
	setupTestHome(t)

	entries, err := List("missing", 10)
	if err != nil {
		t.Fatalf("List missing: %v", err)
	}
	if len(entries) != 0 {
		t.Fatalf("expected 0 entries, got %d", len(entries))
	}

	if err := Record(Entry{Session: "alpha", Action: "navigate", Args: `{"url":"https://example.com"}`, OK: true, DurationMs: 10}); err != nil {
		t.Fatalf("Record alpha 1: %v", err)
	}
	if err := Record(Entry{Session: "beta", Action: "click", OK: false, Error: "timeout", DurationMs: 50, ScreenshotPath: "/tmp/shot.png"}); err != nil {
		t.Fatalf("Record beta 1: %v", err)
	}
	if err := Record(Entry{Session: "alpha", Action: "snapshot", OK: true, DurationMs: 25, Remote: true}); err != nil {
		t.Fatalf("Record alpha 2: %v", err)
	}
	if err := Record(Entry{Session: "", Action: "status", OK: true, DurationMs: 5}); err != nil {
		t.Fatalf("Record default: %v", err)
	}

	alphaAll, err := List("alpha", 0)
	if err != nil {
		t.Fatalf("List alpha: %v", err)
	}
	if len(alphaAll) != 2 {
		t.Fatalf("alpha count = %d, want 2", len(alphaAll))
	}
	if alphaAll[0].Action != "navigate" || alphaAll[1].Action != "snapshot" {
		t.Fatalf("unexpected alpha actions: %+v", alphaAll)
	}
	if alphaAll[0].Seq != 1 || alphaAll[1].Seq != 2 {
		t.Fatalf("unexpected alpha seqs: %d, %d", alphaAll[0].Seq, alphaAll[1].Seq)
	}
	if alphaAll[0].Timestamp == "" || !alphaAll[1].Remote {
		t.Fatalf("expected timestamp and remote flag preserved: %+v", alphaAll)
	}

	alphaLast, err := List("alpha", 1)
	if err != nil {
		t.Fatalf("List alpha limit 1: %v", err)
	}
	if len(alphaLast) != 1 || alphaLast[0].Action != "snapshot" {
		t.Fatalf("alpha limit 1 = %+v, want [snapshot]", alphaLast)
	}

	defEntries, err := List("default", 0)
	if err != nil {
		t.Fatalf("List default: %v", err)
	}
	if len(defEntries) != 1 || defEntries[0].Session != "default" {
		t.Fatalf("expected empty session normalized to default, got %+v", defEntries)
	}

	allEntries, err := List("", 0)
	if err != nil {
		t.Fatalf("List all: %v", err)
	}
	if len(allEntries) != 4 {
		t.Fatalf("all entries count = %d, want 4", len(allEntries))
	}

	allLimited, err := List("", 2)
	if err != nil {
		t.Fatalf("List all limit 2: %v", err)
	}
	if len(allLimited) != 2 {
		t.Fatalf("all limited count = %d, want 2", len(allLimited))
	}

	cleared, err := Clear("alpha")
	if err != nil {
		t.Fatalf("Clear alpha: %v", err)
	}
	if cleared != 2 {
		t.Fatalf("cleared alpha = %d, want 2", cleared)
	}

	alphaAfter, err := List("alpha", 0)
	if err != nil {
		t.Fatalf("List alpha after clear: %v", err)
	}
	if len(alphaAfter) != 0 {
		t.Fatalf("alpha should be empty after clear, got %d", len(alphaAfter))
	}

	betaStill, err := List("beta", 0)
	if err != nil {
		t.Fatalf("List beta after alpha clear: %v", err)
	}
	if len(betaStill) != 1 || betaStill[0].ScreenshotPath != "/tmp/shot.png" {
		t.Fatalf("beta should remain intact, got %+v", betaStill)
	}

	clearedAll, err := Clear("")
	if err != nil {
		t.Fatalf("Clear all: %v", err)
	}
	if clearedAll != 2 {
		t.Fatalf("cleared remaining = %d, want 2", clearedAll)
	}
	afterAll, err := List("", 0)
	if err != nil {
		t.Fatalf("List all after clear: %v", err)
	}
	if len(afterAll) != 0 {
		t.Fatalf("expected 0 entries after Clear(''), got %d", len(afterAll))
	}
}

func TestSessionPathSafety(t *testing.T) {
	home := setupTestHome(t)

	if err := Record(Entry{Session: "../escape", Action: "navigate", OK: true}); err != nil {
		t.Fatalf("Record traversal session: %v", err)
	}
	if _, err := os.Stat(filepath.Join(home, ".open-webbridge", "escape.jsonl")); !os.IsNotExist(err) {
		t.Fatal("session file must not escape traces directory")
	}
	entries, err := List("../escape", 10)
	if err != nil {
		t.Fatalf("List traversal session: %v", err)
	}
	if len(entries) != 1 {
		t.Fatalf("expected 1 entry for sanitized session, got %d", len(entries))
	}
}

func TestSummarizeArgs(t *testing.T) {
	if got := SummarizeArgs(nil); got != "" {
		t.Fatalf("SummarizeArgs(nil) = %q, want empty", got)
	}

	raw := json.RawMessage(`{"url":"https://example.com","token":"tok-123","Password":"pw","secret":"sec","Authorization":"Bearer xyz","access_token":"abc"}`)
	got := SummarizeArgs(raw)
	if strings.Contains(got, "tok-123") || strings.Contains(got, `"pw"`) || strings.Contains(got, `"sec"`) || strings.Contains(got, "Bearer xyz") || strings.Contains(got, `"abc"`) {
		t.Fatalf("sensitive values leaked in summary: %s", got)
	}
	var decoded map[string]string
	if err := json.Unmarshal([]byte(got), &decoded); err != nil {
		t.Fatalf("summary should remain valid JSON when not truncated: %v (%s)", err, got)
	}
	if decoded["url"] != "https://example.com" {
		t.Fatalf("non-sensitive url altered: %v", decoded["url"])
	}
	for _, k := range []string{"token", "Password", "secret", "Authorization", "access_token"} {
		if decoded[k] != "[REDACTED]" {
			t.Fatalf("key %q = %q, want [REDACTED]", k, decoded[k])
		}
	}

	longText := strings.Repeat("中文", 400)
	longRaw, _ := json.Marshal(map[string]string{"text": longText})
	truncated := SummarizeArgs(longRaw)
	if len(truncated) > 512 {
		t.Fatalf("truncated length = %d, want <= 512", len(truncated))
	}
	if !utf8.ValidString(truncated) {
		t.Fatal("truncated summary must remain valid UTF-8")
	}
	if !strings.HasSuffix(truncated, "...") {
		t.Fatalf("expected ellipsis suffix on truncated output, got %q", truncated[len(truncated)-10:])
	}

	invalid := json.RawMessage(`not-json-` + strings.Repeat("x", 600))
	invOut := SummarizeArgs(invalid)
	if len(invOut) > 512 {
		t.Fatalf("invalid raw truncated length = %d, want <= 512", len(invOut))
	}
}

func TestShouldAutoScreenshot(t *testing.T) {
	if !ShouldAutoScreenshot("click", "element not found") {
		t.Fatal("click failure should trigger auto screenshot")
	}
	if !ShouldAutoScreenshot("navigate", "timeout waiting for load") {
		t.Fatal("navigate timeout should trigger auto screenshot")
	}

	excludedActions := []string{
		"screenshot",
		"save_as_pdf",
		"trace",
		"status",
		"list_tabs",
		"list_sessions",
		"close_tab",
		"close_session",
		"SCREENSHOT",
	}
	for _, act := range excludedActions {
		if ShouldAutoScreenshot(act, "some error") {
			t.Fatalf("action %q must not trigger auto screenshot", act)
		}
	}

	excludedErrors := []string{
		`session "default" has no open tab — call navigate first`,
		"no browser extension connected — open your browser",
		"invalid or missing token",
		"HTTP 401: Invalid Or Missing Token",
	}
	for _, msg := range excludedErrors {
		if ShouldAutoScreenshot("click", msg) {
			t.Fatalf("error %q must not trigger auto screenshot", msg)
		}
	}
}

func TestConcurrentRecordAndList(t *testing.T) {
	setupTestHome(t)
	if err := Start(""); err != nil {
		t.Fatalf("Start: %v", err)
	}

	var wg sync.WaitGroup
	for i := 0; i < 8; i++ {
		wg.Add(1)
		go func(id int) {
			defer wg.Done()
			for j := 0; j < 10; j++ {
				_ = IsEnabled("concurrent", false)
				if err := Record(Entry{Session: "concurrent", Action: "click", OK: true, DurationMs: int64(j)}); err != nil {
					t.Errorf("Record %d/%d: %v", id, j, err)
				}
				if _, err := List("concurrent", 5); err != nil {
					t.Errorf("List %d/%d: %v", id, j, err)
				}
			}
		}(i)
	}
	wg.Wait()

	all, err := List("concurrent", 0)
	if err != nil {
		t.Fatalf("final List: %v", err)
	}
	if len(all) != 80 {
		t.Fatalf("expected 80 entries, got %d", len(all))
	}
}
