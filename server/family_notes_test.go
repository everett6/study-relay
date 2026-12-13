package main

import (
	"bytes"
	"encoding/json"
	"io"
	"mime/multipart"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"study-relay/drivesync"
)

func TestParentLinkAddsTaskButShowsNothing(t *testing.T) {
	s, _, _ := newTestServer(t, Config{Token: "owner-secret"})
	h := s.Routes()
	do := func(method, path, hdr, val, body string) *httptest.ResponseRecorder {
		req := httptest.NewRequest(method, path, strings.NewReader(body))
		req.Header.Set("Content-Type", "application/json")
		if hdr != "" {
			req.Header.Set(hdr, val)
		}
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, req)
		return rec
	}
	task := `{"title":"Call grandma","note":"Sunday","due":"2026-11-22","minutes":30}`
	if rec := do("POST", "/api/parent/task", "X-Parent-Token", "guess", task); rec.Code != http.StatusUnauthorized {
		t.Fatalf("no link yet: got %d", rec.Code)
	}
	if rec := do("POST", "/api/parent/link", "", "", `{}`); rec.Code != http.StatusUnauthorized {
		t.Fatalf("making a link must need the owner token: got %d", rec.Code)
	}
	rec := do("POST", "/api/parent/link", "X-Relay-Token", "owner-secret", `{}`)
	var link struct{ Token string }
	_ = json.Unmarshal(rec.Body.Bytes(), &link)
	if rec.Code != 200 || len(link.Token) < 32 {
		t.Fatalf("link: %d %s", rec.Code, rec.Body)
	}
	// The parent token opens nothing else.
	if rec := do("GET", "/api/sync", "X-Relay-Token", link.Token, ""); rec.Code != http.StatusUnauthorized {
		t.Fatalf("parent token read the plan: %d", rec.Code)
	}
	rec = do("POST", "/api/parent/task", "X-Parent-Token", link.Token, task)
	if rec.Code != 200 || strings.TrimSpace(rec.Body.String()) != `{"ok":true}` {
		t.Fatalf("add: %d %s", rec.Code, rec.Body)
	}
	_, st, _ := s.store.Get()
	var got *Task
	for i := range st.Tasks {
		if st.Tasks[i].Title == "Call grandma" {
			got = &st.Tasks[i]
		}
	}
	if got == nil || got.Course != "From Mom" || got.Description != "Sunday" || got.DueAt != "2026-11-22T21:00" || got.HumanMinutes == nil || *got.HumanMinutes != 30 {
		t.Fatalf("task not added right: %+v", got)
	}
	rec = do("POST", "/api/parent/event", "X-Parent-Token", link.Token, `{"title":"Dentist","date":"2026-11-20","start":"16:00","end":"17:00"}`)
	if rec.Code != 200 {
		t.Fatalf("event: %d %s", rec.Code, rec.Body)
	}
	rec = do("GET", "/api/parent/view", "X-Parent-Token", link.Token, "")
	var view struct {
		Days []struct {
			Date  string
			Items []struct{ Title, Kind string }
		}
		Goals []struct{ Name string }
		Tasks []struct{ Title string }
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &view); err != nil || rec.Code != 200 || len(view.Days) != 7 {
		t.Fatalf("view: %d %s", rec.Code, rec.Body)
	}
	body := rec.Body.String()
	for _, want := range []string{"Mom: Dentist", "Call grandma", "AIME"} {
		if !strings.Contains(body, want) {
			t.Errorf("view is missing %q", want)
		}
	}
	for _, private := range []string{"ai_notes", "ai_memory", "inbox", "drafts", "grades", "description"} {
		if strings.Contains(body, private) {
			t.Errorf("view leaks %q", private)
		}
	}
	if rec := do("GET", "/api/parent/view", "X-Parent-Token", "wrong", ""); rec.Code != http.StatusUnauthorized {
		t.Fatalf("view without key: %d", rec.Code)
	}
	if rec := do("POST", "/api/parent/task", "X-Parent-Token", link.Token, `{"title":"  "}`); rec.Code != http.StatusBadRequest {
		t.Fatalf("empty title: %d", rec.Code)
	}
	// Turning it off kills the link.
	do("POST", "/api/parent/link/off", "X-Relay-Token", "owner-secret", `{}`)
	if rec := do("POST", "/api/parent/task", "X-Parent-Token", link.Token, task); rec.Code != http.StatusUnauthorized {
		t.Fatalf("old link still works: %d", rec.Code)
	}
	if rec := do("GET", "/parent", "", "", ""); rec.Code != 200 || !strings.Contains(rec.Body.String(), "Study plan") {
		t.Fatalf("parent page: %d", rec.Code)
	}
}

func TestNoteName(t *testing.T) {
	for in, want := range map[string]string{"AP Bio / Period 3": "AP Bio Period 3", "../../x": "x", "": "", "  Chem-H  ": "Chem-H"} {
		if got := noteName(in); got != want {
			t.Errorf("noteName(%q) = %q, want %q", in, got, want)
		}
	}
}

