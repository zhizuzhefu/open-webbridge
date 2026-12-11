package files

import (
	"encoding/base64"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/zhizuzhefu/open-webbridge/open-webbridge-daemon/internal/config"
)

func TestMaybePersist_CreatesDirAndPersistsPNG(t *testing.T) {
	home := t.TempDir()
	t.Setenv("HOME", home)
	t.Setenv("USERPROFILE", home)

	// Intentionally do NOT call config.EnsureDirs(): MaybePersist must create
	// ~/.open-webbridge/files/ itself when running on a fresh remote caller.
	rawBytes := []byte("\x89PNG\r\n\x1a\nfake-png-payload")
	input, err := json.Marshal(map[string]any{
		"format":    "png",
		"pageTitle": "Example Page",
		"data":      base64.StdEncoding.EncodeToString(rawBytes),
	})
	if err != nil {
		t.Fatalf("marshal input: %v", err)
	}

	out := MaybePersist("screenshot", input)

	var got map[string]any
	if err := json.Unmarshal(out, &got); err != nil {
		t.Fatalf("unmarshal output: %v", err)
	}
	if _, hasData := got["data"]; hasData {
		t.Fatalf("output must not contain data field: %s", out)
	}
	path, _ := got["path"].(string)
	if path == "" {
		t.Fatalf("expected non-empty path in %s", out)
	}
	if !strings.HasPrefix(path, config.FilesDir()+string(filepath.Separator)) {
		t.Fatalf("path %q not inside %q", path, config.FilesDir())
	}
	if !strings.HasSuffix(path, ".png") {
		t.Fatalf("expected .png suffix, got %q", path)
	}
	sizeFloat, ok := got["sizeBytes"].(float64)
	if !ok || int(sizeFloat) != len(rawBytes) {
		t.Fatalf("sizeBytes = %v, want %d", got["sizeBytes"], len(rawBytes))
	}

	written, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("read persisted file %q: %v", path, err)
	}
	if string(written) != string(rawBytes) {
		t.Fatalf("file content = %q, want %q", written, rawBytes)
	}
}

func TestMaybePersist_FormatsAndAnnotations(t *testing.T) {
	home := t.TempDir()
	t.Setenv("HOME", home)
	t.Setenv("USERPROFILE", home)

	cases := []struct {
		name    string
		action  string
		payload map[string]any
		raw     []byte
		wantExt string
	}{
		{
			name:   "screenshot jpeg",
			action: "screenshot",
			payload: map[string]any{
				"format":    "jpeg",
				"file_name": "my shot",
			},
			raw:     []byte("fake-jpeg"),
			wantExt: ".jpg",
		},
		{
			name:   "save_as_pdf",
			action: "save_as_pdf",
			payload: map[string]any{
				"pageTitle": "Report",
			},
			raw:     []byte("%PDF-1.4\n"),
			wantExt: ".pdf",
		},
		{
			name:   "annotations screenshot op",
			action: "annotations",
			payload: map[string]any{
				"op":     "screenshot",
				"format": "png",
			},
			raw:     []byte("annot-png"),
			wantExt: ".png",
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			tc.payload["data"] = base64.StdEncoding.EncodeToString(tc.raw)
			in, _ := json.Marshal(tc.payload)
			out := MaybePersist(tc.action, in)

			var got map[string]any
			if err := json.Unmarshal(out, &got); err != nil {
				t.Fatalf("unmarshal: %v", err)
			}
			if _, ok := got["data"]; ok {
				t.Fatalf("data field must be removed: %s", out)
			}
			p, _ := got["path"].(string)
			if !strings.HasSuffix(p, tc.wantExt) {
				t.Fatalf("path = %q, want suffix %q", p, tc.wantExt)
			}
			b, err := os.ReadFile(p)
			if err != nil {
				t.Fatalf("read %q: %v", p, err)
			}
			if string(b) != string(tc.raw) {
				t.Fatalf("bytes = %q, want %q", b, tc.raw)
			}
		})
	}
}

func TestMaybePersist_PassThroughCases(t *testing.T) {
	home := t.TempDir()
	t.Setenv("HOME", home)
	t.Setenv("USERPROFILE", home)

	cases := []struct {
		name   string
		action string
		input  string
	}{
		{
			name:   "non-binary action",
			action: "snapshot",
			input:  `{"tree":"root","data":"not-a-file"}`,
		},
		{
			name:   "annotations non-screenshot op",
			action: "annotations",
			input:  `{"op":"list","items":[{"id":1}]}`,
		},
		{
			name:   "already persisted from older remote server",
			action: "screenshot",
			input:  `{"path":"/remote/files/shot.png","sizeBytes":123,"format":"png"}`,
		},
		{
			name:   "invalid base64",
			action: "screenshot",
			input:  `{"data":"!!!not-base64!!!","format":"png"}`,
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			out := MaybePersist(tc.action, json.RawMessage(tc.input))
			if string(out) != tc.input {
				t.Fatalf("got %s, want untouched %s", out, tc.input)
			}
		})
	}
}
