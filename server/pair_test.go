package main

import (
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"
)

func TestRelayTokenDefaults(t *testing.T) {
	dir := t.TempDir()
	db := filepath.Join(dir, "x.db")
	t.Setenv("RELAY_TOKEN", "")
	t.Setenv("RELAY_OPEN", "")

	if tok, _, _ := relayToken("127.0.0.1:8000", db); tok != "" {
		t.Fatal("loopback-only relay should not need a token")
	}
	tok, file, err := relayToken(":8000", db)
	if err != nil || len(tok) < 32 || file == "" {
		t.Fatalf("network relay must get a token: %q %q %v", tok, file, err)
	}
	if st, _ := os.Stat(file); st.Mode().Perm() != 0o600 {
		t.Fatalf("token file mode %v", st.Mode().Perm())
	}
	again, _, _ := relayToken("0.0.0.0:8000", db)
	if again != tok {
		t.Fatal("token must be stable across restarts")
	}
	t.Setenv("RELAY_TOKEN", "mine")
	if got, f, _ := relayToken(":8000", db); got != "mine" || f != "" {
		t.Fatal("RELAY_TOKEN must win")
	}
	t.Setenv("RELAY_TOKEN", "")
	t.Setenv("RELAY_OPEN", "1")
	if got, _, _ := relayToken(":8000", db); got != "" {
		t.Fatal("RELAY_OPEN=1 opts out")
	}
}

func TestOpenRouterKeyFallback(t *testing.T) {
	t.Setenv("LOCAL_LLM_API_KEY", "legacy-generic-key")
	t.Setenv("OPENAI_API_KEY", "sk-openai")
	t.Setenv("OPENROUTER_API_KEY", "sk-or")
	t.Setenv("LOCAL_LLM_URL", "https://openrouter.ai/api/v1")
	if _, _, _, k := localLLMConfig(Config{}); k != "sk-or" {
		t.Fatalf("openrouter url should use OPENROUTER_API_KEY, got %q", k)
	}
	t.Setenv("LOCAL_LLM_URL", "https://api.openai.com/v1")
	if _, _, _, k := localLLMConfig(Config{}); k != "sk-openai" {
		t.Fatalf("openai url should use OPENAI_API_KEY, got %q", k)
	}
	t.Setenv("AZURE_OPENAI_API_KEY", "az-test")
	t.Setenv("LOCAL_LLM_URL", "https://resource.azure.com/openai/v1")
	if _, _, _, k := localLLMConfig(Config{}); k != "az-test" {
		t.Fatalf("azure url should use AZURE_OPENAI_API_KEY, got %q", k)
	}
}

func TestIsCloudLLM(t *testing.T) {
	for u, want := range map[string]bool{
		"https://openrouter.ai/api/v1": true, "http://127.0.0.1:11434/v1": false, "http://localhost:11434/v1": false,
		"http://192.168.1.20:11434/v1": false, "http://desktop.local:11434/v1": false, "https://api.openai.com/v1": true,
	} {
		if got := isCloudLLM(u); got != want {
			t.Errorf("isCloudLLM(%q) = %v", u, got)
		}
	}
}

func TestOpenRouterFallbacks(t *testing.T) {
	or := "https://openrouter.ai/api/v1"
	got := openRouterFallbacks(or, "baidu/ernie:free", " nvidia/ultra:free, baidu/ernie:free ,x/y:free,z/w:free")
	if want := []string{"baidu/ernie:free", "nvidia/ultra:free", "x/y:free"}; !slices.Equal(got, want) {
		t.Fatalf("got %v want %v", got, want)
	}
	if openRouterFallbacks(or, "openrouter/free", "a/b") != nil || openRouterFallbacks("http://127.0.0.1:11434/v1", "m", "a/b") != nil ||
		openRouterFallbacks(or, "m", "") != nil {
		t.Fatal("fallbacks only for a pinned OpenRouter model with a list")
	}
}

func TestSelectAutoRouteModels(t *testing.T) {
	chosen, pool := selectAutoRouteModels("openai/gpt-6-luna", "google/gemini-2.5-flash, nvidia/nemotron:free", "auto", "quick")
	if chosen != "google/gemini-2.5-flash" || len(pool) != 3 || pool[1] != "openai/gpt-6-luna" {
		t.Fatalf("quick auto-route = (%q, %v)", chosen, pool)
	}
	chosen, pool = selectAutoRouteModels("openai/gpt-6-luna", "google/gemini-2.5-flash, nvidia/nemotron:free", "auto", "plan")
	if chosen != "openai/gpt-6-luna" || len(pool) != 3 {
		t.Fatalf("plan auto-route = (%q, %v)", chosen, pool)
	}
	chosen, pool = selectAutoRouteModels("openai/gpt-6-luna", "google/gemini-2.5-flash", "pinned", "quick")
	if chosen != "openai/gpt-6-luna" || len(pool) != 1 {
		t.Fatalf("pinned = (%q, %v)", chosen, pool)
	}
	chosen, pool = selectAutoRouteModels("google/gemini-2.5-flash", "openai/gpt-6-luna, nvidia/nemotron:free", "auto", "plan")
	if chosen != "openai/gpt-6-luna" || len(pool) != 3 {
		t.Fatalf("plan with fast primary = (%q, %v)", chosen, pool)
	}

	now := time.Now()
	recordModelOutcome("model-a", 429, 50, now)
	recordModelOutcome("model-b", 200, 120, now)
	ranked := rankPoolByPerf([]string{"model-a", "model-b"}, now.Add(10*time.Second))
	if ranked[0] != "model-b" {
		t.Fatalf("expected healthy model-b first, got %v", ranked)
	}
}