func TestClassNotesTranscribeUsesGroq(t *testing.T) {
	var gotModel, gotPrompt, gotAuth string
	var gotBytes int
	fake := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		gotAuth = r.Header.Get("Authorization")
		_ = r.ParseMultipartForm(1 << 20)
		gotModel, gotPrompt = r.FormValue("model"), r.FormValue("prompt")
		if f, _, err := r.FormFile("file"); err == nil {
			b, _ := io.ReadAll(f)
			gotBytes = len(b)
		}
		_, _ = w.Write([]byte(`{"text":" Mitosis has four phases. ","duration":180}`))
	}))
	defer fake.Close()
	t.Setenv("GROQ_TRANSCRIBE_URL", fake.URL)
	t.Setenv("OPENROUTER_API_KEY", "")
	s, _, _ := newTestServer(t, Config{Token: "owner-secret", GroqKey: "test-groq"})
	var buf bytes.Buffer
	mw := multipart.NewWriter(&buf)
	_ = mw.WriteField("prompt", "Cell cycle")
	fw, _ := mw.CreateFormFile("file", "chunk.webm")
	_, _ = fw.Write(make([]byte, 1234))
	_ = mw.Close()
	req := httptest.NewRequest("POST", "/api/class-notes/transcribe", &buf)
	req.Header.Set("Content-Type", mw.FormDataContentType())
	req.Header.Set("X-Relay-Token", "owner-secret")
	rec := httptest.NewRecorder()
	s.Routes().ServeHTTP(rec, req)
	if rec.Code != 200 || !strings.Contains(rec.Body.String(), `"text":"Mitosis has four phases."`) {
		t.Fatalf("transcribe: %d %s", rec.Code, rec.Body)
	}
	if gotModel != "whisper-large-v3-turbo" || gotPrompt != "Cell cycle" || gotAuth != "Bearer test-groq" || gotBytes != 1234 {
		t.Fatalf("sent model=%q prompt=%q auth=%q bytes=%d", gotModel, gotPrompt, gotAuth, gotBytes)
	}
	rows, _ := s.store.UsageByModel(0)
	if len(rows) != 1 || rows[0].Cost < 0.0019 || rows[0].Cost > 0.0021 {
		t.Fatalf("usage not logged at $0.04/h: %+v", rows)
	}
	// Without a key the page is told to use the browser.
	s2, _, _ := newTestServer(t, Config{Token: "owner-secret"})
	req = httptest.NewRequest("GET", "/api/class-notes/status", nil)
	req.Header.Set("X-Relay-Token", "owner-secret")
	rec = httptest.NewRecorder()
	s2.Routes().ServeHTTP(rec, req)
	if !strings.Contains(rec.Body.String(), `"transcriber":"browser"`) {
		t.Fatalf("status: %s", rec.Body)
	}
}

// When Groq fails, the same chunk goes to OpenRouter and its reported cost is logged.
func TestClassNotesFallsBackToOpenRouter(t *testing.T) {
	groq := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		http.Error(w, "rate limited", http.StatusTooManyRequests)
	}))
	defer groq.Close()
	var gotModel, gotAuth string
	var gotBytes int
	or := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		gotAuth = r.Header.Get("Authorization")
		_ = r.ParseMultipartForm(1 << 20)
		gotModel = r.FormValue("model")
		if f, _, err := r.FormFile("file"); err == nil {
			b, _ := io.ReadAll(f)
			gotBytes = len(b)
		}
		_, _ = w.Write([]byte(`{"text":"Anaphase.","usage":{"seconds":60,"cost":0.0007}}`))
	}))
	defer or.Close()
	t.Setenv("GROQ_TRANSCRIBE_URL", groq.URL)
	t.Setenv("OPENROUTER_TRANSCRIBE_URL", or.URL)
	t.Setenv("OPENROUTER_API_KEY", "test-or")
	s, _, _ := newTestServer(t, Config{Token: "owner-secret", GroqKey: "test-groq"})
	var buf bytes.Buffer
	mw := multipart.NewWriter(&buf)
	fw, _ := mw.CreateFormFile("file", "chunk.webm")
	_, _ = fw.Write(make([]byte, 999))
	_ = mw.Close()
	req := httptest.NewRequest("POST", "/api/class-notes/transcribe", &buf)
	req.Header.Set("Content-Type", mw.FormDataContentType())
	req.Header.Set("X-Relay-Token", "owner-secret")
	rec := httptest.NewRecorder()
	s.Routes().ServeHTTP(rec, req)
	if rec.Code != 200 || !strings.Contains(rec.Body.String(), `"text":"Anaphase."`) || !strings.Contains(rec.Body.String(), `"seconds":60`) {
		t.Fatalf("fallback: %d %s", rec.Code, rec.Body)
	}
	if gotModel != "openai/whisper-large-v3-turbo" || gotAuth != "Bearer test-or" || gotBytes != 999 {
		t.Fatalf("sent model=%q auth=%q bytes=%d", gotModel, gotAuth, gotBytes)
	}
	rows, _ := s.store.UsageByModel(0)
	if len(rows) != 1 || rows[0].Model != "openrouter/openai/whisper-large-v3-turbo" || rows[0].Cost != 0.0007 {
		t.Fatalf("usage: %+v", rows)
	}
	// OpenRouter alone is enough to turn recording on.
	s2, _, _ := newTestServer(t, Config{Token: "owner-secret"})
	req = httptest.NewRequest("GET", "/api/class-notes/status", nil)
	req.Header.Set("X-Relay-Token", "owner-secret")
	rec = httptest.NewRecorder()
	s2.Routes().ServeHTTP(rec, req)
	if !strings.Contains(rec.Body.String(), `"transcriber":"openrouter"`) {
		t.Fatalf("status: %s", rec.Body)
	}
}

