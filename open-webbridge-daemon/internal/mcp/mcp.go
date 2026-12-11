// Package mcp implements a zero-dependency, newline-delimited JSON-RPC 2.0
// stdio Model Context Protocol (MCP) server for Open WebBridge.
//
// Protocol frames are read line-by-line from `in` and written under a mutex to
// `out`. Nothing in this package writes to os.Stdout directly.
package mcp

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"strings"
	"sync"

	"github.com/zhizuzhefu/open-webbridge/open-webbridge-daemon/internal/config"
	"github.com/zhizuzhefu/open-webbridge/open-webbridge-daemon/internal/protocol"
)

const (
	defaultProtocolVersion = "2024-11-05"

	codeParseError     = -32700
	codeInvalidRequest = -32600
	codeMethodNotFound = -32601
	codeInvalidParams  = -32602
	codeInternalError  = -32603
)

var supportedProtocolVersions = map[string]bool{
	"2024-11-05": true,
	"2025-03-26": true,
	"2025-06-18": true,
}

// Caller decouples MCP tool execution from HTTP transport, remote file
// persistence, and trace logging.
type Caller interface {
	Call(ctx context.Context, action, session string, args json.RawMessage) (*protocol.CommandResponse, string, error)
	Status(ctx context.Context) (json.RawMessage, error)
}

// Tool describes a single MCP tool exposed via tools/list.
type Tool struct {
	Name        string         `json:"name"`
	Description string         `json:"description"`
	InputSchema map[string]any `json:"inputSchema"`
}

type rpcRequest struct {
	JSONRPC string          `json:"jsonrpc"`
	ID      json.RawMessage `json:"id,omitempty"`
	Method  string          `json:"method"`
	Params  json.RawMessage `json:"params,omitempty"`
}

type rpcSuccessResponse struct {
	JSONRPC string          `json:"jsonrpc"`
	ID      json.RawMessage `json:"id"`
	Result  any             `json:"result"`
}

type rpcErrorResponse struct {
	JSONRPC string          `json:"jsonrpc"`
	ID      json.RawMessage `json:"id"`
	Error   *rpcError       `json:"error"`
}

type rpcError struct {
	Code    int    `json:"code"`
	Message string `json:"message"`
}

type safeWriter struct {
	mu  sync.Mutex
	out io.Writer
}

func (w *safeWriter) writeJSON(v any) error {
	b, err := json.Marshal(v)
	if err != nil {
		return err
	}
	b = append(b, '\n')
	w.mu.Lock()
	defer w.mu.Unlock()
	_, err = w.out.Write(b)
	return err
}

// Serve runs the stdio MCP JSON-RPC 2.0 loop, reading newline-delimited
// requests from in and writing responses to out until EOF or a read/write error.
func Serve(in io.Reader, out io.Writer, caller Caller, defaultSession string) error {
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	reader := bufio.NewReader(in)
	writer := &safeWriter{out: out}

	for {
		line, err := reader.ReadBytes('\n')
		if err != nil && !errors.Is(err, io.EOF) {
			return err
		}

		trimmed := bytes.TrimSpace(line)
		if len(trimmed) > 0 {
			if resp := handleLine(ctx, trimmed, caller, defaultSession); resp != nil {
				if werr := writer.writeJSON(resp); werr != nil {
					return werr
				}
			}
		}

		if errors.Is(err, io.EOF) {
			return nil
		}
	}
}

