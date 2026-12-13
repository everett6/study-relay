package drivesync

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"regexp"
	"strings"
	"sync"
	"time"
)

// Config holds configuration for the Google Drive transport.
// Exported fields are configuration; private fields are for internal caching/synchronization.
type Config struct {
	RcloneConf   string
	RcloneRemote string
	RcloneBin    string
	RootFolder   string
	ClientID     string
	ClientSecret string
	RefreshToken string
	AccessToken  string
	APIKey       string
	APIBase      string
	TokenURL     string
	HTTPClient   *http.Client
	mu           sync.Mutex
	cachedToken  string
	tokenExpiry  time.Time
}

// RemoteFile represents a file or folder in Google Drive.
type RemoteFile struct {
	ID          string `json:"id"`
	Name        string `json:"name"`
	MimeType    string `json:"mime_type"`
	ModTime     string `json:"mod_time"`
	MD5         string `json:"md5,omitempty"`
	WebViewLink string `json:"web_view_link"`
	FolderID    string `json:"folder_id,omitempty"`
	Size        int64  `json:"size"`
}

// Status reports the availability of read/write operations and the active transport mode.
type Status struct {
	Read  bool   `json:"read"`
	Write bool   `json:"write"`
	Mode  string `json:"mode"`
}

// Status returns the current transport status based on configuration.
func (c *Config) Status() Status {
	s := Status{}
	if c.RcloneRemote != "" && c.RcloneConf != "" {
		bin := c.RcloneBin
		if bin == "" {
			bin = "rclone"
		}
		if _, err := exec.LookPath(bin); err == nil {
			if _, err := os.Stat(c.RcloneConf); err == nil {
				s.Read = true
				s.Write = true
				s.Mode = "rclone"
				return s
			}
		}
	}
	if c.ClientID != "" && c.ClientSecret != "" && c.RefreshToken != "" {
		s.Read = true
		s.Write = true
		s.Mode = "rest"
		return s
	}
	if c.AccessToken != "" {
		s.Read = true
		s.Write = true
		s.Mode = "rest"
		return s
	}
	if c.APIKey != "" {
		s.Read = true
		s.Write = false
		s.Mode = "rest"
		return s
	}
	// Tier 3: public link-shared read-only
	s.Read = true
	s.Write = false
	s.Mode = "public"
	return s
}

// Validation regex for Drive IDs: alphanumeric, underscore, hyphen, 8-128 chars.
var driveIDRegex = regexp.MustCompile(`^[A-Za-z0-9_-]{8,128}$`)

// ValidateFolderID validates a Google Drive folder ID.
func ValidateFolderID(id string) error {
	if !driveIDRegex.MatchString(id) {
		return errors.New("invalid folder ID: must be 8-128 alphanumeric, underscore, or hyphen characters")
	}
	return nil
}

// ValidateFileID validates a Google Drive file ID.
func ValidateFileID(id string) error {
	if !driveIDRegex.MatchString(id) {
		return errors.New("invalid file ID: must be 8-128 alphanumeric, underscore, or hyphen characters")
	}
	return nil
}

// ValidateExternalURL validates a URL for SSRF protection.
// Allows only https:// to drive.google.com, docs.google.com, www.googleapis.com, or *.googleusercontent.com.
// If c.APIBase is set (for testing), Tier 2 uses that base instead.
func (c *Config) ValidateExternalURL(rawURL string) error {
	parsed, err := url.Parse(rawURL)
	if err != nil {
		return fmt.Errorf("invalid URL: %w", err)
	}
	host := parsed.Hostname()
	// When APIBase is overridden (tests) it is the trusted target, whatever its scheme/host.
	if c.APIBase != "" {
		if base, err := url.Parse(c.APIBase); err == nil && host == base.Hostname() {
			return nil
		}
	}
	if parsed.Scheme != "https" {
		return errors.New("only HTTPS URLs are allowed")
	}

	allowedHosts := map[string]bool{
		"drive.google.com":   true,
		"docs.google.com":    true,
		"www.googleapis.com": true,
	}
	// Check exact matches
	if allowedHosts[host] {
		return nil
	}
	// Check *.googleusercontent.com
	if strings.HasSuffix(host, ".googleusercontent.com") {
		return nil
	}
	// If APIBase is overridden in tests, allow it
	if c.APIBase != "" {
		baseHost, err := url.Parse(c.APIBase)
		if err == nil && host == baseHost.Hostname() {
			return nil
		}
	}
	return fmt.Errorf("host %q is not allowed", host)
}