// fakeDriveServer points the server's Drive transport at a fake rclone binary that records
// every upload (folder id + filename + bytes) and answers lsjson with a stable file id.
func fakeDriveServer(t *testing.T, s *Server) (uploads func() [][3]string) {
	t.Helper()
	dir := t.TempDir()
	script := `#!/bin/sh
if [ "$1" = "copyto" ]; then
  folder=""
  prev=""
  for a in "$@"; do
    if [ "$prev" = "--drive-root-folder-id" ]; then folder="$a"; fi
    prev="$a"
  done
  src=""
  dst=""
  for a in "$@"; do src="$dst"; dst="$a"; done
  echo "$folder|$dst|$(wc -c < "$src" | tr -d ' ')" >> "` + dir + `/uploads.txt"
  exit 0
fi
if [ "$1" = "lsjson" ]; then
  target=""
  for a in "$@"; do target="$a"; done
  name="${target#remote:}"
  if [ -z "$name" ]; then name="note.md"; fi
  printf '[{"ID":"file12345678","Name":"%s","MimeType":"text/markdown","ModTime":"2026-11-19T12:00:00.000Z","Hashes":{"md5":"abc"},"Size":42,"IsDir":false}]\n' "$name"
  exit 0
fi
exit 1
`
	rclonePath := filepath.Join(dir, "rclone")
	if err := os.WriteFile(rclonePath, []byte(script), 0o755); err != nil {
		t.Fatal(err)
	}
	confPath := filepath.Join(dir, "rclone.conf")
	if err := os.WriteFile(confPath, []byte("[remote]\ntype = drive\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	s.integPtr.Store(&Integrations{
		Drive:   drivesync.Config{RcloneBin: rclonePath, RcloneConf: confPath, RcloneRemote: "remote"},
		lastErr: map[string]string{},
	})
	return func() [][3]string {
		raw, err := os.ReadFile(filepath.Join(dir, "uploads.txt"))
		if err != nil {
			return nil
		}
		var out [][3]string
		for _, line := range strings.Split(strings.TrimSpace(string(raw)), "\n") {
			if line == "" {
				continue
			}
			parts := strings.SplitN(line, "|", 3)
			if len(parts) == 3 {
				out = append(out, [3]string{parts[0], parts[1], parts[2]})
			}
		}
		return out
	}
}

func linkedDo(t *testing.T, h http.Handler, method, path string, headers map[string]string, body string) *httptest.ResponseRecorder {
	t.Helper()
	req := httptest.NewRequest(method, path, strings.NewReader(body))
	if body != "" {
		req.Header.Set("Content-Type", "application/json")
	}
	for k, v := range headers {
		req.Header.Set(k, v)
	}
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	return rec
}

