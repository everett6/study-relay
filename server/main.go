// study-relay: tiny Go server for the client-heavy study scheduler.
//
// It serves the compiled web app from the binary, proxies Canvas requests (no stored
// credentials), stores the shared JSON state in SQLite, and exposes an MCP tool server so
// Claude Code / Claude Desktop can read and edit the schedule over Tailscale.
package main

import (
	"bytes"
	"compress/gzip"
	"context"
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"embed"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"log"
	"net"
	"net/http"
	"net/url"
	"os"
	"os/signal"
	"path"
	"path/filepath"
	"runtime/debug"
	"slices"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"time"
	_ "time/tzdata" // the Pi image may lack zoneinfo
)

// version is set at build time by `make release VERSION=x.y.z`.
var version = "1.1.0"

//go:embed all:dist
var distFS embed.FS

type Config struct {
	CanvasBase     string
	Token          string // optional shared secret for /api/sync and /mcp
	AllowedOrigins []string
	LocalLLMURL    string
	LocalLLMModel  string
	LocalLLMCtx    int
	LocalLLMAPIKey string
	RelayUser      string
	RelayPass      string
	// LoopbackOnly refuses requests for any other host name (DNS rebinding) while no token is set.
	LoopbackOnly bool
	// ClassNotesFolder is the Drive folder id voice class notes are uploaded to.
	ClassNotesFolder string
	// GroqKey turns on Groq Whisper transcription for class notes.
	GroqKey string
}

type Server struct {
	store       *Store
	cfg         Config
	loc         *time.Location
	clock       func() time.Time
	client      *http.Client
	sse         *mcpSessions
	static      fs.FS
	gzipped     sync.Map // path -> []byte: each embedded file is compressed once, at the best level
	oauth       *oauthStore
	login       loginLimiter
	parentLogin loginLimiter
	linkedLogin loginLimiter // separate from parentLogin so linked polls never reset the parent brute-force counter
	// Swapped while requests run when the user saves settings.
	integPtr  atomic.Pointer[Integrations]
	canvasURL atomic.Value // string; overrides cfg.CanvasBase
	sending   sync.Map     // draft ids being emailed right now
	// worksheetsDir is where the worksheet vault lives (empty in unit tests → temp dir).
	worksheetsDir string
	// driveSyncMu serialises 2-way Drive sync passes.
	driveSyncMu sync.Mutex
	// drivePushMu serialises Drive uploads; driveSyncedAt holds the last sync time per folder key ("" = whole pass).
	drivePushMu   sync.Mutex
	driveSyncedAt sync.Map
	// insecureTestMode lets unit tests (newTestServer) use httptest's default
	// non-loopback Host with a tokenless config; production never sets it.
	insecureTestMode bool
	// browserIdem is a bounded ring of recent pushBrowserUsage idempotency keys.
	browserIdemMu sync.Mutex
	browserIdem   map[string]bool
}

func (s *Server) integ() *Integrations { return s.integPtr.Load() }

func (s *Server) canvasBase() string {
	if v, ok := s.canvasURL.Load().(string); ok {
		return v
	}
	return s.cfg.CanvasBase
}

func NewServer(store *Store, cfg Config, loc *time.Location, clock func() time.Time) *Server {
	if clock == nil {
		clock = time.Now
	}
	sub, err := fs.Sub(distFS, "dist")
	if err != nil {
		panic(err)
	}
	s := &Server{
		store: store, cfg: cfg, loc: loc, clock: clock, static: sub,
		client: &http.Client{Timeout: 25 * time.Second, Transport: &http.Transport{
			MaxIdleConns: 8, MaxIdleConnsPerHost: 4, ForceAttemptHTTP2: true,
			IdleConnTimeout: 30 * time.Second, ResponseHeaderTimeout: 20 * time.Second,
		}, CheckRedirect: func(req *http.Request, via []*http.Request) error {
			if len(via) >= 5 {
				return fmt.Errorf("too many redirects")
			}
			// Redirects must stay on the original host: this client carries
			// Canvas/Discord/LLM credentials, so a cross-host redirect could
			// leak them (and is how an SSRF-via-redirect would bounce).
			if len(via) > 0 && req.URL.Host != via[0].URL.Host {
				return fmt.Errorf("redirect to different host")
			}
			return nil
		}},
		sse:   &mcpSessions{m: map[string]*sseSession{}},
		oauth: &oauthStore{codes: map[string]oauthCode{}},
	}
	s.integPtr.Store(&Integrations{lastErr: map[string]string{}, PollEvery: 10 * time.Minute})
	return s
}

func (s *Server) now() time.Time { return s.clock().In(s.loc) }

func (s *Server) newID() string {
	b := make([]byte, 6)
	_, _ = rand.Read(b)
	return hex.EncodeToString(b)
}

func httpError(w http.ResponseWriter, code int, msg string) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(code)
	_ = json.NewEncoder(w).Encode(map[string]string{"error": msg})
}

func writeJSON(w http.ResponseWriter, code int, v any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(code)
	_ = json.NewEncoder(w).Encode(v)
}

// decodeJSON reads one bounded JSON value from r.Body. On error it writes a
// 400 with msg (default "invalid json") and reports false.
func decodeJSON(w http.ResponseWriter, r *http.Request, limit int64, v any, msg string) bool {
	if err := json.NewDecoder(io.LimitReader(r.Body, limit)).Decode(v); err != nil {
		if msg == "" {
			msg = "invalid json"
		}
		httpError(w, http.StatusBadRequest, msg)
		return false
	}
	return true
}

// parseDateInLoc / parseLocalInLoc are the repeated ParseInLocation calls.
func parseDateInLoc(s string, loc *time.Location) (time.Time, error) {
	return time.ParseInLocation(dateLayout, s, loc)
}
func parseLocalInLoc(s string, loc *time.Location) (time.Time, error) {
	return time.ParseInLocation(localLayout, s, loc)
}

// getState loads the store document or writes a 500; reports false on error.
func (s *Server) getState(w http.ResponseWriter) (int64, *State, bool) {
	v, st, err := s.store.Get()
	if err != nil {
		httpError(w, http.StatusInternalServerError, err.Error())
		return 0, nil, false
	}
	return v, st, true
}

// fail500 writes a 500 for err and reports true if err != nil (early-return guard).
func fail500(w http.ResponseWriter, err error) bool {
	if err == nil {
		return false
	}
	httpError(w, http.StatusInternalServerError, err.Error())
	return true
}

