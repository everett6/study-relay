package main

import (
	"crypto/hmac"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"html"
	"io"
	"net"
	"net/http"
	"net/url"
	"os"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"
)

// Standard MCP OAuth 2.1 + PKCE (S256) + Dynamic Client Registration (RFC 7591 / 8414 / 9728)
// so Google Gemini web chat and other OAuth-only MCP clients can connect cleanly.

type oauthCode struct {
	RedirectURI string
	Challenge   string
	ClientID    string
	ExpiresAt   time.Time
}

// validForwardedHost reports whether xf is a single host[:port] token (no
// comma list, path, scheme or whitespace) safe to use as the issuer host.
func validForwardedHost(xf string) bool {
	if xf == "" {
		return false
	}
	for _, r := range xf {
		switch r {
		case ' ', '\t', '\r', '\n', ',', '/', '?', '#', '@', '\\':
			return false
		}
	}
	host, port, err := net.SplitHostPort(xf)
	if err != nil {
		return !strings.Contains(xf, ":")
	}
	if host == "" || port == "" {
		return false
	}
	n, err := strconv.Atoi(port)
	return err == nil && n >= 1 && n <= 65535
}

type oauthStore struct {
	mu    sync.Mutex
	codes map[string]oauthCode
}

// trustedProxyEnabled reports whether X-Forwarded-* headers may be trusted.
// Only set RELAY_TRUSTED_PROXY=1 when the relay sits behind a proxy that
// strips/sets these headers itself; otherwise any client could spoof them
// (e.g. to poison OAuth issuer/redirect metadata).
func trustedProxyEnabled() bool {
	v := strings.ToLower(strings.TrimSpace(os.Getenv("RELAY_TRUSTED_PROXY")))
	return v == "1" || v == "true" || v == "yes"
}

func externalBaseURL(r *http.Request) string {
	scheme := "http"
	host := r.Host
	if r.TLS != nil {
		scheme = "https"
	}
	if trustedProxyEnabled() {
		if strings.EqualFold(r.Header.Get("X-Forwarded-Proto"), "https") {
			scheme = "https"
		}
		if xf := strings.TrimSpace(r.Header.Get("X-Forwarded-Host")); xf != "" && validForwardedHost(xf) {
			host = xf
		}
	}
	return scheme + "://" + host
}

func (s *Server) signOAuthToken(kind string, ttl time.Duration) string {
	exp := time.Now().Add(ttl).Unix()
	msg := fmt.Sprintf("%s.%d", kind, exp)
	return msg + "." + s.oauthSig(msg)
}

func (s *Server) oauthSig(msg string) string {
	mac := hmac.New(sha256.New, []byte(s.cfg.Token))
	_, _ = mac.Write([]byte(msg))
	return base64.RawURLEncoding.EncodeToString(mac.Sum(nil))
}

// oauthClientID carries the registered redirect URIs itself, signed, so nothing is stored
// and registrations survive restarts.
func (s *Server) oauthClientID(redirectURIs []string) string {
	raw, _ := json.Marshal(redirectURIs)
	msg := "mcp-" + base64.RawURLEncoding.EncodeToString(raw)
	return msg + "." + s.oauthSig(msg)
}

// oauthRedirectOK reports whether clientID was registered here with exactly this redirect URI.
func (s *Server) oauthRedirectOK(clientID, redirectURI string) bool {
	msg, sig, ok := strings.Cut(clientID, ".")
	if !ok || !strings.HasPrefix(msg, "mcp-") || subtle.ConstantTimeCompare([]byte(sig), []byte(s.oauthSig(msg))) != 1 {
		return false
	}
	raw, err := base64.RawURLEncoding.DecodeString(strings.TrimPrefix(msg, "mcp-"))
	var uris []string
	return err == nil && json.Unmarshal(raw, &uris) == nil && slices.Contains(uris, redirectURI)
}

func validRedirectURI(uri string) bool {
	u, err := url.Parse(uri)
	return err == nil && u.Host != "" && u.Fragment == "" && (u.Scheme == "https" || u.Scheme == "http" && loopbackHost(u.Host))
}

