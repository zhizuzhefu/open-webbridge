package main

import (
	"bufio"
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"

	"github.com/zhizuzhefu/open-webbridge/open-webbridge-daemon/internal/config"
	"github.com/zhizuzhefu/open-webbridge/open-webbridge-daemon/internal/process"
	"github.com/zhizuzhefu/open-webbridge/open-webbridge-daemon/internal/trace"
)

func TestCLIHelperProcess(t *testing.T) {
	if os.Getenv("GO_WANT_CLI_HELPER") != "1" {
		return
	}
	for i, arg := range os.Args {
		if arg == "--" {
			os.Args = append([]string{"open-webbridge"}, os.Args[i+1:]...)
			break
		}
	}
	main()
	os.Exit(0)
}

func runCLISubprocess(t *testing.T, home string, extraEnv []string, args ...string) (string, string, int) {
	t.Helper()
	cmdArgs := append([]string{"-test.run=^TestCLIHelperProcess$", "--"}, args...)
	cmd := exec.Command(os.Args[0], cmdArgs...)
	env := []string{
		"GO_WANT_CLI_HELPER=1",
		"HOME=" + home,
		"USERPROFILE=" + home,
		"PATH=" + os.Getenv("PATH"),
	}
	env = append(env, extraEnv...)
	cmd.Env = env

	var stdout, stderr bytes.Buffer
	cmd.Stdout = &stdout
	cmd.Stderr = &stderr
	err := cmd.Run()
	exitCode := 0
	if err != nil {
		if exitErr, ok := err.(*exec.ExitError); ok {
			exitCode = exitErr.ExitCode()
		} else {
			t.Fatalf("exec %v failed: %v", args, err)
		}
	}
	return stdout.String(), stderr.String(), exitCode
}

func setupHome(t *testing.T) string {
	t.Helper()
	home := t.TempDir()
	t.Setenv("HOME", home)
	t.Setenv("USERPROFILE", home)
	return home
}

func TestCallWithTrace_FailureTriggersSingleRemoteScreenshotAndSavesLocally(t *testing.T) {
	home := setupHome(t)
	pngBytes := []byte("\x89PNG\r\n\x1a\nfail-shot-bytes")

	var clickCalls atomic.Int32
	var screenshotCalls atomic.Int32
	var sawReturnFile atomic.Bool

	ts := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/command" {
			http.NotFound(w, r)
			return
		}
		if r.Header.Get("X-OWB-Token") != "remote-tok" {
			w.WriteHeader(http.StatusUnauthorized)
			_, _ = io.WriteString(w, `{"ok":false,"error":"invalid or missing token"}`)
			return
		}
		var req struct {
			Action  string          `json:"action"`
			Args    json.RawMessage `json:"args"`
			Session string          `json:"session"`
		}
		if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
			t.Fatalf("decode command: %v", err)
		}
		w.Header().Set("Content-Type", "application/json")
		switch req.Action {
		case "click":
			clickCalls.Add(1)
			_, _ = io.WriteString(w, `{"ok":false,"error":"element not found"}`)
		case "screenshot":
			screenshotCalls.Add(1)
			if r.Header.Get("X-OWB-Return-File") == "1" {
				sawReturnFile.Store(true)
			}
			b64 := base64.StdEncoding.EncodeToString(pngBytes)
			_, _ = io.WriteString(w, `{"ok":true,"data":{"format":"png","file_name":"trace-fail","data":"`+b64+`"}}`)
		default:
			_, _ = io.WriteString(w, `{"ok":true,"data":{}}`)
		}
	}))
	defer ts.Close()

	target := process.Target{BaseURL: ts.URL, Token: "remote-tok", IsRemote: true}
	resp, ssPath, err := process.CallWithTrace(
		context.Background(),
		target,
		"click",
		"work",
		json.RawMessage(`{"selector":"#missing"}`),
		true,
	)
	if err != nil {
		t.Fatalf("CallWithTrace err = %v", err)
	}
	if resp == nil || resp.OK || resp.Error != "element not found" {
		t.Fatalf("unexpected resp: %+v", resp)
	}
	if clickCalls.Load() != 1 {
		t.Fatalf("clickCalls = %d, want 1", clickCalls.Load())
	}
	if screenshotCalls.Load() != 1 {
		t.Fatalf("screenshotCalls = %d, want 1", screenshotCalls.Load())
	}
	if !sawReturnFile.Load() {
		t.Fatal("expected X-OWB-Return-File: 1 on remote screenshot")
	}

	wantDir := filepath.Join(home, ".open-webbridge", "files") + string(filepath.Separator)
	if !strings.HasPrefix(ssPath, wantDir) {
		t.Fatalf("screenshotPath = %q, want prefix %q", ssPath, wantDir)
	}
	gotBytes, err := os.ReadFile(ssPath)
	if err != nil {
		t.Fatalf("read saved screenshot %q: %v", ssPath, err)
	}
	if !bytes.Equal(gotBytes, pngBytes) {
		t.Fatalf("saved screenshot bytes = %q, want %q", gotBytes, pngBytes)
	}

	entries, err := trace.List("work", 10)
	if err != nil {
		t.Fatalf("trace.List: %v", err)
	}
	if len(entries) != 1 {
		t.Fatalf("trace entries len = %d, want 1", len(entries))
	}
	if entries[0].Action != "click" || entries[0].OK || entries[0].Error != "element not found" {
		t.Fatalf("unexpected trace entry: %+v", entries[0])
	}
	if !entries[0].Remote {
		t.Fatal("expected trace entry Remote=true")
	}
	if entries[0].ScreenshotPath != ssPath {
		t.Fatalf("trace entry ScreenshotPath = %q, want %q", entries[0].ScreenshotPath, ssPath)
	}
}

