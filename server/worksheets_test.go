package main

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"sync"
	"testing"
)

// fakeDrive is an in-memory Google Drive v3 API good enough for the sync tests:
// list a folder, download media, and create/patch uploads.
type fakeDrive struct {
	mu      sync.Mutex
	files   map[string]map[string]any // id -> metadata+md5
	bodies  map[string][]byte         // id -> content
	seq     int
	uploads int
}

func newFakeDrive() *fakeDrive {
	return &fakeDrive{files: map[string]map[string]any{}, bodies: map[string][]byte{}}
}

func (f *fakeDrive) add(id, name, mime, md5 string, body []byte, parents []string) {
	f.files[id] = map[string]any{
		"id": id, "name": name, "mimeType": mime, "md5Checksum": md5,
		"modifiedTime": "2026-11-19T12:00:00.000Z", "size": fmt.Sprintf("%d", len(body)),
		"webViewLink": "https://drive.google.com/file/d/" + id + "/view", "parents": parents,
	}
	f.bodies[id] = body
}

func (f *fakeDrive) edit(id string, body []byte) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.bodies[id] = body
	m := f.files[id]
	m["md5Checksum"] = fmt.Sprintf("md5-%d", len(body))
	m["modifiedTime"] = "2026-11-20T09:30:00.000Z"
	m["size"] = fmt.Sprintf("%d", len(body))
}

func (f *fakeDrive) handler(t *testing.T) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		p := r.URL.Path
		switch {
		case r.Method == "GET" && p == "/drive/v3/files":
			var out []map[string]any
			folder := "folder1abcdefgh"
			if q := r.URL.Query().Get("q"); q != "" {
				_ = q
			}
			for _, m := range f.files {
				parents, _ := m["parents"].([]string)
				if len(parents) == 0 || parents[0] == folder {
					out = append(out, m)
				}
			}
			_ = json.NewEncoder(w).Encode(map[string]any{"files": out})
		case r.Method == "GET" && strings.HasPrefix(p, "/drive/v3/files/"):
			gotID := strings.TrimSuffix(strings.TrimPrefix(p, "/drive/v3/files/"), "/export")
			m, ok := f.files[gotID]
			if !ok {
				http.NotFound(w, r)
				return
			}
			if r.URL.Query().Get("alt") == "media" || strings.HasSuffix(p, "/export") {
				w.Header().Set("Content-Type", "application/pdf")
				_, _ = w.Write(f.bodies[gotID])
				return
			}
			_ = json.NewEncoder(w).Encode(m)
		case r.Method == "POST" && p == "/upload/drive/v3/files":
			f.uploads++
			f.seq++
			id := fmt.Sprintf("uploadedfile%04d", f.seq)
			body := readMultipartFile(t, r)
			name := fmt.Sprintf("upload-%d.pdf", f.seq)
			f.add(id, name, "application/pdf", fmt.Sprintf("md5-%d", len(body)), body, []string{"folder1abcdefgh"})
			_ = json.NewEncoder(w).Encode(f.files[id])
		case r.Method == "PATCH" && strings.HasPrefix(p, "/upload/drive/v3/files/"):
			f.uploads++
			fileID := strings.TrimPrefix(p, "/upload/drive/v3/files/")
			body := readMultipartFile(t, r)
			m, ok := f.files[fileID]
			if !ok {
				http.NotFound(w, r)
				return
			}
			name, _ := m["name"].(string)
			f.add(fileID, name, "application/pdf", fmt.Sprintf("md5-%d", len(body)), body, []string{"folder1abcdefgh"})
			_ = json.NewEncoder(w).Encode(f.files[fileID])
		default:
			http.NotFound(w, r)
		}
	})
}

// readMultipartFile pulls the first non-JSON part out of a multipart/related body.
func readMultipartFile(t *testing.T, r *http.Request) []byte {
	t.Helper()
	raw := new(bytes.Buffer)
	_, _ = raw.ReadFrom(r.Body)
	_ = r.Body.Close()
	s := raw.String()
	if i := strings.Index(s, "\r\n\r\n"); i >= 0 {
		s = s[i+4:]
	}
	if i := strings.LastIndex(s, "\r\n--"); i >= 0 {
		s = s[:i]
	}
	s = strings.TrimRight(s, "\r\n")
	return []byte(s)
}