// --- sf_session cookie: cross-device sign-in when localStorage is lost ---
// The value is a domain-separated SHA-256 digest of the relay token, never
// the raw token, so a leaked cookie value cannot be replayed as the token.
const sessionCookieName = "sf_session"

func sessionCookieValue(token string) string {
	sum := sha256.Sum256([]byte("study-relay/sf_session/v1\x00" + token))
	return hex.EncodeToString(sum[:])
}

func sessionCookieSecure(r *http.Request) bool {
	return r.TLS != nil || strings.EqualFold(r.Header.Get("X-Forwarded-Proto"), "https")
}

func (s *Server) setSessionCookie(w http.ResponseWriter, r *http.Request) {
	if s.cfg.Token == "" {
		return
	}
	http.SetCookie(w, &http.Cookie{Name: sessionCookieName, Value: sessionCookieValue(s.cfg.Token),
		Path: "/", HttpOnly: true, SameSite: http.SameSiteLaxMode, Secure: sessionCookieSecure(r),
		MaxAge: 2592000})
}

func clearSessionCookie(w http.ResponseWriter, r *http.Request) {
	// Go renders MaxAge<0 as "Max-Age=0"; emit -1 literally so clients/tests see deletion.
	w.Header().Add("Set-Cookie", sessionCookieName+"=; Path=/; HttpOnly; SameSite=Lax; Max-Age=-1"+
		map[bool]string{true: "; Secure", false: ""}[sessionCookieSecure(r)])
}

func (s *Server) hasSessionCookie(r *http.Request) bool {
	if s.cfg.Token == "" {
		return false
	}
	c, err := r.Cookie(sessionCookieName)
	return err == nil && subtle.ConstantTimeCompare([]byte(c.Value), []byte(sessionCookieValue(s.cfg.Token))) == 1
}

// cookieCSRFOK guards cookie-only state-changing requests: the request must
// prove same-origin intent with either a same-host Origin header (browsers
// send Origin on every cross-window/fetch POST) or an explicit
// Sec-Fetch-Site: same-origin marker. A cookie POST carrying neither is
// rejected: it cannot be shown to originate from our own origin.
func cookieCSRFOK(r *http.Request) bool {
	if strings.EqualFold(r.Header.Get("Sec-Fetch-Site"), "cross-site") {
		return false
	}
	if o := r.Header.Get("Origin"); o != "" {
		u, err := url.Parse(o)
		return err == nil && u.Host == r.Host
	}
	return strings.EqualFold(r.Header.Get("Sec-Fetch-Site"), "same-origin")
}

// safeRelayContentURL sanitizes an untrusted URL synced from a client before
// it is stored and later rendered as a link / passed to window.open. Only
// "" (absent), same-origin relative /api/... paths, and Google Drive/Docs
// https URLs survive; everything else (javascript:, data:, arbitrary
// schemes/hosts, protocol-relative URLs) becomes "". Whitespace and control
// characters are stripped first so obfuscations like "java\tscript:" or
// leading spaces cannot smuggle a scheme past the check.
func safeRelayContentURL(raw string) string {
	cleaned := strings.Map(func(c rune) rune {
		if c <= ' ' || c == 0x7f {
			return -1
		}
		return c
	}, raw)
	if cleaned == "" {
		return ""
	}
	// Relative same-origin API paths only ("/api/..." or "/api"); reject
	// protocol-relative ("//host") and backslash variants ("/\host").
	if strings.HasPrefix(cleaned, "/") {
		if strings.HasPrefix(cleaned, "//") || strings.HasPrefix(cleaned, "/\\") {
			return ""
		}
		u, err := url.Parse(cleaned)
		if err != nil {
			return ""
		}
		// Repeatedly percent-decode the path (capped) so multi-encoded
		// payloads cannot hide, then normalize it with path.Clean so
		// traversal like /api/../admin or /api/%2e%2e fails closed instead
		// of riding the /api/ prefix past this check.
		p := u.Path
		for i := 0; i < 8; i++ {
			unesc, uerr := url.PathUnescape(p)
			if uerr != nil {
				return ""
			}
			if unesc == p {
				break
			}
			p = unesc
		}
		if strings.Contains(p, "\\") {
			return ""
		}
		p = path.Clean(p)
		if p != "/api" && !strings.HasPrefix(p, "/api/") {
			return ""
		}
		u.Path = p
		u.RawPath = ""
		return u.String()
	}
	u, err := url.Parse(cleaned)
	if err != nil || !strings.EqualFold(u.Scheme, "https") || u.User != nil {
		return ""
	}
	switch strings.ToLower(u.Hostname()) {
	case "drive.google.com", "docs.google.com":
		return cleaned
	}
	return ""
}

// sanitizeURLsInState normalizes and filters every client-supplied URL field
// in a synced State through safeRelayContentURL, so a poisoned state cannot
// carry javascript:/data:/traversal URLs into storage and later <a href> /
// window.open sinks.
func sanitizeURLsInState(st *State) {
	for i := range st.Tasks {
		st.Tasks[i].DownloadURL = safeRelayContentURL(st.Tasks[i].DownloadURL)
		st.Tasks[i].DriveURL = safeRelayContentURL(st.Tasks[i].DriveURL)
	}
	for i := range st.Worksheets {
		st.Worksheets[i].DownloadURL = safeRelayContentURL(st.Worksheets[i].DownloadURL)
		st.Worksheets[i].DriveURL = safeRelayContentURL(st.Worksheets[i].DriveURL)
	}
	for i := range st.DriveFolders {
		st.DriveFolders[i].DriveURL = safeRelayContentURL(st.DriveFolders[i].DriveURL)
	}
	for i := range st.ClassNotes {
		st.ClassNotes[i].URL = safeRelayContentURL(st.ClassNotes[i].URL)
	}
	for i := range st.Inbox {
		st.Inbox[i].URL = safeRelayContentURL(st.Inbox[i].URL)
	}
}