func TestCallWithTrace_ScreenshotFailureDoesNotRecurse(t *testing.T) {
	setupHome(t)
	if err := trace.Start("norec"); err != nil {
		t.Fatalf("trace.Start: %v", err)
	}

	var clickCalls atomic.Int32
	var screenshotCalls atomic.Int32

	ts := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var req struct {
			Action string `json:"action"`
		}
		_ = json.NewDecoder(r.Body).Decode(&req)
		w.Header().Set("Content-Type", "application/json")
		switch req.Action {
		case "click":
			clickCalls.Add(1)
			_, _ = io.WriteString(w, `{"ok":false,"error":"click failed"}`)
		case "screenshot":
			screenshotCalls.Add(1)
			_, _ = io.WriteString(w, `{"ok":false,"error":"capture failed"}`)
		case "evaluate":
			_, _ = io.WriteString(w, `{"ok":false,"error":"no open tab in session"}`)
		}
	}))
	defer ts.Close()

	target := process.Target{BaseURL: ts.URL}

	// 1. Failing click triggers 1 failing screenshot, no recursion.
	resp, ssPath, err := process.CallWithTrace(context.Background(), target, "click", "norec", json.RawMessage(`{}`), false)
	if err != nil || resp == nil || resp.OK {
		t.Fatalf("unexpected click result: resp=%+v err=%v", resp, err)
	}
	if ssPath != "" {
		t.Fatalf("ssPath = %q, want empty", ssPath)
	}
	if clickCalls.Load() != 1 || screenshotCalls.Load() != 1 {
		t.Fatalf("calls click=%d screenshot=%d, want 1 and 1", clickCalls.Load(), screenshotCalls.Load())
	}

	// 2. Direct failing screenshot triggers NO secondary screenshot.
	_, _, _ = process.CallWithTrace(context.Background(), target, "screenshot", "norec", json.RawMessage(`{}`), false)
	if screenshotCalls.Load() != 2 {
		t.Fatalf("screenshotCalls after direct screenshot = %d, want 2", screenshotCalls.Load())
	}

	// 3. "no open tab" error triggers NO screenshot.
	_, _, _ = process.CallWithTrace(context.Background(), target, "evaluate", "norec", json.RawMessage(`{"expression":"1"}`), false)
	if screenshotCalls.Load() != 2 {
		t.Fatalf("screenshotCalls after no-open-tab = %d, want 2", screenshotCalls.Load())
	}

	entries, err := trace.List("norec", 10)
	if err != nil {
		t.Fatalf("trace.List: %v", err)
	}
	if len(entries) != 3 {
		t.Fatalf("entries len = %d, want 3", len(entries))
	}
	if entries[0].ScreenshotError != "capture failed" || entries[0].ScreenshotPath != "" {
		t.Fatalf("entries[0] screenshot fields = %+v", entries[0])
	}
}

