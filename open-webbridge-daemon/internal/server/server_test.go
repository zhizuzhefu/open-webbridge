package server

import (
	"bufio"
	"bytes"
	"encoding/base64"
	"encoding/binary"
	"encoding/json"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/zhizuzhefu/open-webbridge/open-webbridge-daemon/internal/config"
	"github.com/zhizuzhefu/open-webbridge/open-webbridge-daemon/internal/hub"
	"github.com/zhizuzhefu/open-webbridge/open-webbridge-daemon/internal/protocol"
)

// connectMockExtension dials the test server's /ws endpoint, performs the
// protocol hello handshake, and responds to tool_call requests with tool_result
// from handler.
func connectMockExtension(t *testing.T, ts *httptest.Server, token string, handler func(action string, args json.RawMessage) (json.RawMessage, error)) {
	t.Helper()

	addr := strings.TrimPrefix(ts.URL, "http://")
	conn, err := net.DialTimeout("tcp", addr, 2*time.Second)
	if err != nil {
		t.Fatalf("dial ws: %v", err)
	}

	req := "GET /ws?token=" + token + " HTTP/1.1\r\n" +
		"Host: " + addr + "\r\n" +
		"Upgrade: websocket\r\n" +
		"Connection: Upgrade\r\n" +
		"Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n" +
		"Sec-WebSocket-Version: 13\r\n\r\n"
	if _, err := io.WriteString(conn, req); err != nil {
		conn.Close()
		t.Fatalf("write ws upgrade: %v", err)
	}

	br := bufio.NewReader(conn)
	resp, err := http.ReadResponse(br, nil)
	if err != nil {
		conn.Close()
		t.Fatalf("read ws upgrade resp: %v", err)
	}
	if resp.StatusCode != http.StatusSwitchingProtocols {
		conn.Close()
		t.Fatalf("ws upgrade status = %d, want 101", resp.StatusCode)
	}

	writeClientFrame := func(opcode byte, payload []byte) error {
		hdr := []byte{0x80 | opcode}
		n := len(payload)
		switch {
		case n < 126:
			hdr = append(hdr, 0x80|byte(n))
		case n < 1<<16:
			hdr = append(hdr, 0x80|126, byte(n>>8), byte(n))
		default:
			hdr = append(hdr, 0x80|127)
			var ext [8]byte
			binary.BigEndian.PutUint64(ext[:], uint64(n))
			hdr = append(hdr, ext[:]...)
		}
		mask := [4]byte{0x12, 0x34, 0x56, 0x78}
		hdr = append(hdr, mask[:]...)
		masked := make([]byte, len(payload))
		for i := range payload {
			masked[i] = payload[i] ^ mask[i%4]
		}
		if _, err := conn.Write(hdr); err != nil {
			return err
		}
		if len(masked) > 0 {
			if _, err := conn.Write(masked); err != nil {
				return err
			}
		}
		return nil
	}

	readServerFrame := func() (byte, []byte, error) {
		var hdr [2]byte
		if _, err := io.ReadFull(br, hdr[:]); err != nil {
			return 0, nil, err
		}
		op := hdr[0] & 0x0f
		length := uint64(hdr[1] & 0x7f)
		switch length {
		case 126:
			var ext [2]byte
			if _, err := io.ReadFull(br, ext[:]); err != nil {
				return 0, nil, err
			}
			length = uint64(binary.BigEndian.Uint16(ext[:]))
		case 127:
			var ext [8]byte
			if _, err := io.ReadFull(br, ext[:]); err != nil {
				return 0, nil, err
			}
			length = binary.BigEndian.Uint64(ext[:])
		}
		payload := make([]byte, length)
		if _, err := io.ReadFull(br, payload); err != nil {
			return 0, nil, err
		}
		return op, payload, nil
	}

	helloPayload, _ := json.Marshal(map[string]any{
		"extensionVersion": "1.0.0-test",
		"protocolVersion":  config.ProtocolVersion,
	})
	helloEnv, _ := json.Marshal(protocol.Envelope{Type: "hello", Payload: helloPayload})
	if err := writeClientFrame(0x1, helloEnv); err != nil {
		conn.Close()
		t.Fatalf("send hello: %v", err)
	}

	ready := make(chan struct{})
	done := make(chan struct{})
	t.Cleanup(func() {
		_ = conn.Close()
		<-done
	})

	go func() {
		defer close(done)
		signaled := false
		for {
			op, payload, err := readServerFrame()
			if err != nil {
				return
			}
			if op == 0x8 {
				return
			}
			if op == 0x9 {
				_ = writeClientFrame(0xA, payload)
				continue
			}
			if op != 0x1 {
				continue
			}
			var env protocol.Envelope
			if json.Unmarshal(payload, &env) != nil {
				continue
			}
			switch env.Type {
			case "hello_ack":
				if !signaled {
					close(ready)
					signaled = true
				}
			case "ping":
				pong, _ := json.Marshal(protocol.Envelope{Type: "pong"})
				_ = writeClientFrame(0x1, pong)
			case "tool_call":
				data, callErr := handler(env.Action, env.Args)
				res := protocol.Envelope{Type: "tool_result", ID: env.ID}
				if callErr != nil {
					res.OK = protocol.BoolPtr(false)
					res.Error = callErr.Error()
				} else {
					res.OK = protocol.BoolPtr(true)
					res.Data = data
				}
				b, _ := json.Marshal(res)
				_ = writeClientFrame(0x1, b)
			}
		}
	}()

	select {
	case <-ready:
	case <-time.After(2 * time.Second):
		t.Fatal("timed out waiting for hello_ack")
	}
}

