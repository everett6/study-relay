package drivesync

import (
	"bytes"
	"context"
	"crypto/tls"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

// TestValidateFolderID tests folder ID validation.
func TestValidateFolderID(t *testing.T) {
	tests := []struct {
		name    string
		id      string
		wantErr bool
	}{
		{"valid ID", "1aBcDeFgHiJkLmNoPqRs", false},
		{"valid with underscore", "folder_12345678", false},
		{"valid with hyphen", "folder-12345678", false},
		{"too short", "abc123", true},
		{"too long", strings.Repeat("a", 129), true},
		{"empty", "", true},
		{"invalid char @", "folder@123", true},
		{"invalid char space", "folder 123", true},
		{"invalid char slash", "folder/123", true},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			err := ValidateFolderID(tt.id)
			if (err != nil) != tt.wantErr {
				t.Errorf("ValidateFolderID(%q) error = %v, wantErr %v", tt.id, err, tt.wantErr)
			}
		})
	}
}

// TestValidateFileID tests file ID validation.
func TestValidateFileID(t *testing.T) {
	tests := []struct {
		name    string
		id      string
		wantErr bool
	}{
		{"valid ID", "1aBcDeFgHiJkLmNoPqRs", false},
		{"valid with underscore", "file_12345678", false},
		{"valid with hyphen", "file-12345678", false},
		{"too short", "abc123", true},
		{"too long", strings.Repeat("a", 129), true},
		{"empty", "", true},
		{"invalid char @", "file@123", true},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			err := ValidateFileID(tt.id)
			if (err != nil) != tt.wantErr {
				t.Errorf("ValidateFileID(%q) error = %v, wantErr %v", tt.id, err, tt.wantErr)
			}
		})
	}
}

// TestValidateExternalURL tests SSRF protection.
func TestValidateExternalURL(t *testing.T) {
	c := &Config{}
	tests := []struct {
		name    string
		url     string
		wantErr bool
	}{
		{"drive.google.com", "https://drive.google.com/file/d/123/view", false},
		{"docs.google.com", "https://docs.google.com/document/d/123/edit", false},
		{"www.googleapis.com", "https://www.googleapis.com/drive/v3/files", false},
		{"googleusercontent.com", "https://lh3.googleusercontent.com/abc", false},
		{"sub.googleusercontent.com", "https://xyz.googleusercontent.com/abc", false},
		{"http not allowed", "http://drive.google.com/file/d/123/view", true},
		{"evil.com", "https://evil.com/steal", true},
		{"localhost", "https://localhost:8080", true},
		{"169.254 metadata", "https://169.254.169.254/latest/meta-data", true},
		{"ftp", "ftp://drive.google.com/file", true},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			err := c.ValidateExternalURL(tt.url)
			if (err != nil) != tt.wantErr {
				t.Errorf("ValidateExternalURL(%q) error = %v, wantErr %v", tt.url, err, tt.wantErr)
			}
		})
	}
}

// TestValidateExternalURLWithAPIBase tests APIBase override for testing.
func TestValidateExternalURLWithAPIBase(t *testing.T) {
	c := &Config{APIBase: "https://test.example.com"}
	err := c.ValidateExternalURL("https://test.example.com/drive/v3/files")
	if err != nil {
		t.Errorf("ValidateExternalURL with APIBase failed: %v", err)
	}
}

// TestValidateFilename tests filename validation for rclone safety.
func TestValidateFilename(t *testing.T) {
	tests := []struct {
		name     string
		filename string
		wantErr  bool
	}{
		{"valid", "document.pdf", false},
		{"valid with spaces", "My Document.pdf", false},
		{"valid unicode", "文档.pdf", false},
		{"empty", "", true},
		{"slash", "path/to/file", true},
		{"backslash", "path\\to\\file", true},
		{"dotdot", "../etc/passwd", true},
		{"leading dash", "-evil", true},
		{"control char", "file\x00.txt", true},
		{"delete char", "file\x7f.txt", true},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			err := validateFilename(tt.filename)
			if (err != nil) != tt.wantErr {
				t.Errorf("validateFilename(%q) error = %v, wantErr %v", tt.filename, err, tt.wantErr)
			}
		})
	}
}

// TestConfigStatus tests the Status() method.
func TestConfigStatus(t *testing.T) {
	tests := []struct {
		name      string
		config    *Config
		wantMode  string
		wantRead  bool
		wantWrite bool
	}{
		{
			name:      "no config",
			config:    &Config{},
			wantMode:  "public",
			wantRead:  true,
			wantWrite: false,
		},
		{
			name:      "API key only",
			config:    &Config{APIKey: "test-key"},
			wantMode:  "rest",
			wantRead:  true,
			wantWrite: false,
		},
		{
			name:      "access token",
			config:    &Config{AccessToken: "token"},
			wantMode:  "rest",
			wantRead:  true,
			wantWrite: true,
		},
		{
			name:      "OAuth credentials",
			config:    &Config{ClientID: "id", ClientSecret: "secret", RefreshToken: "refresh"},
			wantMode:  "rest",
			wantRead:  true,
			wantWrite: true,
		},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			s := tt.config.Status()
			if s.Mode != tt.wantMode || s.Read != tt.wantRead || s.Write != tt.wantWrite {
				t.Errorf("Status() = %+v, want mode=%s read=%v write=%v", s, tt.wantMode, tt.wantRead, tt.wantWrite)
			}
		})
	}
}

// TestTier2OAuthTokenRefresh tests OAuth2 token refresh flow.
func TestTier2OAuthTokenRefresh(t *testing.T) {
	tokenCalls := 0

	ts := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/token" {
			tokenCalls++
			w.Header().Set("Content-Type", "application/json")
			json.NewEncoder(w).Encode(map[string]interface{}{
				"access_token":  "new-access-token-" + fmt.Sprint(tokenCalls),
				"expires_in":    3600,
				"token_type":    "Bearer",
				"refresh_token": "new-refresh-token-" + fmt.Sprint(tokenCalls),
			})
			return
		}
		http.NotFound(w, r)
	}))
	defer ts.Close()

	client := ts.Client()
	client.Transport = &http.Transport{
		TLSClientConfig: &tls.Config{InsecureSkipVerify: true},
	}

	c := &Config{
		ClientID:     "test-client",
		ClientSecret: "test-secret",
		RefreshToken: "initial-refresh",
		TokenURL:     ts.URL + "/token",
		HTTPClient:   client,
	}

	ctx := context.Background()

	// First call should refresh
	token1, err := c.getToken(ctx)
	if err != nil {
		t.Fatalf("getToken failed: %v", err)
	}
	if token1 != "new-access-token-1" {
		t.Errorf("expected token1=new-access-token-1, got %s", token1)
	}
	if tokenCalls != 1 {
		t.Errorf("expected 1 token call, got %d", tokenCalls)
	}

	// Second call should use cached token
	token2, err := c.getToken(ctx)
	if err != nil {
		t.Fatalf("getToken failed: %v", err)
	}
	if token2 != token1 {
		t.Errorf("expected cached token, got %s", token2)
	}
	if tokenCalls != 1 {
		t.Errorf("expected still 1 token call, got %d", tokenCalls)
	}

	// Verify refresh token was updated in config
	if c.RefreshToken != "new-refresh-token-1" {
		t.Errorf("refresh token not updated in config: %s", c.RefreshToken)
	}
}