func TestCallWithTrace_TraceActionAndRedaction(t *testing.T) {
	setupHome(t)
	ts := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = io.WriteString(w, `{"ok":true,"data":{"url":"https://example.com"}}`)
	}))
	defer ts.Close()
	target := process.Target{BaseURL: ts.URL}

	resp, _, err := process.CallWithTrace(context.Background(), target, "trace", "s1", json.RawMessage(`{"cmd":"start"}`), false)
	if err != nil || resp == nil || !resp.OK {
		t.Fatalf("trace start failed: resp=%+v err=%v", resp, err)
	}

	resp, _, err = process.CallWithTrace(context.Background(), target, "navigate", "s1", json.RawMessage(`{"url":"https://example.com","token":"super-secret"}`), false)
	if err != nil || resp == nil || !resp.OK {
		t.Fatalf("navigate failed: resp=%+v err=%v", resp, err)
	}

	resp, _, err = process.CallWithTrace(context.Background(), target, "trace", "s1", json.RawMessage(`{"cmd":"list","limit":5}`), false)
	if err != nil || resp == nil || !resp.OK {
		t.Fatalf("trace list failed: resp=%+v err=%v", resp, err)
	}
	var listData struct {
		Count   int           `json:"count"`
		Entries []trace.Entry `json:"entries"`
	}
	if err := json.Unmarshal(resp.Data, &listData); err != nil {
		t.Fatalf("unmarshal listData: %v", err)
	}
	if listData.Count != 1 || len(listData.Entries) != 1 {
		t.Fatalf("listData = %+v, want 1 entry", listData)
	}
	if strings.Contains(listData.Entries[0].Args, "super-secret") || !strings.Contains(listData.Entries[0].Args, "[REDACTED]") {
		t.Fatalf("args not redacted: %q", listData.Entries[0].Args)
	}
}

func TestCLI_StatusRemoteAndLocal(t *testing.T) {
	home := t.TempDir()
	if err := os.MkdirAll(filepath.Join(home, ".open-webbridge"), 0o755); err != nil {
		t.Fatalf("mkdir: %v", err)
	}
	// Write a live pidfile to verify remote status ignores local pidfile.
	if err := os.WriteFile(filepath.Join(home, ".open-webbridge", "daemon.pid"), []byte("1"), 0o644); err != nil {
		t.Fatalf("write pidfile: %v", err)
	}

	ts := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/status" {
			http.NotFound(w, r)
			return
		}
		if r.Header.Get("X-OWB-Token") != "good-tok" {
			w.WriteHeader(http.StatusUnauthorized)
			_, _ = io.WriteString(w, `{"ok":false,"error":"invalid or missing token"}`)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = io.WriteString(w, `{"running":true,"remote":true,"extension_connected":true}`)
	}))
	defer ts.Close()

	// 1. Remote 200 via flags
	stdout, stderr, code := runCLISubprocess(t, home, nil, "status", "--daemon", ts.URL, "--token", "good-tok")
	if code != 0 || stderr != "" {
		t.Fatalf("status remote 200: code=%d stderr=%q stdout=%q", code, stderr, stdout)
	}
	if strings.TrimSpace(stdout) != `{"running":true,"remote":true,"extension_connected":true}` {
		t.Fatalf("status remote 200 stdout = %q", stdout)
	}

	// 2. Remote 401 -> non-zero exit
	_, stderr, code = runCLISubprocess(t, home, nil, "status", "--daemon", ts.URL, "--token", "bad-tok")
	if code == 0 {
		t.Fatalf("status remote 401 expected non-zero exit, got 0")
	}
	if !strings.Contains(stderr, "401") {
		t.Fatalf("status remote 401 stderr = %q, want HTTP 401", stderr)
	}

	// 3. Remote unreachable via OWB_DAEMON -> exit 0, remote:true, running:false (ignores pidfile)
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatalf("listen: %v", err)
	}
	deadURL := "http://" + ln.Addr().String()
	_ = ln.Close()

	stdout, _, code = runCLISubprocess(t, home, []string{"OWB_DAEMON=" + deadURL, "OWB_TOKEN=good-tok"}, "status")
	if code != 0 {
		t.Fatalf("status remote unreachable code=%d, want 0 (stdout=%q)", code, stdout)
	}
	var unavail map[string]any
	if err := json.Unmarshal([]byte(stdout), &unavail); err != nil {
		t.Fatalf("unmarshal unreachable stdout %q: %v", stdout, err)
	}
	if unavail["running"] != false || unavail["remote"] != true {
		t.Fatalf("unexpected remote unreachable JSON: %s", stdout)
	}
}