func handleLine(ctx context.Context, line []byte, caller Caller, defaultSession string) any {
	var req rpcRequest
	if err := json.Unmarshal(line, &req); err != nil {
		return newRPCError(json.RawMessage("null"), codeParseError, "parse error: "+err.Error())
	}

	rawID := bytes.TrimSpace(req.ID)
	hasID := len(rawID) > 0 && !bytes.Equal(rawID, []byte("null"))

	if (req.JSONRPC != "" && req.JSONRPC != "2.0") || req.Method == "" {
		if !hasID {
			return newRPCError(json.RawMessage("null"), codeInvalidRequest, "invalid JSON-RPC 2.0 request")
		}
		return newRPCError(rawID, codeInvalidRequest, "invalid JSON-RPC 2.0 request")
	}

	// Notifications (messages without an id, or notifications/*) never receive a response.
	if !hasID || strings.HasPrefix(req.Method, "notifications/") {
		return nil
	}

	switch req.Method {
	case "initialize":
		return handleInitialize(rawID, req.Params)
	case "ping":
		return rpcSuccessResponse{JSONRPC: "2.0", ID: rawID, Result: map[string]any{}}
	case "tools/list":
		return rpcSuccessResponse{JSONRPC: "2.0", ID: rawID, Result: map[string]any{"tools": Tools()}}
	case "tools/call":
		return handleToolsCall(ctx, rawID, req.Params, caller, defaultSession)
	default:
		return newRPCError(rawID, codeMethodNotFound, fmt.Sprintf("method not found: %s", req.Method))
	}
}

func newRPCError(id json.RawMessage, code int, msg string) rpcErrorResponse {
	if len(id) == 0 {
		id = json.RawMessage("null")
	}
	return rpcErrorResponse{
		JSONRPC: "2.0",
		ID:      id,
		Error: &rpcError{
			Code:    code,
			Message: msg,
		},
	}
}

func handleInitialize(id json.RawMessage, rawParams json.RawMessage) any {
	var params struct {
		ProtocolVersion string `json:"protocolVersion"`
	}
	if len(bytes.TrimSpace(rawParams)) > 0 && !bytes.Equal(bytes.TrimSpace(rawParams), []byte("null")) {
		if err := json.Unmarshal(rawParams, &params); err != nil {
			return newRPCError(id, codeInvalidParams, "invalid initialize params: "+err.Error())
		}
	}

	version := defaultProtocolVersion
	if supportedProtocolVersions[params.ProtocolVersion] {
		version = params.ProtocolVersion
	}

	return rpcSuccessResponse{
		JSONRPC: "2.0",
		ID:      id,
		Result: map[string]any{
			"protocolVersion": version,
			"capabilities": map[string]any{
				"tools": map[string]any{},
			},
			"serverInfo": map[string]any{
				"name":    "open-webbridge",
				"version": config.Version,
			},
		},
	}
}

func handleToolsCall(ctx context.Context, id json.RawMessage, rawParams json.RawMessage, caller Caller, defaultSession string) any {
	if len(bytes.TrimSpace(rawParams)) == 0 {
		return newRPCError(id, codeInvalidParams, "missing params for tools/call")
	}
	var params struct {
		Name      string          `json:"name"`
		Arguments json.RawMessage `json:"arguments"`
	}
	if err := json.Unmarshal(rawParams, &params); err != nil {
		return newRPCError(id, codeInvalidParams, "invalid tools/call params: "+err.Error())
	}
	if params.Name == "" || !toolRegistry[params.Name] {
		return newRPCError(id, codeInvalidParams, fmt.Sprintf("unknown tool: %s", params.Name))
	}
	if caller == nil {
		return newRPCError(id, codeInternalError, "mcp caller is not configured")
	}

	session, cleanArgs, err := extractSessionAndCleanArgs(params.Arguments, defaultSession)
	if err != nil {
		return newRPCError(id, codeInvalidParams, err.Error())
	}

	if params.Name == "status" {
		raw, err := caller.Status(ctx)
		if err != nil {
			return toolResult(id, err.Error(), true)
		}
		text := strings.TrimSpace(string(raw))
		if text == "" {
			text = "{}"
		}
		return toolResult(id, text, false)
	}

	resp, screenshotPath, err := caller.Call(ctx, params.Name, session, cleanArgs)
	if err != nil || resp == nil || !resp.OK {
		msg := formatToolError(resp, screenshotPath, err)
		return toolResult(id, msg, true)
	}

	text := strings.TrimSpace(string(resp.Data))
	if text == "" {
		text = "{}"
	}
	return toolResult(id, text, false)
}

