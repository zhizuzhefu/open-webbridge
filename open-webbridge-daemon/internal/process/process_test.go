package process

import (
	"bufio"
	"bytes"
	"context"
	"encoding/base64"
	"encoding/binary"
	"encoding/json"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/zhizuzhefu/open-webbridge/open-webbridge-daemon/internal/config"
	"github.com/zhizuzhefu/open-webbridge/open-webbridge-daemon/internal/hub"
	"github.com/zhizuzhefu/open-webbridge/open-webbridge-daemon/internal/protocol"
	"github.com/zhizuzhefu/open-webbridge/open-webbridge-daemon/internal/server"
)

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
		mask := [4]byte{0x11, 0x22, 0x33, 0x44}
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

func captureStdout(t *testing.T, fn func()) string {
	t.Helper()
	old := os.Stdout
	r, w, err := os.Pipe()
	if err != nil {
		t.Fatalf("pipe: %v", err)
	}
	os.Stdout = w
	defer func() { os.Stdout = old }()

	ch := make(chan string, 1)
	go func() {
		var buf bytes.Buffer
		_, _ = io.Copy(&buf, r)
		ch <- buf.String()
	}()

	fn()
	_ = w.Close()
	return <-ch
}

func TestResolveTarget_PriorityMatrix(t *testing.T) {
	cfg := &config.Config{Host: "127.0.0.1", Port: 9234, Token: "local-tok"}

	cases := []struct {
		name       string
		envDaemon  string
		envToken   string
		daemonFlag string
		tokenFlag  string
		want       Target
	}{
		{
			name: "local default ignores OWB_TOKEN",
			envToken: "ignored-remote-tok",
			want: Target{
				BaseURL:  "http://127.0.0.1:9234",
				Token:    "local-tok",
				IsRemote: false,
			},
		},
		{
			name:      "local mode with explicit token flag",
			envToken:  "ignored-remote-tok",
			tokenFlag: "flag-tok",
			want: Target{
				BaseURL:  "http://127.0.0.1:9234",
				Token:    "flag-tok",
				IsRemote: false,
			},
		},
		{
			name:      "OWB_DAEMON enables OWB_TOKEN",
			envDaemon: "http://example.com:9234/",
			envToken:  "env-tok",
			want: Target{
				BaseURL:  "http://example.com:9234",
				Token:    "env-tok",
				IsRemote: true,
			},
		},
		{
			name:      "OWB_DAEMON falls back to cfg.Token if OWB_TOKEN unset",
			envDaemon: "http://example.com:9234",
			want: Target{
				BaseURL:  "http://example.com:9234",
				Token:    "local-tok",
				IsRemote: true,
			},
		},
		{
			name:       "flags override env",
			envDaemon:  "http://env.example.com:9234",
			envToken:   "env-tok",
			daemonFlag: "http://flag.example.com:9999/",
			tokenFlag:  "flag-tok",
			want: Target{
				BaseURL:  "http://flag.example.com:9999",
				Token:    "flag-tok",
				IsRemote: true,
			},
		},
		{
			name:       "explicit --daemon loopback still sets IsRemote",
			daemonFlag: "http://127.0.0.1:9234",
			want: Target{
				BaseURL:  "http://127.0.0.1:9234",
				Token:    "local-tok",
				IsRemote: true,
			},
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			t.Setenv("OWB_DAEMON", tc.envDaemon)
			t.Setenv("OWB_TOKEN", tc.envToken)

			got := ResolveTarget(cfg, tc.daemonFlag, tc.tokenFlag)
			if got != tc.want {
				t.Fatalf("ResolveTarget() = %+v, want %+v", got, tc.want)
			}
		})
	}
}