func TestTrimMessagesToCtxNoOrphanAssistant(t *testing.T) {
	msgs := []map[string]any{
		{"role": "system", "content": strings.Repeat("s", 100)},
		{"role": "user", "content": strings.Repeat("u", 200)},
		{"role": "assistant", "content": strings.Repeat("a", 80)},
		{"role": "user", "content": strings.Repeat("u", 80)},
	}
	// ctxCap=100 -> maxChars=300; system(100)+user(80)+assistant(80)=260 fits, user(200) doesn't,
	// so the orphan assistant(80) must also be dropped.
	trimmed := trimMessagesToCtx(msgs, 100)
	if len(trimmed) != 2 || trimmed[0]["role"] != "system" || trimmed[1]["role"] != "user" {
		t.Fatalf("unexpected trimmed roles: %+v", trimmed)
	}
}

func TestLocalLLMStatusAndAutoRoutePool(t *testing.T) {
	var seenModels []string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/models" {
			_, _ = io.WriteString(w, `{"data":[{"id":"openai/gpt-6-luna"},{"id":"google/gemini-2.5-flash"}]}`)
			return
		}
		var body map[string]any
		_ = json.NewDecoder(r.Body).Decode(&body)
		m, _ := body["model"].(string)
		seenModels = append(seenModels, m)
		if m == "google/gemini-2.5-flash" {
			w.WriteHeader(http.StatusBadGateway)
			_, _ = io.WriteString(w, `{"error":{"message":"upstream down"}}`)
			return
		}
		_, _ = io.WriteString(w, `{"model":"`+m+`","choices":[{"message":{"content":"{\"calls\":[],\"reply\":\"ok\"}"}}]}`)
	}))
	defer srv.Close()

	t.Setenv("LOCAL_LLM_FALLBACKS", "google/gemini-2.5-flash, nvidia/nemotron:free")
	t.Setenv("LOCAL_LLM_AUTO_ROUTE", "auto")
	s, _, _ := newTestServer(t, Config{})
	s.cfg.LocalLLMURL = srv.URL
	s.cfg.LocalLLMModel = "openai/gpt-6-luna"
	s.cfg.LocalLLMAPIKey = "test-key"

	rec := httptest.NewRecorder()
	s.localLLMStatusHTTP(rec, httptest.NewRequest("GET", "/api/llm/status", nil))
	if rec.Code != 200 {
		t.Fatalf("status %d: %s", rec.Code, rec.Body.String())
	}
	var st map[string]any
	_ = json.Unmarshal(rec.Body.Bytes(), &st)
	if st["auto_route"] != "auto" || st["quick_model"] != "google/gemini-2.5-flash" || st["plan_model"] != "openai/gpt-6-luna" {
		t.Fatalf("unexpected status auto-route fields: %v", st)
	}
	pool, _ := st["pool"].([]any)
	if len(pool) != 3 {
		t.Fatalf("expected 3 models in pool, got %v", st["pool"])
	}

	// Quick request with model="native" should try fast model first, then fall back on 502 to primary.
	seenModels = nil
	rec = httptest.NewRecorder()
	s.localLLMChatHTTP(rec, httptest.NewRequest("POST", "/api/llm/chat",
		strings.NewReader(`{"model":"native","purpose":"quick","messages":[{"role":"user","content":"hi"}]}`)))
	if rec.Code != 200 {
		t.Fatalf("chat %d: %s", rec.Code, rec.Body.String())
	}
	if len(seenModels) < 2 || seenModels[0] != "google/gemini-2.5-flash" || seenModels[len(seenModels)-1] != "openai/gpt-6-luna" {
		t.Fatalf("expected quick auto-route + fallback, got %v", seenModels)
	}
}

func TestOpenRouterDailyLimit(t *testing.T) {
	body := []byte(`{"error":{"message":"Rate limit exceeded: free-models-per-day-high-balance. ","metadata":{"headers":{"X-RateLimit-Reset":"1795737600000"},"limit_source":"openrouter_free_tier_daily"}}}`)
	daily, reset := openRouterDailyLimit(429, http.Header{}, body)
	if !daily || reset.UnixMilli() != 1795737600000 {
		t.Fatalf("daily=%v reset=%v", daily, reset)
	}
	if d, _ := openRouterDailyLimit(429, http.Header{}, []byte(`{"error":{"message":"rate limited upstream"}}`)); d {
		t.Fatal("a short-term limit is not the daily cap")
	}
	loc := time.FixedZone("PT", -8*3600)
	msg := dailyLimitMessage(reset, time.Date(2026, 11, 25, 23, 0, 0, 0, loc))
	if !strings.Contains(msg, "resets tomorrow at 4:00 PM") {
		t.Fatal(msg)
	}
}
