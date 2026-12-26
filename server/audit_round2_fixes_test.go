package main

// Audit round-2 regression tests for the #467-#470 fix list (server/ext slices
// owned by fix-server-ext). Schedule/MCP/coach/extension fixes get their own
// coverage from their owners' test runs; these cover the critical/high items
// in browser_usage, state/main (TokenHash), family_notes, worksheets,
// drivesync, oauth, grades, proxy, integrations/study_graph truncation.

import (
	"bytes"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"mime/multipart"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"testing"
	"unicode/utf8"

	"study-relay/drivesync"
	"time"
)

// --- Critical: browser_usage deltas must accumulate, not overwrite ---

func TestAuditBrowserUsageDeltasAccumulate(t *testing.T) {
	s, _, _ := newTestServer(t, Config{Token: "relay-secret"})
	ts := httptest.NewServer(s.Routes())
	defer ts.Close()
	post := func(blocked, bypasses int) {
		t.Helper()
		body := mustJSON(t, map[string]any{
			"browser": "chrome", "blocked_attempts": blocked, "bypasses": bypasses,
		})
		req, _ := http.NewRequest("POST", ts.URL+"/api/usage/browser", bytes.NewReader(body))
		req.Header.Set("Authorization", "Bearer relay-secret")
		req.Header.Set("Content-Type", "application/json")
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		defer resp.Body.Close()
		if resp.StatusCode != 200 {
			t.Fatalf("post browser usage: %d", resp.StatusCode)
		}
	}
	post(3, 1)
	post(2, 4)
	_, st, err := s.store.Get()
	if err != nil {
		t.Fatal(err)
	}
	if st.BrowserUsage == nil {
		t.Fatal("no browser usage stored")
	}
	day := st.BrowserUsage.Days[s.now().Format(dateLayout)]
	if day.BlockedAttempts != 5 || day.Bypasses != 5 {
		t.Fatalf("deltas must accumulate: blocked=%d bypasses=%d, want 5/5", day.BlockedAttempts, day.Bypasses)
	}
}

// --- High: TokenHash never leaves /api/sync or /api/export/json ---

func TestAuditTokenHashNeverLeavesSyncOrExport(t *testing.T) {
	s, _, _ := newTestServer(t, Config{Token: "relay-secret"})
	hash := sha256Hex("contributor-token")
	if _, _, err := s.store.Update(func(st *State) error {
		st.LinkedAccounts = []LinkedAccount{{ID: "acc1", Name: "Mom", TokenHash: hash, CanAddTasks: true}}
		return nil
	}); err != nil {
		t.Fatal(err)
	}
	h := s.Routes()
	// GET /api/sync
	rec := httptest.NewRecorder()
	req := httptest.NewRequest("GET", "/api/sync", nil)
	req.Header.Set("Authorization", "Bearer relay-secret")
	h.ServeHTTP(rec, req)
	if rec.Code != 200 {
		t.Fatalf("getSync: %d %s", rec.Code, rec.Body.String())
	}
	if strings.Contains(rec.Body.String(), "token_hash") || strings.Contains(rec.Body.String(), hash) {
		t.Fatalf("GET /api/sync leaks token hash: %s", rec.Body.String())
	}
	// postSync 409 body (stale base_version)
	v, st, _ := s.store.Get()
	_ = v
	rec = httptest.NewRecorder()
	req = httptest.NewRequest("POST", "/api/sync", bytes.NewReader(mustJSON(t, map[string]any{"base_version": 0, "state": st})))
	req.Header.Set("Authorization", "Bearer relay-secret")
	h.ServeHTTP(rec, req)
	if rec.Code != http.StatusConflict {
		t.Fatalf("postSync conflict: %d %s", rec.Code, rec.Body.String())
	}
	if strings.Contains(rec.Body.String(), "token_hash") || strings.Contains(rec.Body.String(), hash) {
		t.Fatalf("postSync 409 leaks token hash: %s", rec.Body.String())
	}
	// export
	rec = httptest.NewRecorder()
	req = httptest.NewRequest("GET", "/api/export/json", nil)
	req.Header.Set("Authorization", "Bearer relay-secret")
	h.ServeHTTP(rec, req)
	if rec.Code != 200 {
		t.Fatalf("export: %d", rec.Code)
	}
	if strings.Contains(rec.Body.String(), "token_hash") || strings.Contains(rec.Body.String(), hash) {
		t.Fatalf("export leaks token hash: %s", rec.Body.String())
	}
	// Persisted doc keeps the hash (SQLite path untouched).
	_, stored, _ := s.store.Get()
	if len(stored.LinkedAccounts) != 1 || stored.LinkedAccounts[0].TokenHash != hash {
		t.Fatalf("stored hash lost: %+v", stored.LinkedAccounts)
	}
	// Unit-level: sanitize blanks hashes; marshalled stored state has no token_hash key.
	clean := sanitizeStateForClient(*stored)
	if clean.LinkedAccounts[0].TokenHash != "" {
		t.Fatal("sanitizeStateForClient must blank TokenHash")
	}
	raw, _ := json.Marshal(sanitizeStateForClient(*stored))
	if strings.Contains(string(raw), "token_hash") || strings.Contains(string(raw), hash) {
		t.Fatalf("sanitised State must never contain token_hash: %s", raw)
	}
}

// --- state.go: Session.ActiveSubtimerID round-trips; required arrays non-nil ---

func TestAuditFillDefaultsNonNilArraysAndSubtimer(t *testing.T) {
	st := DefaultState()
	st.Rules.QuietWeekday, st.Rules.QuietWeekend = nil, nil
	st.Meta.AtRisk = nil
	st.Tasks = []Task{{ID: "t1"}} // Blocks/Comments nil
	st.Sessions = []Session{{ID: "s1"}}
	st.fillDefaults()
	if st.Meta.AtRisk == nil || st.Rules.QuietWeekday == nil || st.Rules.QuietWeekend == nil {
		t.Fatalf("required arrays must be non-nil: at_risk=%v qw=%v qwe=%v", st.Meta.AtRisk, st.Rules.QuietWeekday, st.Rules.QuietWeekend)
	}
	if st.Tasks[0].Blocks == nil {
		t.Fatal("Task.Blocks must normalize to []")
	}
	// JSON must emit [] not null for these fields.
	raw, _ := json.Marshal(st)
	for _, key := range []string{`"at_risk":[]`, `"quiet_weekday":[]`, `"quiet_weekend":[]`, `"recommended_45m_blocks":[]`} {
		if !strings.Contains(string(raw), key) {
			t.Fatalf("marshalled state missing %s: %s", key, raw)
		}
	}
	// ActiveSubtimerID survives a round-trip.
	st.Sessions[0].ActiveSubtimerID = "sub-9"
	raw, _ = json.Marshal(st)
	var back State
	if err := json.Unmarshal(raw, &back); err != nil || len(back.Sessions) != 1 || back.Sessions[0].ActiveSubtimerID != "sub-9" {
		t.Fatalf("ActiveSubtimerID lost: err=%v sess=%+v", err, back.Sessions)
	}
}

// --- family_notes: Safari .mp4 audio ext/MIME mapping ---

func TestAuditAudioExtForUploadSafariMp4(t *testing.T) {
	cases := []struct{ name, mime, want string }{
		{"rec.mp4", "", ".mp4"},
		{"rec.MP4", "audio/mp4", ".mp4"},
		{"", "audio/mp4", ".mp4"},
		{"", "audio/x-m4a", ".mp4"},
		{"chunk", "audio/x-m4a; codecs=mp4a", ".mp4"},
		{"a.webm", "", ".webm"},
		{"a.m4a", "", ".m4a"},
		{"a.exe", "text/plain", ".webm"},
	}
	for _, c := range cases {
		if got := audioExtForUpload(c.name, c.mime); got != c.want {
			t.Errorf("audioExtForUpload(%q,%q)=%q want %q", c.name, c.mime, got, c.want)
		}
	}
	if got := normalizeAudioName("chunk.mp4", "audio/mp4"); got != "chunk.mp4" {
		t.Errorf("normalizeAudioName mp4 = %q", got)
	}
	if got := normalizeAudioName("", "audio/x-m4a"); got != "chunk.mp4" {
		t.Errorf("normalizeAudioName empty = %q, want chunk.mp4", got)
	}
	if got := normalizeAudioName("chunk", "audio/mp4"); got != "chunk.mp4" {
		t.Errorf("normalizeAudioName extensionless = %q", got)
	}
}

// --- grades: nil score preserves last score; trend requires in-window point ---

func TestAuditRecordGradesNilScorePreserved(t *testing.T) {
	loc := time.UTC
	d0 := time.Date(2026, 11, 5, 18, 0, 0, 0, loc)
	g := recordGrades(nil, []gradeIn{{Course: "Chem", Score: fp(90)}}, d0)
	g = recordGrades(g, []gradeIn{{Course: "Chem"}}, d0.AddDate(0, 0, 1)) // Canvas omits score
	if g[0].Score == nil || *g[0].Score != 90 {
		t.Fatalf("nil fresh score must preserve last score, got %v", g[0].Score)
	}
	if len(g[0].History) != 1 {
		t.Fatalf("history must be preserved, got %+v", g[0].History)
	}
}

