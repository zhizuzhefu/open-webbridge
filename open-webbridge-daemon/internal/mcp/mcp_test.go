package mcp

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"strings"
	"testing"

	"github.com/zhizuzhefu/open-webbridge/open-webbridge-daemon/internal/config"
	"github.com/zhizuzhefu/open-webbridge/open-webbridge-daemon/internal/protocol"
)

type callRecord struct {
	action  string
	session string
	args    json.RawMessage
}

type fakeCaller struct {
	calls      []callRecord
	statusCnt  int
	callFn     func(ctx context.Context, action, session string, args json.RawMessage) (*protocol.CommandResponse, string, error)
	statusFn   func(ctx context.Context) (json.RawMessage, error)
}

func (f *fakeCaller) Call(ctx context.Context, action, session string, args json.RawMessage) (*protocol.CommandResponse, string, error) {
	copied := append(json.RawMessage(nil), args...)
	f.calls = append(f.calls, callRecord{action: action, session: session, args: copied})
	if f.callFn != nil {
		return f.callFn(ctx, action, session, args)
	}
	return &protocol.CommandResponse{OK: true, Data: json.RawMessage(`{"ok":true}`)}, "", nil
}

func (f *fakeCaller) Status(ctx context.Context) (json.RawMessage, error) {
	f.statusCnt++
	if f.statusFn != nil {
		return f.statusFn(ctx)
	}
	return json.RawMessage(`{"running":true,"extension_connected":true}`), nil
}

type rpcTestResponse struct {
	JSONRPC string          `json:"jsonrpc"`
	ID      json.RawMessage `json:"id"`
	Result  json.RawMessage `json:"result"`
	Error   *struct {
		Code    int    `json:"code"`
		Message string `json:"message"`
	} `json:"error"`
}

func parseResponses(t *testing.T, out string) []rpcTestResponse {
	t.Helper()
	trimmed := strings.TrimSpace(out)
	if trimmed == "" {
		return nil
	}
	lines := strings.Split(trimmed, "\n")
	resps := make([]rpcTestResponse, 0, len(lines))
	for i, line := range lines {
		var r rpcTestResponse
		if err := json.Unmarshal([]byte(line), &r); err != nil {
			t.Fatalf("line %d invalid JSON %q: %v", i, line, err)
		}
		resps = append(resps, r)
	}
	return resps
}

func TestInitializeNegotiationAndCapabilities(t *testing.T) {
	tests := []struct {
		name        string
		clientVer   string
		wantVersion string
	}{
		{name: "2024-11-05", clientVer: "2024-11-05", wantVersion: "2024-11-05"},
		{name: "2025-03-26", clientVer: "2025-03-26", wantVersion: "2025-03-26"},
		{name: "2025-06-18", clientVer: "2025-06-18", wantVersion: "2025-06-18"},
		{name: "unknown falls back to 2024-11-05", clientVer: "2099-01-01", wantVersion: "2024-11-05"},
		{name: "empty falls back to 2024-11-05", clientVer: "", wantVersion: "2024-11-05"},
	}

	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			req := map[string]any{
				"jsonrpc": "2.0",
				"id":      1,
				"method":  "initialize",
				"params": map[string]any{
					"protocolVersion": tc.clientVer,
					"capabilities":    map[string]any{},
					"clientInfo":      map[string]any{"name": "test-client", "version": "1.0"},
				},
			}
			b, _ := json.Marshal(req)
			var out bytes.Buffer
			if err := Serve(bytes.NewReader(append(b, '\n')), &out, &fakeCaller{}, "default"); err != nil {
				t.Fatalf("Serve failed: %v", err)
			}

			resps := parseResponses(t, out.String())
			if len(resps) != 1 {
				t.Fatalf("got %d responses, want 1", len(resps))
			}
			r := resps[0]
			if r.JSONRPC != "2.0" || string(r.ID) != "1" || r.Error != nil {
				t.Fatalf("unexpected response envelope: %+v", r)
			}
			var result struct {
				ProtocolVersion string         `json:"protocolVersion"`
				Capabilities    map[string]any `json:"capabilities"`
				ServerInfo      struct {
					Name    string `json:"name"`
					Version string `json:"version"`
				} `json:"serverInfo"`
			}
			if err := json.Unmarshal(r.Result, &result); err != nil {
				t.Fatalf("unmarshal initialize result: %v", err)
			}
			if result.ProtocolVersion != tc.wantVersion {
				t.Errorf("protocolVersion = %q, want %q", result.ProtocolVersion, tc.wantVersion)
			}
			if _, ok := result.Capabilities["tools"]; !ok {
				t.Errorf("capabilities missing 'tools': %+v", result.Capabilities)
			}
			if result.ServerInfo.Name != "open-webbridge" {
				t.Errorf("serverInfo.name = %q, want open-webbridge", result.ServerInfo.Name)
			}
			if result.ServerInfo.Version != config.Version {
				t.Errorf("serverInfo.version = %q, want %q", result.ServerInfo.Version, config.Version)
			}
		})
	}
}