func (s *Server) verifyOAuthToken(tok, wantKind string) bool {
	// Fail closed: with no signing secret there is nothing to verify against,
	// so an empty Token must never validate a token (or an empty one).
	if s.cfg.Token == "" || strings.TrimSpace(tok) == "" {
		return false
	}
	parts := strings.Split(tok, ".")
	if len(parts) != 3 || parts[0] != wantKind {
		return false
	}
	exp, err := strconv.ParseInt(parts[1], 10, 64)
	if err != nil || time.Now().Unix() > exp {
		return false
	}
	msg := parts[0] + "." + parts[1]
	return subtle.ConstantTimeCompare([]byte(parts[2]), []byte(s.oauthSig(msg))) == 1
}

func (s *Server) oauthProtectedResourceHTTP(w http.ResponseWriter, r *http.Request) {
	base := externalBaseURL(r)
	writeJSON(w, http.StatusOK, map[string]any{
		"resource":                 base + "/mcp",
		"authorization_servers":    []string{base},
		"bearer_methods_supported": []string{"header"},
	})
}

func (s *Server) oauthServerMetadataHTTP(w http.ResponseWriter, r *http.Request) {
	base := externalBaseURL(r)
	writeJSON(w, http.StatusOK, map[string]any{
		"issuer":                                base,
		"authorization_endpoint":                base + "/oauth/authorize",
		"token_endpoint":                        base + "/oauth/token",
		"registration_endpoint":                 base + "/oauth/register",
		"response_types_supported":              []string{"code"},
		"grant_types_supported":                 []string{"authorization_code", "refresh_token"},
		"code_challenge_methods_supported":      []string{"S256"},
		"token_endpoint_auth_methods_supported": []string{"none", "client_secret_post"},
		"scopes_supported":                      []string{"mcp:tools", "mcp:resources", "mcp:prompts"},
	})
}

func (s *Server) oauthRegisterHTTP(w http.ResponseWriter, r *http.Request) {
	var in struct {
		ClientName   string   `json:"client_name"`
		RedirectURIs []string `json:"redirect_uris"`
	}
	if err := json.NewDecoder(io.LimitReader(r.Body, 16<<10)).Decode(&in); err != nil || len(in.RedirectURIs) == 0 {
		httpError(w, http.StatusBadRequest, "redirect_uris required")
		return
	}
	for _, uri := range in.RedirectURIs {
		if !validRedirectURI(uri) {
			writeJSON(w, http.StatusBadRequest, map[string]string{"error": "invalid_redirect_uri"})
			return
		}
	}
	cid := s.oauthClientID(in.RedirectURIs)
	writeJSON(w, http.StatusCreated, map[string]any{
		"client_id":                  cid,
		"client_name":                in.ClientName,
		"redirect_uris":              in.RedirectURIs,
		"token_endpoint_auth_method": "none",
	})
}