func TestCLI_CallTraceStdoutCleanAndStderrScreenshot(t *testing.T) {
	home := t.TempDir()
	pngBytes := []byte("\x89PNG\r\n\x1a\ncli-trace-shot")

	ts := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var req struct {
			Action string `json:"action"`
		}
		_ = json.NewDecoder(r.Body).Decode(&req)
		w.Header().Set("Content-Type", "application/json")
		if req.Action == "screenshot" {
			b64 := base64.StdEncoding.EncodeToString(pngBytes)
			_, _ = io.WriteString(w, `{"ok":true,"data":{"format":"png","file_name":"cli-shot","data":"`+b64+`"}}`)
			return
		}
		_, _ = io.WriteString(w, `{"ok":false,"error":"selector timeout"}`)
	}))
	defer ts.Close()

	stdout, stderr, code := runCLISubprocess(
		t, home, nil,
		"call", "click",
		"--daemon", ts.URL,
		"--token", "t1",
		"--session", "cli-s",
		"--trace",
		`{"selector":"#missing"}`,
	)
	if code != 1 {
		t.Fatalf("call click exit=%d, want 1 (stdout=%q stderr=%q)", code, stdout, stderr)
	}

	var cmdResp map[string]any
	if err := json.Unmarshal([]byte(strings.TrimSpace(stdout)), &cmdResp); err != nil {
		t.Fatalf("stdout must be pure JSON, got %q: %v", stdout, err)
	}
	if cmdResp["ok"] != false || cmdResp["error"] != "selector timeout" {
		t.Fatalf("unexpected stdout JSON: %s", stdout)
	}

	const prefix = "[trace] failure screenshot: "
	if !strings.Contains(stderr, prefix) {
		t.Fatalf("stderr = %q, want %q", stderr, prefix)
	}
	lineIdx := strings.Index(stderr, prefix)
	savedPath := strings.TrimSpace(strings.SplitN(stderr[lineIdx+len(prefix):], "\n", 2)[0])
	if !strings.HasPrefix(savedPath, filepath.Join(home, ".open-webbridge", "files")) {
		t.Fatalf("savedPath = %q, want under local files dir", savedPath)
	}
	gotBytes, err := os.ReadFile(savedPath)
	if err != nil {
		t.Fatalf("read screenshot %q: %v", savedPath, err)
	}
	if !bytes.Equal(gotBytes, pngBytes) {
		t.Fatalf("screenshot content mismatch")
	}

	// Verify OWB_TRACE=1 also enables tracing via env var and `trace list` sees entries.
	stdout, stderr, code = runCLISubprocess(
		t, home, []string{"OWB_TRACE=1"},
		"call", "click",
		"--daemon", ts.URL,
		"--token", "t1",
		"--session", "env-s",
		`{"selector":"#env"}`,
	)
	if code != 1 || !strings.Contains(stderr, prefix) {
		t.Fatalf("OWB_TRACE=1 failed: code=%d stdout=%q stderr=%q", code, stdout, stderr)
	}

	stdout, stderr, code = runCLISubprocess(t, home, nil, "trace", "list", "--session", "env-s", "--limit", "5")
	if code != 0 || stderr != "" {
		t.Fatalf("trace list code=%d stderr=%q stdout=%q", code, stderr, stdout)
	}
	var listOut struct {
		Count   int           `json:"count"`
		Entries []trace.Entry `json:"entries"`
	}
	if err := json.Unmarshal([]byte(stdout), &listOut); err != nil {
		t.Fatalf("unmarshal trace list: %v", err)
	}
	if listOut.Count != 1 || listOut.Entries[0].Session != "env-s" {
		t.Fatalf("unexpected trace list output: %+v", listOut)
	}
}

