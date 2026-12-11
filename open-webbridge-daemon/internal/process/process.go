// Package process implements the daemon lifecycle commands (start/stop/
// restart/status/logs) and the thin HTTP client the `call` subcommand uses.
//
// `start` re-execs the binary with a hidden `__serve` argument, detached into
// its own session with stdout/stderr redirected to the log file. The child is
// the actual long-lived daemon.
package process

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"os/exec"
	"strconv"
	"strings"
	"time"

	"github.com/zhizuzhefu/open-webbridge/open-webbridge-daemon/internal/config"
	"github.com/zhizuzhefu/open-webbridge/open-webbridge-daemon/internal/files"
	"github.com/zhizuzhefu/open-webbridge/open-webbridge-daemon/internal/protocol"
)

// IsRunning returns the pid if a live daemon is recorded in the pidfile.
func IsRunning() (int, bool) {
	b, err := os.ReadFile(config.PidPath())
	if err != nil {
		return 0, false
	}
	pid, err := strconv.Atoi(strings.TrimSpace(string(b)))
	if err != nil || pid <= 0 {
		return 0, false
	}
	if processRunning(pid) {
		return pid, true
	}
	return 0, false
}

// Start launches the detached daemon if not already running.
func Start(cfg *config.Config) error {
	if pid, ok := IsRunning(); ok {
		fmt.Printf("already running (pid %d)\n", pid)
		printConnectionInfo(cfg)
		return nil
	}
	if err := config.EnsureDirs(); err != nil {
		return err
	}
	exe, err := os.Executable()
	if err != nil {
		return err
	}
	logFile, err := os.OpenFile(config.LogPath(), os.O_CREATE|os.O_WRONLY|os.O_APPEND, 0o644)
	if err != nil {
		return err
	}
	defer logFile.Close()

	cmd := exec.Command(exe, "__serve")
	cmd.Stdout = logFile
	cmd.Stderr = logFile
	cmd.SysProcAttr = detachedProcess()
	if err := cmd.Start(); err != nil {
		return err
	}
	pid := cmd.Process.Pid
	defer cmd.Process.Release()
	if err := os.WriteFile(config.PidPath(), []byte(strconv.Itoa(pid)), 0o644); err != nil {
		_ = cmd.Process.Kill()
		return err
	}

	// Wait for the HTTP server to answer before reporting success.
	if err := waitHealthy(cfg, 5*time.Second); err != nil {
		return fmt.Errorf("daemon started but did not become healthy: %w", err)
	}
	fmt.Printf("started (pid %d)\n", pid)
	printConnectionInfo(cfg)
	return nil
}

// Stop terminates the running daemon.
func Stop() error {
	pid, ok := IsRunning()
	if !ok {
		fmt.Println("not running")
		_ = os.Remove(config.PidPath())
		return nil
	}
	if err := stopProcess(pid); err != nil {
		return err
	}
	_ = os.Remove(config.PidPath())
	fmt.Println("stopped")
	return nil
}

// PrintStatus queries the live local daemon's /status, falling back to pidfile info.
func PrintStatus(cfg *config.Config) error {
	return PrintStatusTarget(localTarget(cfg))
}

// PrintStatusTarget queries /status on t and prints the JSON status.
// Remote mode never reads the local pidfile; unreachable remotes output
// {"running":false,"remote":true,"error":"..."} and return nil, while HTTP
// error responses (>= 400 / non-200) return an error.
func PrintStatusTarget(t Target) error {
	body, err := GetStatus(context.Background(), t)
	if err == nil {
		fmt.Println(strings.TrimSpace(string(body)))
		return nil
	}

	var statusErr *httpStatusError
	if errors.As(err, &statusErr) {
		return err
	}

	if t.IsRemote {
		b, _ := json.Marshal(remoteUnavailableStatus{
			Running: false,
			Remote:  true,
			Error:   err.Error(),
		})
		fmt.Println(string(b))
		return nil
	}

	if _, ok := IsRunning(); ok {
		fmt.Println(`{"running":true,"extension_connected":false,"note":"daemon up but /status unreachable"}`)
		return nil
	}
	fmt.Println(`{"running":false}`)
	return nil
}