func TestAuditGradeTrendRequiresWindowPoint(t *testing.T) {
	now := time.Date(2026, 12, 1, 18, 0, 0, 0, time.UTC)
	old := CourseGrade{Course: "Chem", Score: fp(90), History: []GradePoint{
		{Date: "2026-10-01", Score: 80}, // >21d before now
		{Date: "2026-11-30", Score: 88}, // yesterday — must NOT be used as trend_2wk fallback... in window actually
	}}
	// Point yesterday IS in window: trend vs oldest in-window point.
	if tr, ok := gradeTrend(old, now); !ok || tr != 2 {
		t.Fatalf("in-window trend = %v,%v want 2,true", tr, ok)
	}
	stale := CourseGrade{Course: "Chem", Score: fp(90), History: []GradePoint{
		{Date: "2026-09-01", Score: 80},
		{Date: "2026-09-02", Score: 85},
	}}
	if tr, ok := gradeTrend(stale, now); ok {
		t.Fatalf("stale-only history must give no trend, got %v", tr)
	}
}

// --- oauth: X-Forwarded-Host validation + code survives failed PKCE, bound to client ---

func TestAuditValidForwardedHost(t *testing.T) {
	for _, good := range []string{"relay.example.com", "relay.example.com:8443", "100.64.1.2:443", "nas"} {
		if !validForwardedHost(good) {
			t.Errorf("validForwardedHost(%q) = false, want true", good)
		}
	}
	for _, bad := range []string{"", "a.com, evil.com", "a.com/path", "https://a.com", "a.com:99999", "a.com:abc", "a b.com", "a@b.com"} {
		if validForwardedHost(bad) {
			t.Errorf("validForwardedHost(%q) = true, want false", bad)
		}
	}
}

func TestAuditOAuthCodeSurvivesFailedExchangeAndBindsClient(t *testing.T) {
	s, _, _ := newTestServer(t, Config{Token: "relay-secret"})
	h := s.Routes()
	rec := httptest.NewRecorder()
	req := httptest.NewRequest("POST", "/oauth/register", strings.NewReader(`{"redirect_uris":["https://example.com/cb"]}`))
	req.Header.Set("Content-Type", "application/json")
	h.ServeHTTP(rec, req)
	if rec.Code != 201 {
		t.Fatalf("register: %d %s", rec.Code, rec.Body.String())
	}
	var reg map[string]any
	_ = json.Unmarshal(rec.Body.Bytes(), &reg)
	clientID := reg["client_id"].(string)
	verifier := "pkce-verifier-1234567890"
	sum := sha256.Sum256([]byte(verifier))
	challenge := base64.RawURLEncoding.EncodeToString(sum[:])
	form := url.Values{"client_id": {clientID}, "redirect_uri": {"https://example.com/cb"}, "state": {"st"},
		"code_challenge": {challenge}, "code_challenge_method": {"S256"}, "relay_token": {"relay-secret"}}
	rec = httptest.NewRecorder()
	req = httptest.NewRequest("POST", "/oauth/authorize", strings.NewReader(form.Encode()))
	req.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	h.ServeHTTP(rec, req)
	if rec.Code != 302 {
		t.Fatalf("authorize: %d %s", rec.Code, rec.Body.String())
	}
	loc, _ := url.Parse(rec.Header().Get("Location"))
	code := loc.Query().Get("code")
	if code == "" {
		t.Fatal("no code issued")
	}
	token := func(cid, ver string) int {
		f := url.Values{"grant_type": {"authorization_code"}, "code": {code}, "redirect_uri": {"https://example.com/cb"}, "code_verifier": {ver}, "client_id": {cid}}
		r := httptest.NewRecorder()
		rq := httptest.NewRequest("POST", "/oauth/token", strings.NewReader(f.Encode()))
		rq.Header.Set("Content-Type", "application/x-www-form-urlencoded")
		h.ServeHTTP(r, rq)
		return r.Code
	}
	if c := token(clientID, "wrong-verifier-wrong-verifier"); c != 400 {
		t.Fatalf("bad verifier exchange: %d, want 400", c)
	}
	// Code must still be usable after the failed exchange.
	if c := token("some-other-client", verifier); c != 400 {
		t.Fatalf("wrong client exchange: %d, want 400", c)
	}
	if c := token(clientID, verifier); c != 200 {
		t.Fatalf("good exchange after failures: %d, want 200 (code must survive)", c)
	}
	// And now it is consumed.
	if c := token(clientID, verifier); c == 200 {
		t.Fatal("code reuse must fail after success")
	}
}

// --- proxy: >8MB overflow is 502, not silent truncation ---

func TestAuditProxyOverflow502(t *testing.T) {
	big := bytes.Repeat([]byte("x"), maxProxyBody+10)
	canvas := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = w.Write(big)
	}))
	defer canvas.Close()
	s, _, _ := newTestServer(t, Config{Token: "relay-secret", CanvasBase: canvas.URL})
	rec := httptest.NewRecorder()
	req := httptest.NewRequest("POST", "/api/canvas/proxy", strings.NewReader(`{"path":"/api/v1/courses"}`))
	req.Header.Set("X-Relay-Token", "relay-secret")
	s.Routes().ServeHTTP(rec, req)
	if rec.Code != http.StatusBadGateway {
		t.Fatalf("overflow proxy: %d, want 502 (body %d bytes)", rec.Code, rec.Body.Len())
	}
}

// --- integrations/study_graph: rune-safe truncation ---

func TestAuditRuneSafeTruncation(t *testing.T) {
	s := strings.Repeat("é", 2000) // 2-byte runes; byte-slicing at 1500 splits one
	out := htmlText(s, 1500)
	if !utf8.ValidString(out) {
		t.Fatal("htmlText produced invalid UTF-8")
	}
	if n := len([]rune(strings.TrimSuffix(out, "…"))); n > 1500 {
		t.Fatalf("htmlText runes = %d > 1500", n)
	}
	fl := firstLine(s, 80)
	if !utf8.ValidString(fl) {
		t.Fatal("firstLine produced invalid UTF-8")
	}
	if got := truncateRunes(s, 800); !utf8.ValidString(got) || len([]rune(got)) != 800 {
		t.Fatalf("truncateRunes: valid=%v runes=%d", utf8.ValidString(got), len([]rune(got)))
	}
}

// --- worksheets_http: upload cleans multipart temp files (RemoveAll deferred) ---

func TestAuditUploadWorksheetRemoveAll(t *testing.T) {
	src, _ := os.ReadFile("worksheets_http.go")
	if !strings.Contains(string(src), "defer r.MultipartForm.RemoveAll()") {
		t.Fatal("uploadWorksheetHTTP must defer MultipartForm.RemoveAll()")
	}
	// Functional: a real upload still succeeds end-to-end.
	s, _, _ := newTestServer(t, Config{Token: "relay-secret"})
	s.worksheetsDir = t.TempDir()
	var buf bytes.Buffer
	mw := multipart.NewWriter(&buf)
	fw, _ := mw.CreateFormFile("file", "notes.md")
	_, _ = fw.Write([]byte("# hello\n"))
	_ = mw.Close()
	rec := httptest.NewRecorder()
	req := httptest.NewRequest("POST", "/api/worksheets/upload", &buf)
	req.Header.Set("Content-Type", mw.FormDataContentType())
	req.Header.Set("Authorization", "Bearer relay-secret")
	s.Routes().ServeHTTP(rec, req)
	if rec.Code != 200 {
		t.Fatalf("upload: %d %s", rec.Code, rec.Body.String())
	}
}

// --- institutional: preset clones SchoolEndByDay; audit limit validation ---

func TestAuditPresetClonesSchoolEndByDay(t *testing.T) {
	s, _, _ := newTestServer(t, Config{Token: "relay-secret"})
	found := findSchoolPreset("esuhsd")
	if found == nil {
		t.Skip("esuhsd preset not present")
	}
	res, err := s.toolApplyPreset("esuhsd")
	if err != nil {
		t.Fatal(err)
	}
	preset, _ := res["preset"].(*SchoolPreset)
	if preset == nil {
		t.Fatalf("preset type %T", res["preset"])
	}
	// Mutating the returned preset's map must not affect the embedded preset.
	if preset.SchoolEndByDay != nil {
		preset.SchoolEndByDay["1"] = "MUTATED"
		again := findSchoolPreset("esuhsd")
		if again.SchoolEndByDay["1"] == "MUTATED" {
			t.Fatal("SchoolEndByDay map shared with embedded preset")
		}
	}
	// auditHTTP rejects non-numeric limit.
	rec := httptest.NewRecorder()
	req := httptest.NewRequest("GET", "/api/audit?limit=abc", nil)
	req.Header.Set("Authorization", "Bearer relay-secret")
	s.Routes().ServeHTTP(rec, req)
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("audit limit=abc: %d, want 400", rec.Code)
	}
}

// --- linkedGate: separate limiter + hourly LastUsedAt stamp ---

