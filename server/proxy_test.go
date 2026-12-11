package main

import (
	"net/http"
	"net/http/httptest"
	"testing"
)

func TestCanvasProxyTraversalBlocked(t *testing.T) {
	canvasSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		w.Header().Set("Link", `<`+"https://"+r.Host+`/api/v1/courses?page=2>; rel="next"`)
		_, _ = w.Write([]byte(`[]`))
	}))
	defer canvasSrv.Close()

	s, _, _ := newTestServer(t, Config{CanvasBase: canvasSrv.URL})
	s.client = canvasSrv.Client()
	h := s.Routes()

	badBodies := []string{
		`{"path":"/api/v1/%2e%2e/users"}`,
		`{"path":"/api/v1/%2E%2e/users"}`,
		`{"path":"/api/v1/%252e%252e/users"}`,
		`{"path":"/api/v1/../../admin"}`,
		`{"url":"` + canvasSrv.URL + `/api/v1/../login"}`,
		`{"url":"` + canvasSrv.URL + `/api/v1/%2e%2e/login"}`,
		`{"url":"https://evil.example/api/v1/courses"}`,
	}
	for _, body := range badBodies {
		rec := httpReq(t, h, "POST", "/api/canvas/proxy", body)
		if rec.Code != http.StatusBadRequest {
			t.Fatalf("body %s returned %d, want 400: %s", body, rec.Code, rec.Body.String())
		}
	}

	okBodies := []string{
		`{"path":"/api/v1/courses?enrollment_state=active"}`,
		`{"url":"` + canvasSrv.URL + `/api/v1/courses?page=2"}`,
	}
	for _, body := range okBodies {
		rec := httpReq(t, h, "POST", "/api/canvas/proxy", body)
		if rec.Code != http.StatusOK {
			t.Fatalf("body %s returned %d, want 200: %s", body, rec.Code, rec.Body.String())
		}
		if rec.Header().Get("X-Canvas-Next") == "" {
			t.Fatalf("expected X-Canvas-Next header for %s", body)
		}
	}
}