// Logs prints the tail of the daemon log.
func Logs(lines int, follow bool) error {
	c := logCommand(config.LogPath(), lines, follow)
	c.Stdout = os.Stdout
	c.Stderr = os.Stderr
	return c.Run()
}

// Target identifies which daemon `call`, `status`, and `mcp` talk to. For
// local use IsRemote is false and BaseURL points at loopback; for remote use
// IsRemote is true (selected via --daemon or OWB_DAEMON).
type Target struct {
	BaseURL  string
	Token    string
	IsRemote bool
}

func localTarget(cfg *config.Config) Target {
	if cfg == nil {
		return Target{
			BaseURL: fmt.Sprintf("http://%s:%d", config.DefaultHost, config.DefaultPort),
		}
	}
	return Target{
		BaseURL: cfg.LocalBaseURL(),
		Token:   cfg.Token,
	}
}

// ResolveTarget determines the target daemon and auth token using the priority:
// URL:   --daemon > OWB_DAEMON > local config
// Token: --token  > OWB_TOKEN (only when --daemon or OWB_DAEMON is set) > local config
func ResolveTarget(cfg *config.Config, daemonFlag, tokenFlag string) Target {
	t := localTarget(cfg)
	remoteURL := strings.TrimSpace(daemonFlag)
	if remoteURL == "" {
		remoteURL = strings.TrimSpace(os.Getenv("OWB_DAEMON"))
	}
	if remoteURL != "" {
		t.BaseURL = strings.TrimRight(remoteURL, "/")
		t.IsRemote = true
	}

	if tokenFlag != "" {
		t.Token = tokenFlag
	} else if t.IsRemote {
		if envTok := os.Getenv("OWB_TOKEN"); envTok != "" {
			t.Token = envTok
		}
	}
	return t
}

type httpStatusError struct {
	StatusCode int
	Message    string
}

func (e *httpStatusError) Error() string {
	if e.Message != "" {
		return fmt.Sprintf("HTTP %d: %s", e.StatusCode, e.Message)
	}
	return fmt.Sprintf("HTTP %d", e.StatusCode)
}

type remoteUnavailableStatus struct {
	Running bool   `json:"running"`
	Remote  bool   `json:"remote"`
	Error   string `json:"error"`
}

// GetStatus queries GET /status on t. It returns the raw JSON body on HTTP 200,
// an *httpStatusError on non-200 responses, or a transport error if unreachable.
func GetStatus(ctx context.Context, t Target) (json.RawMessage, error) {
	if ctx == nil {
		ctx = context.Background()
	}
	if _, hasDeadline := ctx.Deadline(); !hasDeadline {
		var cancel context.CancelFunc
		ctx, cancel = context.WithTimeout(ctx, 5*time.Second)
		defer cancel()
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, strings.TrimRight(t.BaseURL, "/")+"/status", nil)
	if err != nil {
		return nil, err
	}
	if t.Token != "" {
		req.Header.Set("X-OWB-Token", t.Token)
	}
	resp, err := (&http.Client{}).Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	body, err := io.ReadAll(resp.Body)
	if err != nil {
		return nil, err
	}
	if resp.StatusCode != http.StatusOK {
		var parsed protocol.CommandResponse
		msg := strings.TrimSpace(string(body))
		if json.Unmarshal(body, &parsed) == nil && parsed.Error != "" {
			msg = parsed.Error
		}
		return nil, &httpStatusError{StatusCode: resp.StatusCode, Message: msg}
	}
	return json.RawMessage(bytes.TrimSpace(body)), nil
}