func TestNotificationsSilentAndPing(t *testing.T) {
	input := strings.Join([]string{
		`{"jsonrpc":"2.0","method":"notifications/initialized"}`,
		`{"jsonrpc":"2.0","method":"notifications/cancelled","params":{"requestId":99}}`,
		`{"jsonrpc":"2.0","id":"p1","method":"ping"}`,
	}, "\n") + "\n"

	var out bytes.Buffer
	if err := Serve(strings.NewReader(input), &out, &fakeCaller{}, "default"); err != nil {
		t.Fatalf("Serve failed: %v", err)
	}

	resps := parseResponses(t, out.String())
	if len(resps) != 1 {
		t.Fatalf("got %d responses, want 1 (notifications must be silent): %s", len(resps), out.String())
	}
	if string(resps[0].ID) != `"p1"` {
		t.Fatalf("id = %s, want \"p1\"", string(resps[0].ID))
	}
	if strings.TrimSpace(string(resps[0].Result)) != "{}" {
		t.Fatalf("ping result = %s, want {}", string(resps[0].Result))
	}
}

func TestToolsListCompletenessAndSchemas(t *testing.T) {
	expectedTools := []string{
		"navigate", "find_tab", "list_tabs", "list_sessions", "activate_tab", "close_tab", "close_session",
		"go_back", "go_forward", "reload",
		"snapshot", "wait_for", "evaluate", "frames",
		"click", "fill", "hover", "scroll", "press_key", "select_option", "drag", "tap", "upload",
		"screenshot", "save_as_pdf",
		"network", "console", "cookies", "storage", "emulate", "download", "dialog",
		"annotate", "annotations",
		"status", "trace",
	}

	input := `{"jsonrpc":"2.0","id":2,"method":"tools/list"}` + "\n"
	var out bytes.Buffer
	if err := Serve(strings.NewReader(input), &out, &fakeCaller{}, "default"); err != nil {
		t.Fatalf("Serve failed: %v", err)
	}

	resps := parseResponses(t, out.String())
	if len(resps) != 1 || resps[0].Error != nil {
		t.Fatalf("unexpected tools/list response: %+v", resps)
	}

	var result struct {
		Tools []Tool `json:"tools"`
	}
	if err := json.Unmarshal(resps[0].Result, &result); err != nil {
		t.Fatalf("unmarshal tools/list: %v", err)
	}

	byName := make(map[string]Tool, len(result.Tools))
	for _, tool := range result.Tools {
		if _, dup := byName[tool.Name]; dup {
			t.Fatalf("duplicate tool %q", tool.Name)
		}
		byName[tool.Name] = tool
	}

	if len(byName) != len(expectedTools) {
		t.Fatalf("tool count = %d, want %d", len(byName), len(expectedTools))
	}

	for _, name := range expectedTools {
		tool, ok := byName[name]
		if !ok {
			t.Errorf("missing expected tool %q", name)
			continue
		}
		if strings.TrimSpace(tool.Description) == "" {
			t.Errorf("tool %q has empty description", name)
		}
		if tool.InputSchema == nil || tool.InputSchema["type"] != "object" {
			t.Errorf("tool %q inputSchema missing type=object: %+v", name, tool.InputSchema)
			continue
		}
		props, ok := tool.InputSchema["properties"].(map[string]any)
		if !ok {
			t.Errorf("tool %q inputSchema missing properties map", name)
			continue
		}
		if _, hasSession := props["session"]; !hasSession {
			t.Errorf("tool %q inputSchema properties missing optional 'session'", name)
		}
	}

	// Verify key new parameters are documented in schemas.
	checkProps := map[string][]string{
		"wait_for":   {"selector", "state", "text", "url", "condition", "networkIdle", "idleMs", "timeout", "interval", "frame"},
		"console":    {"cmd", "level", "source", "filter", "limit", "clear", "frame"},
		"snapshot":   {"selector", "interactiveOnly", "frame"},
		"click":      {"selector", "button", "clickCount", "doubleClick", "modifiers", "frame"},
		"press_key":  {"key", "selector", "modifiers", "frame"},
		"scroll":     {"selector", "x", "y", "deltaX", "deltaY", "top", "left", "wheel", "mode", "frame"},
		"screenshot": {"format", "quality", "selector", "fullPage"},
		"network":    {"cmd", "filter", "requestId", "urlPattern", "method", "resourceType", "status", "headers", "body", "errorReason"},
		"cookies":    {"cmd", "domain", "urls", "name", "value", "url", "path", "secure", "httpOnly", "sameSite", "expires", "all"},
		"storage":    {"type", "cmd", "key", "value", "prefix", "filter", "frame"},
		"reload":     {"ignoreCache", "timeoutMs"},
		"trace":      {"cmd", "limit", "session"},
	}
	for toolName, wantProps := range checkProps {
		props := byName[toolName].InputSchema["properties"].(map[string]any)
		for _, p := range wantProps {
			if _, ok := props[p]; !ok {
				t.Errorf("tool %q schema missing property %q", toolName, p)
			}
		}
	}
}