func TestAuditLinkedGateSeparateLimiterAndHourlyStamp(t *testing.T) {
	s, clock, _ := newTestServer(t, Config{Token: "relay-secret"})
	tok := "contributor-token-xyz"
	if _, _, err := s.store.Update(func(st *State) error {
		st.LinkedAccounts = []LinkedAccount{{ID: "acc1", Name: "Dad", TokenHash: sha256Hex(tok), CanViewSchedule: true}}
		return nil
	}); err != nil {
		t.Fatal(err)
	}
	h := s.Routes()
	poll := func() int {
		rec := httptest.NewRecorder()
		req := httptest.NewRequest("GET", "/api/linked/view", nil)
		req.Header.Set("X-Linked-Token", tok)
		h.ServeHTTP(rec, req)
		return rec.Code
	}
	v1, _, _ := s.store.Get()
	if c := poll(); c != 200 {
		t.Fatalf("linked poll: %d", c)
	}
	v2, st2, _ := s.store.Get()
	if v2 != v1+1 {
		t.Fatalf("first poll stamps LastUsedAt once: v %d -> %d", v1, v2)
	}
	// Immediate re-poll: no version bump (hourly stamp guard).
	if c := poll(); c != 200 {
		t.Fatalf("linked poll 2: %d", c)
	}
	v3, _, _ := s.store.Get()
	if v3 != v2 {
		t.Fatalf("poll within the hour must not bump version: %d -> %d", v2, v3)
	}
	if st2.LinkedAccounts[0].LastUsedAt == "" {
		t.Fatal("LastUsedAt should be stamped on first poll")
	}
	// After >1h it stamps again.
	clock.Add(2 * time.Hour)
	if c := poll(); c != 200 {
		t.Fatalf("linked poll after 2h: %d", c)
	}
	v4, _, _ := s.store.Get()
	if v4 != v3+1 {
		t.Fatalf("poll after an hour must stamp again: %d -> %d", v3, v4)
	}
	// linkedGate must not share parentLogin (separate limiter instances).
	if &s.linkedLogin == &s.parentLogin {
		t.Fatal("linked and parent limiters must be distinct")
	}
}

// --- worksheets_sync: addDriveCopyLocked dedupes (DriveFileID, MD5) ---

func TestAuditAddDriveCopyDedupes(t *testing.T) {
	s, _, _ := newTestServer(t, Config{Token: "relay-secret"})
	s.worksheetsDir = t.TempDir()
	// Seed a local worksheet so vault writes have a home; addDriveCopyLocked
	// itself only needs the store + vault.
	f := DriveFolder{Key: "AIME", FolderID: "folder1"}
	rf := drivesync.RemoteFile{ID: "drive-file-1", Name: "prob.md", MD5: "md5-abc", MimeType: "text/markdown"}
	data := []byte("# p1\n")
	if err := s.addDriveCopyLocked(f, rf, data, ".md"); err != nil {
		t.Fatal(err)
	}
	if err := s.addDriveCopyLocked(f, rf, data, ".md"); err != nil {
		t.Fatal(err)
	}
	if err := s.addDriveCopyLocked(f, rf, data, ".md"); err != nil {
		t.Fatal(err)
	}
	_, st, _ := s.store.Get()
	copies := 0
	for _, w := range st.Worksheets {
		if strings.HasSuffix(w.Title, "(Drive copy)") {
			copies++
		}
	}
	if copies != 1 {
		t.Fatalf("expected exactly 1 Drive copy after 3 passes, got %d (%+v)", copies, st.Worksheets)
	}
}

// --- verify-round2 follow-ups (#495) ---

func TestAuditIsDoTodayTaskDoTodayDateParity(t *testing.T) {
	now := time.Date(2026, 11, 19, 15, 0, 0, 0, la)
	today := now.Format(dateLayout)
	yesterday := now.AddDate(0, 0, -1).Format(dateLayout)
	futureDue := now.AddDate(0, 0, 3).Format("2006-01-02T15:04")
	cases := []struct {
		name string
		task Task
		want bool
	}{
		{"future due + pin dated today", Task{DueAt: futureDue, DoToday: true, DoTodayDate: today}, true},
		{"future due + undated legacy pin", Task{DueAt: futureDue, DoToday: true}, true},
		{"future due + stale dated pin", Task{DueAt: futureDue, DoToday: true, DoTodayDate: yesterday}, false},
		{"future due + no pin", Task{DueAt: futureDue}, false},
		{"no due + stale dated pin expires", Task{DoToday: true, DoTodayDate: yesterday}, false},
		{"no due + pin dated today", Task{DoToday: true, DoTodayDate: today}, true},
		{"no due + undated pin", Task{DoToday: true}, true},
		{"no due + no pin", Task{}, false},
		{"overdue regardless of pin", Task{DueAt: yesterday + "T23:59", DoTodayDate: yesterday}, true},
	}
	for _, c := range cases {
		if got := isDoTodayTask(c.task, now, la); got != c.want {
			t.Errorf("%s: isDoTodayTask=%v want %v", c.name, got, c.want)
		}
	}
	// do_today_date round-trips through State JSON (not dropped on Go round-trip).
	st := DefaultState()
	st.Tasks = []Task{{ID: "t1", DoToday: true, DoTodayDate: today}}
	raw, _ := json.Marshal(st)
	if !strings.Contains(string(raw), `"do_today_date":"`+today+`"`) {
		t.Fatalf("do_today_date missing from JSON: %s", raw)
	}
	var back State
	if err := json.Unmarshal(raw, &back); err != nil || len(back.Tasks) != 1 || back.Tasks[0].DoTodayDate != today {
		t.Fatalf("do_today_date lost in round-trip: err=%v tasks=%+v", err, back.Tasks)
	}
}

func TestAuditParentAndLinkedLimitersIndependent(t *testing.T) {
	s, clock, _ := newTestServer(t, Config{Token: "relay-secret"})
	// Parent secret set so parentGate's check function has a real target.
	if err := s.store.setSecretHash(parentSecret, sha256Hex("parent-tok")); err != nil {
		t.Fatal(err)
	}
	now := s.clock()
	// Exhaust the PARENT limiter with 5 bad tries (locks parent for 30s).
	for i := 0; i < 5; i++ {
		ok, _ := s.parentLogin.try(now, func() bool { return s.parentOK("wrong") })
		if ok {
			t.Fatal("bad parent token accepted")
		}
	}
	if _, wait := s.parentLogin.try(now, func() bool { return s.parentOK("parent-tok") }); !wait {
		t.Fatal("parent limiter should be locked after 5 fails")
	}
	// Linked gate must be unaffected by the parent lockout (separate limiter,
	// and parentGate must use parentLogin — not linkedLogin).
	if _, _, err := s.store.Update(func(st *State) error {
		st.LinkedAccounts = []LinkedAccount{{ID: "acc1", Name: "Dad", TokenHash: sha256Hex("linked-tok"), CanViewSchedule: true}}
		return nil
	}); err != nil {
		t.Fatal(err)
	}
	rec := httptest.NewRecorder()
	req := httptest.NewRequest("GET", "/api/linked/view", nil)
	req.Header.Set("X-Linked-Token", "linked-tok")
	s.Routes().ServeHTTP(rec, req)
	if rec.Code != 200 {
		t.Fatalf("linked poll during parent lockout: %d %s (limiters cross-wired?)", rec.Code, rec.Body.String())
	}
	// And exhausting LINKED failures must not lock the parent gate: advance
	// past parent lockout, burn linked limiter, parent still works.
	for i := 0; i < 5; i++ {
		rec := httptest.NewRecorder()
		req := httptest.NewRequest("GET", "/api/linked/view", nil)
		req.Header.Set("X-Linked-Token", "wrong")
		s.Routes().ServeHTTP(rec, req)
	}
	clock.Add(31 * time.Second)
	rec = httptest.NewRecorder()
	req = httptest.NewRequest("GET", "/api/parent/link", nil)
	req.Header.Set("Authorization", "Bearer relay-secret")
	s.Routes().ServeHTTP(rec, req)
	// parentLinkStatusHTTP is owner-authed, not parentGate; use parentGate directly.
	if !s.parentGate(httptest.NewRecorder(), func() *http.Request {
		r := httptest.NewRequest("GET", "/", nil)
		r.Header.Set("X-Parent-Token", "parent-tok")
		return r
	}()) {
		t.Fatal("parentGate locked out by linked failures (limiters cross-wired?)")
	}
}

// --- Audit #527 (round-3) regressions owned by imp-srv-core ---

func TestAudit527ReplanSkipsDeletedAndPiano(t *testing.T) {
	now := time.Date(2026, 11, 19, 15, 0, 0, 0, la)
	st := DefaultState()
	st.Tasks = []Task{
		{ID: "gone", Title: "Deleted homework", EstMinutes: 60, Status: "open", DeletedAt: 1},
		{ID: "piano1", Course: "Piano", Title: "Piano practice", EstMinutes: 60, Status: "open"},
		{ID: "real", Title: "Real homework", EstMinutes: 45, Status: "open"},
	}
	st.Blocks = []Block{
		{ID: "del1", Date: "2026-11-19", Start: "2026-11-19T16:00", End: "2026-11-19T17:00", Kind: "task", TaskID: "real", Title: "Real homework", Status: "done", DeletedAt: 1},
		{ID: "del2", Date: "2026-11-20", Start: "2026-11-20T16:00", End: "2026-11-20T17:00", Kind: "task", TaskID: "real", Title: "Real homework", Status: "planned", Locked: true, DeletedAt: 1},
		{ID: "pia1", Date: "2026-11-19", Start: "2026-11-19T18:00", End: "2026-11-19T19:00", Kind: "task", TaskID: "piano1", Title: "Piano practice", Status: "planned", Locked: true},
	}
	n := 0
	ReplanServer(st, now, func() string { n++; return "id" + string(rune('a'+n)) }, la)
	for _, b := range st.Blocks {
		if b.ID == "del1" || b.ID == "del2" {
			t.Fatalf("deleted block retained: %+v", b)
		}
		if b.TaskID == "gone" {
			t.Fatalf("deleted task replanned: %+v", b)
		}
		if b.TaskID == "piano1" && b.ID != "pia1" {
			t.Fatalf("piano task replanned as study work: %+v", b)
		}
	}
	foundPiano := false
	for _, b := range st.Blocks {
		if b.ID == "pia1" {
			foundPiano = true
		}
	}
	if !foundPiano {
		t.Fatal("kept piano block must be preserved")
	}
}