func (s *Server) renderOAuthAuthorizePage(w http.ResponseWriter, status int, clientID, redirectURI, state, challenge, method, errMsg string) {
	w.Header().Set("Content-Type", "text/html; charset=utf-8")
	w.WriteHeader(status)
	useLogin := s.cfg.RelayUser != "" && s.cfg.RelayPass != ""
	subtitle := "Enter your Relay Token to connect this MCP client to your schedule and tasks."
	fields := `<input type="password" name="relay_token" placeholder="Relay Token" required autofocus>`
	if useLogin {
		subtitle = "Sign in with your Study Flow account to connect this MCP client to your schedule and tasks."
		fields = `<input type="text" name="username" placeholder="Username" autocomplete="username" required autofocus>
<input type="password" name="password" placeholder="Password" autocomplete="current-password" required>`
	}
	host := redirectURI
	if u, err := url.Parse(redirectURI); err == nil {
		host = u.Host
	}
	errHTML := ""
	if errMsg != "" {
		errHTML = fmt.Sprintf(`<p style="color:#b91c1c;background:#fee2e2;padding:10px 12px;border-radius:10px;font-size:14px;margin:0 0 12px">%s</p>`, html.EscapeString(errMsg))
	}
	page := fmt.Sprintf(`<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Authorize Study Flow MCP</title>
<style>body{font-family:system-ui,sans-serif;max-width:420px;margin:60px auto;padding:0 16px;color:#1d1b2f;background:#f7f5ff}
.card{background:#fff;padding:24px;border-radius:18px;box-shadow:0 8px 28px rgba(40,30,90,.08)}
input{width:100%%;box-sizing:border-box;padding:10px 12px;margin:8px 0;border:1px solid #ccc;border-radius:10px;font-size:15px}
button{width:100%%;margin-top:8px;padding:11px;border:0;border-radius:12px;background:#7c5cff;color:#fff;font-weight:700;font-size:15px;cursor:pointer}</style></head>
<body><div class="card"><h2>Authorize Study Flow</h2><p>%s</p><p>You will be sent back to <b>%s</b>. Stop here if you don't know it.</p>%s
<form method="POST" action="/oauth/authorize">
<input type="hidden" name="client_id" value="%s">
<input type="hidden" name="redirect_uri" value="%s">
<input type="hidden" name="state" value="%s">
<input type="hidden" name="code_challenge" value="%s">
<input type="hidden" name="code_challenge_method" value="%s">
%s
<button type="submit">Sign in &amp; Approve access</button></form></div></body></html>`,
		html.EscapeString(subtitle), html.EscapeString(host), errHTML,
		html.EscapeString(clientID), html.EscapeString(redirectURI), html.EscapeString(state),
		html.EscapeString(challenge), html.EscapeString(method), fields)
	_, _ = io.WriteString(w, page)
}

func (s *Server) oauthAuthorizeHTTP(w http.ResponseWriter, r *http.Request) {
	if err := r.ParseForm(); err != nil {
		httpError(w, http.StatusBadRequest, "bad form")
		return
	}
	clientID := r.FormValue("client_id")
	redirectURI := r.FormValue("redirect_uri")
	state := r.FormValue("state")
	challenge := r.FormValue("code_challenge")
	method := r.FormValue("code_challenge_method")
	if !s.oauthRedirectOK(clientID, redirectURI) {
		httpError(w, http.StatusBadRequest, "unknown client or redirect address; remove this connection and add it again")
		return
	}
	if challenge == "" || method != "S256" {
		httpError(w, http.StatusBadRequest, "PKCE with S256 is required")
		return
	}
	if r.Method == http.MethodGet {
		s.renderOAuthAuthorizePage(w, http.StatusOK, clientID, redirectURI, state, challenge, method, "")
		return
	}

	useLogin := s.cfg.RelayUser != "" && s.cfg.RelayPass != ""
	tok := strings.TrimSpace(r.FormValue("relay_token"))
	ok, wait := s.login.try(s.clock(), func() bool {
		tokenOK := tok != "" && subtle.ConstantTimeCompare([]byte(tok), []byte(s.cfg.Token)) == 1
		if useLogin {
			return tokenOK || s.passwordOK(r.FormValue("username"), r.FormValue("password"))
		}
		return tokenOK || s.cfg.Token == ""
	})
	if !ok {
		status, msg := http.StatusUnauthorized, "Invalid relay token."
		if useLogin {
			msg = "Invalid username or password."
		}
		if wait {
			status, msg = http.StatusTooManyRequests, tooManyTries
		}
		s.renderOAuthAuthorizePage(w, status, clientID, redirectURI, state, challenge, method, msg)
		return
	}
	u, err := url.Parse(redirectURI)
	if err != nil {
		httpError(w, http.StatusBadRequest, "invalid redirect_uri")
		return
	}
	code := "code-" + s.newID() + s.newID()
	s.oauth.mu.Lock()
	for k, c := range s.oauth.codes {
		if time.Now().After(c.ExpiresAt) {
			delete(s.oauth.codes, k)
		}
	}
	s.oauth.codes[code] = oauthCode{
		RedirectURI: redirectURI,
		Challenge:   challenge,
		ClientID:    clientID,
		ExpiresAt:   time.Now().Add(5 * time.Minute),
	}
	s.oauth.mu.Unlock()

	vals := u.Query()
	vals.Set("code", code)
	if state != "" {
		vals.Set("state", state)
	}
	u.RawQuery = vals.Encode()
	http.Redirect(w, r, u.String(), http.StatusFound)
}

