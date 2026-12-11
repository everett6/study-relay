package main

import (
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

// Cloud gate: a per-request paid model that is neither :free, a small paid
// model, the configured default, nor a configured fallback must be rejected
// before anything is sent upstream. Local endpoints stay unrestricted, and
// max_tokens/temperature are clamped.
func TestLocalLLMChatCloudFreeGateAndClamps(t *testing.T) {
	var bodies []map[string]any
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/models" {
			_, _ = io.WriteString(w, `{"data":[]}`)
			return
		}
		var b map[string]any
		_ = json.NewDecoder(r.Body).Decode(&b)
		bodies = append(bodies, b)
		_, _ = io.WriteString(w, `{"choices":[{"message":{"content":"{}"}}]}`)
	}))
	defer srv.Close()
	t.Setenv("LOCAL_LLM_FALLBACKS", "")
	t.Setenv("LOCAL_LLM_CLOUD_MODEL", "")
	t.Setenv("LOCAL_LLM_AUTO_ROUTE", "pinned")
	s, _, _ := newTestServer(t, Config{})
	// httptest URL is 127.0.0.1 (not cloud) — use a public-looking host via a
	// fake transport is overkill; instead point at the test server and rely on
	// the fallback (cloud stand-in) path for the gate, plus direct unit checks.
	s.cfg.LocalLLMURL, s.cfg.LocalLLMModel, s.cfg.LocalLLMAPIKey = srv.URL, "vendor/free:free", "k"

	// Unit-level gate checks.
	if !isFreeModelID("vendor/x:free") || !isFreeModelID("openrouter/free") || isFreeModelID("openai/gpt-5") || isFreeModelID("") {
		t.Fatal("isFreeModelID misclassified")
	}
	if !isAllowedCloudModel("vendor/x:free", "vendor/free:free", "") ||
		!isAllowedCloudModel("anthropic/claude-haiku-5.5", "vendor/free:free", "") ||
		!isAllowedCloudModel("vendor/free:free", "vendor/free:free", "") ||
		!isAllowedCloudModel("google/gemini-2.5-flash", "vendor/free:free", "google/gemini-2.5-flash") ||
		isAllowedCloudModel("openai/gpt-5", "vendor/free:free", "") {
		t.Fatal("isAllowedCloudModel misclassified")
	}

	// Local endpoint: arbitrary model name allowed, but tokens/temp clamp.
	rec := httptest.NewRecorder()
	s.localLLMChatHTTP(rec, httptest.NewRequest("POST", "/api/llm/chat",
		strings.NewReader(`{"messages":[{"role":"user","content":"hi"}],"model":"some/local-model","max_tokens":999999,"temperature":99}`)))
	if rec.Code != 200 {
		t.Fatalf("local chat: %d %s", rec.Code, rec.Body.String())
	}
	if len(bodies) != 1 {
		t.Fatalf("upstream calls = %d, want 1", len(bodies))
	}
	if got, _ := bodies[0]["max_tokens"].(float64); got != 8192 {
		t.Fatalf("max_tokens not clamped to 8192: %v", bodies[0]["max_tokens"])
	}
	if got, _ := bodies[0]["temperature"].(float64); got != 2 {
		t.Fatalf("temperature not clamped to 2: %v", bodies[0]["temperature"])
	}

	// Cloud stand-in path: home server down + LOCAL_LLM_CLOUD_MODEL=:free.
	// A per-request paid model must be rejected with 400 and never forwarded.
	t.Setenv("OPENROUTER_API_KEY", "sk-or-test")
	t.Setenv("LOCAL_LLM_CLOUD_MODEL", "vendor/stand-in:free")
	t.Setenv("LOCAL_LLM_CLOUD_URL", srv.URL)
	s.cfg.LocalLLMURL, s.cfg.LocalLLMModel, s.cfg.LocalLLMAPIKey = "http://127.0.0.1:1/v1", "lfm2.5", ""
	before := len(bodies)
	rec = httptest.NewRecorder()
	s.localLLMChatHTTP(rec, httptest.NewRequest("POST", "/api/llm/chat",
		strings.NewReader(`{"messages":[{"role":"user","content":"hi"}],"model":"openai/gpt-5"}`)))
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("paid cloud model: got %d %s, want 400", rec.Code, rec.Body.String())
	}
	if len(bodies) != before {
		t.Fatal("rejected model was forwarded upstream")
	}
	// A :free per-request model is allowed through the stand-in.
	rec = httptest.NewRecorder()
	s.localLLMChatHTTP(rec, httptest.NewRequest("POST", "/api/llm/chat",
		strings.NewReader(`{"messages":[{"role":"user","content":"hi"}],"model":"vendor/other:free","max_tokens":999999,"temperature":-3}`)))
	if rec.Code != 200 {
		t.Fatalf("free cloud model: %d %s", rec.Code, rec.Body.String())
	}
	last := bodies[len(bodies)-1]
	if got, _ := last["max_tokens"].(float64); got != 8192 {
		t.Fatalf("cloud max_tokens not clamped: %v", last["max_tokens"])
	}
	if got, _ := last["temperature"].(float64); got != 0 {
		t.Fatalf("cloud temperature not clamped to 0: %v", last["temperature"])
	}
}