// Invoke performs POST /command against t. When t.IsRemote is true it sends
// X-OWB-Return-File: 1 so large binary results are returned inline and persisted
// locally on the caller via files.MaybePersist.
func Invoke(ctx context.Context, t Target, action, session string, args json.RawMessage) (*protocol.CommandResponse, error) {
	if ctx == nil {
		ctx = context.Background()
	}
	if len(args) == 0 {
		args = json.RawMessage("{}")
	}
	reqBody, err := json.Marshal(protocol.CommandRequest{
		Action:  action,
		Args:    args,
		Session: session,
	})
	if err != nil {
		return nil, err
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, strings.TrimRight(t.BaseURL, "/")+"/command", bytes.NewReader(reqBody))
	if err != nil {
		return nil, err
	}
	req.Header.Set("Content-Type", "application/json")
	if t.Token != "" {
		req.Header.Set("X-OWB-Token", t.Token)
	}
	if t.IsRemote {
		req.Header.Set("X-OWB-Return-File", "1")
	}
	// Kept strictly larger than the daemon's commandTimeout (5m) so the server's
	// own timeout fires first and returns a clean JSON error rather than the
	// client aborting the connection.
	client := &http.Client{Timeout: 6 * time.Minute}
	resp, err := client.Do(req)
	if err != nil {
		return nil, fmt.Errorf("daemon not reachable at %s (is it running? `open-webbridge start`): %w", t.BaseURL, err)
	}
	defer resp.Body.Close()

	body, err := io.ReadAll(resp.Body)
	if err != nil {
		return nil, fmt.Errorf("read response from %s: %w", t.BaseURL, err)
	}

	var cmdResp protocol.CommandResponse
	if err := json.Unmarshal(body, &cmdResp); err != nil {
		return nil, fmt.Errorf("unexpected response from %s (HTTP %d): %s", t.BaseURL, resp.StatusCode, strings.TrimSpace(string(body)))
	}
	if resp.StatusCode >= http.StatusBadRequest && cmdResp.OK {
		return nil, &httpStatusError{StatusCode: resp.StatusCode, Message: strings.TrimSpace(string(body))}
	}
	if cmdResp.OK && t.IsRemote && len(cmdResp.Data) > 0 {
		cmdResp.Data = files.MaybePersist(action, cmdResp.Data)
	}
	return &cmdResp, nil
}

// Call performs POST /command with the auth token and prints the JSON result.
func Call(t Target, action, session string, args json.RawMessage) error {
	resp, err := Invoke(context.Background(), t, action, session, args)
	if err != nil {
		return err
	}
	out, err := json.Marshal(resp)
	if err != nil {
		return err
	}
	fmt.Println(string(out))
	if !resp.OK {
		return errSilent
	}
	return nil
}

// errSilent signals a failed command without printing a duplicate message.
var errSilent = errors.New("")

// IsSilent reports whether err is the sentinel used to set a non-zero exit
// code without extra output.
func IsSilent(err error) bool { return errors.Is(err, errSilent) }

func waitHealthy(cfg *config.Config, timeout time.Duration) error {
	t := localTarget(cfg)
	deadline := time.Now().Add(timeout)
	for time.Now().Before(deadline) {
		ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
		_, err := GetStatus(ctx, t)
		cancel()
		if err == nil {
			return nil
		}
		time.Sleep(100 * time.Millisecond)
	}
	return errors.New("timeout")
}

func printConnectionInfo(cfg *config.Config) {
	mode := "local-only (127.0.0.1)"
	if cfg.IsRemote() {
		mode = "/command exposed on " + cfg.Host + " (remote callers); /ws stays loopback-only"
	}
	fmt.Printf("  bind:      %s\n", mode)
	fmt.Printf("  command:   %s/command\n", cfg.LocalBaseURL())
	fmt.Printf("  extension: paste this into the Open WebBridge popup (always loopback) →\n             %s\n", cfg.WSURL())
	if cfg.IsRemote() {
		fmt.Printf("  remote:    drive from another machine with:\n")
		fmt.Printf("             open-webbridge call <action> --daemon http://<this-host>:%d --token %s\n", cfg.Port, cfg.Token)
		fmt.Printf("  ⚠ token auth only and traffic is unencrypted — trusted networks or SSH tunnel only.\n")
	}
}