// validateFilename validates a filename for safe use with rclone.
// Rejects empty, "/", "\", "..", control chars, or leading "-".
func validateFilename(name string) error {
	if name == "" {
		return errors.New("filename cannot be empty")
	}
	if strings.Contains(name, "/") || strings.Contains(name, "\\") {
		return errors.New("filename cannot contain path separators")
	}
	if strings.Contains(name, "..") {
		return errors.New("filename cannot contain '..'")
	}
	for _, r := range name {
		if r < 32 || r == 127 {
			return errors.New("filename cannot contain control characters")
		}
	}
	if strings.HasPrefix(name, "-") {
		return errors.New("filename cannot start with '-'")
	}
	return nil
}

// getToken returns a valid access token, refreshing if necessary.
// Thread-safe.
func (c *Config) getToken(ctx context.Context) (string, error) {
	c.mu.Lock()
	defer c.mu.Unlock()

	// If we have a cached token that's still valid (with 30s buffer), return it
	if c.cachedToken != "" && time.Now().Before(c.tokenExpiry.Add(-30*time.Second)) {
		return c.cachedToken, nil
	}

	// If we have a static access token, use it
	if c.AccessToken != "" {
		c.cachedToken = c.AccessToken
		c.tokenExpiry = time.Now().Add(1 * time.Hour) // assume 1h expiry
		return c.cachedToken, nil
	}

	// If we have OAuth credentials, refresh the token
	if c.ClientID != "" && c.ClientSecret != "" && c.RefreshToken != "" {
		tokenURL := c.TokenURL
		if tokenURL == "" {
			tokenURL = "https://oauth2.googleapis.com/token"
		}
		data := url.Values{}
		data.Set("client_id", c.ClientID)
		data.Set("client_secret", c.ClientSecret)
		data.Set("refresh_token", c.RefreshToken)
		data.Set("grant_type", "refresh_token")

		client := c.HTTPClient
		if client == nil {
			client = http.DefaultClient
		}
		req, err := http.NewRequestWithContext(ctx, "POST", tokenURL, strings.NewReader(data.Encode()))
		if err != nil {
			return "", err
		}
		req.Header.Set("Content-Type", "application/x-www-form-urlencoded")

		resp, err := client.Do(req)
		if err != nil {
			return "", err
		}
		defer resp.Body.Close()

		if resp.StatusCode != http.StatusOK {
			body, _ := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
			return "", fmt.Errorf("token refresh failed: %s: %s", resp.Status, string(body))
		}

		var tokenResp struct {
			AccessToken  string `json:"access_token"`
			ExpiresIn    int    `json:"expires_in"`
			TokenType    string `json:"token_type"`
			RefreshToken string `json:"refresh_token"`
		}
		if err := json.NewDecoder(io.LimitReader(resp.Body, 1<<20)).Decode(&tokenResp); err != nil {
			return "", err
		}
		c.cachedToken = tokenResp.AccessToken
		if tokenResp.ExpiresIn > 0 {
			c.tokenExpiry = time.Now().Add(time.Duration(tokenResp.ExpiresIn) * time.Second)
		} else {
			c.tokenExpiry = time.Now().Add(1 * time.Hour)
		}
		if tokenResp.RefreshToken != "" {
			c.RefreshToken = tokenResp.RefreshToken
		}
		return c.cachedToken, nil
	}

	return "", errors.New("no valid authentication method configured")
}

// authHeader returns the Authorization header value for the current token.
func (c *Config) authHeader(ctx context.Context) (string, error) {
	token, err := c.getToken(ctx)
	if err != nil {
		return "", err
	}
	return "Bearer " + token, nil
}

// apiBase returns the API base URL, defaulting to https://www.googleapis.com.
func (c *Config) apiBase() string {
	if c.APIBase != "" {
		return c.APIBase
	}
	return "https://www.googleapis.com"
}

