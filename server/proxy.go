package main

import (
	"io"
	"net/http"
	"net/url"
	"path"
	"regexp"
	"strings"
)

// proxyRequest is what the browser posts to /api/canvas/proxy. Exactly one of the fields is set.
type proxyRequest struct {
	Path   string `json:"path"`    // "/api/v1/courses?enrollment_state=active"
	URL    string `json:"url"`     // absolute pagination "next" link on the Canvas host
	ICSURL string `json:"ics_url"` // private calendar feed on the Canvas host
}

const maxProxyBody = 8 << 20

var linkNext = regexp.MustCompile(`<([^>]+)>;\s*rel="next"`)

// hasTraversalSegment reports whether raw contains a "." / ".." segment or a
// percent-encoded variant of one, at any encoding depth. It unescapes in a
// loop until the output stops changing (capped at 8 rounds) so deeply nested
// encodings like %25252e%25252e cannot hide a traversal payload behind
// multiple decode passes.
func hasTraversalSegment(raw string) bool {
	cur := raw
	for i := 0; i < 8; i++ {
		low := strings.ToLower(cur)
		if strings.Contains(low, "..") || strings.Contains(low, "%2e") {
			return true
		}
		unesc, err := url.PathUnescape(cur)
		if err != nil {
			return true
		}
		if strings.Contains(unesc, "..") {
			return true
		}
		if unesc == cur {
			break
		}
		cur = unesc
	}
	return false
}

// canvasProxy forwards a browser request to Canvas so the browser avoids CORS.
// The Authorization header is passed through per request and never stored or logged.
func (s *Server) canvasProxy(w http.ResponseWriter, r *http.Request) {
	var req proxyRequest
	if !decodeJSON(w, r, 64<<10, &req, "bad JSON body") {
		return
	}
	base, err := url.Parse(s.canvasBase())
	if err != nil {
		httpError(w, http.StatusInternalServerError, "bad CANVAS_BASE_URL")
		return
	}
	var target *url.URL
	withAuth := true
	switch {
	case req.Path != "":
		if hasTraversalSegment(req.Path) {
			httpError(w, http.StatusBadRequest, "path must start with /api/v1/")
			return
		}
		target, err = base.Parse(req.Path)
		if err != nil || hasTraversalSegment(target.EscapedPath()) || !strings.HasPrefix(path.Clean(target.Path), "/api/v1/") {
			httpError(w, http.StatusBadRequest, "path must start with /api/v1/")
			return
		}
	case req.URL != "":
		target, err = url.Parse(req.URL)
		if err == nil && (hasTraversalSegment(req.URL) || hasTraversalSegment(target.EscapedPath()) || !strings.HasPrefix(path.Clean(target.Path), "/api/v1/")) {
			err = errBadTarget
		}
	case req.ICSURL != "":
		target, err = url.Parse(req.ICSURL)
		withAuth = false // feed URLs carry their own secret
		if err == nil && (hasTraversalSegment(req.ICSURL) || hasTraversalSegment(target.EscapedPath()) || !strings.HasSuffix(target.Path, ".ics")) {
			err = errBadTarget
		}
	default:
		httpError(w, http.StatusBadRequest, "one of path, url, ics_url is required")
		return
	}
	if err != nil || target.Scheme != base.Scheme || target.Host != base.Host {
		httpError(w, http.StatusBadRequest, "target must be on "+base.Host)
		return
	}

	out, err := http.NewRequestWithContext(r.Context(), http.MethodGet, target.String(), nil)
	if err != nil {
		httpError(w, http.StatusBadRequest, "bad target")
		return
	}
	out.Header.Set("Accept", "application/json+canvas-string-ids, application/json, text/calendar")
	if auth := r.Header.Get("Authorization"); withAuth && auth != "" {
		out.Header.Set("Authorization", auth)
	} else if withAuth && s.integ().CanvasToken != "" { // relay-held token from .env
		out.Header.Set("Authorization", "Bearer "+s.integ().CanvasToken)
	}
	resp, err := s.client.Do(out)
	if err != nil {
		httpError(w, http.StatusBadGateway, "canvas unreachable")
		return
	}
	defer resp.Body.Close()
	if ct := resp.Header.Get("Content-Type"); ct != "" {
		w.Header().Set("Content-Type", ct)
	}
	if m := linkNext.FindStringSubmatch(resp.Header.Get("Link")); m != nil {
		w.Header().Set("X-Canvas-Next", m[1])
	}
	body, err := io.ReadAll(io.LimitReader(resp.Body, maxProxyBody+1))
	if err != nil {
		httpError(w, http.StatusBadGateway, "canvas response unreadable")
		return
	}
	if len(body) > maxProxyBody {
		httpError(w, http.StatusBadGateway, "canvas response too large")
		return
	}
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(resp.StatusCode)
	_, _ = w.Write(body)
}

type proxyErr string

func (e proxyErr) Error() string { return string(e) }

const errBadTarget = proxyErr("bad target")
