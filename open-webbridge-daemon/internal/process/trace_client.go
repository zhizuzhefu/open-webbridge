package process

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"os"
	"strings"
	"time"

	"github.com/zhizuzhefu/open-webbridge/open-webbridge-daemon/internal/protocol"
	"github.com/zhizuzhefu/open-webbridge/open-webbridge-daemon/internal/trace"
)

const failureScreenshotTimeout = 10 * time.Second

// EnvTraceEnabled reports whether OWB_TRACE is set to "1" or "true".
func EnvTraceEnabled() bool {
	v := strings.TrimSpace(os.Getenv("OWB_TRACE"))
	return v == "1" || strings.EqualFold(v, "true")
}

// ExecuteTrace executes a local trace control/inspection subcommand and returns
// its JSON payload.
func ExecuteTrace(cmd, session string, limit int) (json.RawMessage, error) {
	switch strings.ToLower(strings.TrimSpace(cmd)) {
	case "", "status":
		st, err := trace.Status(session)
		if err != nil {
			return nil, err
		}
		return json.Marshal(st)
	case "start":
		if err := trace.Start(session); err != nil {
			return nil, err
		}
		st, err := trace.Status(session)
		if err != nil {
			return nil, err
		}
		return json.Marshal(struct {
			Success   bool            `json:"success"`
			Session   string          `json:"session,omitempty"`
			Enabled   bool            `json:"enabled"`
			Sessions  map[string]bool `json:"sessions,omitempty"`
			UpdatedAt string          `json:"updated_at,omitempty"`
		}{
			Success:   true,
			Session:   strings.TrimSpace(session),
			Enabled:   st.Enabled,
			Sessions:  st.Sessions,
			UpdatedAt: st.UpdatedAt,
		})
	case "stop":
		if err := trace.Stop(session); err != nil {
			return nil, err
		}
		st, err := trace.Status(session)
		if err != nil {
			return nil, err
		}
		return json.Marshal(struct {
			Success   bool            `json:"success"`
			Session   string          `json:"session,omitempty"`
			Enabled   bool            `json:"enabled"`
			Sessions  map[string]bool `json:"sessions,omitempty"`
			UpdatedAt string          `json:"updated_at,omitempty"`
		}{
			Success:   true,
			Session:   strings.TrimSpace(session),
			Enabled:   st.Enabled,
			Sessions:  st.Sessions,
			UpdatedAt: st.UpdatedAt,
		})
	case "list":
		entries, err := trace.List(session, limit)
		if err != nil {
			return nil, err
		}
		if entries == nil {
			entries = []trace.Entry{}
		}
		return json.Marshal(struct {
			Count   int           `json:"count"`
			Entries []trace.Entry `json:"entries"`
		}{
			Count:   len(entries),
			Entries: entries,
		})
	case "clear":
		cleared, err := trace.Clear(session)
		if err != nil {
			return nil, err
		}
		return json.Marshal(struct {
			Success bool   `json:"success"`
			Session string `json:"session,omitempty"`
			Cleared int    `json:"cleared"`
		}{
			Success: true,
			Session: strings.TrimSpace(session),
			Cleared: cleared,
		})
	default:
		return nil, fmt.Errorf("unknown trace cmd %q (use start | stop | status | list | clear)", cmd)
	}
}

func handleTraceAction(session string, args json.RawMessage) *protocol.CommandResponse {
	var parsed struct {
		Cmd     string `json:"cmd"`
		Limit   int    `json:"limit"`
		Session string `json:"session"`
	}
	trimmed := bytes.TrimSpace(args)
	if len(trimmed) > 0 && !bytes.Equal(trimmed, []byte("null")) {
		if err := json.Unmarshal(trimmed, &parsed); err != nil {
			return &protocol.CommandResponse{OK: false, Error: fmt.Sprintf("invalid trace args: %v", err)}
		}
	}
	targetSession := session
	if strings.TrimSpace(parsed.Session) != "" {
		targetSession = parsed.Session
	}
	data, err := ExecuteTrace(parsed.Cmd, targetSession, parsed.Limit)
	if err != nil {
		return &protocol.CommandResponse{OK: false, Error: err.Error()}
	}
	return &protocol.CommandResponse{OK: true, Data: data}
}

// CallWithTrace dispatches local `trace` actions directly or invokes the
// target daemon for browser actions, recording JSONL trace logs and capturing a
// failure screenshot (saved locally even in remote mode) when tracing is active.
func CallWithTrace(ctx context.Context, t Target, action, session string, args json.RawMessage, traceFlag bool) (*protocol.CommandResponse, string, error) {
	if action == "trace" {
		return handleTraceAction(session, args), "", nil
	}

	start := time.Now()
	resp, err := Invoke(ctx, t, action, session, args)
	durationMs := time.Since(start).Milliseconds()

	if !trace.IsEnabled(session, traceFlag || EnvTraceEnabled()) {
		return resp, "", err
	}

	ok := err == nil && resp != nil && resp.OK
	var errMsg string
	if err != nil {
		errMsg = err.Error()
	} else if resp == nil {
		errMsg = "empty response"
	} else if !resp.OK {
		errMsg = resp.Error
		if errMsg == "" {
			errMsg = "command failed"
		}
	}

	var screenshotPath, screenshotErr string
	if !ok && trace.ShouldAutoScreenshot(action, errMsg) {
		screenshotPath, screenshotErr = captureFailureScreenshot(t, session)
	}

	_ = trace.Record(trace.Entry{
		Session:         session,
		Action:          action,
		Args:            trace.SummarizeArgs(args),
		OK:              ok,
		Error:           errMsg,
		DurationMs:      durationMs,
		Remote:          t.IsRemote,
		ScreenshotPath:  screenshotPath,
		ScreenshotError: screenshotErr,
	})

	return resp, screenshotPath, err
}

func captureFailureScreenshot(t Target, session string) (string, string) {
	ssCtx, cancel := context.WithTimeout(context.Background(), failureScreenshotTimeout)
	defer cancel()

	// Call Invoke directly (never CallWithTrace) so screenshot failures never recurse.
	ssResp, err := Invoke(ssCtx, t, "screenshot", session, json.RawMessage(`{"format":"png"}`))
	if err != nil {
		return "", err.Error()
	}
	if ssResp == nil {
		return "", "empty screenshot response"
	}
	if !ssResp.OK {
		if ssResp.Error != "" {
			return "", ssResp.Error
		}
		return "", "screenshot failed"
	}
	path := extractPath(ssResp.Data)
	if path == "" {
		return "", "screenshot response missing path"
	}
	return path, ""
}

func extractPath(data json.RawMessage) string {
	if len(data) == 0 {
		return ""
	}
	var obj struct {
		Path string `json:"path"`
	}
	if err := json.Unmarshal(data, &obj); err != nil {
		return ""
	}
	return obj.Path
}

// MCPClient implements mcp.Caller against a resolved daemon Target.
type MCPClient struct {
	Target Target
	Trace  bool
}

// NewMCPClient constructs an MCPClient bound to t with optional trace override.
func NewMCPClient(t Target, traceEnabled bool) *MCPClient {
	return &MCPClient{Target: t, Trace: traceEnabled}
}

// Call executes a browser tool (or local trace action) with tracing support.
func (c *MCPClient) Call(ctx context.Context, action, session string, args json.RawMessage) (*protocol.CommandResponse, string, error) {
	return CallWithTrace(ctx, c.Target, action, session, args, c.Trace)
}

// Status queries GET /status on the configured daemon Target.
func (c *MCPClient) Status(ctx context.Context) (json.RawMessage, error) {
	return GetStatus(ctx, c.Target)
}