func TestVerifyOAuthTokenEmptyTokenFailsClosed(t *testing.T) {
	s, _, _ := newTestServer(t, Config{}) // no Token configured
	if s.verifyOAuthToken("", "oat") || s.verifyOAuthToken("oat.9999999999.x", "oat") {
		t.Fatal("empty server token must fail closed")
	}
	s2, _, _ := newTestServer(t, Config{Token: "secret"})
	if s2.verifyOAuthToken("", "oat") {
		t.Fatal("empty presented token must fail")
	}
	tok := s2.signOAuthToken("oat", time.Hour)
	if !s2.verifyOAuthToken(tok, "oat") || s2.verifyOAuthToken(tok, "ort") {
		t.Fatal("signed token should verify only for its kind")
	}
}

func TestExternalBaseURLForwardedHeadersGated(t *testing.T) {
	t.Setenv("RELAY_TRUSTED_PROXY", "")
	req := httptest.NewRequest("GET", "http://relay.local/mcp", nil)
	req.Header.Set("X-Forwarded-Host", "evil.example")
	req.Header.Set("X-Forwarded-Proto", "https")
	if got := externalBaseURL(req); got != "http://relay.local" {
		t.Fatalf("untrusted forwarded headers leaked: %s", got)
	}
	t.Setenv("RELAY_TRUSTED_PROXY", "1")
	if got := externalBaseURL(req); got != "https://evil.example" {
		t.Fatalf("trusted forwarded headers ignored: %s", got)
	}
}

func TestValidateExternalURL(t *testing.T) {
	t.Setenv("RELAY_ALLOW_LOOPBACK_URLS", "")
	bad := []string{
		"ftp://example.com/x",
		"https://user:pass@example.com/",
		"https://169.254.169.254/latest/meta-data/",
		"http://metadata.google.internal/",
		"http://127.0.0.1:8080/",
		"http://10.0.0.5/",
		"https://",
		"example.com/no-scheme",
	}
	for _, u := range bad {
		if err := validateExternalURL(u); err == nil {
			t.Errorf("validateExternalURL(%q) = nil, want error", u)
		}
	}
	for _, u := range []string{"", "https://esuhsd.instructure.com", "https://discord.com/api/webhooks/1/x"} {
		if err := validateExternalURL(u); err != nil {
			t.Errorf("validateExternalURL(%q) = %v, want nil", u, err)
		}
	}
	t.Setenv("RELAY_ALLOW_LOOPBACK_URLS", "1")
	if err := validateExternalURL("http://127.0.0.1:8080/"); err != nil {
		t.Errorf("loopback dev opt-in rejected: %v", err)
	}
	// Runtime guard still blocks metadata/credentials but tolerates loopback.
	if err := checkPostableURL("https://169.254.169.254/"); err == nil {
		t.Error("checkPostableURL allowed metadata host")
	}
	if err := checkPostableURL("http://127.0.0.1:9/hook"); err != nil {
		t.Errorf("checkPostableURL rejected loopback test double: %v", err)
	}
}

func TestStoreResetWipesSecretsAndAuditAndBackupHardening(t *testing.T) {
	dir := t.TempDir()
	store, err := OpenStore(filepath.Join(dir, "db"))
	if err != nil {
		t.Fatal(err)
	}
	defer store.Close()
	if _, err := store.db.Exec("INSERT INTO secrets(name, hash) VALUES('parent', 'h')"); err != nil {
		t.Fatal(err)
	}
	store.LogAudit("http", "test_action", "detail")
	if err := store.Reset(); err != nil {
		t.Fatal(err)
	}
	var n int
	if err := store.db.QueryRow("SELECT COUNT(*) FROM secrets").Scan(&n); err != nil || n != 0 {
		t.Fatalf("secrets after reset: n=%d err=%v", n, err)
	}
	if err := store.db.QueryRow("SELECT COUNT(*) FROM audit_log").Scan(&n); err != nil || n != 0 {
		t.Fatalf("audit_log after reset: n=%d err=%v", n, err)
	}
	bdir := filepath.Join(dir, "backups")
	if err := store.BackupOnce(bdir, time.Now()); err != nil {
		t.Fatal(err)
	}
	entries, err := os.ReadDir(bdir)
	if err != nil || len(entries) != 1 {
		t.Fatalf("backup entries=%v err=%v", entries, err)
	}
	info, err := entries[0].Info()
	if err != nil {
		t.Fatal(err)
	}
	if info.Mode().Perm() != 0o600 {
		t.Fatalf("backup mode = %o, want 600", info.Mode().Perm())
	}
}
