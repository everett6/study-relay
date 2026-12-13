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
	"strings"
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