func TestCLI_TraceSubcommands(t *testing.T) {
	home := t.TempDir()

	stdout, stderr, code := runCLISubprocess(t, home, nil, "trace", "start", "--session", "sub")
	if code != 0 || stderr != "" {
		t.Fatalf("trace start code=%d stderr=%q stdout=%q", code, stderr, stdout)
	}

	stdout, stderr, code = runCLISubprocess(t, home, nil, "trace", "status", "--session", "sub")
	if code != 0 || stderr != "" {
		t.Fatalf("trace status code=%d stderr=%q", code, stderr)
	}
	var st trace.State
	if err := json.Unmarshal([]byte(stdout), &st); err != nil || !st.Enabled {
		t.Fatalf("trace status = %q (err=%v), want enabled=true", stdout, err)
	}

	stdout, stderr, code = runCLISubprocess(t, home, nil, "trace", "clear", "--session", "sub")
	if code != 0 || stderr != "" {
		t.Fatalf("trace clear code=%d stderr=%q", code, stderr)
	}

	stdout, stderr, code = runCLISubprocess(t, home, nil, "trace", "stop", "--session", "sub")
	if code != 0 || stderr != "" {
		t.Fatalf("trace stop code=%d stderr=%q", code, stderr)
	}

	stdout, _, code = runCLISubprocess(t, home, nil, "trace", "status", "--session", "sub")
	if code != 0 {
		t.Fatalf("trace status after stop code=%d", code)
	}
	if err := json.Unmarshal([]byte(stdout), &st); err != nil || st.Enabled {
		t.Fatalf("trace status after stop = %q (err=%v), want enabled=false", stdout, err)
	}
}