// TestTier2ListFolder tests ListFolder with mocked API.
func TestTier2ListFolder(t *testing.T) {
	ts := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if strings.HasPrefix(r.URL.Path, "/drive/v3/files") && r.Method == "GET" {
			// Check auth
			auth := r.Header.Get("Authorization")
			if auth != "Bearer test-token" {
				http.Error(w, "unauthorized", http.StatusUnauthorized)
				return
			}
			pageToken := r.URL.Query().Get("pageToken")
			if pageToken == "" {
				w.Header().Set("Content-Type", "application/json")
				json.NewEncoder(w).Encode(map[string]interface{}{
					"nextPageToken": "page2",
					"files": []map[string]interface{}{
						{
							"id": "file1abcdefgh", "name": "doc1.pdf", "mimeType": "application/pdf",
							"modifiedTime": "2024-01-01T12:00:00.000Z", "md5Checksum": "abc123",
							"size": "1024", "webViewLink": "https://drive.google.com/file/d/file1abcdefgh/view",
							"parents": []string{"folder1abcdefgh"},
						},
					},
				})
			} else if pageToken == "page2" {
				w.Header().Set("Content-Type", "application/json")
				json.NewEncoder(w).Encode(map[string]interface{}{
					"files": []map[string]interface{}{
						{
							"id": "file2abcdefgh", "name": "doc2.pdf", "mimeType": "application/pdf",
							"modifiedTime": "2024-01-02T12:00:00.000Z", "md5Checksum": "def456",
							"size": "2048", "webViewLink": "https://drive.google.com/file/d/file2abcdefgh/view",
							"parents": []string{"folder1abcdefgh"},
						},
					},
				})
			}
			return
		}
		http.NotFound(w, r)
	}))
	defer ts.Close()

	client := ts.Client()
	client.Transport = &http.Transport{
		TLSClientConfig: &tls.Config{InsecureSkipVerify: true},
	}

	c := &Config{
		AccessToken: "test-token",
		APIBase:     ts.URL,
		HTTPClient:  client,
	}

	ctx := context.Background()
	files, err := c.ListFolder(ctx, "folder1abcdefgh")
	if err != nil {
		t.Fatalf("ListFolder failed: %v", err)
	}
	if len(files) != 2 {
		t.Errorf("expected 2 files, got %d", len(files))
	}
	if files[0].ID != "file1abcdefgh" || files[1].ID != "file2abcdefgh" {
		t.Errorf("unexpected file IDs: %v", files)
	}
	if files[0].MD5 != "abc123" || files[1].MD5 != "def456" {
		t.Errorf("unexpected MD5: %v", files)
	}
}

// TestTier2DownloadFile tests DownloadFile with mocked API.
func TestTier2DownloadFile(t *testing.T) {
	ts := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/drive/v3/files/file1abcdefgh" && r.Method == "GET" && r.URL.Query().Get("alt") == "" {
			// Metadata request
			w.Header().Set("Content-Type", "application/json")
			json.NewEncoder(w).Encode(map[string]interface{}{
				"id": "file1abcdefgh", "name": "doc.pdf", "mimeType": "application/pdf", "size": "1024",
			})
			return
		}
		if r.URL.Path == "/drive/v3/files/file1abcdefgh" && r.Method == "GET" && r.URL.Query().Get("alt") == "media" {
			// Download request
			w.Header().Set("Content-Type", "application/pdf")
			w.Write([]byte("PDF content here"))
			return
		}
		if r.URL.Path == "/drive/v3/files/gdoc1abcdefgh/export" && r.Method == "GET" {
			// Google Workspace export
			w.Header().Set("Content-Type", "application/pdf")
			w.Write([]byte("Exported PDF content"))
			return
		}
		http.NotFound(w, r)
	}))
	defer ts.Close()

	client := ts.Client()
	client.Transport = &http.Transport{
		TLSClientConfig: &tls.Config{InsecureSkipVerify: true},
	}

	c := &Config{
		AccessToken: "test-token",
		APIBase:     ts.URL,
		HTTPClient:  client,
	}

	ctx := context.Background()

	// Regular file download
	data, err := c.DownloadFile(ctx, "file1abcdefgh")
	if err != nil {
		t.Fatalf("DownloadFile failed: %v", err)
	}
	if string(data) != "PDF content here" {
		t.Errorf("unexpected content: %s", string(data))
	}

	// Google Workspace doc export
	ts2 := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/drive/v3/files/gdoc1abcdefgh" && r.Method == "GET" && r.URL.Query().Get("alt") == "" {
			w.Header().Set("Content-Type", "application/json")
			json.NewEncoder(w).Encode(map[string]interface{}{
				"id": "gdoc1abcdefgh", "name": "Doc", "mimeType": "application/vnd.google-apps.document", "size": "0",
			})
			return
		}
		if r.URL.Path == "/drive/v3/files/gdoc1abcdefgh/export" && r.Method == "GET" {
			w.Header().Set("Content-Type", "application/pdf")
			w.Write([]byte("Exported PDF content"))
			return
		}
		http.NotFound(w, r)
	}))
	defer ts2.Close()

	client2 := ts2.Client()
	client2.Transport = &http.Transport{
		TLSClientConfig: &tls.Config{InsecureSkipVerify: true},
	}

	c3 := &Config{
		AccessToken: "test-token",
		APIBase:     ts2.URL,
		HTTPClient:  client2,
	}
	data, err = c3.DownloadFile(ctx, "gdoc1abcdefgh")
	if err != nil {
		t.Fatalf("DownloadFile for gdoc failed: %v", err)
	}
	if string(data) != "Exported PDF content" {
		t.Errorf("unexpected gdoc content: %s", string(data))
	}
}

