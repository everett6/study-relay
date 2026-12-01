package main

import (
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func TestHomeModelWithCloudStandIn(t *testing.T) {
	var home, cloud map[string]any
	var homeAuth, cloudAuth string
	model := func(got *map[string]any, auth *string) *httptest.Server {
		return httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if r.URL.Path == "/models" {
				_, _ = io.WriteString(w, `{"data":[]}`)
				return
			}
			*auth = r.Header.Get("Authorization")
			*got = nil
			_ = json.NewDecoder(r.Body).Decode(got)
			_, _ = io.WriteString(w, `{"choices":[{"message":{"content":"{}"}}]}`)
		}))
	}
	homeSrv, cloudSrv := model(&home, &homeAuth), model(&cloud, &cloudAuth)
	defer cloudSrv.Close()
	t.Setenv("OPENROUTER_API_KEY", "sk-or-test")
	t.Setenv("LOCAL_LLM_CLOUD_MODEL", "vendor/stand-in:free")
	t.Setenv("LOCAL_LLM_CLOUD_URL", cloudSrv.URL)
	t.Setenv("LOCAL_LLM_FALLBACKS", "")
	s, _, _ := newTestServer(t, Config{})
	s.cfg.LocalLLMURL, s.cfg.LocalLLMModel, s.cfg.LocalLLMAPIKey = homeSrv.URL, "lfm3-1.7b", "home-key"

	body := `{"messages":[{"role":"system","content":"pick"},{"role":"user","content":"hi"}],"response_format":{"type":"json_object"},"json_schema":"{\"type\":\"object\"}"}`
	chat := func() {
		rec := httptest.NewRecorder()
		s.localLLMChatHTTP(rec, httptest.NewRequest("POST", "/api/llm/chat", strings.NewReader(body)))
		if rec.Code != 200 {
			t.Fatalf("chat: %d %s", rec.Code, rec.Body)
		}
	}
	status := func() map[string]any {
		rec := httptest.NewRecorder()
		s.localLLMStatusHTTP(rec, httptest.NewRequest("GET", "/api/llm/status", nil))
		var out map[string]any
		_ = json.Unmarshal(rec.Body.Bytes(), &out)
		return out
	}

	chat()
	format, _ := home["response_format"].(map[string]any)
	if homeAuth != "Bearer home-key" || home["model"] != "lfm3-1.7b" || format["schema"] == nil || cloud != nil {
		t.Fatalf("home server should get the grammar: auth=%q body=%v", homeAuth, home)
	}
	if st := status(); st["model"] != "lfm3-1.7b" || st["fallback"] != false || st["cloud"] != false {
		t.Fatalf("status with home up: %v", st)
	}

	homeSrv.Close() // the desktop is switched off
	chat()
	format, _ = cloud["response_format"].(map[string]any)
	system := cloud["messages"].([]any)[0].(map[string]any)["content"].(string)
	if cloudAuth != "Bearer sk-or-test" || cloud["model"] != "vendor/stand-in:free" || format["schema"] != nil ||
		!strings.Contains(system, `{"type":"object"}`) {
		t.Fatalf("stand-in: auth=%q body=%v", cloudAuth, cloud)
	}
	if st := status(); st["model"] != "vendor/stand-in:free" || st["fallback"] != true || st["ok"] != true {
		t.Fatalf("status with home down: %v", st)
	}
}