// Routes wires every endpoint.
func (s *Server) Routes() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("GET /api/sync", s.auth(s.getSync))
	mux.HandleFunc("POST /api/sync", s.auth(s.postSync))
	mux.HandleFunc("POST /api/canvas/proxy", s.auth(s.canvasProxy))
	mux.HandleFunc("OPTIONS /mcp", s.mcpCORS(func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(http.StatusNoContent) }))
	mux.HandleFunc("OPTIONS /mcp/sse", s.mcpCORS(func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(http.StatusNoContent) }))
	mux.HandleFunc("POST /mcp", s.mcpCORS(s.auth(s.originCheck(s.mcpPost))))
	mux.HandleFunc("DELETE /mcp", s.mcpCORS(s.auth(s.originCheck(s.mcpDelete))))
	mux.HandleFunc("GET /mcp/sse", s.mcpCORS(s.auth(s.originCheck(s.mcpSSE))))
	mux.HandleFunc("GET /mcp", s.mcpCORS(func(w http.ResponseWriter, r *http.Request) {
		if strings.Contains(r.Header.Get("Accept"), "text/event-stream") {
			s.auth(s.originCheck(s.mcpSSE))(w, r)
			return
		}
		w.Header().Set("Allow", "GET, POST, DELETE, OPTIONS")
		httpError(w, http.StatusMethodNotAllowed, "use POST /mcp (or GET /mcp with Accept: text/event-stream, or GET /mcp/sse)")
	}))
	mux.HandleFunc("GET /api/canvas/explore", s.auth(s.exploreHTTP))
	mux.HandleFunc("GET /api/lookup", s.auth(s.lookupHTTP))
	mux.HandleFunc("GET /api/integrations", s.auth(s.integrationsHTTP))
	mux.HandleFunc("GET /api/integrations/config", s.auth(s.getIntegrationsConfigHTTP))
	mux.HandleFunc("POST /api/integrations/config", s.auth(s.saveIntegrationsConfigHTTP))
	mux.HandleFunc("POST /api/integrations/poll", s.auth(s.pollHTTP))
	mux.HandleFunc("POST /api/integrations/test", s.auth(s.testHTTP))
	mux.HandleFunc("POST /api/email/send", s.auth(s.sendDraftHTTP))
	mux.HandleFunc("POST /api/discord/post", s.auth(s.discordPostHTTP))
	mux.HandleFunc("GET /api/llm/status", s.auth(s.localLLMStatusHTTP))
	mux.HandleFunc("GET /api/llm/models", s.auth(s.openRouterModelsHTTP))
	mux.HandleFunc("GET /api/llm/usage", s.auth(s.llmUsageHTTP))
	mux.HandleFunc("POST /api/llm/chat", s.auth(s.localLLMChatHTTP))
	mux.HandleFunc("GET /api/worksheets", s.auth(s.listWorksheetsHTTP))
	mux.HandleFunc("POST /api/worksheets", s.auth(s.createWorksheetHTTP))
	mux.HandleFunc("PUT /api/worksheets/{id}", s.auth(s.updateWorksheetHTTP))
	mux.HandleFunc("POST /api/worksheets/upload", s.auth(s.uploadWorksheetHTTP))
	mux.HandleFunc("GET /api/worksheets/{id}/download", s.auth(s.downloadWorksheetHTTP))
	mux.HandleFunc("POST /api/worksheets/{id}/assign", s.auth(s.assignWorksheetHTTP))
	mux.HandleFunc("POST /api/worksheets/sync", s.auth(s.syncWorksheetsHTTP))
	mux.HandleFunc("POST /api/worksheets/seed", s.auth(s.seedWorksheetsHTTP))
	mux.HandleFunc("POST /api/worksheets/folders", s.auth(s.addFolderHTTP))
	mux.HandleFunc("DELETE /api/worksheets/{id}", s.auth(s.deleteWorksheetHTTP))
	mux.HandleFunc("GET /api/presets", s.auth(s.presetsHTTP))
	mux.HandleFunc("POST /api/presets/apply", s.auth(s.applyPresetHTTP))
	mux.HandleFunc("GET /api/audit", s.auth(s.auditHTTP))
	mux.HandleFunc("GET /api/export/json", s.auth(s.exportJSONHTTP))
	mux.HandleFunc("GET /api/export/csv", s.auth(s.exportCSVHTTP))
	mux.HandleFunc("POST /api/account/reset", s.auth(s.accountResetHTTP))
	mux.HandleFunc("GET /api/counselor/digest", s.auth(s.counselorDigestHTTP))
	mux.HandleFunc("GET /api/report/transcript", s.auth(s.transcriptHTTP))
	mux.HandleFunc("GET /api/study-graph", s.auth(s.studyGraphHTTP))
	mux.HandleFunc("GET /api/knowledge", s.auth(s.knowledgeHTTP))
	mux.HandleFunc("OPTIONS /api/extension/status", s.extCORS(func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(http.StatusNoContent) }))
	mux.HandleFunc("GET /api/extension/status", s.extCORS(s.auth(s.extensionStatusHTTP)))
	mux.HandleFunc("OPTIONS /api/usage/browser", s.extCORS(func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(http.StatusNoContent) }))
	mux.HandleFunc("GET /api/usage/browser", s.extCORS(s.auth(s.getBrowserUsageHTTP)))
	mux.HandleFunc("POST /api/usage/browser", s.extCORS(s.auth(s.postBrowserUsageHTTP)))
	mux.HandleFunc("GET /.well-known/oauth-protected-resource", s.mcpCORS(s.oauthProtectedResourceHTTP))
	mux.HandleFunc("GET /.well-known/oauth-protected-resource/mcp", s.mcpCORS(s.oauthProtectedResourceHTTP))
	mux.HandleFunc("GET /.well-known/oauth-authorization-server", s.mcpCORS(s.oauthServerMetadataHTTP))
	mux.HandleFunc("GET /.well-known/oauth-authorization-server/mcp", s.mcpCORS(s.oauthServerMetadataHTTP))
	mux.HandleFunc("GET /.well-known/openid-configuration", s.mcpCORS(s.oauthServerMetadataHTTP))
	mux.HandleFunc("OPTIONS /.well-known/", s.mcpCORS(func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(http.StatusNoContent) }))
	mux.HandleFunc("POST /oauth/register", s.mcpCORS(s.oauthRegisterHTTP))
	mux.HandleFunc("OPTIONS /oauth/", s.mcpCORS(func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(http.StatusNoContent) }))
	mux.HandleFunc("GET /oauth/authorize", s.oauthAuthorizeHTTP)
	mux.HandleFunc("POST /oauth/authorize", s.oauthAuthorizeHTTP)
	mux.HandleFunc("POST /oauth/token", s.mcpCORS(s.oauthTokenHTTP))
	mux.HandleFunc("POST /api/login", s.loginHTTP)
	mux.HandleFunc("POST /api/session", s.sessionHTTP)
	mux.HandleFunc("POST /api/logout", s.logoutHTTP)
	mux.HandleFunc("GET /parent", s.parentPageHTTP)
	mux.HandleFunc("POST /api/parent/task", s.parentTaskHTTP)
	mux.HandleFunc("GET /api/parent/link", s.auth(s.parentLinkStatusHTTP))
	mux.HandleFunc("POST /api/parent/link", s.auth(s.parentLinkHTTP))
	mux.HandleFunc("POST /api/parent/link/off", s.auth(s.parentLinkOffHTTP))
	mux.HandleFunc("POST /api/class-notes", s.auth(s.classNotesHTTP))
	mux.HandleFunc("POST /api/class-notes/profile", s.auth(s.classNotesProfileHTTP))
	mux.HandleFunc("GET /api/class-notes/status", s.auth(s.classNotesStatusHTTP))
	mux.HandleFunc("POST /api/class-notes/transcribe", s.auth(s.classNotesTranscribeHTTP))
	mux.HandleFunc("POST /api/class-notes/folder", s.auth(s.classNotesFolderHTTP))
	mux.HandleFunc("GET /api/class-notes/history", s.auth(s.classNotesHistoryHTTP))
	mux.HandleFunc("POST /api/class-notes/audio", s.auth(s.classNotesAudioHTTP))
	mux.HandleFunc("GET /linked", s.linkedPageHTTP)
	mux.HandleFunc("GET /api/linked/accounts", s.auth(s.linkedAccountsHTTP))
	mux.HandleFunc("POST /api/linked/accounts", s.auth(s.linkedAccountCreateHTTP))
	mux.HandleFunc("POST /api/linked/accounts/{id}/revoke", s.auth(s.linkedAccountRevokeHTTP))
	mux.HandleFunc("DELETE /api/linked/accounts/{id}", s.auth(s.linkedAccountRevokeHTTP))
	mux.HandleFunc("GET /api/linked/view", s.linkedViewHTTP)
	mux.HandleFunc("POST /api/linked/task", s.linkedTaskHTTP)
	mux.HandleFunc("POST /api/linked/event", s.linkedEventHTTP)
	mux.HandleFunc("OPTIONS /api/extension/task", s.extCORS(func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(http.StatusNoContent) }))
	mux.HandleFunc("POST /api/extension/task", s.extCORS(s.auth(s.extensionTaskHTTP)))
	mux.HandleFunc("OPTIONS /api/extension/timer", s.extCORS(func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(http.StatusNoContent) }))
	mux.HandleFunc("POST /api/extension/timer", s.extCORS(s.auth(s.extensionTimerHTTP)))
	mux.HandleFunc("POST /api/parent/event", s.parentEventHTTP)
	mux.HandleFunc("GET /api/parent/view", s.parentViewHTTP)
	mux.HandleFunc("GET /healthz", s.health)
	mux.HandleFunc("GET /", s.serveStatic)
	return withSecurityHeaders(mux)
}