// TestTier2DownloadFileSizeLimit tests 25MB cap.
func TestTier2DownloadFileSizeLimit(t *testing.T) {
	largeContent := bytes.Repeat([]byte("x"), 30*1024*1024) // 30 MB

	ts := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/drive/v3/files/bigfileabcdefgh" && r.Method == "GET" && r.URL.Query().Get("alt") == "" {
			w.Header().Set("Content-Type", "application/json")
			json.NewEncoder(w).Encode(map[string]interface{}{
				"id": "bigfileabcdefgh", "name": "big.pdf", "mimeType": "application/pdf", "size": "31457280",
			})
			return
		}
		if r.URL.Path == "/drive/v3/files/bigfileabcdefgh" && r.Method == "GET" && r.URL.Query().Get("alt") == "media" {
			w.Header().Set("Content-Type", "application/pdf")
			w.Write(largeContent)
			return
		}
		http.NotFound(w, r)
	}))
	defer ts.Close()

	client := ts.Client()
	client.Transport = &http.Transport{
		TLSClientConfig: &tls.Config{InsecureSkipVerify: true},
	}

	c := &Config{
		AccessToken: "test-token",
		APIBase:     ts.URL,
		HTTPClient:  client,
	}

	ctx := context.Background()
	_, err := c.DownloadFile(ctx, "bigfileabcdefgh")
	if err == nil {
		t.Error("expected error for file > 25MB, got nil")
	}
	if !strings.Contains(err.Error(), "25 MB") {
		t.Errorf("expected 25 MB limit error, got: %v", err)
	}
}

// TestTier2UploadFile tests UploadFile (POST new file).
func TestTier2UploadFile(t *testing.T) {
	var uploadReq *http.Request
	ts := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/upload/drive/v3/files" && r.Method == "POST" {
			uploadReq = r
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(http.StatusCreated)
			json.NewEncoder(w).Encode(map[string]interface{}{
				"id": "newfile1abcdefgh", "name": "uploaded.pdf", "mimeType": "application/pdf",
				"modifiedTime": "2024-01-01T12:00:00.000Z", "md5Checksum": "newhash",
				"size": "2048", "webViewLink": "https://drive.google.com/file/d/newfile1abcdefgh/view",
				"parents": []string{"folder1abcdefgh"},
			})
			return
		}
		http.NotFound(w, r)
	}))
	defer ts.Close()

	client := ts.Client()
	client.Transport = &http.Transport{
		TLSClientConfig: &tls.Config{InsecureSkipVerify: true},
	}

	c := &Config{
		AccessToken: "test-token",
		APIBase:     ts.URL,
		HTTPClient:  client,
	}

	ctx := context.Background()
	data := []byte("file content")
	file, err := c.UploadFile(ctx, "folder1abcdefgh", "uploaded.pdf", data, "")
	if err != nil {
		t.Fatalf("UploadFile failed: %v", err)
	}
	if file.ID != "newfile1abcdefgh" || file.Name != "uploaded.pdf" {
		t.Errorf("unexpected file: %+v", file)
	}
	if uploadReq == nil {
		t.Error("upload request not captured")
	}
	if !strings.Contains(uploadReq.Header.Get("Content-Type"), "multipart/related") {
		t.Errorf("expected multipart/related content type, got %s", uploadReq.Header.Get("Content-Type"))
	}
}

// TestTier2UploadFileUpdate tests UploadFile (PATCH existing file).
func TestTier2UploadFileUpdate(t *testing.T) {
	var uploadReq *http.Request
	ts := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/upload/drive/v3/files/existing1abcdefgh" && r.Method == "PATCH" {
			uploadReq = r
			w.Header().Set("Content-Type", "application/json")
			json.NewEncoder(w).Encode(map[string]interface{}{
				"id": "existing1abcdefgh", "name": "updated.pdf", "mimeType": "application/pdf",
				"modifiedTime": "2024-01-02T12:00:00.000Z", "md5Checksum": "updatedhash",
				"size": "4096", "webViewLink": "https://drive.google.com/file/d/existing1abcdefgh/view",
				"parents": []string{"folder1abcdefgh"},
			})
			return
		}
		http.NotFound(w, r)
	}))
	defer ts.Close()

	client := ts.Client()
	client.Transport = &http.Transport{
		TLSClientConfig: &tls.Config{InsecureSkipVerify: true},
	}

	c := &Config{
		AccessToken: "test-token",
		APIBase:     ts.URL,
		HTTPClient:  client,
	}

	ctx := context.Background()
	data := []byte("updated content")
	file, err := c.UploadFile(ctx, "folder1abcdefgh", "updated.pdf", data, "existing1abcdefgh")
	if err != nil {
		t.Fatalf("UploadFile update failed: %v", err)
	}
	if file.ID != "existing1abcdefgh" || file.Name != "updated.pdf" {
		t.Errorf("unexpected file: %+v", file)
	}
	if uploadReq == nil {
		t.Error("upload request not captured")
	}
	if uploadReq.Method != "PATCH" {
		t.Errorf("expected PATCH method, got %s", uploadReq.Method)
	}
}

// TestTier3DownloadFilePublic tests public link-shared download.
func TestTier3DownloadFilePublic(t *testing.T) {
	// Create a test server that mimics drive.google.com/uc endpoint
	ts := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/uc" && r.URL.Query().Get("export") == "download" && r.URL.Query().Get("id") == "public1abcdefgh" {
			w.Header().Set("Content-Type", "application/pdf")
			w.Write([]byte("Public PDF content"))
			return
		}
		if r.URL.Path == "/document/d/public2abcdefgh/export" && r.URL.Query().Get("format") == "pdf" {
			w.Header().Set("Content-Type", "application/pdf")
			w.Write([]byte("Exported public doc"))
			return
		}
		http.NotFound(w, r)
	}))
	defer ts.Close()

	// Create a custom HTTP client that routes drive.google.com to our test server
	client := &http.Client{
		Transport: &redirectTransport{
			targetHost: "drive.google.com",
			testServer: ts.URL,
			tlsConfig:  &tls.Config{InsecureSkipVerify: true},
		},
	}

	c := &Config{
		HTTPClient: client,
	}

	ctx := context.Background()

	// Test uc?export=download
	data, err := c.DownloadFilePublic(ctx, "public1abcdefgh")
	if err != nil {
		t.Fatalf("DownloadFilePublic failed: %v", err)
	}
	if string(data) != "Public PDF content" {
		t.Errorf("unexpected content: %s", string(data))
	}
}