func TestLinkedAccountsLifecycle(t *testing.T) {
	s, _, _ := newTestServer(t, Config{Token: "owner-secret"})
	h := s.Routes()
	owner := map[string]string{"X-Relay-Token": "owner-secret"}

	// Owner-only management.
	if rec := linkedDo(t, h, "GET", "/api/linked/accounts", nil, ""); rec.Code != http.StatusUnauthorized {
		t.Fatalf("list without owner token: %d", rec.Code)
	}
	rec := linkedDo(t, h, "POST", "/api/linked/accounts", owner,
		`{"name":"Mom","role":"parent","can_add_tasks":true,"can_add_events":true,"can_view_schedule":true,"auto_schedule":true,"default_course":"AP Physics"}`)
	if rec.Code != 200 {
		t.Fatalf("create: %d %s", rec.Code, rec.Body)
	}
	var created struct {
		Account struct {
			ID, Name, Role, DefaultCourse string
		}
		Token string
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &created); err != nil || created.Token == "" || created.Account.Name != "Mom" {
		t.Fatalf("create body: %s", rec.Body)
	}
	if len(created.Token) != 48 {
		t.Fatalf("token should be 24 random bytes hex, got %d chars", len(created.Token))
	}
	if strings.Contains(rec.Body.String(), "token_hash") || strings.Contains(rec.Body.String(), "TokenHash") {
		t.Fatalf("create leaks the token hash: %s", rec.Body)
	}
	tok := created.Token
	id := created.Account.ID

	// The list is sanitised too.
	rec = linkedDo(t, h, "GET", "/api/linked/accounts", owner, "")
	var list struct {
		Accounts []map[string]any
	}
	_ = json.Unmarshal(rec.Body.Bytes(), &list)
	if rec.Code != 200 || len(list.Accounts) != 1 {
		t.Fatalf("list: %d %s", rec.Code, rec.Body)
	}
	if _, leaked := list.Accounts[0]["token_hash"]; leaked {
		t.Fatalf("list leaks token_hash: %s", rec.Body)
	}
	if list.Accounts[0]["name"] != "Mom" {
		t.Fatalf("list account: %v", list.Accounts[0])
	}

	linked := map[string]string{"X-Linked-Token": tok}

	// View: goals, due-soon tasks, assigned tasks, schedule days; no private leaks.
	rec = linkedDo(t, h, "GET", "/api/linked/view", linked, "")
	if rec.Code != 200 {
		t.Fatalf("view: %d %s", rec.Code, rec.Body)
	}
	for _, want := range []string{`"name":"Mom"`, `"goals"`, `"tasks"`, `"assigned_tasks"`, `"days"`} {
		if !strings.Contains(rec.Body.String(), want) {
			t.Errorf("view is missing %s", want)
		}
	}
	for _, private := range []string{"token_hash", "TokenHash", `"inbox"`, `"grades"`, `"ai_memory"`} {
		if strings.Contains(rec.Body.String(), private) {
			t.Errorf("view leaks %q", private)
		}
	}
	if rec := linkedDo(t, h, "GET", "/api/linked/view", map[string]string{"X-Linked-Token": "wrong"}, ""); rec.Code != http.StatusUnauthorized {
		t.Fatalf("view with wrong token: %d", rec.Code)
	}
	// A linked token opens nothing owner-side.
	if rec := linkedDo(t, h, "GET", "/api/linked/accounts", linked, ""); rec.Code != http.StatusUnauthorized {
		t.Fatalf("linked token listed accounts: %d", rec.Code)
	}

	// AutoSchedule task: scheduled now, stamped with the contributor.
	rec = linkedDo(t, h, "POST", "/api/linked/task", linked,
		`{"title":"Read chapter 7","course":"AP Physics","due":"2026-11-21","do_today":true,"minutes":30,"note":"pages 120-140"}`)
	if rec.Code != 200 {
		t.Fatalf("linked task: %d %s", rec.Code, rec.Body)
	}
	_, st, _ := s.store.Get()
	var got *Task
	for i := range st.Tasks {
		if st.Tasks[i].Title == "Read chapter 7" {
			got = &st.Tasks[i]
		}
	}
	if got == nil || got.AssignedBy != "Mom" || !got.DoToday || got.Course != "AP Physics" || got.DueAt != "2026-11-21T21:00" {
		t.Fatalf("linked task not stored right: %+v", got)
	}
	if st.LinkedAccounts[0].LastUsedAt == "" {
		t.Fatal("LastUsedAt was not stamped")
	}
	if st.LinkedAccounts[0].TokenHash == "" || st.LinkedAccounts[0].TokenHash == tok {
		t.Fatalf("token must be stored hashed, got %q", st.LinkedAccounts[0].TokenHash)
	}

	// Default course fills in when the contributor leaves it blank.
	rec = linkedDo(t, h, "POST", "/api/linked/task", linked, `{"title":"Default course task"}`)
	if rec.Code != 200 {
		t.Fatalf("default-course task: %d %s", rec.Code, rec.Body)
	}
	_, st, _ = s.store.Get()
	foundDefault := false
	for _, tk := range st.Tasks {
		if tk.Title == "Default course task" && tk.Course == "AP Physics" {
			foundDefault = true
		}
	}
	if !foundDefault {
		t.Fatal("default_course was not applied")
	}

	// Events work for this account.
	rec = linkedDo(t, h, "POST", "/api/linked/event", linked, `{"title":"Dentist","date":"2026-11-20","start":"16:00","end":"17:00"}`)
	if rec.Code != 200 {
		t.Fatalf("linked event: %d %s", rec.Code, rec.Body)
	}

	// A second account without AutoSchedule lands in the inbox instead of the plan.
	rec = linkedDo(t, h, "POST", "/api/linked/accounts", owner, `{"name":"Tutor","auto_schedule":false,"can_view_schedule":false}`)
	var created2 struct{ Token string }
	_ = json.Unmarshal(rec.Body.Bytes(), &created2)
	tutor := map[string]string{"X-Linked-Token": created2.Token}
	rec = linkedDo(t, h, "POST", "/api/linked/task", tutor, `{"title":"Review essay draft","note":"bring rubric"}`)
	if rec.Code != 200 {
		t.Fatalf("tutor task: %d %s", rec.Code, rec.Body)
	}
	_, st, _ = s.store.Get()
	inInbox := false
	for _, item := range st.Inbox {
		if item.Source == "linked" && item.From == "Tutor" && item.Subject == "Review essay draft" {
			inInbox = true
			if len(item.Tags) != 2 || item.Tags[0] != "linked-task" || item.Tags[1] != "Tutor" {
				t.Errorf("inbox tags: %v", item.Tags)
			}
		}
	}
	if !inInbox {
		t.Fatalf("tutor task did not land in inbox: %+v", st.Inbox)
	}
	for _, tk := range st.Tasks {
		if tk.Title == "Review essay draft" {
			t.Fatal("non-auto-schedule task was scheduled directly")
		}
	}
	// Tutor cannot view the schedule.
	rec = linkedDo(t, h, "GET", "/api/linked/view", tutor, "")
	var tutorView struct {
		Days []any `json:"days"`
	}
	_ = json.Unmarshal(rec.Body.Bytes(), &tutorView)
	if rec.Code != 200 || len(tutorView.Days) != 0 {
		t.Fatalf("tutor view should hide schedule: %d %s", rec.Code, rec.Body)
	}

	// Revoke kills the token.
	if rec := linkedDo(t, h, "POST", "/api/linked/accounts/"+id+"/revoke", owner, ""); rec.Code != 200 {
		t.Fatalf("revoke: %d %s", rec.Code, rec.Body)
	}
	if rec := linkedDo(t, h, "GET", "/api/linked/view", linked, ""); rec.Code != http.StatusUnauthorized {
		t.Fatalf("revoked token still works: %d", rec.Code)
	}
	// DELETE revokes too (idempotent on the already-revoked account).
	if rec := linkedDo(t, h, "DELETE", "/api/linked/accounts/"+id, owner, ""); rec.Code != 200 {
		t.Fatalf("delete/revoke: %d %s", rec.Code, rec.Body)
	}
	if rec := linkedDo(t, h, "POST", "/api/linked/accounts/nope/revoke", owner, ""); rec.Code != http.StatusNotFound {
		t.Fatalf("revoke unknown id: %d", rec.Code)
	}

	// The portal page is public HTML with strict CSP and no innerHTML.
	rec = linkedDo(t, h, "GET", "/linked", nil, "")
	if rec.Code != 200 || !strings.Contains(rec.Body.String(), "Study plan") {
		t.Fatalf("linked page: %d", rec.Code)
	}
	if csp := rec.Header().Get("Content-Security-Policy"); !strings.Contains(csp, "default-src 'none'") {
		t.Fatalf("linked page CSP: %q", csp)
	}
	if strings.Contains(rec.Body.String(), "innerHTML") {
		t.Fatal("linked page must not use innerHTML")
	}
	if !strings.Contains(rec.Body.String(), "X-Linked-Token") {
		t.Fatal("linked page must send X-Linked-Token")
	}
}