func TestInvoke_RemoteFileReturnEndToEnd(t *testing.T) {
	clientHome := t.TempDir()
	t.Setenv("HOME", clientHome)
	t.Setenv("USERPROFILE", clientHome)

	srvCfg := &config.Config{Host: "0.0.0.0", Port: 9234, Token: "remote-secret"}
	h := hub.New("test")
	srv := server.New(srvCfg, h)
	inner := srv.Handler()

	pngBytes := []byte("\x89PNG\r\n\x1a\ne2e-remote-png")
	pdfBytes := []byte("%PDF-1.4\ne2e-remote-pdf")
	annotBytes := []byte("\x89PNG\r\n\x1a\ne2e-remote-annot")

	var sawReturnHeader []string
	var serverRawResponses []string
	var serverFilesCountBeforeClient []int

	spyHandler := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/command" {
			sawReturnHeader = append(sawReturnHeader, r.Header.Get("X-OWB-Return-File"))
			rec := httptest.NewRecorder()
			inner.ServeHTTP(rec, r)

			// Verify server did NOT persist any file to disk before responding.
			entries, _ := os.ReadDir(config.FilesDir())
			serverFilesCountBeforeClient = append(serverFilesCountBeforeClient, len(entries))
			serverRawResponses = append(serverRawResponses, rec.Body.String())

			for k, vals := range rec.Header() {
				for _, v := range vals {
					w.Header().Add(k, v)
				}
			}
			w.WriteHeader(rec.Code)
			_, _ = w.Write(rec.Body.Bytes())
			return
		}
		inner.ServeHTTP(w, r)
	})

	ts := httptest.NewServer(spyHandler)
	defer ts.Close()

	connectMockExtension(t, ts, srvCfg.Token, func(action string, args json.RawMessage) (json.RawMessage, error) {
		switch action {
		case "screenshot":
			return json.Marshal(map[string]any{
				"format":    "png",
				"file_name": "remote-shot",
				"data":      base64.StdEncoding.EncodeToString(pngBytes),
			})
		case "save_as_pdf":
			return json.Marshal(map[string]any{
				"file_name": "remote-doc",
				"data":      base64.StdEncoding.EncodeToString(pdfBytes),
			})
		case "annotations":
			return json.Marshal(map[string]any{
				"op":        "screenshot",
				"format":    "png",
				"file_name": "remote-annot",
				"data":      base64.StdEncoding.EncodeToString(annotBytes),
			})
		default:
			return json.Marshal(map[string]any{"ok": true})
		}
	})

	localCfg := &config.Config{Host: "127.0.0.1", Port: 9234, Token: "different-local-token"}
	target := ResolveTarget(localCfg, ts.URL, srvCfg.Token)
	if !target.IsRemote {
		t.Fatal("expected IsRemote=true")
	}

	cases := []struct {
		action  string
		args    string
		want    []byte
		wantExt string
	}{
		{"screenshot", `{}`, pngBytes, ".png"},
		{"save_as_pdf", `{}`, pdfBytes, ".pdf"},
		{"annotations", `{"op":"screenshot"}`, annotBytes, ".png"},
	}

	for i, tc := range cases {
		// Clean client files dir before each call to assert server wrote 0 and client wrote 1.
		_ = os.RemoveAll(config.FilesDir())

		resp, err := Invoke(context.Background(), target, tc.action, "s1", json.RawMessage(tc.args))
		if err != nil {
			t.Fatalf("%s Invoke: %v", tc.action, err)
		}
		if !resp.OK {
			t.Fatalf("%s failed: %s", tc.action, resp.Error)
		}

		if sawReturnHeader[i] != "1" {
			t.Fatalf("%s X-OWB-Return-File header = %q, want \"1\"", tc.action, sawReturnHeader[i])
		}
		if serverFilesCountBeforeClient[i] != 0 {
			t.Fatalf("%s server wrote %d file(s) despite X-OWB-Return-File: 1", tc.action, serverFilesCountBeforeClient[i])
		}
		if !strings.Contains(serverRawResponses[i], `"data":`) {
			t.Fatalf("%s server raw response missing base64 data: %s", tc.action, serverRawResponses[i])
		}

		var got map[string]any
		if err := json.Unmarshal(resp.Data, &got); err != nil {
			t.Fatalf("%s unmarshal data: %v", tc.action, err)
		}
		if _, hasData := got["data"]; hasData {
			t.Fatalf("%s client output must omit base64 data: %s", tc.action, resp.Data)
		}
		p, _ := got["path"].(string)
		if !strings.HasPrefix(p, config.FilesDir()+string(filepath.Separator)) || !strings.HasSuffix(p, tc.wantExt) {
			t.Fatalf("%s path = %q, want inside %q with suffix %q", tc.action, p, config.FilesDir(), tc.wantExt)
		}
		sizeFloat, ok := got["sizeBytes"].(float64)
		if !ok || int(sizeFloat) != len(tc.want) {
			t.Fatalf("%s sizeBytes = %v, want %d", tc.action, got["sizeBytes"], len(tc.want))
		}
		written, err := os.ReadFile(p)
		if err != nil {
			t.Fatalf("%s read local file %q: %v", tc.action, p, err)
		}
		if string(written) != string(tc.want) {
			t.Fatalf("%s local file content = %q, want %q", tc.action, written, tc.want)
		}
	}
}