func TestHandleCommand_LocalVsReturnFileHeader(t *testing.T) {
	home := t.TempDir()
	t.Setenv("HOME", home)
	t.Setenv("USERPROFILE", home)
	if err := config.EnsureDirs(); err != nil {
		t.Fatalf("EnsureDirs: %v", err)
	}

	cfg := &config.Config{Host: "127.0.0.1", Port: 9234, Token: "test-token"}
	h := hub.New("test")
	srv := New(cfg, h)
	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()

	pngBytes := []byte("\x89PNG\r\n\x1a\nserver-test-png")
	pdfBytes := []byte("%PDF-1.4\nserver-test-pdf")
	annotBytes := []byte("\x89PNG\r\n\x1a\nserver-test-annot")

	connectMockExtension(t, ts, cfg.Token, func(action string, args json.RawMessage) (json.RawMessage, error) {
		switch action {
		case "screenshot":
			return json.Marshal(map[string]any{
				"format":    "png",
				"pageTitle": "Shot",
				"data":      base64.StdEncoding.EncodeToString(pngBytes),
			})
		case "save_as_pdf":
			return json.Marshal(map[string]any{
				"pageTitle": "Doc",
				"data":      base64.StdEncoding.EncodeToString(pdfBytes),
			})
		case "annotations":
			return json.Marshal(map[string]any{
				"op":     "screenshot",
				"format": "png",
				"data":   base64.StdEncoding.EncodeToString(annotBytes),
			})
		case "snapshot":
			return json.Marshal(map[string]any{"tree": "root", "refCount": 1})
		default:
			return json.Marshal(map[string]any{"action": action})
		}
	})

	doPost := func(action string, headers map[string]string) protocol.CommandResponse {
		body, _ := json.Marshal(protocol.CommandRequest{
			Action: action,
			Args:   json.RawMessage(`{}`),
		})
		req, err := http.NewRequest(http.MethodPost, ts.URL+"/command", bytes.NewReader(body))
		if err != nil {
			t.Fatalf("new request: %v", err)
		}
		req.Header.Set("Content-Type", "application/json")
		req.Header.Set("X-OWB-Token", cfg.Token)
		for k, v := range headers {
			req.Header.Set(k, v)
		}
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatalf("post /command: %v", err)
		}
		defer resp.Body.Close()
		var out protocol.CommandResponse
		if err := json.NewDecoder(resp.Body).Decode(&out); err != nil {
			t.Fatalf("decode response: %v", err)
		}
		return out
	}

	// 1. With X-OWB-Return-File: 1 or true, server MUST skip disk write and return base64 data.
	for _, hdrVal := range []string{"1", "true"} {
		for _, tc := range []struct {
			action string
			want   []byte
		}{
			{"screenshot", pngBytes},
			{"save_as_pdf", pdfBytes},
			{"annotations", annotBytes},
		} {
			res := doPost(tc.action, map[string]string{"X-OWB-Return-File": hdrVal})
			if !res.OK {
				t.Fatalf("%s (header=%s) failed: %s", tc.action, hdrVal, res.Error)
			}
			var payload map[string]any
			if err := json.Unmarshal(res.Data, &payload); err != nil {
				t.Fatalf("unmarshal data: %v", err)
			}
			if _, hasPath := payload["path"]; hasPath {
				t.Fatalf("%s (header=%s) must not write path on server: %s", tc.action, hdrVal, res.Data)
			}
			b64, _ := payload["data"].(string)
			decoded, err := base64.StdEncoding.DecodeString(b64)
			if err != nil || string(decoded) != string(tc.want) {
				t.Fatalf("%s (header=%s) decoded = %q (err=%v), want %q", tc.action, hdrVal, decoded, err, tc.want)
			}
		}
	}

	entries, err := os.ReadDir(config.FilesDir())
	if err != nil {
		t.Fatalf("readdir %s: %v", config.FilesDir(), err)
	}
	if len(entries) != 0 {
		t.Fatalf("server files dir must be empty when X-OWB-Return-File is set, got %d files", len(entries))
	}

	// 2. Without X-OWB-Return-File (or with "0"), server MUST persist to disk and omit data.
	for _, tc := range []struct {
		action  string
		headers map[string]string
		want    []byte
	}{
		{"screenshot", nil, pngBytes},
		{"save_as_pdf", map[string]string{"X-OWB-Return-File": "0"}, pdfBytes},
		{"annotations", nil, annotBytes},
	} {
		res := doPost(tc.action, tc.headers)
		if !res.OK {
			t.Fatalf("%s local failed: %s", tc.action, res.Error)
		}
		var payload map[string]any
		if err := json.Unmarshal(res.Data, &payload); err != nil {
			t.Fatalf("unmarshal data: %v", err)
		}
		if _, hasData := payload["data"]; hasData {
			t.Fatalf("%s local must drop base64 data: %s", tc.action, res.Data)
		}
		p, _ := payload["path"].(string)
		if !strings.HasPrefix(p, config.FilesDir()+string(filepath.Separator)) {
			t.Fatalf("%s path %q not inside server files dir %q", tc.action, p, config.FilesDir())
		}
		b, err := os.ReadFile(p)
		if err != nil {
			t.Fatalf("read server file %q: %v", p, err)
		}
		if string(b) != string(tc.want) {
			t.Fatalf("server file bytes = %q, want %q", b, tc.want)
		}
	}

	// 3. Non-binary action passes through unchanged.
	snap := doPost("snapshot", nil)
	if !snap.OK || !strings.Contains(string(snap.Data), `"tree":"root"`) {
		t.Fatalf("unexpected snapshot result: ok=%v data=%s", snap.OK, snap.Data)
	}
}

func TestHandleStatus_AuthAndResponse(t *testing.T) {
	home := t.TempDir()
	t.Setenv("HOME", home)
	t.Setenv("USERPROFILE", home)
	_ = config.EnsureDirs()

	cfg := &config.Config{Host: "0.0.0.0", Port: 9234, Token: "secret-tok"}
	h := hub.New("test")
	srv := New(cfg, h)
	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()

	// Missing token -> 401
	resp, err := http.Get(ts.URL + "/status")
	if err != nil {
		t.Fatalf("get /status: %v", err)
	}
	resp.Body.Close()
	if resp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("status without token = %d, want 401", resp.StatusCode)
	}

	// Valid token -> 200
	req, _ := http.NewRequest(http.MethodGet, ts.URL+"/status", nil)
	req.Header.Set("X-OWB-Token", cfg.Token)
	resp, err = http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("get /status authed: %v", err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("authed status = %d, want 200", resp.StatusCode)
	}
	var st protocol.Status
	if err := json.NewDecoder(resp.Body).Decode(&st); err != nil {
		t.Fatalf("decode status: %v", err)
	}
	if !st.Running || !st.Remote {
		t.Fatalf("unexpected status: %+v", st)
	}
}