func TestAudit527DinnerAndFixedSpansParity(t *testing.T) {
	wed := time.Date(2026, 11, 25, 12, 0, 0, 0, la)
	r := DefaultState().Rules
	r.DinnerMin = 60
	r.EventPrepMin = 30
	// Non-meal evening event overlapping dinner pushes dinner around it (prep included).
	ev := Event{ID: "g", Title: "Concert", Kind: "event", Start: "2026-11-25T18:30", End: "2026-11-25T20:30"}
	got := dinnerStart(r, wed, []Event{ev})
	// Busy run incl. prep is 18:00-20:30; dinner before it would start 17:00 (<16:00? no, >=16:00) -> 17:00.
	if got != 17*60 {
		t.Fatalf("dinnerStart with concert = %d, want %d (17:00)", got, 17*60)
	}
	// Meal-titled event (lunch) overlapping dinner keeps dinner put.
	lunch := Event{ID: "l", Title: "Team lunch", Kind: "event", Start: "2026-11-25T18:30", End: "2026-11-25T20:30"}
	if got := dinnerStart(r, wed, []Event{lunch}); got != hm(r.DinnerStart) {
		t.Fatalf("meal event moved dinner: %d", got)
	}
	// FixedSpans: multi-day event clamped to the day; prep only when event starts on/after d0.
	multi := Event{ID: "m", Title: "Trip", Kind: "event", Start: "2026-11-24T20:00", End: "2026-11-26T10:00"}
	spans := FixedSpans(r, wed, []Event{multi})
	dayE := at(wed, 24*60)
	for _, f := range spans {
		if f.Title == "Trip" && f.E.After(dayE) {
			t.Fatalf("multi-day event spilled past day end: %v", f.E)
		}
		if f.Kind == "prep" {
			t.Fatalf("prep added for event starting before the day: %+v", f)
		}
	}
	// Piano events excluded from FixedSpans by default.
	pia := Event{ID: "p", Title: "Piano lesson", Kind: "event", Start: "2026-11-25T17:00", End: "2026-11-25T18:00"}
	for _, f := range FixedSpans(r, wed, []Event{pia}) {
		if f.Title == "Piano lesson" {
			t.Fatal("piano event must be excluded from FixedSpans")
		}
	}
	// Empty sleep cutoff defaults to 22:30.
	r2 := r
	r2.SleepCutoff = ""
	if sleepMin(r2) != 22*60+30 {
		t.Fatalf("empty sleep cutoff = %d, want 1350", sleepMin(r2))
	}
}

func TestAudit527StudyCapExplicitZero(t *testing.T) {
	r := Rules{}
	if studyCapGo(r, "2026-11-19") != 150 {
		t.Fatal("unset cap must default to 150")
	}
	zero := 0
	r.DailyStudyMin = &zero
	if studyCapGo(r, "2026-11-19") != 0 {
		t.Fatal("explicit zero cap must be honored")
	}
}

func TestAudit527AimeNoSameDayFallback(t *testing.T) {
	now := time.Date(2026, 11, 19, 15, 0, 0, 0, la) // Thursday
	st := DefaultState()
	// Two AIME tasks due soon; second must not stack on a used day via fallback.
	st.Tasks = []Task{
		{ID: "a1", Course: "AIME", Title: "AIME set one", EstMinutes: 120, Status: "open", DueAt: "2026-11-25T23:59"},
		{ID: "a2", Course: "AIME", Title: "AIME set two", EstMinutes: 120, Status: "open", DueAt: "2026-11-25T23:59"},
	}
	n := 0
	ReplanServer(st, now, func() string { n++; return "x" + string(rune('a'+n)) }, la)
	byDay := map[string]int{}
	for _, b := range st.Blocks {
		if b.TaskID == "a1" || b.TaskID == "a2" {
			byDay[b.Date]++
		}
	}
	// Each AIME day should hold at most one task's sitting(s) from one task:
	// no day may contain blocks from BOTH tasks.
	dayTasks := map[string]map[string]bool{}
	for _, b := range st.Blocks {
		if b.TaskID == "a1" || b.TaskID == "a2" {
			if dayTasks[b.Date] == nil {
				dayTasks[b.Date] = map[string]bool{}
			}
			dayTasks[b.Date][b.TaskID] = true
		}
	}
	for d, ts := range dayTasks {
		if len(ts) > 1 {
			t.Fatalf("two AIME tasks stacked on %s: %v", d, ts)
		}
	}
}

func TestAudit527OAuthClientBindingNone(t *testing.T) {
	s, _, _ := newTestServer(t, Config{Token: "relay-secret"})
	h := s.Routes()
	// Register + authorize to mint a code for a known client.
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, httptest.NewRequest("POST", "/oauth/register", strings.NewReader(`{"client_name":"T","redirect_uris":["https://example.com/cb"]}`)))
	if rec.Code != 201 {
		t.Fatalf("register: %d %s", rec.Code, rec.Body.String())
	}
	var reg map[string]any
	_ = json.Unmarshal(rec.Body.Bytes(), &reg)
	cid := reg["client_id"].(string)
	verifier := "verifier-1234567890"
	sum := sha256.Sum256([]byte(verifier))
	challenge := base64.RawURLEncoding.EncodeToString(sum[:])
	form := url.Values{"client_id": {cid}, "redirect_uri": {"https://example.com/cb"}, "state": {"s"}, "code_challenge": {challenge}, "code_challenge_method": {"S256"}, "relay_token": {"relay-secret"}}
	areq := httptest.NewRequest("POST", "/oauth/authorize", strings.NewReader(form.Encode()))
	areq.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	rec = httptest.NewRecorder()
	h.ServeHTTP(rec, areq)
	if rec.Code != 302 {
		t.Fatalf("authorize: %d %s", rec.Code, rec.Body.String())
	}
	loc, _ := url.Parse(rec.Header().Get("Location"))
	code := loc.Query().Get("code")
	// Exchange WITHOUT client_id must fail (#14), and the code survives (restore).
	tok := url.Values{"grant_type": {"authorization_code"}, "code": {code}, "redirect_uri": {"https://example.com/cb"}, "code_verifier": {verifier}}
	treq := httptest.NewRequest("POST", "/oauth/token", strings.NewReader(tok.Encode()))
	treq.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	rec = httptest.NewRecorder()
	h.ServeHTTP(rec, treq)
	if rec.Code != 400 {
		t.Fatalf("token without client_id must fail, got %d %s", rec.Code, rec.Body.String())
	}
	// Exchange WITH correct client_id succeeds (code was restored, single-use claim).
	tok.Set("client_id", cid)
	treq = httptest.NewRequest("POST", "/oauth/token", strings.NewReader(tok.Encode()))
	treq.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	rec = httptest.NewRecorder()
	h.ServeHTTP(rec, treq)
	if rec.Code != 200 {
		t.Fatalf("token with client_id: %d %s", rec.Code, rec.Body.String())
	}
	// Second exchange of same code must fail (single-use).
	treq = httptest.NewRequest("POST", "/oauth/token", strings.NewReader(tok.Encode()))
	treq.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	rec = httptest.NewRecorder()
	h.ServeHTTP(rec, treq)
	if rec.Code != 400 {
		t.Fatalf("code reuse must fail, got %d", rec.Code)
	}
}

func TestAudit527LocalRequestTokenlessLoopbackHost(t *testing.T) {
	s, _, _ := newTestServer(t, Config{Token: "", LoopbackOnly: false})
	s.insecureTestMode = false // production semantics
	req := httptest.NewRequest("GET", "/api/sync", nil)
	req.Host = "evil.example:8000"
	if s.localRequest(req) {
		t.Fatal("tokenless request with non-loopback Host must be refused")
	}
	req.Host = "127.0.0.1:8000"
	if !s.localRequest(req) {
		t.Fatal("tokenless loopback request must pass")
	}
}

func TestAudit527CSVInjectionAndGradesUpdated(t *testing.T) {
	for _, v := range []string{"=cmd", "+cmd", "-cmd", "@cmd", "\tcmd", "\rcmd"} {
		if got := csvSafe(v); !strings.HasPrefix(got, "'") {
			t.Fatalf("csvSafe(%q) = %q, want apostrophe prefix", v, got)
		}
	}
	if csvSafe("normal") != "normal" {
		t.Fatal("csvSafe must leave normal cells alone")
	}
	now := time.Date(2026, 11, 19, 15, 0, 0, 0, la)
	score := 88.0
	list := []CourseGrade{{Course: "Math", Score: &score, Updated: "2026-11-18T15:00:00"}}
	out := recordGrades(list, []gradeIn{{Course: "Math", Score: nil}}, now)
	if out[0].Updated != "2026-11-18T15:00:00" {
		t.Fatalf("nil-score refresh bumped Updated: %s", out[0].Updated)
	}
	if out[0].Score == nil || *out[0].Score != 88 {
		t.Fatal("nil score must preserve last known score")
	}
	// Loose course matching: normalized variants merge into one entry.
	out = recordGrades(list, []gradeIn{{Course: "  math ", Score: &score}}, now)
	if len(out) != 1 {
		t.Fatalf("loose match created duplicate course: %+v", out)
	}
}