func extractSessionAndCleanArgs(rawArgs json.RawMessage, defaultSession string) (string, json.RawMessage, error) {
	session := defaultSession
	trimmed := bytes.TrimSpace(rawArgs)
	if len(trimmed) == 0 || bytes.Equal(trimmed, []byte("null")) {
		return session, json.RawMessage("{}"), nil
	}

	var argMap map[string]json.RawMessage
	if err := json.Unmarshal(trimmed, &argMap); err != nil {
		return "", nil, fmt.Errorf("arguments must be a JSON object: %w", err)
	}
	if argMap == nil {
		return session, json.RawMessage("{}"), nil
	}

	if rawSess, ok := argMap["session"]; ok {
		if !bytes.Equal(bytes.TrimSpace(rawSess), []byte("null")) {
			var s string
			if err := json.Unmarshal(rawSess, &s); err != nil {
				return "", nil, fmt.Errorf("arguments.session must be a string")
			}
			if s != "" {
				session = s
			}
		}
		delete(argMap, "session")
	}

	if len(argMap) == 0 {
		return session, json.RawMessage("{}"), nil
	}
	cleaned, err := json.Marshal(argMap)
	if err != nil {
		return "", nil, err
	}
	return session, cleaned, nil
}

func formatToolError(resp *protocol.CommandResponse, screenshotPath string, err error) string {
	var parts []string
	if err != nil {
		parts = append(parts, err.Error())
	}
	if resp != nil && resp.Error != "" {
		if err == nil || !strings.Contains(err.Error(), resp.Error) {
			parts = append(parts, resp.Error)
		}
	}
	if len(parts) == 0 {
		parts = append(parts, "tool call failed")
	}
	msg := strings.Join(parts, ": ")
	if screenshotPath != "" {
		msg += fmt.Sprintf("\n[trace] failure screenshot saved: %s", screenshotPath)
	}
	return msg
}

func toolResult(id json.RawMessage, text string, isError bool) rpcSuccessResponse {
	return rpcSuccessResponse{
		JSONRPC: "2.0",
		ID:      id,
		Result: map[string]any{
			"content": []map[string]any{
				{
					"type": "text",
					"text": text,
				},
			},
			"isError": isError,
		},
	}
}

func prop(typ, desc string) map[string]any {
	m := map[string]any{"description": desc}
	if typ != "" {
		m["type"] = typ
	}
	return m
}

func enumProp(desc string, values ...string) map[string]any {
	return map[string]any{
		"type":        "string",
		"description": desc,
		"enum":        values,
	}
}

func arrayProp(itemType, desc string) map[string]any {
	return map[string]any{
		"type":        "array",
		"description": desc,
		"items":       map[string]any{"type": itemType},
	}
}

func schemaObj(props map[string]any, required ...string) map[string]any {
	merged := make(map[string]any, len(props)+1)
	for k, v := range props {
		merged[k] = v
	}
	if _, hasSession := merged["session"]; !hasSession {
		merged["session"] = prop("string", "Optional browser session name (defaults to server --session).")
	}
	schema := map[string]any{
		"type":       "object",
		"properties": merged,
	}
	if len(required) > 0 {
		schema["required"] = required
	}
	return schema
}