// redirectTransport redirects requests to drive.google.com to the test server
type redirectTransport struct {
	targetHost string
	testServer string
	tlsConfig  *tls.Config
}

func (rt *redirectTransport) RoundTrip(req *http.Request) (*http.Response, error) {
	if req.URL.Host == rt.targetHost {
		// Redirect to test server
		newURL := *req.URL
		newURL.Scheme = "https"
		newURL.Host = strings.TrimPrefix(rt.testServer, "https://")
		req.URL = &newURL
	}

	transport := &http.Transport{
		TLSClientConfig: rt.tlsConfig,
	}
	return transport.RoundTrip(req)
}

// TestRcloneListFolder tests Tier 1 ListFolderRclone with fake rclone.
func TestRcloneListFolder(t *testing.T) {
	// Create a fake rclone script
	tmpDir := t.TempDir()
	rclonePath := filepath.Join(tmpDir, "rclone")

	script := `#!/bin/sh
# Fake rclone lsjson output
if [ "$1" = "lsjson" ] && [ "$2" = "--files-only" ]; then
	cat <<'EOF'
{"ID":"file1abcdefgh","Name":"doc1.pdf","MimeType":"application/pdf","ModTime":"2024-01-01T12:00:00.000Z","Hashes":{"MD5":"abc123"},"Size":1024,"IsDir":false}
{"ID":"file2abcdefgh","Name":"doc2.pdf","MimeType":"application/pdf","ModTime":"2024-01-02T12:00:00.000Z","Hashes":{"MD5":"def456"},"Size":2048,"IsDir":false}
EOF
	exit 0
fi
exit 1
`
	if err := os.WriteFile(rclonePath, []byte(script), 0755); err != nil {
		t.Fatalf("write fake rclone: %v", err)
	}

	confPath := filepath.Join(tmpDir, "rclone.conf")
	if err := os.WriteFile(confPath, []byte("[remote]\ntype = drive\n"), 0644); err != nil {
		t.Fatalf("write rclone.conf: %v", err)
	}

	c := &Config{
		RcloneBin:    rclonePath,
		RcloneConf:   confPath,
		RcloneRemote: "remote",
	}

	ctx := context.Background()
	files, err := c.ListFolderRclone(ctx, "folder1abcdefgh")
	if err != nil {
		t.Fatalf("ListFolderRclone failed: %v", err)
	}
	if len(files) != 2 {
		t.Errorf("expected 2 files, got %d", len(files))
	}
	if files[0].ID != "file1abcdefgh" || files[1].ID != "file2abcdefgh" {
		t.Errorf("unexpected files: %v", files)
	}
	if files[0].WebViewLink != "https://drive.google.com/file/d/file1abcdefgh/view" {
		t.Errorf("unexpected WebViewLink: %s", files[0].WebViewLink)
	}
}

// TestRcloneDownloadFile tests Tier 1 DownloadFileRclone with fake rclone.
func TestRcloneDownloadFile(t *testing.T) {
	tmpDir := t.TempDir()
	rclonePath := filepath.Join(tmpDir, "rclone")

	// Create a test file that rclone will "download"
	testFile := filepath.Join(tmpDir, "test.pdf")
	if err := os.WriteFile(testFile, []byte("PDF content from rclone"), 0644); err != nil {
		t.Fatalf("write test file: %v", err)
	}

	script := fmt.Sprintf(`#!/bin/sh
# Args: copyto --max-size 25M --drive-root-folder-id FOLDERID --drive-export-formats pdf --config CONF SRC DST
if [ "$1" = "copyto" ]; then
	# Destination is the last argument regardless of flag count.
	for last; do :; done
	cp %s "$last"
	exit 0
fi
exit 1
`, testFile)
	if err := os.WriteFile(rclonePath, []byte(script), 0755); err != nil {
		t.Fatalf("write fake rclone: %v", err)
	}

	confPath := filepath.Join(tmpDir, "rclone.conf")
	if err := os.WriteFile(confPath, []byte("[remote]\ntype = drive\n"), 0644); err != nil {
		t.Fatalf("write rclone.conf: %v", err)
	}

	c := &Config{
		RcloneBin:    rclonePath,
		RcloneConf:   confPath,
		RcloneRemote: "remote",
	}

	ctx := context.Background()
	data, err := c.DownloadFileRclone(ctx, "folder1abcdefgh", "test.pdf", "file1abcdefgh")
	if err != nil {
		t.Fatalf("DownloadFileRclone failed: %v", err)
	}
	if string(data) != "PDF content from rclone" {
		t.Errorf("unexpected content: %s", string(data))
	}
}

// TestRcloneDownloadFileFallback tests Tier 1 fallback to Tier 3.
func TestRcloneDownloadFileFallback(t *testing.T) {
	tmpDir := t.TempDir()
	rclonePath := filepath.Join(tmpDir, "rclone")

	// rclone fails
	script := `#!/bin/sh
exit 1
`
	if err := os.WriteFile(rclonePath, []byte(script), 0755); err != nil {
		t.Fatalf("write fake rclone: %v", err)
	}

	confPath := filepath.Join(tmpDir, "rclone.conf")
	if err := os.WriteFile(confPath, []byte("[remote]\ntype = drive\n"), 0644); err != nil {
		t.Fatalf("write rclone.conf: %v", err)
	}

	// Set up Tier 3 mock
	ts := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/uc" && r.URL.Query().Get("export") == "download" && r.URL.Query().Get("id") == "fallback1abcdefgh" {
			w.Header().Set("Content-Type", "application/pdf")
			w.Write([]byte("Fallback content"))
			return
		}
		http.NotFound(w, r)
	}))
	defer ts.Close()

	// Create a custom HTTP client that routes drive.google.com to our test server
	client := &http.Client{
		Transport: &redirectTransport{
			targetHost: "drive.google.com",
			testServer: ts.URL,
			tlsConfig:  &tls.Config{InsecureSkipVerify: true},
		},
	}

	c := &Config{
		RcloneBin:    rclonePath,
		RcloneConf:   confPath,
		RcloneRemote: "remote",
		HTTPClient:   client,
		APIBase:      ts.URL, // Allow test server host
	}

	ctx := context.Background()
	data, err := c.DownloadFileRclone(ctx, "folder1abcdefgh", "missing.pdf", "fallback1abcdefgh")
	if err != nil {
		t.Fatalf("DownloadFileRclone fallback failed: %v", err)
	}
	if string(data) != "Fallback content" {
		t.Errorf("unexpected fallback content: %s", string(data))
	}
}