// ListFolder lists files in a Google Drive folder using the REST API (Tier 2).
func (c *Config) ListFolder(ctx context.Context, folderID string) ([]RemoteFile, error) {
	// Dispatch to rclone if in rclone mode
	if c.Status().Mode == "rclone" {
		return c.ListFolderRclone(ctx, folderID)
	}

	if err := ValidateFolderID(folderID); err != nil {
		return nil, err
	}

	base := c.apiBase()
	// Validate the base URL
	if err := c.ValidateExternalURL(base + "/drive/v3/files"); err != nil {
		return nil, err
	}

	authHeader, err := c.authHeader(ctx)
	if err != nil {
		// Fall back to API key if available
		if c.APIKey != "" {
			authHeader = "" // will use query param
		} else {
			return nil, err
		}
	}

	var allFiles []RemoteFile
	pageToken := ""
	const maxListPages = 100
	const maxListFiles = 100000
	for page := 0; ; page++ {
		if page >= maxListPages {
			return nil, fmt.Errorf("list folder: exceeded %d page cap", maxListPages)
		}
		u := fmt.Sprintf("%s/drive/v3/files?q='%s'+in+parents+and+trashed=false&fields=nextPageToken,files(id,name,mimeType,modifiedTime,md5Checksum,size,webViewLink,parents)&pageSize=1000", base, folderID)
		if pageToken != "" {
			u += "&pageToken=" + url.QueryEscape(pageToken)
		}

		req, err := http.NewRequestWithContext(ctx, "GET", u, nil)
		if err != nil {
			return nil, err
		}
		if authHeader != "" {
			req.Header.Set("Authorization", authHeader)
		} else if c.APIKey != "" {
			req.Header.Set("X-Goog-Api-Key", c.APIKey) // never in the URL: Go errors quote it
		}

		client := c.HTTPClient
		if client == nil {
			client = http.DefaultClient
		}
		resp, err := client.Do(req)
		if err != nil {
			return nil, err
		}

		if resp.StatusCode != http.StatusOK {
			body, _ := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
			resp.Body.Close()
			return nil, fmt.Errorf("list folder failed: %s: %s", resp.Status, string(body))
		}

		var result struct {
			NextPageToken string `json:"nextPageToken"`
			Files         []struct {
				ID           string   `json:"id"`
				Name         string   `json:"name"`
				MimeType     string   `json:"mimeType"`
				ModifiedTime string   `json:"modifiedTime"`
				MD5Checksum  string   `json:"md5Checksum"`
				Size         string   `json:"size"`
				WebViewLink  string   `json:"webViewLink"`
				Parents      []string `json:"parents"`
			} `json:"files"`
		}
		if err := json.NewDecoder(io.LimitReader(resp.Body, 16<<20)).Decode(&result); err != nil {
			resp.Body.Close()
			return nil, err
		}
		resp.Body.Close()

		for _, f := range result.Files {
			if len(allFiles) >= maxListFiles {
				return nil, fmt.Errorf("list folder: exceeded %d file cap", maxListFiles)
			}
			size, _ := parseInt64(f.Size)
			folderID := ""
			if len(f.Parents) > 0 {
				folderID = f.Parents[0]
			}
			allFiles = append(allFiles, RemoteFile{
				ID:          f.ID,
				Name:        f.Name,
				MimeType:    f.MimeType,
				ModTime:     f.ModifiedTime,
				MD5:         f.MD5Checksum,
				WebViewLink: f.WebViewLink,
				FolderID:    folderID,
				Size:        size,
			})
		}

		if result.NextPageToken == "" {
			break
		}
		pageToken = result.NextPageToken
	}

	return allFiles, nil
}