// auth enforces RELAY_TOKEN when set. The Canvas proxy uses X-Relay-Token because its
// Authorization header belongs to Canvas.
func (s *Server) auth(next http.HandlerFunc) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		if s.cfg.Token != "" {
			got := r.Header.Get("X-Relay-Token")
			if got == "" && !strings.HasPrefix(r.URL.Path, "/api/canvas") {
				got = strings.TrimPrefix(r.Header.Get("Authorization"), "Bearer ")
			}
			// An OAuth sign-in is for the tools only, not the whole relay.
			headerOK := subtle.ConstantTimeCompare([]byte(got), []byte(s.cfg.Token)) == 1 ||
				(strings.HasPrefix(r.URL.Path, "/mcp") && s.verifyOAuthToken(got, "oat"))
			cookieOK := !strings.HasPrefix(r.URL.Path, "/mcp") && s.hasSessionCookie(r)
			if !headerOK && !cookieOK {
				if strings.HasPrefix(r.URL.Path, "/mcp") {
					w.Header().Set("WWW-Authenticate", fmt.Sprintf(`Bearer resource_metadata="%s/.well-known/oauth-protected-resource"`, externalBaseURL(r)))
				}
				httpError(w, http.StatusUnauthorized, "missing or bad relay token")
				return
			}
			if !headerOK && cookieOK && isStateChanging(r.Method) && !cookieCSRFOK(r) {
				httpError(w, http.StatusForbidden, "cross-site request rejected")
				return
			}
			// Sliding renewal: a cookie-only GET /api/sync (the client's
			// daily boot/poll read) re-emits sf_session so active sessions
			// refresh their 30-day MaxAge instead of expiring mid-use.
			// Header-authenticated requests don't need it, and SSE/asset
			// paths are excluded by the exact path match.
			if !headerOK && cookieOK && r.Method == http.MethodGet && r.URL.Path == "/api/sync" {
				s.setSessionCookie(w, r)
			}
		} else if !s.localRequest(r) {
			httpError(w, http.StatusForbidden, "origin not allowed")
			return
		}
		next(w, r)
	}
}

func isStateChanging(m string) bool {
	switch m {
	case http.MethodPost, http.MethodPut, http.MethodPatch, http.MethodDelete:
		return true
	}
	return false
}

func loopbackHost(host string) bool {
	if h, _, err := net.SplitHostPort(host); err == nil {
		host = h
	}
	return loopbackOnly(net.JoinHostPort(strings.Trim(host, "[]"), "0"))
}

// localRequest guards a relay without a token: other web pages must not drive it.
func (s *Server) localRequest(r *http.Request) bool {
	if s.cfg.LoopbackOnly && !loopbackHost(r.Host) {
		return false
	}
	// Tokenless mode (Token=="") is only ever reachable on a loopback Host:
	// an empty Origin or Origin host==r.Host is attacker-controlled under
	// DNS rebinding when the Host itself is not loopback (#7).
	if s.cfg.Token == "" && !s.insecureTestMode && !loopbackHost(r.Host) {
		return false
	}
	o := r.Header.Get("Origin")
	if o == "" || strings.HasPrefix(r.URL.Path, "/mcp") { // /mcp has originCheck
		return true
	}
	if isExtensionSchemeOrigin(o) {
		if strings.HasPrefix(r.URL.Path, "/api/extension/") || strings.HasPrefix(r.URL.Path, "/api/usage/browser") {
			return loopbackHost(r.Host)
		}
		return false
	}
	u, err := url.Parse(o)
	return (err == nil && (u.Scheme == "http" || u.Scheme == "https") && (u.Host == r.Host || loopbackHost(u.Host))) || slices.Contains(s.cfg.AllowedOrigins, o)
}