func TestCLI_MCPEndToEndPipe(t *testing.T) {
	home := t.TempDir()
	pngBytes := []byte("\x89PNG\r\n\x1a\nmcp-e2e-png")

	ts := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("X-OWB-Token") != "mcp-tok" {
			w.WriteHeader(http.StatusUnauthorized)
			_, _ = io.WriteString(w, `{"ok":false,"error":"invalid or missing token"}`)
			return
		}
		if r.URL.Path == "/status" {
			w.Header().Set("Content-Type", "application/json")
			_, _ = io.WriteString(w, `{"running":true,"remote":true,"extension_connected":true}`)
			return
		}
		if r.URL.Path != "/command" {
			http.NotFound(w, r)
			return
		}
		var req struct {
			Action  string `json:"action"`
			Session string `json:"session"`
		}
		_ = json.NewDecoder(r.Body).Decode(&req)
		w.Header().Set("Content-Type", "application/json")
		switch req.Action {
		case "screenshot":
			if r.Header.Get("X-OWB-Return-File") != "1" {
				_, _ = io.WriteString(w, `{"ok":false,"error":"missing X-OWB-Return-File"}`)
				return
			}
			b64 := base64.StdEncoding.EncodeToString(pngBytes)
			_, _ = io.WriteString(w, `{"ok":true,"data":{"format":"png","file_name":"mcp-shot","data":"`+b64+`"}}`)
		case "click":
			_, _ = io.WriteString(w, `{"ok":false,"error":"button missing"}`)
		default:
			_, _ = io.WriteString(w, `{"ok":true,"data":{"session":"`+req.Session+`"}}`)
		}
	}))
	defer ts.Close()

	cmd := exec.Command(os.Args[0], "-test.run=^TestCLIHelperProcess$", "--",
		"mcp", "--daemon", ts.URL, "--token", "mcp-tok", "--session", "mcp-s", "--trace")
	cmd.Env = []string{
		"GO_WANT_CLI_HELPER=1",
		"HOME=" + home,
		"USERPROFILE=" + home,
		"PATH=" + os.Getenv("PATH"),
	}

	stdin, err := cmd.StdinPipe()
	if err != nil {
		t.Fatalf("StdinPipe: %v", err)
	}
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		t.Fatalf("StdoutPipe: %v", err)
	}
	var stderr bytes.Buffer
	cmd.Stderr = &stderr

	if err := cmd.Start(); err != nil {
		t.Fatalf("Start mcp: %v", err)
	}

	requests := []string{
		`{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-03-26","capabilities":{}}}`,
		`{"jsonrpc":"2.0","method":"notifications/initialized"}`,
		`{"jsonrpc":"2.0","id":2,"method":"tools/list"}`,
		`{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"status","arguments":{}}}`,
		`{"jsonrpc":"2.0","id":4,"method":"tools/call","params":{"name":"screenshot","arguments":{}}}`,
		`{"jsonrpc":"2.0","id":5,"method":"tools/call","params":{"name":"click","arguments":{"selector":"#nope"}}}`,
		`{"jsonrpc":"2.0","id":6,"method":"tools/call","params":{"name":"trace","arguments":{"cmd":"list"}}}`,
	}
	for _, req := range requests {
		if _, err := io.WriteString(stdin, req+"\n"); err != nil {
			t.Fatalf("write stdin: %v", err)
		}
	}
	_ = stdin.Close()

	var lines []string
	sc := bufio.NewScanner(stdout)
	sc.Buffer(make([]byte, 0, 64*1024), 1024*1024)
	for sc.Scan() {
		lines = append(lines, sc.Text())
	}
	if err := sc.Err(); err != nil {
		t.Fatalf("scan stdout: %v", err)
	}
	if err := cmd.Wait(); err != nil {
		t.Fatalf("mcp exit error: %v (stderr=%q)", err, stderr.String())
	}

	// 6 requests with IDs (notification must NOT emit a line).
	if len(lines) != 6 {
		t.Fatalf("got %d stdout lines, want 6:\n%s\nstderr=%q", len(lines), strings.Join(lines, "\n"), stderr.String())
	}

	parseToolText := func(line string) (string, bool) {
		var resp struct {
			Result struct {
				Content []struct {
					Text string `json:"text"`
				} `json:"content"`
				IsError bool `json:"isError"`
			} `json:"result"`
			Error any `json:"error"`
		}
		if err := json.Unmarshal([]byte(line), &resp); err != nil {
			t.Fatalf("invalid JSON-RPC line %q: %v", line, err)
		}
		if resp.Error != nil {
			t.Fatalf("unexpected RPC error in %q", line)
		}
		if len(resp.Result.Content) == 0 {
			t.Fatalf("empty content in %q", line)
		}
		return resp.Result.Content[0].Text, resp.Result.IsError
	}

	// id=2: tools/list includes new tools
	if !strings.Contains(lines[1], `"wait_for"`) || !strings.Contains(lines[1], `"storage"`) || !strings.Contains(lines[1], `"trace"`) {
		t.Fatalf("tools/list missing expected tools: %s", lines[1])
	}

	// id=3: status
	statusText, isErr := parseToolText(lines[2])
	if isErr || !strings.Contains(statusText, `"extension_connected":true`) {
		t.Fatalf("status result unexpected: isErr=%v text=%q", isErr, statusText)
	}

	// id=4: screenshot saved locally, no base64
	shotText, isErr := parseToolText(lines[3])
	if isErr || strings.Contains(shotText, `"data"`) {
		t.Fatalf("screenshot result unexpected: isErr=%v text=%q", isErr, shotText)
	}
	var shotObj struct {
		Path string `json:"path"`
	}
	if err := json.Unmarshal([]byte(shotText), &shotObj); err != nil || !strings.HasPrefix(shotObj.Path, filepath.Join(home, ".open-webbridge", "files")) {
		t.Fatalf("screenshot path invalid: %q (err=%v)", shotText, err)
	}

	// id=5: click failure includes trace screenshot hint and saves PNG locally
	clickText, isErr := parseToolText(lines[4])
	if !isErr || !strings.Contains(clickText, "[trace] failure screenshot saved: ") {
		t.Fatalf("click error result unexpected: isErr=%v text=%q", isErr, clickText)
	}

	// id=6: trace list returns recorded screenshot + click entries
	traceText, isErr := parseToolText(lines[5])
	if isErr {
		t.Fatalf("trace list failed: %q", traceText)
	}
	var traceList struct {
		Count   int           `json:"count"`
		Entries []trace.Entry `json:"entries"`
	}
	if err := json.Unmarshal([]byte(traceText), &traceList); err != nil || traceList.Count != 2 {
		t.Fatalf("trace list unexpected: %q (err=%v)", traceText, err)
	}
	if traceList.Entries[1].ScreenshotPath == "" {
		t.Fatalf("expected failure screenshot path in trace entry: %+v", traceList.Entries[1])
	}
	if _, err := os.Stat(traceList.Entries[1].ScreenshotPath); err != nil {
		t.Fatalf("failure screenshot not on disk: %v", err)
	}

	// Ensure config.FilesDir() resolves cleanly without unused import warnings.
	_ = config.FilesDir()
}