// TestRcloneUploadFile tests Tier 1 UploadFileRclone with fake rclone.
func TestRcloneUploadFile(t *testing.T) {
	tmpDir := t.TempDir()
	rclonePath := filepath.Join(tmpDir, "rclone")

	script := fmt.Sprintf(`#!/bin/sh
# Args: copyto --drive-root-folder-id FOLDERID --config CONF SRC DST
if [ "$1" = "copyto" ] && [ "$2" = "--drive-root-folder-id" ]; then
	# $3 = folderID, $4 = --config, $5 = conf, $6 = src, $7 = dst
	# Save uploaded file path
	echo "$6" > %s/uploaded_path.txt
	cp "$6" %s/uploaded_copy # "$7" is a remote path; never write it to the cwd
	exit 0
fi
if [ "$1" = "lsjson" ] && [ "$2" = "--files-only" ]; then
	# Check if querying specific file: $6 = remote:filename
	if [ "$6" = "remote:uploaded.pdf" ]; then
		cat <<'EOF'
{"ID":"newfile1abcdefgh","Name":"uploaded.pdf","MimeType":"application/pdf","ModTime":"2024-01-01T12:00:00.000Z","Hashes":{"MD5":"newhash"},"Size":2048,"IsDir":false}
EOF
		exit 0
	fi
	# Parent folder listing: $6 = remote:
	cat <<'EOF'
{"ID":"newfile1abcdefgh","Name":"uploaded.pdf","MimeType":"application/pdf","ModTime":"2024-01-01T12:00:00.000Z","Hashes":{"MD5":"newhash"},"Size":2048,"IsDir":false}
EOF
	exit 0
fi
exit 1
`, tmpDir, tmpDir)
	if err := os.WriteFile(rclonePath, []byte(script), 0755); err != nil {
		t.Fatalf("write fake rclone: %v", err)
	}

	confPath := filepath.Join(tmpDir, "rclone.conf")
	if err := os.WriteFile(confPath, []byte("[remote]\ntype = drive\n"), 0644); err != nil {
		t.Fatalf("write rclone.conf: %v", err)
	}

	c := &Config{
		RcloneBin:    rclonePath,
		RcloneConf:   confPath,
		RcloneRemote: "remote",
	}

	ctx := context.Background()
	data := []byte("uploaded content")
	file, err := c.UploadFileRclone(ctx, "folder1abcdefgh", "uploaded.pdf", data)
	if err != nil {
		t.Fatalf("UploadFileRclone failed: %v", err)
	}
	if file.ID != "newfile1abcdefgh" || file.Name != "uploaded.pdf" {
		t.Errorf("unexpected file: %+v", file)
	}
	if file.MD5 != "newhash" || file.Size != 2048 {
		t.Errorf("unexpected metadata: %+v", file)
	}
}

// TestRcloneRejectMaliciousFolderID tests rejection of malicious folder IDs.
func TestRcloneRejectMaliciousFolderID(t *testing.T) {
	tmpDir := t.TempDir()
	rclonePath := filepath.Join(tmpDir, "rclone")
	script := `#!/bin/sh
exit 0
`
	if err := os.WriteFile(rclonePath, []byte(script), 0755); err != nil {
		t.Fatalf("write fake rclone: %v", err)
	}

	confPath := filepath.Join(tmpDir, "rclone.conf")
	if err := os.WriteFile(confPath, []byte("[remote]\ntype = drive\n"), 0644); err != nil {
		t.Fatalf("write rclone.conf: %v", err)
	}

	c := &Config{
		RcloneBin:    rclonePath,
		RcloneConf:   confPath,
		RcloneRemote: "remote",
	}

	ctx := context.Background()

	// Test malicious folder IDs
	maliciousIDs := []string{"-evil", "../etc", "folder@bad", "folder/with/slash", ""}
	for _, id := range maliciousIDs {
		_, err := c.ListFolderRclone(ctx, id)
		if err == nil {
			t.Errorf("expected error for malicious folder ID %q, got nil", id)
		}
	}
}

// TestRcloneRejectMaliciousFilename tests rejection of malicious filenames.
func TestRcloneRejectMaliciousFilename(t *testing.T) {
	tmpDir := t.TempDir()
	rclonePath := filepath.Join(tmpDir, "rclone")
	script := `#!/bin/sh
exit 0
`
	if err := os.WriteFile(rclonePath, []byte(script), 0755); err != nil {
		t.Fatalf("write fake rclone: %v", err)
	}

	confPath := filepath.Join(tmpDir, "rclone.conf")
	if err := os.WriteFile(confPath, []byte("[remote]\ntype = drive\n"), 0644); err != nil {
		t.Fatalf("write rclone.conf: %v", err)
	}

	c := &Config{
		RcloneBin:    rclonePath,
		RcloneConf:   confPath,
		RcloneRemote: "remote",
	}

	ctx := context.Background()

	// Test malicious filenames
	maliciousNames := []string{"-evil", "../etc/passwd", "path/to/file", "path\\to\\file", "", "file\x00.txt"}
	for _, name := range maliciousNames {
		_, err := c.DownloadFileRclone(ctx, "folder1", name, "file1")
		if err == nil {
			t.Errorf("expected error for malicious filename %q, got nil", name)
		}
		_, err = c.UploadFileRclone(ctx, "folder1", name, []byte("data"))
		if err == nil {
			t.Errorf("expected error for malicious filename %q in upload, got nil", name)
		}
	}
}

// TestSSRFProtection tests that ValidateExternalURL blocks SSRF attempts.
func TestSSRFProtection(t *testing.T) {
	c := &Config{}

	ssrfURLs := []string{
		"http://localhost:8080",
		"http://127.0.0.1:8080",
		"http://169.254.169.254/latest/meta-data",
		"http://[::1]:8080",
		"file:///etc/passwd",
		"ftp://evil.com",
		"https://evil.com",
		"https://metadata.google.internal",
		"https://169.254.169.254",
	}

	for _, url := range ssrfURLs {
		err := c.ValidateExternalURL(url)
		if err == nil {
			t.Errorf("ValidateExternalURL should reject SSRF URL %q", url)
		}
	}

	// Valid URLs should pass
	validURLs := []string{
		"https://drive.google.com/file/d/123/view",
		"https://docs.google.com/document/d/123/edit",
		"https://www.googleapis.com/drive/v3/files",
		"https://lh3.googleusercontent.com/abc",
	}
	for _, url := range validURLs {
		err := c.ValidateExternalURL(url)
		if err != nil {
			t.Errorf("ValidateExternalURL should allow valid URL %q: %v", url, err)
		}
	}
}