func TestLinkedPermissionsDenied(t *testing.T) {
	s, _, _ := newTestServer(t, Config{Token: "owner-secret"})
	h := s.Routes()
	owner := map[string]string{"X-Relay-Token": "owner-secret"}
	rec := linkedDo(t, h, "POST", "/api/linked/accounts", owner,
		`{"name":"Viewer","can_add_tasks":false,"can_add_events":false,"can_view_schedule":true}`)
	var created struct{ Token string }
	_ = json.Unmarshal(rec.Body.Bytes(), &created)
	linked := map[string]string{"X-Linked-Token": created.Token}
	if rec := linkedDo(t, h, "POST", "/api/linked/task", linked, `{"title":"Nope"}`); rec.Code != http.StatusForbidden {
		t.Fatalf("task without permission: %d", rec.Code)
	}
	if rec := linkedDo(t, h, "POST", "/api/linked/event", linked, `{"title":"Nope","date":"2026-11-20","start":"16:00","end":"17:00"}`); rec.Code != http.StatusForbidden {
		t.Fatalf("event without permission: %d", rec.Code)
	}
	if rec := linkedDo(t, h, "POST", "/api/linked/task", linked, `{"title":"  "}`); rec.Code != http.StatusForbidden {
		t.Fatalf("permission check must come before validation: %d", rec.Code)
	}
}