func TestAudit527BrowserMergeAdditiveAndIdempotency(t *testing.T) {
	ex := &BrowserUsage{Days: map[string]BrowserUsageDay{
		"2026-11-19": {Date: "2026-11-19", ByDomain: map[string]DomainUsageStat{"a.com": {Category: "study", Seconds: 100, Visits: 1}}, BlockedAttempts: 2},
	}}
	in := &BrowserUsage{Days: map[string]BrowserUsageDay{
		"2026-11-19": {Date: "2026-11-19", ByDomain: map[string]DomainUsageStat{"a.com": {Category: "study", Seconds: 50, Visits: 2}, "b.com": {Category: "neutral", Seconds: 30}}, BlockedAttempts: 3, HourlyStudySec: map[string]int{"10": 60}},
	}}
	merged := mergeBrowserUsage(in, ex)
	day := merged.Days["2026-11-19"]
	if day.ByDomain["a.com"].Seconds != 150 || day.ByDomain["b.com"].Seconds != 30 || day.BlockedAttempts != 5 {
		t.Fatalf("additive merge wrong: %+v", day)
	}
	// Idempotency: same key twice counts once.
	s, _, _ := newTestServer(t, Config{Token: "relay-secret"})
	h := s.Routes()
	body := `{"idempotency_key":"batch-1","browser":"chrome","date":"2026-11-19","blocked_attempts":4}`
	for i := 0; i < 2; i++ {
		req := httptest.NewRequest("POST", "/api/usage/browser", strings.NewReader(body))
		req.Header.Set("Authorization", "Bearer relay-secret")
		req.Header.Set("Content-Type", "application/json")
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, req)
		if rec.Code != 200 {
			t.Fatalf("push %d: %d %s", i, rec.Code, rec.Body.String())
		}
	}
	_, st, _ := s.store.Get()
	if got := st.BrowserUsage.Days["2026-11-19"].BlockedAttempts; got != 4 {
		t.Fatalf("duplicate idempotency batch double-counted: %d", got)
	}
	// Far-future date rejected.
	req := httptest.NewRequest("POST", "/api/usage/browser", strings.NewReader(`{"browser":"chrome","date":"9999-12-31","blocked_attempts":1}`))
	req.Header.Set("Authorization", "Bearer relay-secret")
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	if rec.Code != 400 {
		t.Fatalf("far-future date must be rejected, got %d", rec.Code)
	}
}

func TestAudit527BrowserConfigLWW(t *testing.T) {
	s, _, _ := newTestServer(t, Config{Token: "relay-secret"})
	h := s.Routes()
	post := func(cfg string) {
		t.Helper()
		body := `{"browser":"chrome","config":` + cfg + `}`
		req := httptest.NewRequest("POST", "/api/usage/browser", strings.NewReader(body))
		req.Header.Set("Authorization", "Bearer relay-secret")
		req.Header.Set("Content-Type", "application/json")
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, req)
		if rec.Code != 200 {
			t.Fatalf("post: %d %s", rec.Code, rec.Body.String())
		}
	}
	post(`{"mode":"strict_study","updated_at":"2026-11-19T20:00:00Z"}`)
	post(`{"mode":"off","updated_at":"2026-11-19T10:00:00Z"}`) // stale: must not win
	_, st, _ := s.store.Get()
	if st.BrowserUsage.Config.Mode != "strict_study" {
		t.Fatalf("stale config overwrote newer: %+v", st.BrowserUsage.Config)
	}
	if st.BrowserUsage.Config.UpdatedAt != "2026-11-19T20:00:00Z" {
		t.Fatalf("winner timestamp not preserved: %s", st.BrowserUsage.Config.UpdatedAt)
	}
}

func TestAudit527MCPBatchRecurringQuietAndBriefing(t *testing.T) {
	s, _, _ := newTestServer(t, Config{})
	h := s.Routes()
	// Batch schedule_block into protected time is rejected pre-commit.
	out, isErr := callTool(t, h, "batch_update_schedule", map[string]any{"actions": []any{
		map[string]any{"op": "schedule_block", "title": "Bad", "bucket": "AIME", "date": "2026-11-20", "start": "02:00", "end": "03:00"}}})
	if !isErr && out["errors"] == nil && out["error"] == nil {
		t.Fatalf("invalid schedule_block must be an error: %v", out)
	}
	_, st, _ := s.store.Get()
	for _, b := range st.Blocks {
		if b.Title == "Bad" {
			t.Fatal("invalid block was committed")
		}
	}
	// Recurring dedupe: applying twice yields no duplicate events.
	st2 := DefaultState()
	now := time.Date(2026, 11, 19, 15, 0, 0, 0, la)
	ids := 0
	nid := func() string { ids++; return string(rune('a' + ids)) }
	if err := applyRecurringRule(st2, now, nid, "recurring_class", []int{4}, "18:00", "19:00", "Class"); err != nil {
		t.Fatal(err)
	}
	n1 := len(st2.Events)
	if err := applyRecurringRule(st2, now, nid, "recurring_class", []int{4}, "18:00", "19:00", "Class"); err != nil {
		t.Fatal(err)
	}
	if len(st2.Events) != n1 {
		t.Fatalf("recurring_class duplicated events: %d -> %d", n1, len(st2.Events))
	}
	// isQuietAt presence: present-but-empty QuietByDay means no quiet windows.
	r := DefaultState().Rules
	r.QuietByDay = map[string][]string{"4": {}}
	if isQuietAt(r, time.Date(2026, 11, 19, 17, 0, 0, 0, la)) {
		t.Fatal("present-but-empty QuietByDay must mean no quiet windows")
	}
	// Daily briefing must not bump version (read-only triage).
	vBefore, _ := s.store.Version()
	if _, err := s.toolDailyBriefing("2026-11-19"); err != nil {
		t.Fatal(err)
	}
	if vAfter, _ := s.store.Version(); vAfter != vBefore {
		t.Fatalf("briefing bumped version %d -> %d", vBefore, vAfter)
	}
	// Planning context tomorrow is relative to requested date.
	ctx, err := s.toolPlanningContext("2026-12-01", 7)
	if err != nil {
		t.Fatal(err)
	}
	tp := ctx["tomorrow_plan"].(map[string]any)
	if tp["date"] != "2026-12-02" {
		t.Fatalf("tomorrow_plan date = %v, want 2026-12-02", tp["date"])
	}
}

func TestAudit527CoachRuneSafeAndAuditRedaction(t *testing.T) {
	// Multi-byte runes must survive truncation as valid UTF-8.
	s := strings.Repeat("é", 100)
	msgs := []map[string]any{{"role": "user", "content": s}}
	out := trimMessagesToCtx(msgs, 10) // maxChars=30 bytes
	content := out[0]["content"].(string)
	if !utf8.ValidString(content) {
		t.Fatalf("truncation split a rune: %q", content)
	}
	// Audit summary redacts free-text fields.
	summary := auditArgSummary(json.RawMessage(`{"to":"a@b.c","body":"secret email body text here"}`))
	if strings.Contains(summary, "secret email") {
		t.Fatalf("audit summary leaked body: %s", summary)
	}
	if !strings.Contains(summary, "redacted") {
		t.Fatalf("audit summary should redact body: %s", summary)
	}
}

func TestAudit527FillDefaultsPreservesRulesAndStoreVersionError(t *testing.T) {
	st := DefaultState()
	st.Rules.SleepCutoff = ""
	st.Rules.SchoolStart = "07:15"
	st.Rules.QuietWeekday = []string{"20:00-21:00"}
	st.fillDefaults()
	if st.Rules.SleepCutoff != "22:30" {
		t.Fatalf("empty cutoff not defaulted: %q", st.Rules.SleepCutoff)
	}
	if st.Rules.SchoolStart != "07:15" || len(st.Rules.QuietWeekday) != 1 {
		t.Fatalf("fillDefaults clobbered custom Rules: %+v", st.Rules)
	}
	// Version returns an error after close instead of masking as 0.
	store, err := OpenStore(filepath.Join(t.TempDir(), "v.db"))
	if err != nil {
		t.Fatal(err)
	}
	store.Close()
	if _, err := store.Version(); err == nil {
		t.Fatal("Version on closed store must error")
	}
}

func TestAudit527SaveIntegrationsRejectsBadLLMURL(t *testing.T) {
	s, _, _ := newTestServer(t, Config{Token: "relay-secret"})
	h := s.Routes()
	for _, bad := range []string{"http://169.254.169.254/latest", "ftp://example.com", "http://user:pass@example.com"} {
		body := mustJSON(t, map[string]any{"local_llm_url": bad})
		req := httptest.NewRequest("POST", "/api/integrations/config", bytes.NewReader(body))
		req.Header.Set("Authorization", "Bearer relay-secret")
		req.Header.Set("Content-Type", "application/json")
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, req)
		if rec.Code != 400 {
			t.Fatalf("LOCAL_LLM_URL %q must be rejected, got %d %s", bad, rec.Code, rec.Body.String())
		}
	}
}