// TestConcurrentTokenRefresh tests thread-safe token refresh.
func TestConcurrentTokenRefresh(t *testing.T) {
	tokenCalls := 0
	ts := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/token" {
			tokenCalls++
			time.Sleep(10 * time.Millisecond) // Simulate network delay
			w.Header().Set("Content-Type", "application/json")
			json.NewEncoder(w).Encode(map[string]interface{}{
				"access_token":  "token-" + fmt.Sprint(tokenCalls),
				"expires_in":    3600,
				"token_type":    "Bearer",
				"refresh_token": "refresh-" + fmt.Sprint(tokenCalls),
			})
			return
		}
		http.NotFound(w, r)
	}))
	defer ts.Close()

	client := ts.Client()
	client.Transport = &http.Transport{
		TLSClientConfig: &tls.Config{InsecureSkipVerify: true},
	}

	c := &Config{
		ClientID:     "test-client",
		ClientSecret: "test-secret",
		RefreshToken: "initial-refresh",
		TokenURL:     ts.URL + "/token",
		HTTPClient:   client,
	}

	ctx := context.Background()
	const numGoroutines = 10
	errCh := make(chan error, numGoroutines)

	for i := 0; i < numGoroutines; i++ {
		go func() {
			_, err := c.getToken(ctx)
			errCh <- err
		}()
	}

	for i := 0; i < numGoroutines; i++ {
		if err := <-errCh; err != nil {
			t.Errorf("concurrent getToken failed: %v", err)
		}
	}

	// Should only call token endpoint once due to caching
	if tokenCalls != 1 {
		t.Errorf("expected 1 token call with concurrent access, got %d", tokenCalls)
	}
}

// TestParseRcloneLSJSON tests parsing of rclone 1.60 JSON array output
// with lowercase "md5" key and trailing commas.
func TestParseRcloneLSJSON(t *testing.T) {
	// Real rclone 1.60 output format: JSON array with trailing commas, lowercase "md5"
	rcloneOutput := []byte(`[
  {
    "ID": "file1abcdefgh",
    "Name": "doc1.pdf",
    "MimeType": "application/pdf",
    "ModTime": "2024-01-01T12:00:00.000Z",
    "Hashes": {"md5": "abc123"},
    "Size": 1024,
    "IsDir": false
  },
  {
    "ID": "file2abcdefgh",
    "Name": "doc2.pdf",
    "MimeType": "application/pdf",
    "ModTime": "2024-01-02T12:00:00.000Z",
    "Hashes": {"md5": "def456"},
    "Size": 2048,
    "IsDir": false
  },
]`)

	items, err := parseRcloneLSJSON(rcloneOutput)
	if err != nil {
		t.Fatalf("parseRcloneLSJSON failed: %v", err)
	}
	if len(items) != 2 {
		t.Errorf("expected 2 items, got %d", len(items))
	}
	if items[0].ID != "file1abcdefgh" || items[1].ID != "file2abcdefgh" {
		t.Errorf("unexpected IDs: %v", items)
	}
	if items[0].md5() != "abc123" || items[1].md5() != "def456" {
		t.Errorf("unexpected MD5: got %q, %q", items[0].md5(), items[1].md5())
	}
}

// TestParseRcloneLSJSONLegacy tests fallback to line-by-line JSONL parsing.
func TestParseRcloneLSJSONLegacy(t *testing.T) {
	// Legacy JSONL format (one JSON object per line)
	rcloneOutput := []byte(`{"ID":"file1abcdefgh","Name":"doc1.pdf","MimeType":"application/pdf","ModTime":"2024-01-01T12:00:00.000Z","Hashes":{"MD5":"abc123"},"Size":1024,"IsDir":false}
{"ID":"file2abcdefgh","Name":"doc2.pdf","MimeType":"application/pdf","ModTime":"2024-01-02T12:00:00.000Z","Hashes":{"MD5":"def456"},"Size":2048,"IsDir":false}
`)

	items, err := parseRcloneLSJSON(rcloneOutput)
	if err != nil {
		t.Fatalf("parseRcloneLSJSON failed: %v", err)
	}
	if len(items) != 2 {
		t.Errorf("expected 2 items, got %d", len(items))
	}
	if items[0].md5() != "abc123" || items[1].md5() != "def456" {
		t.Errorf("unexpected MD5: got %q, %q", items[0].md5(), items[1].md5())
	}
}

// TestListFolderDispatchRclone tests that ListFolder dispatches to rclone when Mode == "rclone".
func TestListFolderDispatchRclone(t *testing.T) {
	tmpDir := t.TempDir()
	rclonePath := filepath.Join(tmpDir, "rclone")

	// Fake rclone that outputs real rclone 1.60 format
	script := `#!/bin/sh
if [ "$1" = "lsjson" ] && [ "$2" = "--files-only" ] && [ "$3" = "--hash" ]; then
	cat <<'EOF'
[
  {
    "ID": "file1abcdefgh",
    "Name": "doc1.pdf",
    "MimeType": "application/pdf",
    "ModTime": "2024-01-01T12:00:00.000Z",
    "Hashes": {"md5": "abc123"},
    "Size": 1024,
    "IsDir": false
  },
  {
    "ID": "file2abcdefgh",
    "Name": "doc2.pdf",
    "MimeType": "application/pdf",
    "ModTime": "2024-01-02T12:00:00.000Z",
    "Hashes": {"md5": "def456"},
    "Size": 2048,
    "IsDir": false
  }
]
EOF
	exit 0
fi
exit 1
`
	if err := os.WriteFile(rclonePath, []byte(script), 0755); err != nil {
		t.Fatalf("write fake rclone: %v", err)
	}

	confPath := filepath.Join(tmpDir, "rclone.conf")
	if err := os.WriteFile(confPath, []byte("[remote]\ntype = drive\n"), 0644); err != nil {
		t.Fatalf("write rclone.conf: %v", err)
	}

	c := &Config{
		RcloneBin:    rclonePath,
		RcloneConf:   confPath,
		RcloneRemote: "remote",
	}

	ctx := context.Background()
	files, err := c.ListFolder(ctx, "folder1abcdefgh")
	if err != nil {
		t.Fatalf("ListFolder failed: %v", err)
	}
	if len(files) != 2 {
		t.Errorf("expected 2 files, got %d", len(files))
	}
	if files[0].ID != "file1abcdefgh" || files[1].ID != "file2abcdefgh" {
		t.Errorf("unexpected files: %v", files)
	}
	if files[0].MD5 != "abc123" || files[1].MD5 != "def456" {
		t.Errorf("unexpected MD5: %v", files)
	}
}