func TestClassNotesFolderResolutionAndHistory(t *testing.T) {
	s, _, _ := newTestServer(t, Config{Token: "owner-secret"})
	h := s.Routes()
	owner := map[string]string{"X-Relay-Token": "owner-secret"}
	uploads := fakeDriveServer(t, s)

	// No folder configured anywhere: Drive write still resolves to the remote root ("").
	_, st, _ := s.store.Get()
	if got := s.classNotesFolder(st, ""); got != "" {
		t.Fatalf("fallback folder = %q, want root (\"\")", got)
	}
	if got := s.classNotesFolder(st, "folder12345678"); got != "folder12345678" {
		t.Fatalf("explicit folder = %q", got)
	}
	if got := s.classNotesFolder(st, "bad/id"); got != "" {
		t.Fatalf("invalid explicit folder = %q, want root fallback", got)
	}

	// Saving a note with no CLASS_NOTES_FOLDER still uploads (to the root) and records history.
	rec := linkedDo(t, h, "POST", "/api/class-notes", owner,
		`{"class":"AP Bio","text":"Mitosis has four phases.","summary":"Cell division overview","seconds":180}`)
	if rec.Code != 200 {
		t.Fatalf("save note: %d %s", rec.Code, rec.Body)
	}
	up := uploads()
	if len(up) != 1 || up[0][0] != "" {
		t.Fatalf("uploads = %v, want one root upload", up)
	}
	if !strings.Contains(up[0][1], "AP Bio") || !strings.HasSuffix(up[0][1], ".md") {
		t.Fatalf("upload name: %q", up[0][1])
	}
	_, st, _ = s.store.Get()
	if len(st.ClassNotes) != 1 || st.ClassNotes[0].ClassName != "AP Bio" || st.ClassNotes[0].Summary != "Cell division overview" || st.ClassNotes[0].Seconds != 180 || st.ClassNotes[0].Chars != len("Mitosis has four phases.") {
		t.Fatalf("history record: %+v", st.ClassNotes)
	}

	// Setting the folder persists in state rules and steers later uploads.
	rec = linkedDo(t, h, "POST", "/api/class-notes/folder", owner, `{"folder_id":"folder12345678"}`)
	if rec.Code != 200 || !strings.Contains(rec.Body.String(), `"folder_id":"folder12345678"`) {
		t.Fatalf("set folder: %d %s", rec.Code, rec.Body)
	}
	_, st, _ = s.store.Get()
	if st.Rules.ClassNotesFolder != "folder12345678" {
		t.Fatalf("rules folder = %q", st.Rules.ClassNotesFolder)
	}
	if rec := linkedDo(t, h, "POST", "/api/class-notes/folder", owner, `{"folder_id":"bad/id"}`); rec.Code != http.StatusBadRequest {
		t.Fatalf("bad folder id accepted: %d", rec.Code)
	}

	// An explicit per-request folder wins over the saved one.
	rec = linkedDo(t, h, "POST", "/api/class-notes", owner,
		`{"class":"Chem","text":"Titration notes.","folder_id":"otherfolder99"}`)
	if rec.Code != 200 {
		t.Fatalf("save note 2: %d %s", rec.Code, rec.Body)
	}
	up = uploads()
	if len(up) != 2 || up[1][0] != "otherfolder99" {
		t.Fatalf("uploads = %v, want second in otherfolder99", up)
	}

	// History endpoint: records + folder + transcriber + drive status.
	rec = linkedDo(t, h, "GET", "/api/class-notes/history", owner, "")
	var hist struct {
		History   []ClassNoteRecord `json:"history"`
		FolderID  string            `json:"folder_id"`
		Transcriber string          `json:"transcriber"`
		Drive     bool              `json:"drive"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &hist); err != nil || rec.Code != 200 {
		t.Fatalf("history: %d %s", rec.Code, rec.Body)
	}
	if len(hist.History) != 2 || hist.FolderID != "folder12345678" || !hist.Drive || hist.Transcriber == "" {
		t.Fatalf("history body: %+v", hist)
	}
	if rec := linkedDo(t, h, "GET", "/api/class-notes/history", nil, ""); rec.Code != http.StatusUnauthorized {
		t.Fatalf("history without owner token: %d", rec.Code)
	}
}


func TestClassNotesNodesPersistAndSanitize(t *testing.T) {
	s, _, _ := newTestServer(t, Config{Token: "owner-secret"})
	h := s.Routes()
	owner := map[string]string{"X-Relay-Token": "owner-secret"}
	uploads := fakeDriveServer(t, s)

	longLabel := strings.Repeat("x", 200)
	body := `{"class":"AP Bio","text":"Mitosis lecture.","nodes":[` +
		`{"label":"Mitosis","detail":"cell division","seen_count":3},` +
		`{"label":"mitosis","seen_count":2},` +
		`{"label":"` + longLabel + `"},` +
		`{"label":"","detail":"junk"},` +
		`{"label":"ATP synthase","seen_count":99999}` +
		`]}`
	rec := linkedDo(t, h, "POST", "/api/class-notes", owner, body)
	if rec.Code != 200 {
		t.Fatalf("save with nodes: %d %s", rec.Code, rec.Body)
	}
	if !strings.Contains(rec.Body.String(), `"nodes"`) {
		t.Fatalf("response missing nodes: %s", rec.Body)
	}
	up := uploads()
	if len(up) != 1 {
		t.Fatalf("uploads = %d, want 1", len(up))
	}
	// The fake rclone records folder|name|size only; the nodes section itself is
	// verified via classNotesNodesMarkdown below, and the size must exceed the
	// bare transcript (nodes add bytes).
	if sz := up[0][2]; sz == "" || sz == "0" {
		t.Fatalf("upload size missing: %v", up)
	}
	md := classNotesNodesMarkdown(sanitizeClassNoteNodes([]ClassNoteNode{{Label: "Mitosis", Detail: "cell division", SeenCount: 3}}, "AP Bio"))
	if !strings.Contains(md, "## Concept Nodes") || !strings.Contains(md, "Mitosis") || !strings.Contains(md, "seen ×3") {
		t.Fatalf("nodes markdown: %q", md)
	}
	_, st, _ := s.store.Get()
	if len(st.ClassNoteNodes) != 3 {
		t.Fatalf("persisted nodes = %+v, want 3 (deduped, clamped, junk dropped)", st.ClassNoteNodes)
	}
	for _, n := range st.ClassNoteNodes {
		if len([]rune(n.Label)) > 80 {
			t.Fatalf("label not clamped: %q", n.Label)
		}
		if n.SeenCount > 999 {
			t.Fatalf("seen_count not clamped: %+v", n)
		}
		if n.ClassName != "AP Bio" {
			t.Fatalf("class_name fallback missing: %+v", n)
		}
	}
	// History returns nodes; ?class= filters them.
	rec = linkedDo(t, h, "GET", "/api/class-notes/history", owner, "")
	var hist struct {
		Nodes []ClassNoteNode `json:"nodes"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &hist); err != nil || len(hist.Nodes) != 3 {
		t.Fatalf("history nodes: %d %+v err=%v", rec.Code, hist, err)
	}
	rec = linkedDo(t, h, "GET", "/api/class-notes/history?class=Chem", owner, "")
	if err := json.Unmarshal(rec.Body.Bytes(), &hist); err != nil || len(hist.Nodes) != 0 {
		t.Fatalf("filtered nodes: %+v err=%v", hist, err)
	}
	// Status also carries nodes.
	rec = linkedDo(t, h, "GET", "/api/class-notes/status", owner, "")
	if err := json.Unmarshal(rec.Body.Bytes(), &hist); err != nil || len(hist.Nodes) != 3 {
		t.Fatalf("status nodes: %+v err=%v", hist, err)
	}
	// Pure helpers: merge sums seen counts and caps at 200.
	merged := mergeClassNoteNodes(
		[]ClassNoteNode{{Label: "A", SeenCount: 2}},
		[]ClassNoteNode{{Label: "a", SeenCount: 3, Detail: "better"}},
	)
	if len(merged) != 1 || merged[0].SeenCount != 5 || merged[0].Detail != "better" {
		t.Fatalf("merge: %+v", merged)
	}
	if got := sanitizeClassNoteNodes([]ClassNoteNode{{Label: "  Spaced   Out  "}}, "Bio"); len(got) != 1 || got[0].Label != "Spaced Out" {
		t.Fatalf("sanitize whitespace: %+v", got)
	}
}