var trustedMCPOrigins = map[string]bool{
	"https://chatgpt.com":         true,
	"https://chat.openai.com":     true,
	"https://claude.ai":           true,
	"https://gemini.google.com":   true,
	"https://aistudio.google.com": true,
}

func (s *Server) isAllowedMCPOrigin(origin string) bool {
	if origin == "" {
		return true
	}
	if trustedMCPOrigins[origin] {
		return true
	}
	for _, a := range s.cfg.AllowedOrigins {
		if origin == a {
			return true
		}
	}
	return false
}

func (s *Server) mcpCORS(next http.HandlerFunc) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		o := r.Header.Get("Origin")
		if o != "" && (s.isAllowedMCPOrigin(o) || func() bool { u, err := url.Parse(o); return err == nil && u.Host == r.Host }()) {
			w.Header().Set("Access-Control-Allow-Origin", o)
		} else if o == "" {
			w.Header().Set("Access-Control-Allow-Origin", "*")
		}
		w.Header().Set("Vary", "Origin")
		w.Header().Set("Access-Control-Allow-Methods", "GET, POST, DELETE, OPTIONS")
		w.Header().Set("Access-Control-Allow-Headers", "Authorization, Content-Type, X-Relay-Token, Mcp-Session-Id, Mcp-Protocol-Version, Accept")
		w.Header().Set("Access-Control-Expose-Headers", "Mcp-Session-Id, WWW-Authenticate")
		next(w, r)
	}
}

// originCheck blocks browser pages on untrusted origins from driving MCP (DNS-rebinding guard).
func (s *Server) originCheck(next http.HandlerFunc) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		if o := r.Header.Get("Origin"); o != "" {
			u, err := url.Parse(o)
			ok := (err == nil && u.Host == r.Host) || s.isAllowedMCPOrigin(o)
			if !ok {
				httpError(w, http.StatusForbidden, "origin not allowed")
				return
			}
		}
		next(w, r)
	}
}

func (s *Server) getSync(w http.ResponseWriter, r *http.Request) {
	// Single Get: version and document always pair (no Version-then-Get TOCTOU).
	v, st, ok := s.getState(w)
	if !ok {
		return
	}
	if r.URL.Query().Get("since") == strconv.FormatInt(v, 10) {
		writeJSON(w, http.StatusOK, map[string]any{"version": v}) // nothing new: a poll needs no document
		return
	}
	st.normalizeWeek(s.now())
	writeJSON(w, http.StatusOK, map[string]any{"version": v, "state": sanitizeStateForClient(*st), "server_time": s.now().Format(localLayout)})
}

func (s *Server) postSync(w http.ResponseWriter, r *http.Request) {
	var body struct {
		BaseVersion int64  `json:"base_version"`
		State       *State `json:"state"`
		// ClearKnowledge is the explicit escape hatch for the anti-clobber
		// preservation below: when true, empty knowledge slices in the posted
		// state intentionally clear the server's copies (instead of a fresh
		// browser silently resurrecting them forever).
		ClearKnowledge bool `json:"clear_knowledge,omitempty"`
	}
	dec := json.NewDecoder(io.LimitReader(r.Body, 4*maxStateBytes))
	if err := dec.Decode(&body); err != nil || body.State == nil {
		httpError(w, http.StatusBadRequest, "body must be {base_version, state}")
		return
	}
	v, cur, ok := s.getState(w)
	if !ok {
		return
	}
	if v != body.BaseVersion {
		writeJSON(w, http.StatusConflict, map[string]any{"error": "version conflict", "version": v, "state": sanitizeStateForClient(*cur)})
		return
	}
	body.State.BrowserUsage = mergeBrowserUsage(body.State.BrowserUsage, cur.BrowserUsage)
	// Linked-account token hashes never travel to the browser: keep the server's copy
	// (and any revocation) unless the browser sent the full list back unchanged.
	body.State.LinkedAccounts = mergeLinkedAccounts(body.State.LinkedAccounts, cur.LinkedAccounts)
	// Sanitize knowledge slices on the sync path too (same caps as the
	// class-notes endpoints) so a knowledge-heavy payload cannot blow the
	// store size cap with unclamped fields.
	body.State.TeacherProfiles = sanitizeTeacherProfiles(body.State.TeacherProfiles)
	body.State.CourseContexts = sanitizeCourseContexts(body.State.CourseContexts)
	body.State.ClassNoteNodes = sanitizeClassNoteNodes(body.State.ClassNoteNodes, "")
	for i := range body.State.ClassNotes {
		body.State.ClassNotes[i].Teacher = clampRunes(body.State.ClassNotes[i].Teacher, 60)
		body.State.ClassNotes[i].ClassificationConfidence = finiteClamp(body.State.ClassNotes[i].ClassificationConfidence, 0, 1)
		body.State.ClassNotes[i].Seconds = finiteClamp(body.State.ClassNotes[i].Seconds, 0, 86400)
		if body.State.ClassNotes[i].NodesCount < 0 {
			body.State.ClassNotes[i].NodesCount = 0
		}
	}
	// Defense-in-depth: strip javascript:/data:/arbitrary-scheme/traversal
	// URLs from every synced URL field (tasks, worksheets, drive folders,
	// class notes, inbox) so a poisoned State cannot turn a later
	// <a href> / window.open(download_url) into script execution.
	sanitizeURLsInState(body.State)
	// Anti-clobber: a fresh/blank browser must not wipe server knowledge.
	// Explicit clear_knowledge=true opts out (intentional clear).
	if !body.ClearKnowledge {
		if len(body.State.ClassNotes) == 0 && len(cur.ClassNotes) > 0 {
			body.State.ClassNotes = cur.ClassNotes
		}
		if len(body.State.ClassNoteNodes) == 0 && len(cur.ClassNoteNodes) > 0 {
			body.State.ClassNoteNodes = cur.ClassNoteNodes
		}
		if len(body.State.TeacherProfiles) == 0 && len(cur.TeacherProfiles) > 0 {
			body.State.TeacherProfiles = cur.TeacherProfiles
		}
		if len(body.State.CourseContexts) == 0 && len(cur.CourseContexts) > 0 {
			body.State.CourseContexts = cur.CourseContexts
		}
	}
	body.State.Meta.UpdatedBy = "browser"
	body.State.Meta.UpdatedAt = s.now().Format(localLayout)
	nv, trimmed, err := s.store.PutWithTrimmed(body.BaseVersion, body.State)
	if errors.Is(err, ErrConflict) {
		v, cur, err := s.store.Get()
		if err != nil || cur == nil {
			if err == nil {
				err = errors.New("store returned no state")
			}
			fail500(w, err)
			return
		}
		writeJSON(w, http.StatusConflict, map[string]any{"error": "version conflict", "version": v, "state": sanitizeStateForClient(*cur)})
		return
	}
	if err != nil {
		httpError(w, http.StatusBadRequest, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"version": nv, "trimmed": trimmed})
}