// TestUploadFileDispatchRclone tests that UploadFile dispatches to rclone when Mode == "rclone".
func TestUploadFileDispatchRclone(t *testing.T) {
	tmpDir := t.TempDir()
	rclonePath := filepath.Join(tmpDir, "rclone")

	script := `#!/bin/sh
if [ "$1" = "copyto" ] && [ "$2" = "--drive-root-folder-id" ]; then
	# $3 = folderID, $4 = --config, $5 = conf, $6 = src, $7 = dst
	exit 0
fi
if [ "$1" = "lsjson" ] && [ "$2" = "--files-only" ] && [ "$3" = "--hash" ]; then
	if [ "$6" = "remote:uploaded.pdf" ]; then
		cat <<'EOF'
[
  {
    "ID": "newfile1abcdefgh",
    "Name": "uploaded.pdf",
    "MimeType": "application/pdf",
    "ModTime": "2024-01-01T12:00:00.000Z",
    "Hashes": {"md5": "newhash"},
    "Size": 2048,
    "IsDir": false
  }
]
EOF
		exit 0
	fi
	cat <<'EOF'
[
  {
    "ID": "newfile1abcdefgh",
    "Name": "uploaded.pdf",
    "MimeType": "application/pdf",
    "ModTime": "2024-01-01T12:00:00.000Z",
    "Hashes": {"md5": "newhash"},
    "Size": 2048,
    "IsDir": false
  }
]
EOF
	exit 0
fi
exit 1
`
	if err := os.WriteFile(rclonePath, []byte(script), 0755); err != nil {
		t.Fatalf("write fake rclone: %v", err)
	}

	confPath := filepath.Join(tmpDir, "rclone.conf")
	if err := os.WriteFile(confPath, []byte("[remote]\ntype = drive\n"), 0644); err != nil {
		t.Fatalf("write rclone.conf: %v", err)
	}

	c := &Config{
		RcloneBin:    rclonePath,
		RcloneConf:   confPath,
		RcloneRemote: "remote",
	}

	ctx := context.Background()
	data := []byte("uploaded content")
	file, err := c.UploadFile(ctx, "folder1abcdefgh", "uploaded.pdf", data, "")
	if err != nil {
		t.Fatalf("UploadFile failed: %v", err)
	}
	if file.ID != "newfile1abcdefgh" || file.Name != "uploaded.pdf" {
		t.Errorf("unexpected file: %+v", file)
	}
	if file.MD5 != "newhash" || file.Size != 2048 {
		t.Errorf("unexpected metadata: %+v", file)
	}
}

// TestDownloadFileInFolderDispatchRclone tests that DownloadFileInFolder dispatches to rclone when Mode == "rclone".
func TestDownloadFileInFolderDispatchRclone(t *testing.T) {
	tmpDir := t.TempDir()
	rclonePath := filepath.Join(tmpDir, "rclone")

	testFile := filepath.Join(tmpDir, "test.pdf")
	if err := os.WriteFile(testFile, []byte("PDF content from rclone"), 0644); err != nil {
		t.Fatalf("write test file: %v", err)
	}

	script := fmt.Sprintf(`#!/bin/sh
if [ "$1" = "lsjson" ]; then
	cat <<'EOF'
{"ID":"file1abcdefgh","Name":"test.pdf","MimeType":"application/pdf","ModTime":"2024-01-01T12:00:00.000Z","Hashes":{"MD5":"abc"},"Size":22,"IsDir":false}
EOF
	exit 0
fi
if [ "$1" = "copyto" ]; then
	for last; do :; done
	cp %s "$last"
	exit 0
fi
exit 1
`, testFile)
	if err := os.WriteFile(rclonePath, []byte(script), 0755); err != nil {
		t.Fatalf("write fake rclone: %v", err)
	}

	confPath := filepath.Join(tmpDir, "rclone.conf")
	if err := os.WriteFile(confPath, []byte("[remote]\ntype = drive\n"), 0644); err != nil {
		t.Fatalf("write rclone.conf: %v", err)
	}

	c := &Config{
		RcloneBin:    rclonePath,
		RcloneConf:   confPath,
		RcloneRemote: "remote",
	}

	ctx := context.Background()
	data, err := c.DownloadFileInFolder(ctx, "folder1abcdefgh", "file1abcdefgh", "test.pdf")
	if err != nil {
		t.Fatalf("DownloadFileInFolder failed: %v", err)
	}
	if string(data) != "PDF content from rclone" {
		t.Errorf("unexpected content: %s", string(data))
	}
}

// TestDownloadFileInFolderDispatchRest tests that DownloadFileInFolder uses REST when Mode == "rest".
func TestDownloadFileInFolderDispatchRest(t *testing.T) {
	ts := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/drive/v3/files/file1abcdefgh" && r.Method == "GET" && r.URL.Query().Get("alt") == "" {
			w.Header().Set("Content-Type", "application/json")
			json.NewEncoder(w).Encode(map[string]interface{}{
				"id": "file1abcdefgh", "name": "doc.pdf", "mimeType": "application/pdf", "size": "1024",
			})
			return
		}
		if r.URL.Path == "/drive/v3/files/file1abcdefgh" && r.Method == "GET" && r.URL.Query().Get("alt") == "media" {
			w.Header().Set("Content-Type", "application/pdf")
			w.Write([]byte("REST PDF content"))
			return
		}
		http.NotFound(w, r)
	}))
	defer ts.Close()

	client := ts.Client()
	client.Transport = &http.Transport{
		TLSClientConfig: &tls.Config{InsecureSkipVerify: true},
	}

	c := &Config{
		AccessToken: "test-token",
		APIBase:     ts.URL,
		HTTPClient:  client,
	}

	ctx := context.Background()
	data, err := c.DownloadFileInFolder(ctx, "folder1abcdefgh", "file1abcdefgh", "test.pdf")
	if err != nil {
		t.Fatalf("DownloadFileInFolder failed: %v", err)
	}
	if string(data) != "REST PDF content" {
		t.Errorf("unexpected content: %s", string(data))
	}
}