func TestToolsCallStripsSessionAndForwards(t *testing.T) {
	caller := &fakeCaller{
		callFn: func(ctx context.Context, action, session string, args json.RawMessage) (*protocol.CommandResponse, string, error) {
			return &protocol.CommandResponse{
				OK:   true,
				Data: json.RawMessage(`{"url":"https://example.com","tabId":42,"title":"Example"}`),
			}, "", nil
		},
	}

	input := strings.Join([]string{
		// Explicit session overrides defaultSession and must be stripped from args.
		`{"jsonrpc":"2.0","id":10,"method":"tools/call","params":{"name":"navigate","arguments":{"url":"https://example.com","newTab":true,"session":"custom-sess"}}}`,
		// Omitted session falls back to defaultSession.
		`{"jsonrpc":"2.0","id":11,"method":"tools/call","params":{"name":"snapshot"}}`,
		// status tool calls Caller.Status instead of Caller.Call.
		`{"jsonrpc":"2.0","id":12,"method":"tools/call","params":{"name":"status","arguments":{"session":"ignored"}}}`,
	}, "\n") + "\n"

	var out bytes.Buffer
	if err := Serve(strings.NewReader(input), &out, caller, "work"); err != nil {
		t.Fatalf("Serve failed: %v", err)
	}

	resps := parseResponses(t, out.String())
	if len(resps) != 3 {
		t.Fatalf("got %d responses, want 3", len(resps))
	}

	if caller.statusCnt != 1 {
		t.Fatalf("statusCnt = %d, want 1", caller.statusCnt)
	}
	if len(caller.calls) != 2 {
		t.Fatalf("calls = %d, want 2", len(caller.calls))
	}

	// Call 0: navigate with stripped session.
	if caller.calls[0].action != "navigate" || caller.calls[0].session != "custom-sess" {
		t.Fatalf("call[0] = %+v, want navigate/custom-sess", caller.calls[0])
	}
	var navArgs map[string]any
	if err := json.Unmarshal(caller.calls[0].args, &navArgs); err != nil {
		t.Fatalf("unmarshal call[0] args: %v", err)
	}
	if _, exists := navArgs["session"]; exists {
		t.Fatalf("session was not stripped from cleanArgs: %v", navArgs)
	}
	if navArgs["url"] != "https://example.com" || navArgs["newTab"] != true {
		t.Fatalf("unexpected cleanArgs: %v", navArgs)
	}

	// Call 1: snapshot with defaultSession.
	if caller.calls[1].action != "snapshot" || caller.calls[1].session != "work" {
		t.Fatalf("call[1] = %+v, want snapshot/work", caller.calls[1])
	}

	// Verify response content for call 0 and status.
	for _, idx := range []int{0, 2} {
		if resps[idx].Error != nil {
			t.Fatalf("resp[%d] unexpected error: %+v", idx, resps[idx].Error)
		}
		var callRes struct {
			Content []struct {
				Type string `json:"type"`
				Text string `json:"text"`
			} `json:"content"`
			IsError bool `json:"isError"`
		}
		if err := json.Unmarshal(resps[idx].Result, &callRes); err != nil {
			t.Fatalf("unmarshal call result %d: %v", idx, err)
		}
		if callRes.IsError {
			t.Errorf("resp[%d] isError = true, want false", idx)
		}
		if len(callRes.Content) != 1 || callRes.Content[0].Type != "text" || callRes.Content[0].Text == "" {
			t.Errorf("resp[%d] bad content: %+v", idx, callRes.Content)
		}
	}
}