const tooManyTries = "too many wrong tries, wait 30 seconds"

// loginLimiter pauses all sign-ins for 30 s after 5 wrong tries in a row.
// shortcut: one lock for everyone, because Tailscale Funnel hides client addresses. Upgrade to
// per-account limits if the relay ever has more than one user.
type loginLimiter struct {
	mu    sync.Mutex
	fails int
	until time.Time
}

func (l *loginLimiter) try(now time.Time, check func() bool) (ok, wait bool) {
	l.mu.Lock()
	defer l.mu.Unlock()
	if now.Before(l.until) {
		return false, true
	}
	if check() {
		l.fails = 0
		return true, false
	}
	if l.fails++; l.fails >= 5 {
		l.fails, l.until = 0, now.Add(30*time.Second)
	}
	return false, false
}

func (s *Server) passwordOK(user, pass string) bool {
	uOK := subtle.ConstantTimeCompare([]byte(strings.TrimSpace(user)), []byte(s.cfg.RelayUser)) == 1
	pOK := subtle.ConstantTimeCompare([]byte(pass), []byte(s.cfg.RelayPass)) == 1
	return uOK && pOK
}

func (s *Server) loginHTTP(w http.ResponseWriter, r *http.Request) {
	if s.cfg.RelayUser == "" || s.cfg.RelayPass == "" {
		httpError(w, http.StatusForbidden, "password login not configured")
		return
	}
	var body struct {
		Username string `json:"username"`
		Password string `json:"password"`
	}
	if !decodeJSON(w, r, 4096, &body, "") {
		return
	}
	ok, wait := s.login.try(s.clock(), func() bool { return s.passwordOK(body.Username, body.Password) })
	if wait {
		httpError(w, http.StatusTooManyRequests, tooManyTries)
		return
	}
	if !ok {
		httpError(w, http.StatusUnauthorized, "invalid username or password")
		return
	}
	s.setSessionCookie(w, r)
	writeJSON(w, http.StatusOK, map[string]any{"ok": true, "token": s.cfg.Token})
}

// sessionHTTP establishes/refreshes sf_session from header auth or an
// already-valid cookie (e.g. after #pair= / manual token pairing).
func (s *Server) sessionHTTP(w http.ResponseWriter, r *http.Request) {
	if s.cfg.Token == "" {
		writeJSON(w, http.StatusOK, map[string]any{"ok": true})
		return
	}
	got := r.Header.Get("X-Relay-Token")
	if got == "" {
		got = strings.TrimPrefix(r.Header.Get("Authorization"), "Bearer ")
	}
	headerOK := subtle.ConstantTimeCompare([]byte(got), []byte(s.cfg.Token)) == 1
	if !headerOK && !s.hasSessionCookie(r) {
		httpError(w, http.StatusUnauthorized, "missing or bad relay token")
		return
	}
	if !headerOK && !cookieCSRFOK(r) { // cookie-only POST: same CSRF rule as auth()
		httpError(w, http.StatusForbidden, "cross-site request rejected")
		return
	}
	s.setSessionCookie(w, r)
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
}

func (s *Server) logoutHTTP(w http.ResponseWriter, r *http.Request) {
	// CSRF: a cross-site page must not be able to log the victim out by
	// POSTing here with their sf_session cookie. Mirror auth()'s cookie-only
	// rule: when no valid Bearer/X-Relay-Token header is presented (i.e. the
	// request relies on the cookie), require a same-origin request. A valid
	// header proves intent without ambient cookie authority, so it bypasses
	// the check (same as auth()).
	got := r.Header.Get("X-Relay-Token")
	if got == "" {
		got = strings.TrimPrefix(r.Header.Get("Authorization"), "Bearer ")
	}
	headerOK := s.cfg.Token != "" && subtle.ConstantTimeCompare([]byte(got), []byte(s.cfg.Token)) == 1
	if !headerOK && s.hasSessionCookie(r) && !cookieCSRFOK(r) {
		httpError(w, http.StatusForbidden, "cross-site request rejected")
		return
	}
	clearSessionCookie(w, r)
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
}

func (s *Server) health(w http.ResponseWriter, _ *http.Request) {
	// Unauthenticated deploy liveness only: no heap/goroutine/state_version leak.
	writeJSON(w, http.StatusOK, map[string]any{"ok": true, "version": version})
}

func (s *Server) serveStatic(w http.ResponseWriter, r *http.Request) {
	p := strings.TrimPrefix(r.URL.Path, "/")
	if p == "" {
		p = "index.html"
	}
	if info, err := fs.Stat(s.static, p); err != nil || info.IsDir() {
		p = "index.html" // single-page app fallback
	}
	lp := strings.ToLower(p)
	var assetCT string
	switch {
	case strings.HasSuffix(lp, ".webmanifest"):
		assetCT = "application/manifest+json; charset=utf-8"
	case strings.HasSuffix(lp, ".svg"):
		assetCT = "image/svg+xml"
	case strings.HasSuffix(lp, ".ico"):
		assetCT = "image/x-icon"
	case strings.HasSuffix(lp, ".png"):
		assetCT = "image/png"
	case strings.HasSuffix(lp, ".zip"):
		assetCT = "application/zip"
	}
	if assetCT != "" {
		w.Header().Set("Content-Type", assetCT)
	}
	if strings.HasPrefix(p, "assets/") {
		w.Header().Set("Cache-Control", "public, max-age=31536000, immutable") // hashed by Vite
	} else if assetCT != "" {
		w.Header().Set("Cache-Control", "public, max-age=86400")
	} else {
		w.Header().Set("Cache-Control", "no-cache")
	}
	if r.Method == http.MethodGet && strings.Contains(r.Header.Get("Accept-Encoding"), "gzip") &&
		(strings.HasSuffix(p, ".js") || strings.HasSuffix(p, ".css") || strings.HasSuffix(p, ".html")) {
		if data, err := fs.ReadFile(s.static, p); err == nil {
			ct := "application/octet-stream"
			switch {
			case strings.HasSuffix(p, ".js"):
				ct = "text/javascript; charset=utf-8"
			case strings.HasSuffix(p, ".css"):
				ct = "text/css; charset=utf-8"
			case strings.HasSuffix(p, ".html"):
				ct = "text/html; charset=utf-8"
			}
			w.Header().Set("Content-Type", ct)
			w.Header().Set("Content-Encoding", "gzip")
			w.Header().Set("Vary", "Accept-Encoding")
			packed, ok := s.gzipped.Load(p)
			if !ok {
				var buf bytes.Buffer
				gz, _ := gzip.NewWriterLevel(&buf, gzip.BestCompression)
				_, _ = gz.Write(data)
				_ = gz.Close()
				packed, _ = s.gzipped.LoadOrStore(p, buf.Bytes())
			}
			_, _ = w.Write(packed.([]byte))
			return
		}
	}
	http.ServeFileFS(w, r, s.static, p)
}