func newWorksheetTestServer(t *testing.T, drive *fakeDrive) (*Server, string) {
	t.Helper()
	ts := httptest.NewServer(drive.handler(t))
	t.Cleanup(ts.Close)
	s, _, _ := newTestServer(t, Config{})
	s.worksheetsDir = t.TempDir()
	s.integ().Drive.AccessToken = "test-token"
	s.integ().Drive.APIBase = ts.URL
	s.integ().Drive.HTTPClient = ts.Client()
	_, _, err := s.store.Update(func(st *State) error {
		st.DriveFolders = []DriveFolder{{
			Key: "AIME", Name: "AIME", FolderID: "folder1abcdefgh",
			DriveURL: "https://drive.google.com/drive/folders/folder1abcdefgh",
		}}
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
	return s, ts.URL
}

func httpReq(t *testing.T, h http.Handler, method, path string, body any) *httptest.ResponseRecorder {
	t.Helper()
	var rdr *strings.Reader
	switch v := body.(type) {
	case nil:
		rdr = strings.NewReader("")
	case string:
		rdr = strings.NewReader(v)
	default:
		rdr = strings.NewReader(string(mustJSON(t, v)))
	}
	req := httptest.NewRequest(method, path, rdr)
	req.Header.Set("Content-Type", "application/json")
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	return rec
}

// A remote Drive edit is pulled into the local catalog and readable through MCP.
func TestWorksheetDrivePullAndRead(t *testing.T) {
	drive := newFakeDrive()
	drive.add("remoteworksheet1", "Remote Worksheet.md", "text/markdown", "md5-remote",
		[]byte("Remote Problem 1: solve for x. Remote Worksheet body\n"), []string{"folder1abcdefgh"})
	s, _ := newWorksheetTestServer(t, drive)
	h := s.Routes()

	rep, err := s.syncDriveAll(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	if rep["pulled"].(int) != 1 {
		t.Fatalf("pulled = %v (%v)", rep["pulled"], rep["errors"])
	}
	_, st, _ := s.store.Get()
	if len(st.Worksheets) != 1 || st.Worksheets[0].DriveFileID != "remoteworksheet1" {
		t.Fatalf("worksheets = %+v", st.Worksheets)
	}

	res, isErr := callTool(t, h, "read_worksheet", map[string]any{"worksheet_id": st.Worksheets[0].ID})
	if isErr {
		t.Fatalf("read_worksheet error: %v", res)
	}
	if txt, _ := res["readable_text"].(string); !strings.Contains(txt, "Remote Problem 1") {
		t.Fatalf("readable_text = %q", txt)
	}

	// Anti ping-pong: a second pass changes nothing.
	rep2, _ := s.syncDriveAll(context.Background())
	if rep2["pushed"].(int) != 0 || rep2["pulled"].(int) != 0 || rep2["conflicts"].(int) != 0 {
		t.Fatalf("second pass not a Noop: %+v", rep2)
	}
}

// HTTP create pushes to Drive; a later remote-only edit is pulled, never pushed back.
func TestWorksheetCreatePushAndPull(t *testing.T) {
	drive := newFakeDrive()
	s, _ := newWorksheetTestServer(t, drive)
	h := s.Routes()

	rec := httpReq(t, h, "POST", "/api/worksheets", CreateWorksheetInput{
		Title: "AIME Set 1", Track: "AIME", Format: "pdf",
		Content: "1. Find the area.", AssignTask: true, EstimatedMinutes: 30,
	})
	if rec.Code != 200 {
		t.Fatalf("create = %d %s", rec.Code, rec.Body.String())
	}
	if drive.uploads == 0 {
		t.Fatal("create did not push to Drive")
	}
	var created map[string]any
	_ = json.Unmarshal(rec.Body.Bytes(), &created)
	if created["sync_status"] != "synced" || created["drive_file_id"] == "" {
		t.Fatalf("created = %+v", created)
	}
	id := created["id"].(string)

	// Remote-only edit: the next pass pulls it and does not push back (anti ping-pong).
	for fid := range drive.files {
		drive.edit(fid, []byte("Remote change: different body\n"))
	}
	rep, _ := s.syncDriveAll(context.Background())
	if rep["pulled"].(int) != 1 || rep["pushed"].(int) != 0 || rep["conflicts"].(int) != 0 {
		t.Fatalf("pull pass = %+v", rep)
	}
	rep, _ = s.syncDriveAll(context.Background())
	if rep["pushed"].(int) != 0 || rep["pulled"].(int) != 0 || rep["conflicts"].(int) != 0 {
		t.Fatalf("second pass not a Noop: %+v", rep)
	}
	_, st, _ := s.store.Get()
	byID := worksheetByID(st, id)
	if byID == nil || byID.SyncStatus != "synced" {
		t.Fatalf("local item lost: %+v", byID)
	}
}

// /seed, /folders, assign_worksheet_task, /download and traversal rejection.
func TestWorksheetSeedFoldersAssignDownload(t *testing.T) {
	drive := newFakeDrive()
	s, _ := newWorksheetTestServer(t, drive)
	h := s.Routes()

	rec := httpReq(t, h, "POST", "/api/worksheets/seed", map[string]any{
		"tracks": map[string]any{
			"AIME": map[string]any{"folder": "folder1abcdefgh", "files": map[string]string{"a": "Seed Sheet.pdf"}},
		},
	})
	if rec.Code != 200 {
		t.Fatalf("seed = %d %s", rec.Code, rec.Body.String())
	}
	rec = httpReq(t, h, "POST", "/api/worksheets/folders",
		map[string]any{"name": "USAAIO", "folder_id": "folder2abcdefghijklmn"})
	if rec.Code != 200 {
		t.Fatalf("folders = %d %s", rec.Code, rec.Body.String())
	}
	rec = httpReq(t, h, "POST", "/api/worksheets", CreateWorksheetInput{
		Title: "Assigned Sheet", Track: "AIME", Format: "pdf", Content: "Do the problems.",
	})
	if rec.Code != 200 {
		t.Fatalf("create = %d %s", rec.Code, rec.Body.String())
	}
	var created map[string]any
	_ = json.Unmarshal(rec.Body.Bytes(), &created)
	id := created["id"].(string)

	res, isErr := callTool(t, h, "assign_worksheet_task",
		map[string]any{"worksheet_id": id, "due_at": "2026-11-21T23:59", "estimated_minutes": 40})
	if isErr {
		t.Fatalf("assign error: %v", res)
	}
	_, st, _ := s.store.Get()
	w := worksheetByID(st, id)
	if w == nil || w.AssignedTaskID == "" {
		t.Fatalf("worksheet not assigned: %+v", w)
	}
	var task *Task
	for i := range st.Tasks {
		if st.Tasks[i].ID == w.AssignedTaskID {
			task = &st.Tasks[i]
		}
	}
	if task == nil || task.WorksheetID != id || !strings.Contains(task.DownloadURL, "/download?format=pdf") {
		t.Fatalf("task = %+v", task)
	}

	rec = httpReq(t, h, "GET", "/api/worksheets/"+id+"/download?format=pdf", nil)
	if rec.Code != 200 || !bytes.HasPrefix(rec.Body.Bytes(), []byte("%PDF-1.4")) {
		t.Fatalf("download = %d %q", rec.Code, rec.Body.String()[:min(20, rec.Body.Len())])
	}
	if cd := rec.Header().Get("Content-Disposition"); !strings.Contains(cd, "attachment; filename=") {
		t.Fatalf("content-disposition = %q", cd)
	}

	rec = httpReq(t, h, "GET", "/api/worksheets/..%2f..%2fetc%2fpasswd/download?format=pdf", nil)
	if rec.Code == 200 {
		t.Fatal("traversal id was accepted")
	}
	rec = httpReq(t, h, "DELETE", "/api/worksheets/"+id, nil)
	if rec.Code != 200 {
		t.Fatalf("delete = %d %s", rec.Code, rec.Body.String())
	}
}

// MCP create_worksheet renders + pushes to Drive without panicking (nil-ctx fix).
func TestMCPCreateWorksheetPushes(t *testing.T) {
	drive := newFakeDrive()
	s, _ := newWorksheetTestServer(t, drive)
	h := s.Routes()

	res, isErr := callTool(t, h, "create_worksheet", map[string]any{
		"title": "MCP Created Sheet", "track": "AIME", "format": "pdf",
		"content": "1. Do it now.", "assign_task": true, "estimated_minutes": 25,
	})
	if isErr {
		t.Fatalf("create_worksheet error: %v", res)
	}
	if drive.uploads == 0 {
		t.Fatal("create_worksheet did not push to Drive")
	}
	id, _ := res["id"].(string)
	if id == "" || res["sync_status"] != "synced" || res["drive_file_id"] == "" {
		t.Fatalf("create_worksheet result = %+v", res)
	}
}

// MCP list_worksheets with sync_drive pulls from Drive and reports drive_status + sync_report.
func TestMCPListWorksheetsSyncDrive(t *testing.T) {
	drive := newFakeDrive()
	drive.add("remoteworksheet2", "Synced Sheet.md", "text/markdown", "md5-synced",
		[]byte("Synced Problem: solve for y.\n"), []string{"folder1abcdefgh"})
	s, _ := newWorksheetTestServer(t, drive)
	h := s.Routes()

	res, isErr := callTool(t, h, "list_worksheets", map[string]any{"sync_drive": true})
	if isErr {
		t.Fatalf("list_worksheets error: %v", res)
	}
	if _, ok := res["drive_status"]; !ok {
		t.Fatalf("missing drive_status: %+v", res)
	}
	rep, ok := res["sync_report"].(map[string]any)
	if !ok {
		t.Fatalf("missing sync_report: %+v", res)
	}
	if toInt(rep["pulled"]) != 1 {
		t.Fatalf("sync_report = %+v", rep)
	}
	if n := toInt(res["count"]); n != 1 {
		t.Fatalf("count = %v (%+v)", res["count"], res["worksheets"])
	}
}

// toInt accepts both int (direct calls) and float64 (JSON round-trip via MCP).
func toInt(v any) int {
	switch n := v.(type) {
	case int:
		return n
	case float64:
		return int(n)
	}
	return -1
}

// MCP assign_worksheet_task resolves a worksheet by title match (no worksheet_id required).
func TestMCPAssignWorksheetByMatch(t *testing.T) {
	drive := newFakeDrive()
	s, _ := newWorksheetTestServer(t, drive)
	h := s.Routes()

	if _, isErr := callTool(t, h, "create_worksheet", map[string]any{
		"title": "Match Sheet", "track": "AIME", "format": "pdf", "content": "Body text.",
	}); isErr {
		t.Fatal("create_worksheet failed")
	}
	res, isErr := callTool(t, h, "assign_worksheet_task", map[string]any{
		"match": "Match Sheet", "due_at": "2026-11-22T23:59", "estimated_minutes": 30,
	})
	if isErr {
		t.Fatalf("assign_worksheet_task error: %v", res)
	}
	id, _ := res["worksheet_id"].(string)
	dl, _ := res["download_url"].(string)
	if id == "" || !strings.Contains(dl, "/download?format=") {
		t.Fatalf("assign result = %+v", res)
	}
	if res["task_id"] == "" {
		t.Fatalf("assign did not create a task: %+v", res)
	}
}

// Local-only create (push_to_drive: false) exposes download_url + size_bytes, stays off Drive,
// and Drive-backed downloads do not double-append extensions (e.g., .pdf.pdf).
func TestMCPCreateLocalAndNoDoubleExt(t *testing.T) {
	drive := newFakeDrive()
	drive.add("remotepdf1234567", "AIME Session 7 Workbook.pdf", "application/pdf", "md5-p7",
		[]byte("%PDF-1.4\n%%EOF\n"), []string{"folder1abcdefgh"})
	s, _ := newWorksheetTestServer(t, drive)
	h := s.Routes()

	// 1. Create local-only worksheet via MCP.
	res, isErr := callTool(t, h, "create_worksheet", map[string]any{
		"title": "Local Draft Sheet", "track": "AIME", "format": "pdf",
		"content": "1. Solve x+1=2.", "push_to_drive": false,
	})
	if isErr {
		t.Fatalf("create_worksheet error: %v", res)
	}
	dlURL, _ := res["download_url"].(string)
	if dlURL == "" || toInt(res["size_bytes"]) <= 0 || res["sync_status"] != "local" {
		t.Fatalf("unexpected local worksheet response: %+v", res)
	}
	rec := httpReq(t, h, "GET", dlURL, nil)
	if rec.Code != 200 || !bytes.HasPrefix(rec.Body.Bytes(), []byte("%PDF-1.4")) {
		t.Fatalf("local download = %d %q", rec.Code, rec.Body.String())
	}

	// 2. Sync pulls remote PDF and does NOT push local-only worksheet; download avoids .pdf.pdf.
	rep, err := s.syncDriveAll(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	if toInt(rep["pushed"]) != 0 || toInt(rep["pulled"]) != 1 || drive.uploads != 0 {
		t.Fatalf("expected 0 pushes and 1 pull, got %+v (uploads=%d)", rep, drive.uploads)
	}
	_, st, _ := s.store.Get()
	remoteWS := worksheetByDriveFile(st, "remotepdf1234567")
	if remoteWS == nil {
		t.Fatal("missing pulled remote worksheet")
	}
	rec = httpReq(t, h, "GET", "/api/worksheets/"+remoteWS.ID+"/download?format=pdf", nil)
	if rec.Code != 200 {
		t.Fatalf("remote download = %d", rec.Code)
	}
	cd := rec.Header().Get("Content-Disposition")
	if !strings.Contains(cd, `.pdf"`) || strings.Contains(cd, `.pdf.pdf`) {
		t.Fatalf("bad Content-Disposition filename: %q", cd)
	}
}

func min(a, b int) int {
	if a < b {
		return a
	}
	return b
}

var _ = filepath.Join
