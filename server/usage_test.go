package main

import (
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func TestPaidModelRefusedFallsBackAndUsageIsRecorded(t *testing.T) {
	var bodies []map[string]any
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var b map[string]any
		_ = json.NewDecoder(r.Body).Decode(&b)
		bodies = append(bodies, b)
		if b["model"] == "anthropic/claude-haiku-5.5" {
			w.WriteHeader(http.StatusForbidden)
			_, _ = io.WriteString(w, `{"error":{"message":"Key limit exceeded. https://openrouter.ai/keys/secret-id","metadata":{"limit_source":"openrouter_key_limit"}}}`)
			return
		}
		_, _ = io.WriteString(w, `{"model":"vendor/free:free","choices":[{"message":{"content":"{}"}}],"usage":{"prompt_tokens":5000,"completion_tokens":200,"cost":0.0006,"prompt_tokens_details":{"cached_tokens":1000},"completion_tokens_details":{"reasoning_tokens":50}}}`)
	}))
	defer srv.Close()
	t.Setenv("LOCAL_LLM_FALLBACKS", "")
	t.Setenv("LOCAL_LLM_CLOUD_MODEL", "")
	s, _, _ := newTestServer(t, Config{})
	s.cfg.LocalLLMURL, s.cfg.LocalLLMModel, s.cfg.LocalLLMAPIKey = srv.URL, "vendor/free:free", "k"

	rec := httptest.NewRecorder()
	s.localLLMChatHTTP(rec, httptest.NewRequest("POST", "/api/llm/chat",
		strings.NewReader(`{"messages":[{"role":"user","content":"hi"}],"model":"anthropic/claude-haiku-5.5","purpose":"plan"}`)))
	var out struct {
		Model  string   `json:"model"`
		Notice string   `json:"notice"`
		Usage  UsageRow `json:"usage"`
	}
	_ = json.Unmarshal(rec.Body.Bytes(), &out)
	if rec.Code != 200 || out.Model != "vendor/free:free" || !strings.Contains(out.Notice, "needs OpenRouter credit") || strings.Contains(rec.Body.String(), "secret-id") {
		t.Fatalf("code=%d body=%s", rec.Code, rec.Body)
	}
	if out.Usage.PromptTokens != 5000 || out.Usage.CachedTokens != 1000 || out.Usage.ReasoningTokens != 50 || out.Usage.ContextWindow <= 0 {
		t.Fatalf("usage: %+v", out.Usage)
	}
	if len(bodies) != 2 || bodies[1]["model"] != "vendor/free:free" {
		t.Fatalf("requests: %v", bodies)
	}

	openRouterKeyURL = srv.URL + "/nokey"
	t.Setenv("OPENROUTER_API_KEY", "")
	rec = httptest.NewRecorder()
	s.llmUsageHTTP(rec, httptest.NewRequest("GET", "/api/llm/usage", nil))
	var sum struct {
		Today  UsageTotal   `json:"today"`
		Month  UsageTotal   `json:"month"`
		Models []UsageTotal `json:"models"`
	}
	_ = json.Unmarshal(rec.Body.Bytes(), &sum)
	if sum.Today.Requests != 1 || sum.Month.PromptTokens != 5000 || len(sum.Models) != 1 || sum.Models[0].Cost != 0.0006 {
		t.Fatalf("summary: %s", rec.Body)
	}
}

func TestHaikuStaysUnderItsPriceStep(t *testing.T) {
	if c, _ := pricingTierCtxCap("https://openrouter.ai/api/v1", "anthropic/claude-haiku-5.5", 1000000, true); c != 100000 {
		t.Fatalf("haiku cap = %d", c)
	}
}

func TestGoalsSurviveSync(t *testing.T) {
	s, _, _ := newTestServer(t, Config{})
	v, st, err := s.store.Get()
	if err != nil {
		t.Fatal(err)
	}
	st.Goals = []StudentGoal{{ID: "g1", Text: "qualify for AIME", Kind: "goal", Added: "2026-11-26"}}
	if _, err := s.store.Put(v, st); err != nil {
		t.Fatal(err)
	}
	if _, got, _ := s.store.Get(); len(got.Goals) != 1 || got.Goals[0].Text != "qualify for AIME" {
		t.Fatalf("goals lost: %+v", got.Goals)
	}
}