// DownloadFile downloads a file from Google Drive using the REST API (Tier 2).
// For Google Workspace docs, exports as PDF.
func (c *Config) DownloadFile(ctx context.Context, fileID string) ([]byte, error) {
	// If in public mode, fall back to public download
	if c.Status().Mode == "public" {
		return c.DownloadFilePublic(ctx, fileID)
	}

	if err := ValidateFileID(fileID); err != nil {
		return nil, err
	}

	base := c.apiBase()
	authHeader, err := c.authHeader(ctx)
	if err != nil {
		if c.APIKey != "" {
			authHeader = ""
		} else {
			return nil, err
		}
	}

	// First, get file metadata to check mime type
	metaURL := fmt.Sprintf("%s/drive/v3/files/%s?fields=id,name,mimeType,size", base, fileID)
	req, err := http.NewRequestWithContext(ctx, "GET", metaURL, nil)
	if err != nil {
		return nil, err
	}
	if authHeader != "" {
		req.Header.Set("Authorization", authHeader)
	} else if c.APIKey != "" {
		req.Header.Set("X-Goog-Api-Key", c.APIKey) // never in the URL: Go errors quote it
	}

	client := c.HTTPClient
	if client == nil {
		client = http.DefaultClient
	}
	resp, err := client.Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()

	if resp.StatusCode != http.StatusOK {
		body, _ := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
		return nil, fmt.Errorf("get file metadata failed: %s: %s", resp.Status, string(body))
	}

	var meta struct {
		ID       string `json:"id"`
		Name     string `json:"name"`
		MimeType string `json:"mimeType"`
		Size     string `json:"size"`
	}
	if err := json.NewDecoder(io.LimitReader(resp.Body, 1<<20)).Decode(&meta); err != nil {
		return nil, err
	}

	// Determine download URL
	var downloadURL string
	isGoogleWorkspace := strings.HasPrefix(meta.MimeType, "application/vnd.google-apps.")
	if isGoogleWorkspace {
		downloadURL = fmt.Sprintf("%s/drive/v3/files/%s/export?mimeType=application/pdf", base, fileID)
	} else {
		downloadURL = fmt.Sprintf("%s/drive/v3/files/%s?alt=media", base, fileID)
	}

	req, err = http.NewRequestWithContext(ctx, "GET", downloadURL, nil)
	if err != nil {
		return nil, err
	}
	if authHeader != "" {
		req.Header.Set("Authorization", authHeader)
	} else if c.APIKey != "" {
		req.Header.Set("X-Goog-Api-Key", c.APIKey) // never in the URL: Go errors quote it
	}

	resp, err = client.Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()

	if resp.StatusCode != http.StatusOK {
		body, _ := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
		return nil, fmt.Errorf("download file failed: %s: %s", resp.Status, string(body))
	}

	// Cap at 25 MB
	const maxSize = 25 * 1024 * 1024
	limited := io.LimitReader(resp.Body, maxSize+1)
	data, err := io.ReadAll(limited)
	if err != nil {
		return nil, err
	}
	if int64(len(data)) > maxSize {
		return nil, errors.New("file exceeds 25 MB limit")
	}
	return data, nil
}

// UploadFile uploads a file to Google Drive using the REST API (Tier 2).
// If existingFileID is provided, updates that file in place (PATCH).
// Otherwise creates a new file in the given folder (POST multipart).
func (c *Config) UploadFile(ctx context.Context, folderID, filename string, data []byte, existingFileID string) (*RemoteFile, error) {
	// Dispatch to rclone if in rclone mode (existingFileID not supported in rclone path)
	if c.Status().Mode == "rclone" {
		return c.UploadFileRclone(ctx, folderID, filename, data)
	}

	if folderID != "root" { // "root" is the Drive API's My Drive root parent
		if err := ValidateFolderID(folderID); err != nil {
			return nil, err
		}
	}
	if err := validateFilename(filename); err != nil {
		return nil, err
	}

	base := c.apiBase()
	authHeader, err := c.authHeader(ctx)
	if err != nil {
		return nil, err
	}

	client := c.HTTPClient
	if client == nil {
		client = http.DefaultClient
	}

	var uploadURL string
	var method string
	if existingFileID != "" {
		if err := ValidateFileID(existingFileID); err != nil {
			return nil, err
		}
		uploadURL = fmt.Sprintf("%s/upload/drive/v3/files/%s?uploadType=multipart", base, existingFileID)
		method = "PATCH"
	} else {
		uploadURL = fmt.Sprintf("%s/upload/drive/v3/files?uploadType=multipart", base)
		method = "POST"
	}

	// Build multipart request with a random per-request boundary.
	var randBuf [12]byte
	_, _ = rand.Read(randBuf[:])
	boundary := "studyrelay-" + hex.EncodeToString(randBuf[:])
	body := &multipartBuilder{}
	body.WriteString("--" + boundary + "\r\n")
	body.WriteString("Content-Type: application/json; charset=UTF-8\r\n\r\n")
	metadata := map[string]interface{}{
		"name":    filename,
		"parents": []string{folderID},
	}
	if existingFileID == "" {
		metadata["parents"] = []string{folderID}
	}
	metadataJSON, _ := json.Marshal(metadata)
	body.Write(metadataJSON)
	body.WriteString("\r\n--" + boundary + "\r\n")
	body.WriteString("Content-Type: application/octet-stream\r\n\r\n")
	body.Write(data)
	body.WriteString("\r\n--" + boundary + "--\r\n")

	req, err := http.NewRequestWithContext(ctx, method, uploadURL, body.Reader())
	if err != nil {
		return nil, err
	}
	req.Header.Set("Authorization", authHeader)
	req.Header.Set("Content-Type", "multipart/related; boundary="+boundary)

	resp, err := client.Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()

	if resp.StatusCode != http.StatusOK && resp.StatusCode != http.StatusCreated {
		bodyBytes, _ := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
		return nil, fmt.Errorf("upload file failed: %s: %s", resp.Status, string(bodyBytes))
	}

	var result struct {
		ID           string   `json:"id"`
		Name         string   `json:"name"`
		MimeType     string   `json:"mimeType"`
		ModifiedTime string   `json:"modifiedTime"`
		MD5Checksum  string   `json:"md5Checksum"`
		Size         string   `json:"size"`
		WebViewLink  string   `json:"webViewLink"`
		Parents      []string `json:"parents"`
	}
	if err := json.NewDecoder(io.LimitReader(resp.Body, 1<<20)).Decode(&result); err != nil {
		return nil, err
	}

	folderIDResult := ""
	if len(result.Parents) > 0 {
		folderIDResult = result.Parents[0]
	}
	size, _ := parseInt64(result.Size)

	return &RemoteFile{
		ID:          result.ID,
		Name:        result.Name,
		MimeType:    result.MimeType,
		ModTime:     result.ModifiedTime,
		MD5:         result.MD5Checksum,
		WebViewLink: result.WebViewLink,
		FolderID:    folderIDResult,
		Size:        size,
	}, nil
}