// TestDownloadFileInFolderDispatchPublic tests that DownloadFileInFolder falls back to public when Mode == "public".
func TestDownloadFileInFolderDispatchPublic(t *testing.T) {
	ts := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/uc" && r.URL.Query().Get("export") == "download" && r.URL.Query().Get("id") == "public1abcdefgh" {
			w.Header().Set("Content-Type", "application/pdf")
			w.Write([]byte("Public PDF content"))
			return
		}
		http.NotFound(w, r)
	}))
	defer ts.Close()

	client := &http.Client{
		Transport: &redirectTransport{
			targetHost: "drive.google.com",
			testServer: ts.URL,
			tlsConfig:  &tls.Config{InsecureSkipVerify: true},
		},
	}

	c := &Config{
		HTTPClient: client,
	}

	ctx := context.Background()
	data, err := c.DownloadFileInFolder(ctx, "", "public1abcdefgh", "")
	if err != nil {
		t.Fatalf("DownloadFileInFolder failed: %v", err)
	}
	if string(data) != "Public PDF content" {
		t.Errorf("unexpected content: %s", string(data))
	}
}

// TestDownloadFileFallbackPublic tests that DownloadFile falls back to public when Mode == "public".
func TestDownloadFileFallbackPublic(t *testing.T) {
	ts := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/uc" && r.URL.Query().Get("export") == "download" && r.URL.Query().Get("id") == "public1abcdefgh" {
			w.Header().Set("Content-Type", "application/pdf")
			w.Write([]byte("Public PDF content"))
			return
		}
		http.NotFound(w, r)
	}))
	defer ts.Close()

	client := &http.Client{
		Transport: &redirectTransport{
			targetHost: "drive.google.com",
			testServer: ts.URL,
			tlsConfig:  &tls.Config{InsecureSkipVerify: true},
		},
	}

	c := &Config{
		HTTPClient: client,
	}

	ctx := context.Background()
	data, err := c.DownloadFile(ctx, "public1abcdefgh")
	if err != nil {
		t.Fatalf("DownloadFile failed: %v", err)
	}
	if string(data) != "Public PDF content" {
		t.Errorf("unexpected content: %s", string(data))
	}
}

// TestListFolderPaginationCap tests that ListFolder errors after 100 pages
// instead of following nextPageToken forever.
func TestListFolderPaginationCap(t *testing.T) {
	calls := 0
	ts := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		calls++
		w.Header().Set("Content-Type", "application/json")
		// Always claim another page exists.
		json.NewEncoder(w).Encode(map[string]interface{}{
			"nextPageToken": fmt.Sprintf("tok%d", calls),
			"files": []map[string]interface{}{
				{"id": "fileabcdefgh", "name": "a.pdf", "mimeType": "application/pdf",
					"modifiedTime": "2024-01-01T12:00:00.000Z", "size": "1",
					"parents": []string{"folder1abcdefgh"}},
			},
		})
	}))
	defer ts.Close()

	client := ts.Client()
	client.Transport = &http.Transport{TLSClientConfig: &tls.Config{InsecureSkipVerify: true}}
	c := &Config{AccessToken: "test-token", APIBase: ts.URL, HTTPClient: client}

	_, err := c.ListFolder(context.Background(), "folder1abcdefgh")
	if err == nil {
		t.Fatal("expected pagination cap error, got nil")
	}
	if !strings.Contains(err.Error(), "100 page cap") {
		t.Errorf("expected 100-page cap error, got: %v", err)
	}
	if calls > 100 {
		t.Errorf("server called %d times, want <= 100", calls)
	}
}

// TestRcloneDownloadMaxSizeArg tests that DownloadFileRclone passes
// --max-size 25M to copyto and rejects an oversize file via the lsjson
// pre-check before copyto runs.
func TestRcloneDownloadMaxSizeArg(t *testing.T) {
	tmpDir := t.TempDir()
	rclonePath := filepath.Join(tmpDir, "rclone")
	argsLog := filepath.Join(tmpDir, "args.txt")

	script := fmt.Sprintf(`#!/bin/sh
echo "$@" >> %s
if [ "$1" = "lsjson" ]; then
	cat <<'EOF'
{"ID":"bigfileabcdefgh","Name":"test.pdf","MimeType":"application/pdf","ModTime":"2024-01-01T12:00:00.000Z","Hashes":{"MD5":"abc"},"Size":31457280,"IsDir":false}
EOF
	exit 0
fi
exit 1
`, argsLog)
	if err := os.WriteFile(rclonePath, []byte(script), 0755); err != nil {
		t.Fatalf("write fake rclone: %v", err)
	}
	confPath := filepath.Join(tmpDir, "rclone.conf")
	if err := os.WriteFile(confPath, []byte("[remote]\ntype = drive\n"), 0644); err != nil {
		t.Fatalf("write rclone.conf: %v", err)
	}
	c := &Config{RcloneBin: rclonePath, RcloneConf: confPath, RcloneRemote: "remote"}

	_, err := c.DownloadFileRclone(context.Background(), "folder1abcdefgh", "test.pdf", "bigfileabcdefgh")
	if err == nil || !strings.Contains(err.Error(), "25 MB") {
		t.Fatalf("expected 25 MB pre-check error, got: %v", err)
	}
	logged, _ := os.ReadFile(argsLog)
	if strings.Contains(string(logged), "copyto") {
		t.Errorf("copyto must not run for oversize file; rclone calls:\n%s", logged)
	}

	// Small file: pre-check passes, copyto receives --max-size 25M.
	smallScript := fmt.Sprintf(`#!/bin/sh
echo "$@" >> %s
if [ "$1" = "lsjson" ]; then
	cat <<'EOF'
{"ID":"smallfileabcdefgh","Name":"test.pdf","MimeType":"application/pdf","ModTime":"2024-01-01T12:00:00.000Z","Hashes":{"MD5":"abc"},"Size":10,"IsDir":false}
EOF
	exit 0
fi
if [ "$1" = "copyto" ]; then
	for last; do :; done
	printf 'small-data' > "$last"
	exit 0
fi
exit 1
`, argsLog)
	if err := os.WriteFile(rclonePath, []byte(smallScript), 0755); err != nil {
		t.Fatalf("rewrite fake rclone: %v", err)
	}
	data, err := c.DownloadFileRclone(context.Background(), "folder1abcdefgh", "test.pdf", "smallfileabcdefgh")
	if err != nil {
		t.Fatalf("DownloadFileRclone small: %v", err)
	}
	if string(data) != "small-data" {
		t.Errorf("data = %q, want small-data", data)
	}
	logged, _ = os.ReadFile(argsLog)
	if !strings.Contains(string(logged), "copyto --max-size 25M") {
		t.Errorf("expected --max-size 25M on copyto; rclone calls:\n%s", logged)
	}
}