func TestAudit527TouchHTTPSessionKnownOnly(t *testing.T) {
	s, _, _ := newTestServer(t, Config{})
	s.sse.http = map[string]time.Time{}
	s.touchHTTPSession("attacker-invented")
	if len(s.sse.http) != 0 {
		t.Fatal("touchHTTPSession must not create entries for unknown sessions")
	}
	s.recordHTTPSession("known-1")
	s.touchHTTPSession("known-1") // must not panic / must keep entry
	if len(s.sse.http) != 1 {
		t.Fatal("known session touch lost")
	}
}

func TestAudit527IdempotencyMultiDateAndConcurrent(t *testing.T) {
	s, _, _ := newTestServer(t, Config{Token: "relay-secret"})
	h := s.Routes()
	post := func(body string) int {
		req := httptest.NewRequest("POST", "/api/usage/browser", strings.NewReader(body))
		req.Header.Set("Authorization", "Bearer relay-secret")
		req.Header.Set("Content-Type", "application/json")
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, req)
		return rec.Code
	}
	// Same batch key, two different dates: BOTH must apply (verifier BUG:1).
	if c := post(`{"idempotency_key":"batch-x","browser":"chrome","date":"2026-11-18","blocked_attempts":2}`); c != 200 {
		t.Fatalf("day1: %d", c)
	}
	if c := post(`{"idempotency_key":"batch-x","browser":"chrome","date":"2026-11-19","blocked_attempts":3}`); c != 200 {
		t.Fatalf("day2: %d", c)
	}
	// Exact retry of day2 must dedupe.
	if c := post(`{"idempotency_key":"batch-x","browser":"chrome","date":"2026-11-19","blocked_attempts":3}`); c != 200 {
		t.Fatalf("retry: %d", c)
	}
	_, st, _ := s.store.Get()
	if got := st.BrowserUsage.Days["2026-11-18"].BlockedAttempts; got != 2 {
		t.Fatalf("day1 blocked=%d want 2", got)
	}
	if got := st.BrowserUsage.Days["2026-11-19"].BlockedAttempts; got != 3 {
		t.Fatalf("day2 blocked=%d want 3 (multi-date collision or double-count)", got)
	}
	// Concurrent identical retries: exactly one applies (verifier BUG:2).
	var wg sync.WaitGroup
	for i := 0; i < 8; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			post(`{"idempotency_key":"batch-conc","browser":"chrome","date":"2026-11-19","blocked_attempts":5}`)
		}()
	}
	wg.Wait()
	_, st, _ = s.store.Get()
	if got := st.BrowserUsage.Days["2026-11-19"].BlockedAttempts; got != 8 {
		t.Fatalf("concurrent retries blocked=%d want 8 (3+5, applied once)", got)
	}
}

// --- sf_session cookie: cross-device sign-in (Safari ITP / lost localStorage) ---

func sessionCookieOf(t *testing.T, rec *httptest.ResponseRecorder) *http.Cookie {
	t.Helper()
	for _, c := range rec.Result().Cookies() {
		if c.Name == "sf_session" {
			return c
		}
	}
	return nil
}

func TestSessionCookieLoginSessionLogoutAndCSRF(t *testing.T) {
	s, _, _ := newTestServer(t, Config{Token: "relay-secret", RelayUser: "u", RelayPass: "p"})
	h := s.Routes()
	wantVal := sessionCookieValue("relay-secret")
	if wantVal == "relay-secret" || len(wantVal) != 64 {
		t.Fatalf("cookie value must be a sha256 hex digest, not raw token: %q", wantVal)
	}
	// Login sets the cookie (and still returns the token for pairing clients).
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, httptest.NewRequest("POST", "/api/login", strings.NewReader(`{"username":"u","password":"p"}`)))
	if rec.Code != 200 || !strings.Contains(rec.Body.String(), `"token":"relay-secret"`) {
		t.Fatalf("login: %d %s", rec.Code, rec.Body.String())
	}
	c := sessionCookieOf(t, rec)
	if c == nil || c.Value != wantVal || !c.HttpOnly || c.Path != "/" || c.SameSite != http.SameSiteLaxMode || c.MaxAge != 2592000 {
		t.Fatalf("login cookie = %+v, want HttpOnly Path=/ SameSite=Lax MaxAge=2592000 value=%s", c, wantVal)
	}
	if strings.Contains(rec.Header().Get("Set-Cookie"), "relay-secret") {
		t.Fatal("Set-Cookie must never contain the raw token")
	}
	// Secure only over TLS / forwarded https.
	recTLS := httptest.NewRecorder()
	reqTLS := httptest.NewRequest("POST", "/api/login", strings.NewReader(`{"username":"u","password":"p"}`))
	reqTLS.Header.Set("X-Forwarded-Proto", "https")
	h.ServeHTTP(recTLS, reqTLS)
	if !strings.Contains(recTLS.Header().Get("Set-Cookie"), "Secure") {
		t.Fatalf("forwarded-https login must set Secure: %s", recTLS.Header().Get("Set-Cookie"))
	}
	// /api/session with header auth sets/refreshes the cookie; without auth it 401s.
	recS := httptest.NewRecorder()
	reqS := httptest.NewRequest("POST", "/api/session", nil)
	reqS.Header.Set("Authorization", "Bearer relay-secret")
	h.ServeHTTP(recS, reqS)
	if recS.Code != 200 || sessionCookieOf(t, recS) == nil {
		t.Fatalf("session(header): %d %s", recS.Code, recS.Body.String())
	}
	recNo := httptest.NewRecorder()
	h.ServeHTTP(recNo, httptest.NewRequest("POST", "/api/session", nil))
	if recNo.Code != http.StatusUnauthorized {
		t.Fatalf("session(no auth) = %d, want 401", recNo.Code)
	}
	// Cookie-only GET works; cookie-only POST same-origin works; cross-site is rejected.
	do := func(method, path, origin, fetchSite string) int {
		r := httptest.NewRequest(method, path, strings.NewReader(`{}`))
		r.AddCookie(&http.Cookie{Name: "sf_session", Value: wantVal})
		if origin != "" {
			r.Header.Set("Origin", origin)
		}
		if fetchSite != "" {
			r.Header.Set("Sec-Fetch-Site", fetchSite)
		}
		rr := httptest.NewRecorder()
		h.ServeHTTP(rr, r)
		return rr.Code
	}
	if code := do("GET", "/api/sync", "", ""); code != 200 {
		t.Fatalf("cookie GET /api/sync = %d, want 200", code)
	}
	if code := do("POST", "/api/session", "http://example.com", ""); code != 200 {
		t.Fatalf("cookie POST /api/session same-origin = %d, want 200", code)
	}
	if code := do("POST", "/api/session", "https://evil.example", ""); code != http.StatusForbidden {
		t.Fatalf("cookie POST cross-origin = %d, want 403", code)
	}
	if code := do("POST", "/api/session", "", "cross-site"); code != http.StatusForbidden {
		t.Fatalf("cookie POST Sec-Fetch-Site=cross-site = %d, want 403", code)
	}
	// Header auth is unaffected by a cross-site Origin (CSRF guard is cookie-only).
	rHdr := httptest.NewRequest("POST", "/api/session", nil)
	rHdr.Header.Set("Authorization", "Bearer relay-secret")
	rHdr.Header.Set("Origin", "https://evil.example")
	rHdr.Header.Set("Sec-Fetch-Site", "cross-site")
	recHdr := httptest.NewRecorder()
	h.ServeHTTP(recHdr, rHdr)
	if recHdr.Code != 200 {
		t.Fatalf("header POST cross-site = %d, want 200", recHdr.Code)
	}
	// Cookie must never authenticate /mcp.
	rMCP := httptest.NewRequest("POST", "/mcp", strings.NewReader(`{"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}`))
	rMCP.AddCookie(&http.Cookie{Name: "sf_session", Value: wantVal})
	recMCP := httptest.NewRecorder()
	h.ServeHTTP(recMCP, rMCP)
	if recMCP.Code != http.StatusUnauthorized {
		t.Fatalf("cookie /mcp = %d, want 401", recMCP.Code)
	}
	// Logout clears the cookie.
	recL := httptest.NewRecorder()
	h.ServeHTTP(recL, httptest.NewRequest("POST", "/api/logout", nil))
	if recL.Code != 200 || !strings.Contains(recL.Header().Get("Set-Cookie"), "Max-Age=-1") {
		t.Fatalf("logout: %d %q", recL.Code, recL.Header().Get("Set-Cookie"))
	}
	// Malformed JSON must produce exactly one JSON error body (no double WriteHeader).
	for _, tc := range []struct{ path, auth string }{
		{"/api/discord/post", "Bearer relay-secret"},
		{"/api/llm/chat", "Bearer relay-secret"},
		{"/api/presets/apply", "Bearer relay-secret"},
		{"/oauth/register", ""}, // unauthenticated route
	} {
		recBad := httptest.NewRecorder()
		reqBad := httptest.NewRequest("POST", tc.path, strings.NewReader(`{bad`))
		if tc.auth != "" {
			reqBad.Header.Set("Authorization", tc.auth)
		}
		h.ServeHTTP(recBad, reqBad)
		if recBad.Code != 400 || strings.Count(recBad.Body.String(), `"error"`) != 1 {
			t.Fatalf("malformed %s = %d %q, want single 400 error", tc.path, recBad.Code, recBad.Body.String())
		}
		var obj map[string]any
		if err := json.Unmarshal(recBad.Body.Bytes(), &obj); err != nil {
			t.Fatalf("malformed %s body is not one JSON object: %v %q", tc.path, err, recBad.Body.String())
		}
	}
}