var allTools = []Tool{
	{
		Name:        "navigate",
		Description: "Navigate the session tab (or open a new tab) to a URL and wait for load completion.",
		InputSchema: schemaObj(map[string]any{
			"url":         prop("string", "Target URL to navigate to."),
			"newTab":      prop("boolean", "Open a new tab in the session instead of reusing the active tab."),
			"group_title": prop("string", "Optional Chrome tab group title override."),
		}, "url"),
	},
	{
		Name:        "find_tab",
		Description: "Find an already-open tab matching a URL or domain and bind it to the session.",
		InputSchema: schemaObj(map[string]any{
			"url":    prop("string", "URL or domain substring to match an open tab."),
			"active": prop("boolean", "Prefer the currently active tab among matches."),
		}, "url"),
	},
	{
		Name:        "list_tabs",
		Description: "List all open tabs tracked in the current session.",
		InputSchema: schemaObj(map[string]any{}),
	},
	{
		Name:        "list_sessions",
		Description: "List all Open WebBridge tab groups in the browser, including orphaned groups.",
		InputSchema: schemaObj(map[string]any{}),
	},
	{
		Name:        "activate_tab",
		Description: "Bring a tab to the foreground and focus its window.",
		InputSchema: schemaObj(map[string]any{
			"tabId": prop("integer", "Tab ID to activate (defaults to the session's active tab)."),
		}),
	},
	{
		Name:        "close_tab",
		Description: "Close the session's currently active tab.",
		InputSchema: schemaObj(map[string]any{}),
	},
	{
		Name:        "close_session",
		Description: "Close all tabs belonging to the session or a specific orphaned groupId.",
		InputSchema: schemaObj(map[string]any{
			"groupId": prop("integer", "Specific Chrome tab group ID to close (from list_sessions)."),
		}),
	},
	{
		Name:        "go_back",
		Description: "Navigate back one entry in the active tab's history and wait for load/bfcache completion.",
		InputSchema: schemaObj(map[string]any{
			"timeoutMs": prop("integer", "Navigation completion timeout in milliseconds."),
		}),
	},
	{
		Name:        "go_forward",
		Description: "Navigate forward one entry in the active tab's history and wait for load/bfcache completion.",
		InputSchema: schemaObj(map[string]any{
			"timeoutMs": prop("integer", "Navigation completion timeout in milliseconds."),
		}),
	},
	{
		Name:        "reload",
		Description: "Reload the active tab and wait for load completion.",
		InputSchema: schemaObj(map[string]any{
			"ignoreCache": prop("boolean", "Bypass browser cache (hard reload) when true."),
			"timeoutMs":   prop("integer", "Reload completion timeout in milliseconds."),
		}),
	},
	{
		Name:        "snapshot",
		Description: "Capture an indented accessibility outline with @e<N> element refs and ARIA state tags.",
		InputSchema: schemaObj(map[string]any{
			"selector":        prop("string", "Optional CSS selector or @e<N> ref to capture a partial subtree."),
			"interactiveOnly": prop("boolean", "Only output interactive elements while keeping valid @e<N> refs."),
			"frame":           prop("string", "Optional iframe targetId from `frames`."),
		}),
	},
	{
		Name:        "wait_for",
		Description: "Wait for one or more page conditions (element state, text, URL pattern, JS condition, or network idle).",
		InputSchema: schemaObj(map[string]any{
			"selector":    prop("string", "CSS selector or @e<N> ref to wait for."),
			"state":       enumProp("Target state for selector or networkidle.", "visible", "attached", "hidden", "detached", "networkidle"),
			"text":        prop("string", "Text substring expected in the matched element or document body."),
			"url":         prop("string", "URL substring, '*' wildcard, or '/regex/flags' pattern to match."),
			"condition":   prop("string", "JavaScript expression (supports await) returning truthy when ready."),
			"networkIdle": prop("boolean", "Wait until no in-flight HTTP requests remain for idleMs."),
			"idleMs":      prop("integer", "Quiet window duration in milliseconds for networkIdle (default 500)."),
			"timeout":     prop("integer", "Maximum wait time in milliseconds (default 30000)."),
			"interval":    prop("integer", "Polling interval in milliseconds (default 100)."),
			"frame":       prop("string", "Optional iframe targetId from `frames`."),
		}),
	},
	{
		Name:        "evaluate",
		Description: "Evaluate JavaScript in the page (or iframe) main world and return the JSON-serializable result.",
		InputSchema: schemaObj(map[string]any{
			"code":  prop("string", "JavaScript expression or IIFE to evaluate (supports await)."),
			"frame": prop("string", "Optional iframe targetId from `frames`."),
		}, "code"),
	},
	{
		Name:        "frames",
		Description: "List cross-origin iframe targets on the active tab so their targetId can be passed as `frame`.",
		InputSchema: schemaObj(map[string]any{}),
	},
	{
		Name:        "click",
		Description: "Click an element by @e<N> ref or CSS selector, supporting mouse buttons, multi-click, and modifiers.",
		InputSchema: schemaObj(map[string]any{
			"selector":    prop("string", "CSS selector or @e<N> ref from snapshot."),
			"button":      enumProp("Mouse button to click (default 'left').", "left", "right", "middle"),
			"clickCount":  prop("integer", "Number of clicks (e.g., 2 for double-click)."),
			"doubleClick": prop("boolean", "Shorthand for clickCount=2."),
			"dblclick":    prop("boolean", "Alias for doubleClick."),
			"modifiers":   prop("", "Optional modifier keys (Alt, Control, Meta, Shift) as string[] or string."),
			"frame":       prop("string", "Optional iframe targetId from `frames`."),
		}, "selector"),
	},
	{
		Name:        "fill",
		Description: "Clear and fill text into an input, textarea, or contenteditable element.",
		InputSchema: schemaObj(map[string]any{
			"selector": prop("string", "CSS selector or @e<N> ref from snapshot."),
			"value":    prop("string", "Text value to insert."),
			"frame":    prop("string", "Optional iframe targetId from `frames`."),
		}, "selector"),
	},
	{
		Name:        "hover",
		Description: "Move the mouse cursor over an element or explicit viewport coordinates.",
		InputSchema: schemaObj(map[string]any{
			"selector": prop("string", "CSS selector or @e<N> ref."),
			"x":        prop("number", "Explicit X coordinate when selector is omitted."),
			"y":        prop("number", "Explicit Y coordinate when selector is omitted."),
			"frame":    prop("string", "Optional iframe targetId from `frames`."),
		}),
	},
	{
		Name:        "scroll",
		Description: "Scroll the window, scroll an element into view, scroll inside a container, or dispatch a mouseWheel event.",
		InputSchema: schemaObj(map[string]any{
			"selector": prop("string", "CSS selector or @e<N> ref to scroll into view or scroll as a container."),
			"x":        prop("number", "Horizontal scroll offset in pixels."),
			"y":        prop("number", "Vertical scroll offset in pixels."),
			"deltaX":   prop("number", "Horizontal delta for container or mouseWheel scrolling."),
			"deltaY":   prop("number", "Vertical delta for container or mouseWheel scrolling."),
			"top":      prop("number", "Absolute scrollTop for container scrollTo."),
			"left":     prop("number", "Absolute scrollLeft for container scrollTo."),
			"atX":      prop("number", "Explicit X coordinate for mouseWheel dispatch."),
			"atY":      prop("number", "Explicit Y coordinate for mouseWheel dispatch."),
			"wheel":    prop("boolean", "Dispatch CDP mouseWheel event instead of DOM scroll."),
			"mode":     enumProp("Optional explicit scroll mode.", "element", "window", "container", "wheel"),
			"frame":    prop("string", "Optional iframe targetId from `frames`."),
		}),
	},
	{
		Name:        "press_key",
		Description: "Press a single key or key combination (e.g., Enter, Control+A, Meta+Shift+Z), optionally focusing an element first.",
		InputSchema: schemaObj(map[string]any{
			"key":       prop("string", "Key name or combo string (e.g., 'Enter', 'Control+A', 'Meta+C', 'F5')."),
			"selector":  prop("string", "Optional CSS selector or @e<N> ref to focus before pressing key."),
			"modifiers": prop("", "Optional extra modifier keys (Alt, Control, Meta, Shift) as string[] or string."),
			"frame":     prop("string", "Optional iframe targetId from `frames`."),
		}, "key"),
	},
	{
		Name:        "select_option",
		Description: "Select an option in a <select> element by value or visible label.",
		InputSchema: schemaObj(map[string]any{
			"selector": prop("string", "CSS selector or @e<N> ref of the <select> element."),
			"value":    prop("string", "Option value attribute to select."),
			"label":    prop("string", "Option label or visible text to select."),
			"frame":    prop("string", "Optional iframe targetId from `frames`."),
		}, "selector"),
	},
	{
		Name:        "drag",
		Description: "Perform a real mouse drag from a source element/point to a target element/point.",
		InputSchema: schemaObj(map[string]any{
			"from":  prop("string", "Source element CSS selector or @e<N> ref."),
			"to":    prop("string", "Target element CSS selector or @e<N> ref."),
			"fromX": prop("number", "Source X coordinate when `from` is omitted."),
			"fromY": prop("number", "Source Y coordinate when `from` is omitted."),
			"toX":   prop("number", "Target X coordinate when `to` is omitted."),
			"toY":   prop("number", "Target Y coordinate when `to` is omitted."),
			"frame": prop("string", "Optional iframe targetId from `frames`."),
		}),
	},
	{
		Name:        "tap",
		Description: "Dispatch a touch tap (with mouse fallback) on an element or viewport coordinate.",
		InputSchema: schemaObj(map[string]any{
			"selector": prop("string", "CSS selector or @e<N> ref."),
			"x":        prop("number", "Explicit X coordinate when selector is omitted."),
			"y":        prop("number", "Explicit Y coordinate when selector is omitted."),
			"frame":    prop("string", "Optional iframe targetId from `frames`."),
		}),
	},
	{
		Name:        "upload",
		Description: "Attach local files on the browser host to an <input type='file'> element.",
		InputSchema: schemaObj(map[string]any{
			"selector": prop("string", "CSS selector or @e<N> ref of the file input."),
			"files":    arrayProp("string", "Absolute file paths on the browser host."),
			"frame":    prop("string", "Optional iframe targetId from `frames`."),
		}, "selector", "files"),
	},
	{
		Name:        "screenshot",
		Description: "Capture a screenshot (viewport, element, or full page) and save it locally as a file path.",
		InputSchema: schemaObj(map[string]any{
			"format":   enumProp("Image format (default 'png').", "png", "jpeg"),
			"quality":  prop("integer", "JPEG quality (0-100)."),
			"selector": prop("string", "Optional CSS selector or @e<N> ref to crop to a specific element."),
			"fullPage": prop("boolean", "Capture the entire scrollable page beyond the viewport."),
		}),
	},
	{
		Name:        "save_as_pdf",
		Description: "Print the active tab to a PDF file and return its local path.",
		InputSchema: schemaObj(map[string]any{
			"paper_format":     prop("string", "Paper format (e.g., 'letter', 'a4')."),
			"landscape":        prop("boolean", "Use landscape orientation."),
			"scale":            prop("number", "Scale factor between 0.1 and 2.0."),
			"print_background": prop("boolean", "Include CSS background graphics (default true)."),
			"file_name":        prop("string", "Optional output filename hint."),
		}),
	},
	{
		Name:        "network",
		Description: "Capture/inspect network traffic and manage CDP Fetch request interception, mocking, or aborting.",
		InputSchema: schemaObj(map[string]any{
			"cmd":             enumProp("Network capture or Fetch interception subcommand.", "start", "stop", "list", "detail", "route", "mock", "abort", "unroute", "routes"),
			"filter":          prop("string", "Substring filter for `list`."),
			"requestId":       prop("string", "Request ID for `detail`."),
			"urlPattern":      prop("string", "URL substring or wildcard pattern for `route`/`mock`/`abort` (default '*')."),
			"method":          prop("string", "Optional HTTP method filter for route matching."),
			"resourceType":    prop("string", "Optional CDP ResourceType filter for route matching."),
			"action":          enumProp("Interception action for `route`.", "fulfill", "abort", "continue"),
			"status":          prop("integer", "HTTP response status code for `mock`/`fulfill`."),
			"headers":         prop("object", "Response headers map for `mock`/`fulfill`."),
			"responseHeaders": prop("object", "Alias for `headers`."),
			"body":            prop("", "Response body (string or JSON value) for `mock`/`fulfill`."),
			"contentType":     prop("string", "Content-Type header override for `mock`/`fulfill`."),
			"errorReason":     prop("string", "CDP ErrorReason for `abort` (default 'BlockedByClient')."),
		}),
	},
	{
		Name:        "console",
		Description: "Capture, list, filter, or clear browser console messages, uncaught exceptions, and Log entries.",
		InputSchema: schemaObj(map[string]any{
			"cmd":    enumProp("Console capture subcommand (default 'list').", "start", "stop", "list", "clear"),
			"level":  prop("", "Level filter (log, info, warn, warning, error, debug) as string or string[]."),
			"source": prop("string", "Source filter ('console', 'exception', 'log')."),
			"filter": prop("string", "Case-insensitive substring filter on message text or URL."),
			"limit":  prop("integer", "Maximum entries to return (default 200, max 500)."),
			"clear":  prop("boolean", "Reset buffer when starting capture."),
			"frame":  prop("string", "Optional iframe targetId from `frames`."),
		}),
	},
	{
		Name:        "cookies",
		Description: "Read, set, delete, or safely clear cookies (including HttpOnly) via CDP Network.",
		InputSchema: schemaObj(map[string]any{
			"cmd":      enumProp("Cookie subcommand (default 'get').", "get", "all", "set", "delete", "clear"),
			"domain":   prop("string", "Domain filter or target cookie domain."),
			"urls":     prop("", "Origin URL(s) for `get` or `clear` as string or string[]."),
			"name":     prop("string", "Cookie name (required for `set` and `delete`)."),
			"value":    prop("string", "Cookie value (required for `set`)."),
			"url":      prop("string", "Target URL for `set` or `delete` (defaults to active tab URL)."),
			"path":     prop("string", "Cookie path."),
			"secure":   prop("boolean", "Secure cookie flag."),
			"httpOnly": prop("boolean", "HttpOnly cookie flag."),
			"sameSite": enumProp("SameSite cookie policy.", "Strict", "Lax", "None"),
			"expires":  prop("number", "Expiration timestamp in unix seconds."),
			"all":      prop("boolean", "Must be true with `cmd: 'clear'` to clear the entire browser cookie jar."),
		}),
	},
	{
		Name:        "storage",
		Description: "Read, write, list, delete, or clear localStorage or sessionStorage in the active tab or iframe.",
		InputSchema: schemaObj(map[string]any{
			"type":   enumProp("Storage area (default 'local').", "local", "session"),
			"cmd":    enumProp("Storage operation (default 'get').", "get", "set", "delete", "remove", "clear", "list"),
			"key":    prop("string", "Storage key."),
			"value":  prop("string", "Value to set."),
			"prefix": prop("string", "Key prefix filter for `list` or `clear`."),
			"filter": prop("string", "Substring filter for `list`."),
			"frame":  prop("string", "Optional iframe targetId from `frames`."),
		}),
	},
	{
		Name:        "emulate",
		Description: "Override device viewport metrics, User-Agent, or geolocation, or clear overrides.",
		InputSchema: schemaObj(map[string]any{
			"device": map[string]any{
				"type":        "object",
				"description": "Device viewport metrics override.",
				"properties": map[string]any{
					"width":             prop("integer", "Viewport width in pixels."),
					"height":            prop("integer", "Viewport height in pixels."),
					"deviceScaleFactor": prop("number", "Device pixel ratio."),
					"mobile":            prop("boolean", "Emulate mobile viewport."),
				},
			},
			"userAgent": prop("string", "Custom User-Agent string."),
			"geolocation": map[string]any{
				"type":        "object",
				"description": "Geolocation coordinates override.",
				"properties": map[string]any{
					"latitude":  prop("number", "Latitude."),
					"longitude": prop("number", "Longitude."),
					"accuracy":  prop("number", "Accuracy in meters."),
				},
			},
			"clear": prop("boolean", "Clear all active emulation overrides."),
		}),
	},
	{
		Name:        "download",
		Description: "Start, list, or cancel Chrome downloads.",
		InputSchema: schemaObj(map[string]any{
			"cmd":      enumProp("Download subcommand (default 'list').", "start", "list", "cancel"),
			"url":      prop("string", "URL to download (required for `start`)."),
			"filename": prop("string", "Relative filename under Chrome downloads directory."),
			"saveAs":   prop("boolean", "Show Save As prompt."),
			"id":       prop("integer", "Download ID (required for `cancel`)."),
			"limit":    prop("integer", "Maximum download items to list."),
		}),
	},
	{
		Name:        "dialog",
		Description: "Configure native JS dialog policy (accept/dismiss) or list recently seen dialogs.",
		InputSchema: schemaObj(map[string]any{
			"cmd":        enumProp("Set to 'list' to list recent dialogs.", "list"),
			"action":     enumProp("Handling policy for upcoming dialogs.", "accept", "dismiss"),
			"promptText": prop("string", "Prompt input text when accepting a prompt dialog."),
		}),
	},
	{
		Name:        "annotate",
		Description: "Toggle or inspect the human element-annotation overlay on a page, or locate an annotated element.",
		InputSchema: schemaObj(map[string]any{
			"mode":   enumProp("Annotation overlay mode (default 'start').", "start", "stop", "toggle", "status", "locate"),
			"tabId":  prop("integer", "Explicit tab ID."),
			"target": prop("string", "Pass 'active' to target the currently focused tab."),
			"id":     prop("string", "Annotation ID for `locate`."),
			"ids":    arrayProp("string", "Annotation IDs."),
			"all":    prop("boolean", "Apply `stop` across all tabs."),
			"scroll": prop("boolean", "Scroll element into view on `locate`."),
			"flash":  prop("boolean", "Flash highlight on `locate`."),
		}),
	},
	{
		Name:        "annotations",
		Description: "Read, filter, resolve, reopen, screenshot, or clear human-created page annotations.",
		InputSchema: schemaObj(map[string]any{
			"op":      enumProp("Annotation store operation (default 'list').", "list", "get", "clear", "resolve", "reopen", "note", "screenshot", "stats"),
			"status":  prop("string", "Filter by status ('open', 'resolved', 'all')."),
			"url":     prop("string", "Filter by page URL."),
			"tabId":   prop("integer", "Filter by tab ID."),
			"id":      prop("string", "Annotation ID."),
			"ids":     arrayProp("string", "Annotation IDs."),
			"since":   prop("integer", "Cursor from previous `list` for incremental polling."),
			"limit":   prop("integer", "Maximum annotations to return."),
			"wait_ms": prop("integer", "Long-poll wait duration in milliseconds."),
			"note":    prop("string", "Reply or resolution note."),
			"comment": prop("string", "Comment text."),
			"verbose": prop("boolean", "Include fallback selectors and ancestor info."),
			"all":     prop("boolean", "Confirm bulk update/clear."),
		}),
	},
	{
		Name:        "status",
		Description: "Query the target daemon's health, extension connection status, and active rate/tab limits.",
		InputSchema: schemaObj(map[string]any{}),
	},
	{
		Name:        "trace",
		Description: "Control or inspect lightweight client-side operation trace logging and failure screenshots.",
		InputSchema: schemaObj(map[string]any{
			"cmd":     enumProp("Trace subcommand (default 'status').", "start", "stop", "status", "list", "clear"),
			"limit":   prop("integer", "Maximum trace entries to return for `list`."),
			"session": prop("string", "Target session for trace operations (omit for global state where supported)."),
		}),
	},
}

var toolRegistry = func() map[string]bool {
	m := make(map[string]bool, len(allTools))
	for _, t := range allTools {
		m[t.Name] = true
	}
	return m
}()

// Tools returns a copy of the full MCP tool catalog exposed by tools/list.
func Tools() []Tool {
	out := make([]Tool, len(allTools))
	copy(out, allTools)
	return out
}