func (s *Server) oauthTokenHTTP(w http.ResponseWriter, r *http.Request) {
	var grant, code, redirectURI, verifier, rt, clientID string
	if strings.Contains(r.Header.Get("Content-Type"), "application/json") {
		var in struct {
			GrantType    string `json:"grant_type"`
			Code         string `json:"code"`
			RedirectURI  string `json:"redirect_uri"`
			CodeVerifier string `json:"code_verifier"`
			RefreshToken string `json:"refresh_token"`
			ClientID     string `json:"client_id"`
		}
		if err := json.NewDecoder(io.LimitReader(r.Body, 16<<10)).Decode(&in); err != nil {
			httpError(w, http.StatusBadRequest, "bad json")
			return
		}
		grant, code, redirectURI, verifier, rt, clientID = in.GrantType, in.Code, in.RedirectURI, in.CodeVerifier, in.RefreshToken, in.ClientID
	} else {
		if err := r.ParseForm(); err != nil {
			httpError(w, http.StatusBadRequest, "bad form")
			return
		}
		grant = r.FormValue("grant_type")
		code = r.FormValue("code")
		redirectURI = r.FormValue("redirect_uri")
		verifier = r.FormValue("code_verifier")
		rt = r.FormValue("refresh_token")
		clientID = r.FormValue("client_id")
	}
	switch grant {
	case "authorization_code":

		// Claim atomically under the first lock (single-use): delete now so two
		// concurrent exchanges with the same code+verifier cannot both succeed.
		// Restore on failure so a failed exchange does not burn a legit code.
		s.oauth.mu.Lock()
		c, ok := s.oauth.codes[code]
		if ok {
			delete(s.oauth.codes, code)
		}
		s.oauth.mu.Unlock()
		restore := func() {
			s.oauth.mu.Lock()
			if _, taken := s.oauth.codes[code]; !taken {
				s.oauth.codes[code] = c
			}
			s.oauth.mu.Unlock()
		}
		fail := func() {
			if ok {
				restore()
			}
			writeJSON(w, http.StatusBadRequest, map[string]string{"error": "invalid_grant"})
		}
		if !ok || time.Now().After(c.ExpiresAt) {
			if ok {
				restore()
			}
			writeJSON(w, http.StatusBadRequest, map[string]string{"error": "invalid_grant"})
			return
		}
		if c.RedirectURI != redirectURI {
			fail()
			return
		}
		// Require client binding: a code issued to client A must be redeemed
		// identifying as A (auth method "none" included; #14).
		if c.ClientID != "" && c.ClientID != clientID {
			fail()
			return
		}
		sum := sha256.Sum256([]byte(verifier))
		got := base64.RawURLEncoding.EncodeToString(sum[:])
		if subtle.ConstantTimeCompare([]byte(got), []byte(c.Challenge)) != 1 {
			fail()
			return
		}
	case "refresh_token":
		if !s.verifyOAuthToken(rt, "ort") {
			writeJSON(w, http.StatusBadRequest, map[string]string{"error": "invalid_grant"})
			return
		}
	default:
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "unsupported_grant_type"})
		return
	}

	writeJSON(w, http.StatusOK, map[string]any{
		"access_token":  s.signOAuthToken("oat", 30*24*time.Hour),
		"refresh_token": s.signOAuthToken("ort", 90*24*time.Hour),
		"token_type":    "Bearer",
		"expires_in":    30 * 24 * 3600,
		"scope":         "mcp:tools mcp:resources mcp:prompts",
	})
}