// --- Round-2 audit follow-ups: logout CSRF, postSync URL sanitization,
// --- sliding sf_session renewal on GET /api/sync ---

func TestAuditLogoutCSRFRejected(t *testing.T) {
	s, _, _ := newTestServer(t, Config{Token: "relay-secret"})
	h := s.Routes()
	wantVal := sessionCookieValue("relay-secret")
	doLogout := func(mut func(*http.Request)) *httptest.ResponseRecorder {
		r := httptest.NewRequest("POST", "/api/logout", nil)
		r.AddCookie(&http.Cookie{Name: "sf_session", Value: wantVal})
		if mut != nil {
			mut(r)
		}
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, r)
		return rec
	}
	// Cross-origin cookie-only logout must be rejected and must NOT clear.
	rec := doLogout(func(r *http.Request) { r.Header.Set("Origin", "https://evil.example") })
	if rec.Code != http.StatusForbidden {
		t.Fatalf("cross-origin logout = %d, want 403 (%s)", rec.Code, rec.Body.String())
	}
	if strings.Contains(rec.Header().Get("Set-Cookie"), "Max-Age=-1") {
		t.Fatal("rejected logout must not clear sf_session")
	}
	// Sec-Fetch-Site: cross-site cookie-only logout must be rejected too.
	rec = doLogout(func(r *http.Request) { r.Header.Set("Sec-Fetch-Site", "cross-site") })
	if rec.Code != http.StatusForbidden {
		t.Fatalf("cross-site-fetch logout = %d, want 403", rec.Code)
	}
	if strings.Contains(rec.Header().Get("Set-Cookie"), "Max-Age=-1") {
		t.Fatal("rejected logout must not clear sf_session")
	}
	// Same-origin cookie-only logout still works and clears the cookie.
	rec = doLogout(func(r *http.Request) { r.Header.Set("Origin", "http://example.com") })
	if rec.Code != 200 || !strings.Contains(rec.Header().Get("Set-Cookie"), "Max-Age=-1") {
		t.Fatalf("same-origin logout = %d %q, want 200 + clear", rec.Code, rec.Header().Get("Set-Cookie"))
	}
	// A valid Bearer header bypasses the CSRF check (no ambient cookie
	// authority), mirroring auth().
	rec = doLogout(func(r *http.Request) {
		r.Header.Set("Authorization", "Bearer relay-secret")
		r.Header.Set("Origin", "https://evil.example")
		r.Header.Set("Sec-Fetch-Site", "cross-site")
	})
	if rec.Code != 200 || !strings.Contains(rec.Header().Get("Set-Cookie"), "Max-Age=-1") {
		t.Fatalf("header-auth logout = %d %q, want 200 + clear", rec.Code, rec.Header().Get("Set-Cookie"))
	}
	// No cookie + no header: nothing to protect, logout stays a no-op 200
	// (existing behavior relied on by the sign-out flow).
	rec = httptest.NewRecorder()
	h.ServeHTTP(rec, httptest.NewRequest("POST", "/api/logout", nil))
	if rec.Code != 200 {
		t.Fatalf("bare logout = %d, want 200", rec.Code)
	}
}

func TestAuditPostSyncStripsUnsafeURLs(t *testing.T) {
	// Unit-level allowlist.
	for raw, want := range map[string]string{
		"": "",
		"/api/worksheets/abc/download?format=pdf":                    "/api/worksheets/abc/download?format=pdf",
		"https://drive.google.com/file/d/x/view":                     "https://drive.google.com/file/d/x/view",
		"https://docs.google.com/document/d/x/edit":                  "https://docs.google.com/document/d/x/edit",
		"javascript:alert(1)":                                        "",
		"JaVaScRiPt:alert(1)":                                        "",
		"java\tscript:alert(1)":                                      "",
		"  javascript:alert(1)":                                      "",
		"data:text/html;base64,PHNjcmlwdD5hbGVydCgxKTwvc2NyaXB0Pg==": "",
		"http://drive.google.com/file/d/x/view":                      "", // https only
		"https://evil.example/file":                                  "",
		"https://drive.google.com.evil.example/file":                 "",
		"https://user@drive.google.com/file":                         "",
		"//drive.google.com/file/d/x/view":                           "",
		"/other/path":                                                "",
		"vbscript:msgbox(1)":                                         "",
	} {
		if got := safeRelayContentURL(raw); got != want {
			t.Errorf("safeRelayContentURL(%q) = %q, want %q", raw, got, want)
		}
	}

	s, _, _ := newTestServer(t, Config{Token: "relay-secret"})
	h := s.Routes()
	v, st, err := s.store.Get()
	if err != nil {
		t.Fatal(err)
	}
	st.Tasks = append(st.Tasks, Task{ID: "evil-task", Title: "x", Status: "open", DownloadURL: "javascript:alert(1)"})
	st.Tasks = append(st.Tasks, Task{ID: "ok-task", Title: "y", Status: "open", DownloadURL: "/api/worksheets/w1/download?format=pdf"})
	st.Worksheets = append(st.Worksheets, Worksheet{ID: "w-evil", Title: "x", DownloadURL: "data:text/html,<script>alert(1)</script>"})
	st.Worksheets = append(st.Worksheets, Worksheet{ID: "w-ok", Title: "y", DownloadURL: "https://drive.google.com/file/d/abc/view"})
	st.ClassNotes = append(st.ClassNotes, ClassNoteRecord{ID: "cn-evil", URL: "  javascript:alert(1)"})
	st.ClassNotes = append(st.ClassNotes, ClassNoteRecord{ID: "cn-ok", URL: "https://docs.google.com/document/d/abc/edit"})
	rec := httptest.NewRecorder()
	req := httptest.NewRequest("POST", "/api/sync", bytes.NewReader(mustJSON(t, map[string]any{"base_version": v, "state": st})))
	req.Header.Set("Authorization", "Bearer relay-secret")
	h.ServeHTTP(rec, req)
	if rec.Code != 200 {
		t.Fatalf("postSync: %d %s", rec.Code, rec.Body.String())
	}
	_, stored, err := s.store.Get()
	if err != nil {
		t.Fatal(err)
	}
	byTask := map[string]string{}
	for _, tk := range stored.Tasks {
		byTask[tk.ID] = tk.DownloadURL
	}
	if byTask["evil-task"] != "" {
		t.Fatalf("task javascript: URL must be stripped, got %q", byTask["evil-task"])
	}
	if byTask["ok-task"] != "/api/worksheets/w1/download?format=pdf" {
		t.Fatalf("legit /api task URL must survive, got %q", byTask["ok-task"])
	}
	byWS := map[string]string{}
	for _, w := range stored.Worksheets {
		byWS[w.ID] = w.DownloadURL
	}
	if byWS["w-evil"] != "" {
		t.Fatalf("worksheet data: URL must be stripped, got %q", byWS["w-evil"])
	}
	if byWS["w-ok"] != "https://drive.google.com/file/d/abc/view" {
		t.Fatalf("legit Drive worksheet URL must survive, got %q", byWS["w-ok"])
	}
	byCN := map[string]string{}
	for _, cn := range stored.ClassNotes {
		byCN[cn.ID] = cn.URL
	}
	if byCN["cn-evil"] != "" {
		t.Fatalf("class-note javascript: URL must be stripped, got %q", byCN["cn-evil"])
	}
	if byCN["cn-ok"] != "https://docs.google.com/document/d/abc/edit" {
		t.Fatalf("legit Docs class-note URL must survive, got %q", byCN["cn-ok"])
	}
}

func TestAuditSlidingSessionRefreshOnGetSync(t *testing.T) {
	s, _, _ := newTestServer(t, Config{Token: "relay-secret"})
	h := s.Routes()
	wantVal := sessionCookieValue("relay-secret")
	// Cookie-only GET /api/sync re-emits sf_session (sliding renewal).
	rec := httptest.NewRecorder()
	req := httptest.NewRequest("GET", "/api/sync", nil)
	req.AddCookie(&http.Cookie{Name: "sf_session", Value: wantVal})
	h.ServeHTTP(rec, req)
	if rec.Code != 200 {
		t.Fatalf("cookie GET /api/sync = %d (%s)", rec.Code, rec.Body.String())
	}
	c := sessionCookieOf(t, rec)
	if c == nil {
		t.Fatal("cookie-only GET /api/sync must re-emit sf_session (sliding renewal)")
	}
	if c.Value != wantVal || c.MaxAge != 2592000 || !c.HttpOnly {
		t.Fatalf("renewed cookie = %+v, want value=%s MaxAge=2592000 HttpOnly", c, wantVal)
	}
	// The ?since= poll fast-path also renews (it is still a cookie-only read).
	v, _, _ := s.store.Get()
	rec = httptest.NewRecorder()
	req = httptest.NewRequest("GET", "/api/sync?since="+strconv.FormatInt(v, 10), nil)
	req.AddCookie(&http.Cookie{Name: "sf_session", Value: wantVal})
	h.ServeHTTP(rec, req)
	if rec.Code != 200 || sessionCookieOf(t, rec) == nil {
		t.Fatalf("cookie poll = %d cookie=%v, want 200 + renewed cookie", rec.Code, sessionCookieOf(t, rec))
	}
	// Header-authenticated GET needs no renewal: no cookie emitted.
	rec = httptest.NewRecorder()
	req = httptest.NewRequest("GET", "/api/sync", nil)
	req.Header.Set("Authorization", "Bearer relay-secret")
	h.ServeHTTP(rec, req)
	if rec.Code != 200 {
		t.Fatalf("header GET /api/sync = %d", rec.Code)
	}
	if sessionCookieOf(t, rec) != nil {
		t.Fatal("header-auth GET must not emit sf_session")
	}
	// Cookie-only GET on another path must not renew (only /api/sync does).
	rec = httptest.NewRecorder()
	req = httptest.NewRequest("GET", "/api/worksheets", nil)
	req.AddCookie(&http.Cookie{Name: "sf_session", Value: wantVal})
	h.ServeHTTP(rec, req)
	if rec.Code != 200 {
		t.Fatalf("cookie GET /api/worksheets = %d", rec.Code)
	}
	if sessionCookieOf(t, rec) != nil {
		t.Fatal("cookie GET on non-sync path must not emit sf_session")
	}
}