// DownloadFilePublic downloads a file using public link-shared access (Tier 3).
// Falls back to docs.google.com export for Google Workspace docs.
func (c *Config) DownloadFilePublic(ctx context.Context, fileID string) ([]byte, error) {
	if err := ValidateFileID(fileID); err != nil {
		return nil, err
	}

	// Try uc?export=download first
	url1 := fmt.Sprintf("https://drive.google.com/uc?export=download&id=%s", fileID)
	if err := c.ValidateExternalURL(url1); err != nil {
		return nil, err
	}

	client := c.HTTPClient
	if client == nil {
		client = http.DefaultClient
	}

	req, err := http.NewRequestWithContext(ctx, "GET", url1, nil)
	if err != nil {
		return nil, err
	}
	resp, err := client.Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()

	if resp.StatusCode == http.StatusOK {
		const maxSize = 25 * 1024 * 1024
		limited := io.LimitReader(resp.Body, maxSize+1)
		data, err := io.ReadAll(limited)
		if err != nil {
			return nil, err
		}
		if int64(len(data)) > maxSize {
			return nil, errors.New("file exceeds 25 MB limit")
		}
		return data, nil
	}

	// Fallback: try docs.google.com export for Google Workspace docs
	url2 := fmt.Sprintf("https://docs.google.com/document/d/%s/export?format=pdf", fileID)
	if err := c.ValidateExternalURL(url2); err != nil {
		return nil, err
	}

	req, err = http.NewRequestWithContext(ctx, "GET", url2, nil)
	if err != nil {
		return nil, err
	}
	resp, err = client.Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()

	if resp.StatusCode != http.StatusOK {
		body, _ := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
		return nil, fmt.Errorf("public download failed: %s: %s", resp.Status, string(body))
	}

	const maxSize = 25 * 1024 * 1024
	limited := io.LimitReader(resp.Body, maxSize+1)
	data, err := io.ReadAll(limited)
	if err != nil {
		return nil, err
	}
	if int64(len(data)) > maxSize {
		return nil, errors.New("file exceeds 25 MB limit")
	}
	return data, nil
}

// DownloadFileInFolder downloads a file using the appropriate tier based on config.
// If in rclone mode with folderID and filename, uses rclone (Tier 1).
// If in REST mode, uses REST API (Tier 2).
// Otherwise falls back to public download (Tier 3).
func (c *Config) DownloadFileInFolder(ctx context.Context, folderID, fileID, filename string) ([]byte, error) {
	if c.Status().Mode == "rclone" && folderID != "" && filename != "" {
		return c.DownloadFileRclone(ctx, folderID, filename, fileID)
	}
	if c.Status().Mode == "rest" {
		return c.DownloadFile(ctx, fileID)
	}
	return c.DownloadFilePublic(ctx, fileID)
}

// parseInt64 parses a string to int64, returning 0 on error.
func parseInt64(s string) (int64, error) {
	var n int64
	_, err := fmt.Sscanf(s, "%d", &n)
	return n, err
}

// multipartBuilder helps build multipart request bodies.
type multipartBuilder struct {
	buf strings.Builder
}

func (m *multipartBuilder) WriteString(s string) {
	m.buf.WriteString(s)
}

func (m *multipartBuilder) Write(p []byte) (int, error) {
	return m.buf.Write(p)
}

func (m *multipartBuilder) Reader() *strings.Reader {
	return strings.NewReader(m.buf.String())
}
