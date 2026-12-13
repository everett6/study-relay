package main

import (
	"context"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"study-relay/drivepdf"
	"study-relay/drivesync"
)

// A pending upload is pushed byte-for-byte (never redrawn), pulled files keep no text in the
// plan, and a sync pass with nothing new does not rewrite the plan.
func TestDriveSyncKeepsFilesAndStaysQuiet(t *testing.T) {
	drive := newFakeDrive()
	drive.add("drivenotes00001", "Notes.md", "text/markdown", "md5-n", []byte("hello notes"), []string{"folder1abcdefgh"})
	s, _ := newWorksheetTestServer(t, drive)
	orig := []byte("%PDF-1.4 original scan bytes")
	v, err := s.worksheetVault()
	if err != nil {
		t.Fatal(err)
	}
	if _, _, err := v.WriteFile("ws-up", ".pdf", orig); err != nil {
		t.Fatal(err)
	}
	if _, _, err := s.store.Update(func(st *State) error {
		st.Worksheets = append(st.Worksheets, Worksheet{ID: "ws-up", Title: "Scan", Format: "pdf",
			MimeType: "application/pdf", LocalExt: ".pdf", SyncStatus: "pending_upload", DriveFolderID: "folder1abcdefgh"})
		return nil
	}); err != nil {
		t.Fatal(err)
	}

	if _, err := s.syncDriveAll(context.Background()); err != nil {
		t.Fatal(err)
	}
	if got := string(drive.bodies["uploadedfile0001"]); !strings.HasSuffix(got, "\r\n\r\n"+string(orig)) { // fake keeps the part header
		t.Fatalf("pushed %q, want the original upload", got)
	}
	if got, _ := v.ReadFile("ws-up", ".pdf"); string(got) != string(orig) {
		t.Fatalf("vault copy changed to %q", got)
	}
	_, st, _ := s.store.Get()
	var notes *Worksheet
	for i := range st.Worksheets {
		if st.Worksheets[i].DriveFileID == "drivenotes00001" {
			notes = &st.Worksheets[i]
		}
		if st.Worksheets[i].ID == "ws-up" && st.Worksheets[i].SyncStatus != "synced" {
			t.Fatalf("upload status = %q", st.Worksheets[i].SyncStatus)
		}
	}
	if notes == nil || notes.Content != "" {
		t.Fatalf("pulled worksheet = %+v, want it with no stored text", notes)
	}
	res, _, err := s.toolReadWorksheet(map[string]any{"worksheet_id": notes.ID})
	if err != nil || res["readable_text"] != "hello notes" {
		t.Fatalf("read_worksheet = %v, %v", res["readable_text"], err)
	}

	before, _ := s.store.Version()
	if _, err := s.syncDriveAll(context.Background()); err != nil {
		t.Fatal(err)
	}
	if after, _ := s.store.Version(); after != before {
		t.Fatalf("quiet sync pass rewrote the plan: version %d -> %d", before, after)
	}
}

func TestExtractReadableTextSkipsBinary(t *testing.T) {
	if got := drivepdf.ExtractReadableText("sheet.docx", "", []byte("PK\x03\x04\x00\x00\xff")); got != "" {
		t.Fatalf("docx text = %q, want empty", got)
	}
	if got := drivepdf.ExtractReadableText("proof.tex", "", []byte("x^2")); got != "x^2" {
		t.Fatalf("tex text = %q", got)
	}
}

// The API key goes in a header, never the URL, so Go's network errors cannot quote it.
func TestDriveAPIKeyNotInURL(t *testing.T) {
	var gotURL, gotKey string
	ts := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		gotURL, gotKey = r.URL.String(), r.Header.Get("X-Goog-Api-Key")
		_, _ = w.Write([]byte(`{"files":[]}`))
	}))
	defer ts.Close()
	c := &drivesync.Config{APIKey: "secret-key", APIBase: ts.URL, HTTPClient: ts.Client()}
	if _, err := c.ListFolder(context.Background(), "folder1abcdefgh"); err != nil {
		t.Fatal(err)
	}
	if strings.Contains(gotURL, "secret-key") || gotKey != "secret-key" {
		t.Fatalf("url=%q header=%q", gotURL, gotKey)
	}
}

// Settings cannot pick the program the sync runs, or smuggle flags in as a remote name.
func TestSettingsRejectsRcloneFlags(t *testing.T) {
	s, _, _ := newTestServer(t, Config{})
	t.Setenv("RELAY_ENV_FILE", t.TempDir()+"/.env")
	rec := httptest.NewRecorder()
	s.saveIntegrationsConfigHTTP(rec, httptest.NewRequest("POST", "/api/integrations/config",
		strings.NewReader(`{"drive_rclone_remote":"--config=/tmp/evil"}`)))
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("code = %d, want 400", rec.Code)
	}
	rec = httptest.NewRecorder()
	s.saveIntegrationsConfigHTTP(rec, httptest.NewRequest("POST", "/api/integrations/config",
		strings.NewReader(`{"google_drive_rclone_bin":"/tmp/evil","drive_rclone_remote":"gdrive"}`)))
	if rec.Code != http.StatusOK || s.integ().Drive.RcloneBin == "/tmp/evil" {
		t.Fatalf("code = %d, rclone bin = %q", rec.Code, s.integ().Drive.RcloneBin)
	}
}