func TestToolsCallErrorsAndTraceScreenshotHint(t *testing.T) {
	caller := &fakeCaller{
		callFn: func(ctx context.Context, action, session string, args json.RawMessage) (*protocol.CommandResponse, string, error) {
			if action == "click" {
				return &protocol.CommandResponse{
					OK:    false,
					Error: "no element matches selector: #missing",
				}, "/tmp/owb-trace/fail-1.png", nil
			}
			return nil, "/tmp/owb-trace/fail-2.png", errors.New("daemon unreachable")
		},
	}

	input := strings.Join([]string{
		`{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"nonexistent_tool","arguments":{}}}`,
		`{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"click","arguments":{"selector":"#missing"}}}`,
		`{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"navigate","arguments":{"url":"https://example.com"}}}`,
	}, "\n") + "\n"

	var out bytes.Buffer
	if err := Serve(strings.NewReader(input), &out, caller, "default"); err != nil {
		t.Fatalf("Serve failed: %v", err)
	}

	resps := parseResponses(t, out.String())
	if len(resps) != 3 {
		t.Fatalf("got %d responses, want 3", len(resps))
	}

	// 1: Unknown tool returns JSON-RPC -32602.
	if resps[0].Error == nil || resps[0].Error.Code != -32602 {
		t.Fatalf("unknown tool error = %+v, want code -32602", resps[0].Error)
	}

	// 2: Tool failure returns isError: true + traceScreenshotPath hint.
	if resps[1].Error != nil {
		t.Fatalf("click failure returned JSON-RPC error instead of tool isError: %+v", resps[1].Error)
	}
	var clickRes struct {
		Content []struct {
			Type string `json:"type"`
			Text string `json:"text"`
		} `json:"content"`
		IsError bool `json:"isError"`
	}
	if err := json.Unmarshal(resps[1].Result, &clickRes); err != nil {
		t.Fatalf("unmarshal click result: %v", err)
	}
	if !clickRes.IsError {
		t.Fatalf("click isError = false, want true")
	}
	if len(clickRes.Content) != 1 ||
		!strings.Contains(clickRes.Content[0].Text, "no element matches selector: #missing") ||
		!strings.Contains(clickRes.Content[0].Text, "/tmp/owb-trace/fail-1.png") {
		t.Fatalf("click error text missing error or screenshot path: %+v", clickRes.Content)
	}

	// 3: Transport error returns isError: true + traceScreenshotPath hint.
	var navRes struct {
		Content []struct {
			Type string `json:"type"`
			Text string `json:"text"`
		} `json:"content"`
		IsError bool `json:"isError"`
	}
	if err := json.Unmarshal(resps[2].Result, &navRes); err != nil {
		t.Fatalf("unmarshal navigate result: %v", err)
	}
	if !navRes.IsError {
		t.Fatalf("navigate isError = false, want true")
	}
	if len(navRes.Content) != 1 ||
		!strings.Contains(navRes.Content[0].Text, "daemon unreachable") ||
		!strings.Contains(navRes.Content[0].Text, "/tmp/owb-trace/fail-2.png") {
		t.Fatalf("navigate error text missing error or screenshot path: %+v", navRes.Content)
	}
}