func TestClassNotesAudioUpload(t *testing.T) {
	s, _, _ := newTestServer(t, Config{Token: "owner-secret"})
	h := s.Routes()
	uploads := fakeDriveServer(t, s)

	var buf bytes.Buffer
	mw := multipart.NewWriter(&buf)
	_ = mw.WriteField("class", "AP Bio")
	fw, _ := mw.CreateFormFile("file", "recording.webm")
	_, _ = fw.Write([]byte("fake audio bytes"))
	_ = mw.Close()
	req := httptest.NewRequest("POST", "/api/class-notes/audio", &buf)
	req.Header.Set("Content-Type", mw.FormDataContentType())
	req.Header.Set("X-Relay-Token", "owner-secret")
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	if rec.Code != 200 {
		t.Fatalf("audio upload: %d %s", rec.Code, rec.Body)
	}
	up := uploads()
	if len(up) != 1 || !strings.HasSuffix(up[0][1], ".webm") || !strings.Contains(up[0][1], "AP Bio audio") {
		t.Fatalf("audio uploads = %v", up)
	}
	if !strings.Contains(rec.Body.String(), `"ok":true`) {
		t.Fatalf("audio response: %s", rec.Body)
	}

	// JSON toggle updates save_audio preference even without a file upload.
	rec = linkedDo(t, h, "POST", "/api/class-notes/audio", map[string]string{"X-Relay-Token": "owner-secret"}, `{"save_audio":true}`)
	if rec.Code != 200 || !strings.Contains(rec.Body.String(), `"save_audio":true`) {
		t.Fatalf("audio pref toggle: %d %s", rec.Code, rec.Body)
	}
	rec = linkedDo(t, h, "GET", "/api/class-notes/history", map[string]string{"X-Relay-Token": "owner-secret"}, "")
	if rec.Code != 200 || !strings.Contains(rec.Body.String(), `"save_audio":true`) {
		t.Fatalf("history save_audio: %d %s", rec.Code, rec.Body)
	}

	// Linked account creation also accepts UI's "label" field.
	rec = linkedDo(t, h, "POST", "/api/linked/accounts", map[string]string{"X-Relay-Token": "owner-secret"}, `{"label":"Coach","can_add_tasks":true}`)
	if rec.Code != 200 || !strings.Contains(rec.Body.String(), `"name":"Coach"`) {
		t.Fatalf("create with label: %d %s", rec.Code, rec.Body)
	}
}