func TestInvoke_OldRemoteServerPassthrough(t *testing.T) {
	clientHome := t.TempDir()
	t.Setenv("HOME", clientHome)
	t.Setenv("USERPROFILE", clientHome)

	ts := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = io.WriteString(w, `{"ok":true,"data":{"path":"/remote/old/shot.png","sizeBytes":77}}`)
	}))
	defer ts.Close()

	target := Target{BaseURL: ts.URL, IsRemote: true}
	resp, err := Invoke(context.Background(), target, "screenshot", "", nil)
	if err != nil {
		t.Fatalf("Invoke: %v", err)
	}
	if !resp.OK {
		t.Fatalf("expected OK, got error: %s", resp.Error)
	}
	var got map[string]any
	if err := json.Unmarshal(resp.Data, &got); err != nil {
		t.Fatalf("unmarshal: %v", err)
	}
	if got["path"] != "/remote/old/shot.png" || int(got["sizeBytes"].(float64)) != 77 {
		t.Fatalf("unexpected passthrough data: %s", resp.Data)
	}
	if _, err := os.Stat(config.FilesDir()); !os.IsNotExist(err) {
		t.Fatalf("client files dir should not be created when old server omits data")
	}
}

func TestCall_OutputsJSONAndErrSilent(t *testing.T) {
	ts := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = io.WriteString(w, `{"ok":false,"error":"boom"}`)
	}))
	defer ts.Close()

	var callErr error
	out := captureStdout(t, func() {
		callErr = Call(Target{BaseURL: ts.URL}, "snapshot", "", nil)
	})
	if !IsSilent(callErr) {
		t.Fatalf("Call error = %v, want errSilent", callErr)
	}
	if strings.TrimSpace(out) != `{"ok":false,"error":"boom"}` {
		t.Fatalf("stdout = %q, want error JSON", out)
	}
}

func TestPrintStatusTarget_LocalAndRemoteMatrix(t *testing.T) {
	home := t.TempDir()
	t.Setenv("HOME", home)
	t.Setenv("USERPROFILE", home)
	if err := config.EnsureDirs(); err != nil {
		t.Fatalf("EnsureDirs: %v", err)
	}

	// Fake remote server supporting 200 and 401.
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

	// Closed listener address for unreachable tests.
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatalf("listen: %v", err)
	}
	deadAddr := "http://" + ln.Addr().String()
	_ = ln.Close()

	// 1. Remote 200
	var gotErr error
	out := captureStdout(t, func() {
		gotErr = PrintStatusTarget(Target{BaseURL: ts.URL, Token: "good-tok", IsRemote: true})
	})
	if gotErr != nil {
		t.Fatalf("remote 200 err = %v", gotErr)
	}
	if strings.TrimSpace(out) != `{"running":true,"remote":true,"extension_connected":true}` {
		t.Fatalf("remote 200 out = %q", out)
	}

	// 2. Remote 401 -> non-nil error
	out = captureStdout(t, func() {
		gotErr = PrintStatusTarget(Target{BaseURL: ts.URL, Token: "bad-tok", IsRemote: true})
	})
	if gotErr == nil {
		t.Fatalf("remote 401 expected error, got nil (out=%q)", out)
	}

	// 3. Write a live pidfile pointing to current process to ensure remote mode ignores pidfile.
	if err := os.WriteFile(config.PidPath(), []byte(strconv.Itoa(os.Getpid())), 0o644); err != nil {
		t.Fatalf("write pidfile: %v", err)
	}

	// Remote unreachable -> outputs {"running":false,"remote":true,"error":"..."} and exits 0 (err == nil)
	out = captureStdout(t, func() {
		gotErr = PrintStatusTarget(Target{BaseURL: deadAddr, Token: "good-tok", IsRemote: true})
	})
	if gotErr != nil {
		t.Fatalf("remote unreachable err = %v, want nil (exit 0)", gotErr)
	}
	var unavail map[string]any
	if err := json.Unmarshal([]byte(out), &unavail); err != nil {
		t.Fatalf("unmarshal remote unreachable out %q: %v", out, err)
	}
	if unavail["running"] != false || unavail["remote"] != true || unavail["error"] == "" {
		t.Fatalf("unexpected remote unreachable payload: %s", out)
	}

	// 4. Local unreachable WITH live pidfile -> falls back to pidfile note
	out = captureStdout(t, func() {
		gotErr = PrintStatusTarget(Target{BaseURL: deadAddr, IsRemote: false})
	})
	if gotErr != nil {
		t.Fatalf("local pidfile fallback err = %v", gotErr)
	}
	if strings.TrimSpace(out) != `{"running":true,"extension_connected":false,"note":"daemon up but /status unreachable"}` {
		t.Fatalf("local pidfile fallback out = %q", out)
	}

	// 5. Local unreachable WITHOUT pidfile -> {"running":false}
	_ = os.Remove(config.PidPath())
	out = captureStdout(t, func() {
		gotErr = PrintStatusTarget(Target{BaseURL: deadAddr, IsRemote: false})
	})
	if gotErr != nil {
		t.Fatalf("local down err = %v", gotErr)
	}
	if strings.TrimSpace(out) != `{"running":false}` {
		t.Fatalf("local down out = %q", out)
	}
}