func TestJSONRPCParseErrorUnknownMethodAndLargeLine(t *testing.T) {
	largeCode := strings.Repeat("a", 128*1024)
	largeReq, _ := json.Marshal(map[string]any{
		"jsonrpc": "2.0",
		"id":      3,
		"method":  "tools/call",
		"params": map[string]any{
			"name":      "evaluate",
			"arguments": map[string]any{"code": largeCode},
		},
	})

	input := strings.Join([]string{
		`{not-valid-json`,
		`{"jsonrpc":"2.0","id":2,"method":"unknown/method"}`,
		string(largeReq),
	}, "\n")

	caller := &fakeCaller{}
	var out bytes.Buffer
	if err := Serve(strings.NewReader(input), &out, caller, "default"); err != nil {
		t.Fatalf("Serve failed: %v", err)
	}

	resps := parseResponses(t, out.String())
	if len(resps) != 3 {
		t.Fatalf("got %d responses, want 3", len(resps))
	}
	if resps[0].Error == nil || resps[0].Error.Code != -32700 {
		t.Fatalf("parse error = %+v, want code -32700", resps[0].Error)
	}
	if string(resps[0].ID) != "null" {
		t.Fatalf("parse error id = %s, want null", string(resps[0].ID))
	}
	if resps[1].Error == nil || resps[1].Error.Code != -32601 {
		t.Fatalf("unknown method error = %+v, want code -32601", resps[1].Error)
	}
	if resps[2].Error != nil {
		t.Fatalf("large payload unexpected error: %+v", resps[2].Error)
	}
	if len(caller.calls) != 1 || !strings.Contains(string(caller.calls[0].args), largeCode) {
		t.Fatalf("large payload was not forwarded intact")
	}
}

func TestToolsCallEdgeCases(t *testing.T) {
	caller := &fakeCaller{
		statusFn: func(ctx context.Context) (json.RawMessage, error) {
			return nil, errors.New("status timeout")
		},
		callFn: func(ctx context.Context, action, session string, args json.RawMessage) (*protocol.CommandResponse, string, error) {
			return &protocol.CommandResponse{OK: true}, "", nil
		},
	}

	input := strings.Join([]string{
		`{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"status"}}`,
		`{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"snapshot","arguments":{"session":null}}}`,
		`{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"snapshot","arguments":{"session":123}}}`,
		`{"jsonrpc":"2.0","id":4,"method":"tools/call","params":{"name":"snapshot","arguments":[1,2]}}`,
	}, "\n") + "\n"

	var out bytes.Buffer
	if err := Serve(strings.NewReader(input), &out, caller, "fallback-sess"); err != nil {
		t.Fatalf("Serve failed: %v", err)
	}
	resps := parseResponses(t, out.String())
	if len(resps) != 4 {
		t.Fatalf("got %d responses, want 4", len(resps))
	}

	// 1: status error -> isError: true
	var statusRes struct {
		Content []struct {
			Text string `json:"text"`
		} `json:"content"`
		IsError bool `json:"isError"`
	}
	if err := json.Unmarshal(resps[0].Result, &statusRes); err != nil {
		t.Fatalf("unmarshal status result: %v", err)
	}
	if !statusRes.IsError || !strings.Contains(statusRes.Content[0].Text, "status timeout") {
		t.Fatalf("unexpected status error result: %+v", statusRes)
	}

	// 2: null session falls back to defaultSession, empty Data becomes "{}"
	if len(caller.calls) != 1 || caller.calls[0].session != "fallback-sess" || string(caller.calls[0].args) != "{}" {
		t.Fatalf("unexpected call[0]: %+v", caller.calls)
	}
	var snapRes struct {
		Content []struct {
			Text string `json:"text"`
		} `json:"content"`
		IsError bool `json:"isError"`
	}
	if err := json.Unmarshal(resps[1].Result, &snapRes); err != nil {
		t.Fatalf("unmarshal snap result: %v", err)
	}
	if snapRes.IsError || snapRes.Content[0].Text != "{}" {
		t.Fatalf("unexpected snap result: %+v", snapRes)
	}

	// 3 & 4: invalid arguments -> -32602
	if resps[2].Error == nil || resps[2].Error.Code != -32602 {
		t.Fatalf("non-string session error = %+v, want -32602", resps[2].Error)
	}
	if resps[3].Error == nil || resps[3].Error.Code != -32602 {
		t.Fatalf("array arguments error = %+v, want -32602", resps[3].Error)
	}

	// nil caller -> -32603
	var nilOut bytes.Buffer
	if err := Serve(strings.NewReader(`{"jsonrpc":"2.0","id":9,"method":"tools/call","params":{"name":"status"}}`+"\n"), &nilOut, nil, "default"); err != nil {
		t.Fatalf("Serve nil caller failed: %v", err)
	}
	nilResps := parseResponses(t, nilOut.String())
	if len(nilResps) != 1 || nilResps[0].Error == nil || nilResps[0].Error.Code != -32603 {
		t.Fatalf("nil caller error = %+v, want -32603", nilResps)
	}
}