func (s *Server) exploreHTTP(w http.ResponseWriter, r *http.Request) {
	q := r.URL.Query()
	out, err := s.canvasExplore(r.Context(), exploreArgs{What: q.Get("what"), Course: q.Get("course"), Search: q.Get("search")})
	if err != nil {
		httpError(w, http.StatusBadGateway, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, out)
}

func (s *Server) integrationsHTTP(w http.ResponseWriter, r *http.Request) {
	st := s.integ().Status()
	// the https address of this relay, so plain-http pages can move there (WebGPU needs https)
	pub := strings.TrimRight(os.Getenv("RELAY_PUBLIC_URL"), "/")
	if pub == "" && strings.HasSuffix(r.Host, ".ts.net") {
		pub = "https://" + r.Host
	}
	st["public_url"] = pub
	writeJSON(w, http.StatusOK, st)
}

func (s *Server) pollHTTP(w http.ResponseWriter, r *http.Request) {
	added, err := s.pollOnce(r.Context())
	resp := map[string]any{"added": added}
	if err != nil {
		resp["error"] = err.Error()
	}
	writeJSON(w, http.StatusOK, resp)
}

// sendDraftHTTP sends one draft the user approved in the UI (the only path that sends email).
func (s *Server) sendDraftHTTP(w http.ResponseWriter, r *http.Request) {
	var body struct {
		DraftID string `json:"draft_id"`
		To      string `json:"to"`
		Subject string `json:"subject"`
		Body    string `json:"body"`
	}
	if !decodeJSON(w, r, 64<<10, &body, "draft_id required") {
		return
	}
	if body.DraftID == "" {
		httpError(w, http.StatusBadRequest, "draft_id required")
		return
	}
	if _, busy := s.sending.LoadOrStore(body.DraftID, true); busy {
		httpError(w, http.StatusConflict, "already being sent")
		return
	}
	defer s.sending.Delete(body.DraftID)
	var d Draft
	_, _, err := s.store.Update(func(st *State) error { // apply the user's final edits first
		for i := range st.Drafts {
			if st.Drafts[i].ID == body.DraftID {
				if st.Drafts[i].Status == "sent" {
					return fmt.Errorf("already sent")
				}
				if body.To != "" {
					st.Drafts[i].To = body.To
				}
				if body.Subject != "" {
					st.Drafts[i].Subject = body.Subject
				}
				if body.Body != "" {
					st.Drafts[i].Body = body.Body
				}
				d = st.Drafts[i]
				return nil
			}
		}
		return fmt.Errorf("no draft %s", body.DraftID)
	})
	if err != nil {
		httpError(w, http.StatusBadRequest, err.Error())
		return
	}
	sendErr := s.sendEmail(d)
	_, _, saveErr := s.store.Update(func(st *State) error {
		for i := range st.Drafts {
			if st.Drafts[i].ID == d.ID {
				if sendErr != nil {
					st.Drafts[i].Status, st.Drafts[i].Error = "failed", sendErr.Error()
				} else {
					st.Drafts[i].Status, st.Drafts[i].SentAt, st.Drafts[i].Error = "sent", s.now().Format(localLayout), ""
				}
			}
		}
		return nil
	})
	if sendErr != nil {
		httpError(w, http.StatusBadGateway, sendErr.Error())
		return
	}
	if saveErr != nil {
		httpError(w, http.StatusInternalServerError, "the email was sent, but that could not be saved; do not send it again: "+saveErr.Error())
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"sent": true, "to": d.To})
}

func (s *Server) discordPostHTTP(w http.ResponseWriter, r *http.Request) {
	var body struct {
		Content string `json:"content"`
	}
	if !decodeJSON(w, r, 16<<10, &body, "content required") {
		return
	}
	if strings.TrimSpace(body.Content) == "" {
		httpError(w, http.StatusBadRequest, "content required")
		return
	}
	if err := s.postDiscord(r.Context(), body.Content); err != nil {
		httpError(w, http.StatusBadGateway, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"posted": true})
}

func (s *Server) studyGraphHTTP(w http.ResponseWriter, r *http.Request) {
	_, st, ok := s.getState(w)
	if !ok {
		return
	}
	q := strings.TrimSpace(r.URL.Query().Get("q"))
	budget := 0
	if raw := strings.TrimSpace(r.URL.Query().Get("budget")); raw != "" {
		if n, err := strconv.Atoi(raw); err == nil {
			budget = n
		}
	}
	g := BuildStudyGraph(st, s.now())
	rep := queryBuiltStudyGraph(g, q, budget)
	if full := strings.TrimSpace(r.URL.Query().Get("full")); full == "1" || strings.EqualFold(full, "true") {
		rep.Nodes = g.Nodes
		rep.Edges = g.Edges
	}
	writeJSON(w, http.StatusOK, rep)
}

func env(k, d string) string {
	if v := strings.TrimSpace(os.Getenv(k)); v != "" {
		return v
	}
	return d
}