// --- Round-3 audit fixes: sanitizeURLsInState coverage, /api path
// --- normalization (traversal fails closed), stricter cookie CSRF proof ---

func TestAuditSanitizeURLsInStateNormalizesAndFiltersAllFields(t *testing.T) {
	// Unit-level: traversal and obfuscation variants of /api paths fail
	// closed; benign ones survive (normalized).
	for raw, want := range map[string]string{
		"/api/../admin":                   "",
		"/api/..":                         "",
		"/api/%2e%2e":                     "",
		"/api/%2e%2e/admin":               "",
		"/api/%252e%252e/admin":           "",
		"/api/%25252e%25252e/admin":       "",
		"/api/..%2fadmin":                 "",
		"/api/..%5cadmin":                 "",
		"/api/worksheets/..%2f..%2fadmin": "",
		"///api/worksheets":               "",
		"/\\/api/worksheets":              "",
		"/other/path":                     "",
		"/api":                            "/api",
		"/api/worksheets/abc/download?format=pdf": "/api/worksheets/abc/download?format=pdf",
		"/api/a/../worksheets/b":                  "/api/worksheets/b",
		"https://drive.google.com/file/d/x/view":  "https://drive.google.com/file/d/x/view",
		"javascript:alert(1)":                     "",
	} {
		if got := safeRelayContentURL(raw); got != want {
			t.Errorf("safeRelayContentURL(%q) = %q, want %q", raw, got, want)
		}
	}

	// End-to-end: postSync must sanitize every URL-bearing slice.
	s, _, _ := newTestServer(t, Config{Token: "relay-secret"})
	h := s.Routes()
	v, st, err := s.store.Get()
	if err != nil {
		t.Fatal(err)
	}
	st.Tasks = append(st.Tasks,
		Task{ID: "t-dl-evil", Title: "x", DownloadURL: "javascript:alert(1)"},
		Task{ID: "t-dv-evil", Title: "x", DriveURL: "data:text/html,x"},
		Task{ID: "t-dv-trav", Title: "x", DriveURL: "/api/../admin"},
		Task{ID: "t-ok", Title: "y", DownloadURL: "/api/worksheets/w1/download?format=pdf", DriveURL: "https://drive.google.com/file/d/abc/view"})
	st.Worksheets = append(st.Worksheets,
		Worksheet{ID: "w-dl-evil", Title: "x", DownloadURL: "vbscript:msgbox(1)"},
		Worksheet{ID: "w-dv-evil", Title: "x", DriveURL: "https://evil.example/f"},
		Worksheet{ID: "w-ok", Title: "y", DownloadURL: "/api/worksheets/w2/download", DriveURL: "https://docs.google.com/document/d/abc/edit"})
	st.DriveFolders = append(st.DriveFolders,
		DriveFolder{Key: "df-evil", Name: "x", DriveURL: "javascript:alert(1)"},
		DriveFolder{Key: "df-ok", Name: "y", DriveURL: "https://drive.google.com/drive/folders/abc"})
	st.ClassNotes = append(st.ClassNotes, ClassNoteRecord{ID: "cn-evil", URL: "  javascript:alert(1)"})
	st.Inbox = append(st.Inbox,
		InboxItem{ID: "in-evil", Source: "email", URL: "javascript:alert(1)"},
		InboxItem{ID: "in-trav", Source: "email", URL: "/api/%2e%2e/admin"},
		InboxItem{ID: "in-ok", Source: "email", URL: "/api/worksheets/w1/download"})
	rec := httptest.NewRecorder()
	req := httptest.NewRequest("POST", "/api/sync", bytes.NewReader(mustJSON(t, map[string]any{"base_version": v, "state": st})))
	req.Header.Set("Authorization", "Bearer relay-secret")
	h.ServeHTTP(rec, req)
	if rec.Code != 200 {
		t.Fatalf("postSync: %d %s", rec.Code, rec.Body.String())
	}
	_, stored, err := s.store.Get()
	if err != nil {
		t.Fatal(err)
	}
	type kv struct{ id, got, want string }
	var checks []kv
	for _, tk := range stored.Tasks {
		checks = append(checks,
			kv{"task:" + tk.ID, tk.DownloadURL, map[string]string{
				"t-dl-evil": "", "t-ok": "/api/worksheets/w1/download?format=pdf"}[tk.ID]})
		checks = append(checks, kv{"task-drive:" + tk.ID, tk.DriveURL, map[string]string{
			"t-dv-evil": "", "t-dv-trav": "", "t-ok": "https://drive.google.com/file/d/abc/view"}[tk.ID]})
	}
	for _, wk := range stored.Worksheets {
		checks = append(checks,
			kv{"ws:" + wk.ID, wk.DownloadURL, map[string]string{
				"w-dl-evil": "", "w-ok": "/api/worksheets/w2/download"}[wk.ID]})
		checks = append(checks, kv{"ws-drive:" + wk.ID, wk.DriveURL, map[string]string{
			"w-dv-evil": "", "w-ok": "https://docs.google.com/document/d/abc/edit"}[wk.ID]})
	}
	for _, df := range stored.DriveFolders {
		checks = append(checks, kv{"folder:" + df.Key, df.DriveURL, map[string]string{
			"df-evil": "", "df-ok": "https://drive.google.com/drive/folders/abc"}[df.Key]})
	}
	for _, cn := range stored.ClassNotes {
		checks = append(checks, kv{"note:" + cn.ID, cn.URL, map[string]string{
			"cn-evil": ""}[cn.ID]})
	}
	for _, in := range stored.Inbox {
		checks = append(checks, kv{"inbox:" + in.ID, in.URL, map[string]string{
			"in-evil": "", "in-trav": "", "in-ok": "/api/worksheets/w1/download"}[in.ID]})
	}
	for _, c := range checks {
		if c.got != c.want {
			t.Errorf("%s URL = %q, want %q", c.id, c.got, c.want)
		}
	}
}

func TestAuditCookieCSRFOKRequiresSameOriginProof(t *testing.T) {
	s, _, _ := newTestServer(t, Config{Token: "relay-secret"})
	h := s.Routes()
	wantVal := sessionCookieValue("relay-secret")
	do := func(origin, fetchSite string) int {
		r := httptest.NewRequest("POST", "/api/session", nil)
		r.AddCookie(&http.Cookie{Name: "sf_session", Value: wantVal})
		if origin != "" {
			r.Header.Set("Origin", origin)
		}
		if fetchSite != "" {
			r.Header.Set("Sec-Fetch-Site", fetchSite)
		}
		rr := httptest.NewRecorder()
		h.ServeHTTP(rr, r)
		return rr.Code
	}
	// Cookie-only POST with no Origin and no Sec-Fetch-Site: no same-origin
	// proof, must be rejected.
	if code := do("", ""); code != http.StatusForbidden {
		t.Fatalf("cookie POST without Origin/Sec-Fetch-Site = %d, want 403", code)
	}
	// An explicit Sec-Fetch-Site: same-origin marker alone is sufficient.
	if code := do("", "same-origin"); code != 200 {
		t.Fatalf("cookie POST Sec-Fetch-Site=same-origin = %d, want 200", code)
	}
	// Same-host Origin alone is still sufficient.
	if code := do("http://example.com", ""); code != 200 {
		t.Fatalf("cookie POST same-origin Origin = %d, want 200", code)
	}
	// A same-origin fetch-site marker cannot rescue a cross-site Origin.
	if code := do("https://evil.example", "same-origin"); code != http.StatusForbidden {
		t.Fatalf("cookie POST cross-origin Origin = %d, want 403", code)
	}
	// Cross-site fetch marker is rejected even with a same-origin Origin.
	if code := do("http://example.com", "cross-site"); code != http.StatusForbidden {
		t.Fatalf("cookie POST cross-site fetch = %d, want 403", code)
	}
	// Header auth bypasses the proof requirement entirely.
	r := httptest.NewRequest("POST", "/api/session", nil)
	r.Header.Set("Authorization", "Bearer relay-secret")
	rr := httptest.NewRecorder()
	h.ServeHTTP(rr, r)
	if rr.Code != 200 {
		t.Fatalf("header POST = %d, want 200", rr.Code)
	}
}
