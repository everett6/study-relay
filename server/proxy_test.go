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

// Deeply (repeatedly) percent-encoded traversal payloads must not slip past
// the unescape loop: it decodes until stable (capped at 8 rounds).
func TestHasTraversalSegmentDeeplyEncoded(t *testing.T) {
	for _, raw := range []string{
		"/api/v1/%2e%2e/users",
		"/api/v1/%252e%252e/users",
		"/api/v1/%25252e%25252e/users",
		"/api/v1/%2525252e%2525252e/users",
		"/api/v1/%25%32%65%25%32%65/users",
		"/api/v1/..%2fusers",
		"/api/v1/%2e%2e%2f%2e%2e%2fadmin",
		"/api/v1/%2e%2e%5cusers",
	} {
		if !hasTraversalSegment(raw) {
			t.Errorf("hasTraversalSegment(%q) = false, want true", raw)
		}
	}
	for _, raw := range []string{
		"/api/v1/courses?enrollment_state=active",
		"/api/v1/courses/123/files%20list",
	} {
		if hasTraversalSegment(raw) {
			t.Errorf("hasTraversalSegment(%q) = true, want false", raw)
		}
	}
}