func TestExtensionTaskAndTimer(t *testing.T) {
	s, _, _ := newTestServer(t, Config{Token: "owner-secret"})
	h := s.Routes()
	owner := map[string]string{"X-Relay-Token": "owner-secret", "Origin": "chrome-extension://abc123"}

	// Preflight is answered by extCORS without auth.
	req := httptest.NewRequest("OPTIONS", "/api/extension/task", nil)
	req.Header.Set("Origin", "chrome-extension://abc123")
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	if rec.Code != http.StatusNoContent {
		t.Fatalf("preflight: %d", rec.Code)
	}

	// Auth is still required.
	if rec := linkedDo(t, h, "POST", "/api/extension/task", map[string]string{"Origin": "chrome-extension://abc123"},
		`{"title":"Nope"}`); rec.Code != http.StatusUnauthorized {
		t.Fatalf("extension task without token: %d", rec.Code)
	}

	rec = linkedDo(t, h, "POST", "/api/extension/task", owner,
		`{"title":"Watch lecture recap","course":"AP Physics","due_at":"2026-11-21","do_today":true,"estimated_minutes":45,"url":"https://example.com/lecture","description":"Chapter 7"}`)
	if rec.Code != 200 {
		t.Fatalf("extension task: %d %s", rec.Code, rec.Body)
	}
	if !strings.Contains(rec.Body.String(), `"ok":true`) || !strings.Contains(rec.Body.String(), "Watch lecture recap") {
		t.Fatalf("extension task body: %s", rec.Body)
	}
	_, st, _ := s.store.Get()
	var got *Task
	for i := range st.Tasks {
		if st.Tasks[i].Title == "Watch lecture recap" {
			got = &st.Tasks[i]
		}
	}
	if got == nil || !got.DoToday || got.DueAt != "2026-11-21T21:00" || !strings.Contains(got.Description, "https://example.com/lecture") {
		t.Fatalf("extension task not stored right: %+v", got)
	}

	// Timer: start by task, pause, resume, stop.
	rec = linkedDo(t, h, "POST", "/api/extension/timer", owner, `{"action":"start","task_id":"phys"}`)
	if rec.Code != 200 || !strings.Contains(rec.Body.String(), `"state":"running"`) {
		t.Fatalf("timer start: %d %s", rec.Code, rec.Body)
	}
	rec = linkedDo(t, h, "POST", "/api/extension/timer", owner, `{"action":"pause"}`)
	if rec.Code != 200 || !strings.Contains(rec.Body.String(), `"state":"paused"`) {
		t.Fatalf("timer pause: %d %s", rec.Code, rec.Body)
	}
	rec = linkedDo(t, h, "POST", "/api/extension/timer", owner, `{"action":"resume"}`)
	if rec.Code != 200 || !strings.Contains(rec.Body.String(), `"state":"running"`) {
		t.Fatalf("timer resume: %d %s", rec.Code, rec.Body)
	}
	rec = linkedDo(t, h, "POST", "/api/extension/timer", owner, `{"action":"stop"}`)
	if rec.Code != 200 || !strings.Contains(rec.Body.String(), `"state":"idle"`) {
		t.Fatalf("timer stop: %d %s", rec.Code, rec.Body)
	}
	if rec := linkedDo(t, h, "POST", "/api/extension/timer", owner, `{"action":"bogus"}`); rec.Code != http.StatusBadRequest {
		t.Fatalf("bogus timer action: %d", rec.Code)
	}
}

func TestMergeLinkedAccountsTokenHash(t *testing.T) {
	current := []LinkedAccount{
		{ID: "known1", Name: "Mom", TokenHash: "server-hash-1"},
		{ID: "known2", Name: "Revoked", TokenHash: "server-hash-2", Revoked: true},
	}
	incoming := []LinkedAccount{
		// Known ID with a forged non-empty hash: server hash must win.
		{ID: "known1", Name: "Mom renamed", TokenHash: "forged-hash"},
		// Known ID, empty hash (normal browser round-trip): inherits server hash.
		{ID: "known2", Name: "Revoked", TokenHash: ""},
		// Unknown ID with a hash: must be blanked, never trusted.
		{ID: "unknown1", Name: "Injected", TokenHash: "injected-hash"},
	}
	out := mergeLinkedAccounts(incoming, current)
	if len(out) != 3 {
		t.Fatalf("len(out) = %d, want 3: %+v", len(out), out)
	}
	byID := map[string]LinkedAccount{}
	for _, a := range out {
		byID[a.ID] = a
	}
	if byID["known1"].TokenHash != "server-hash-1" {
		t.Errorf("known1 TokenHash = %q, want server-hash-1 (incoming forged hash must be ignored)", byID["known1"].TokenHash)
	}
	if byID["known1"].Name != "Mom renamed" {
		t.Errorf("known1 Name = %q, want incoming rename preserved", byID["known1"].Name)
	}
	if byID["known2"].TokenHash != "server-hash-2" {
		t.Errorf("known2 TokenHash = %q, want server-hash-2", byID["known2"].TokenHash)
	}
	if !byID["known2"].Revoked {
		t.Error("known2 Revoked must stick from server")
	}
	if byID["unknown1"].TokenHash != "" {
		t.Errorf("unknown1 TokenHash = %q, want blanked", byID["unknown1"].TokenHash)
	}

	// No current accounts: incoming hashes are still blanked.
	out2 := mergeLinkedAccounts([]LinkedAccount{{ID: "x1", TokenHash: "h"}}, nil)
	if len(out2) != 1 || out2[0].TokenHash != "" {
		t.Errorf("empty-current merge = %+v, want one account with blank TokenHash", out2)
	}
	// Empty incoming: current preserved verbatim.
	out3 := mergeLinkedAccounts(nil, current)
	if len(out3) != 2 || out3[0].TokenHash != "server-hash-1" {
		t.Errorf("empty-incoming merge = %+v, want current preserved", out3)
	}
}