func main() {
	// Keep the Go heap small on a 1 GB Raspberry Pi: soft limit + eager GC.
	debug.SetMemoryLimit(20 << 20)
	debug.SetGCPercent(50)
	loadDotEnv(env("RELAY_ENV_FILE", ".env")) // credentials stay in memory, never in SQLite
	if len(os.Args) > 1 && os.Args[1] == "pair" {
		os.Exit(pairCommand(os.Args[2:]))
	}
	demoMode := false
	for _, a := range os.Args[1:] {
		if a == "--demo" {
			demoMode = true
		}
	}

	loc, err := time.LoadLocation(env("TZ_NAME", "America/Los_Angeles"))
	if err != nil {
		log.Fatalf("timezone: %v", err)
	}
	dbPath := env("RELAY_DB", "study-relay.db")
	if demoMode {
		dbPath = ":memory:"
	}
	store, err := OpenStore(dbPath)
	if err != nil {
		log.Fatalf("db: %v", err)
	}
	defer store.Close()

	presetID := env("SCHOOL_PRESET", "default")
	preset := findSchoolPreset(presetID)
	canvasDefault := "https://instructure.com"
	if preset != nil {
		if preset.CanvasBaseURL != "" {
			canvasDefault = preset.CanvasBaseURL
		}
		if os.Getenv("IMAP_FILTERS") == "" && preset.IMAPFilters != "" {
			_ = os.Setenv("IMAP_FILTERS", preset.IMAPFilters)
		}
	}

	var origins []string
	if o := os.Getenv("RELAY_ALLOWED_ORIGINS"); o != "" {
		origins = strings.Split(o, ",")
	}
	addr := env("RELAY_ADDR", "127.0.0.1:8000") // this machine only unless asked; see relayToken
	token, tokenFile, err := relayToken(addr, dbPath)
	if err != nil {
		log.Fatalf("relay token: %v", err)
	}
	if tokenFile != "" {
		log.Printf("relay is reachable from the network, so it requires a token (saved in %s). "+
			"Run `study-relay pair` to print a link that signs a device in. Set RELAY_TOKEN to choose your own.", tokenFile)
	}
	srv := NewServer(store, Config{
		CanvasBase:       env("CANVAS_BASE_URL", canvasDefault),
		Token:            token,
		AllowedOrigins:   origins,
		RelayUser:        os.Getenv("RELAY_USER"),
		RelayPass:        os.Getenv("RELAY_PASS"),
		LoopbackOnly:     loopbackOnly(addr) && os.Getenv("RELAY_OPEN") != "1",
		ClassNotesFolder: os.Getenv("CLASS_NOTES_FOLDER"),
		GroqKey:          os.Getenv("GROQ_API_KEY"),
	}, loc, nil)
	srv.integPtr.Store(IntegrationsFromEnv())
	srv.worksheetsDir = filepath.Join(filepath.Dir(dbPath), "worksheets")
	srv.seedDriveOnStartup()
	if presetID != "" {
		if v, cur, gerr := store.Get(); gerr == nil && v == 0 && len(cur.Tasks) == 0 {
			_, _ = srv.toolApplyPreset(presetID)
		}
	}
	if _, _, merr := store.Update(func(st *State) error {
		if applyWeeklyRotation2026(st, srv.now()) {
			ReplanServer(st, srv.now(), srv.newID, srv.loc)
		}
		return nil
	}); merr != nil {
		log.Printf("weekly rotation migration: %v", merr)
	}
	if demoMode {
		seedDemoState(srv)
	}
	hs := &http.Server{Addr: addr, Handler: srv.Routes(),
		ReadHeaderTimeout: 10 * time.Second, IdleTimeout: 60 * time.Second, MaxHeaderBytes: 32 << 10}

	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
	defer stop()
	go func() {
		<-ctx.Done()
		sctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		_ = hs.Shutdown(sctx)
	}()
	go srv.pollLoop(ctx)
	go srv.driveSyncLoop(ctx)
	go srv.gradesLoop(ctx)
	go store.BackupLoop(ctx, dbPath)
	log.Printf("study-relay %s listening on %s (demo=%v preset=%s integrations: %v)", version, hs.Addr, demoMode, presetID, srv.integ().Status())
	if err := hs.ListenAndServe(); err != nil && !errors.Is(err, http.ErrServerClosed) {
		log.Fatal(err)
	}
}

// seedDemoState populates an in-memory demo DB with realistic sample Canvas tasks,
// mock club announcements, and a pre-planned week for --demo testing.
func seedDemoState(s *Server) {
	now := s.now()
	_, _, _ = s.store.Update(func(st *State) error {
		pts20, pts40, pts100 := 20.0, 40.0, 100.0
		st.Tasks = []Task{
			{
				ID: "demo-1", Source: "canvas", Course: "AP Physics 1", Title: "Problem Set 7: Rotational Dynamics",
				Description: "Problems 1-14, show free-body diagrams.", Category: "homework", TaskType: "HW",
				Points: &pts20, DueAt: now.AddDate(0, 0, 1).Format(dateLayout) + "T23:59",
				CognitiveLoad: 4, LLMMinutes: 45, EstMinutes: 45, Confidence: 0.85,
				Blocks: []int{45}, EstSource: "llm", EstWhy: "14 rotational dynamics problems", Status: "open",
			},
			{
				ID: "demo-2", Source: "canvas", Course: "AP Calculus BC", Title: "Unit 6 Integration Review",
				Description: "Complete #1-25 odd.", Category: "homework", TaskType: "HW",
				Points: &pts40, DueAt: now.AddDate(0, 0, 2).Format(dateLayout) + "T08:30",
				CognitiveLoad: 4, LLMMinutes: 40, EstMinutes: 40, Confidence: 0.82,
				Blocks: []int{40}, EstSource: "llm", EstWhy: "13 integration problems", Status: "open",
			},
			{
				ID: "demo-3", Source: "canvas", Course: "English 1A", Title: "Essay Draft: Argument Synthesis",
				Description: "1000 words, MLA citations.", Category: "project", TaskType: "Project",
				Points: &pts100, DueAt: now.AddDate(0, 0, 4).Format(dateLayout) + "T23:59",
				CognitiveLoad: 3, LLMMinutes: 90, EstMinutes: 90, Confidence: 0.8,
				Blocks: []int{45, 45}, EstSource: "llm", EstWhy: "1000-word essay draft", Status: "open",
			},
		}
		st.Inbox = []InboxItem{
			{
				ID: "demo-in-1", Source: "discord", From: "Robotics Club", Subject: "Build session moved to Thursday 4-6 PM",
				Text:       "Heads up team — drivetrain CAD review is Thursday 4:00-6:00 PM in Room E12.",
				ReceivedAt: now.Format(localLayout), Status: "new",
			},
		}
		ReplanServer(st, now, s.newID, s.loc)
		return nil
	})
}
