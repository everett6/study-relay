package drivevault

import (
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// TestNewVault tests creating a new vault.
func TestNewVault(t *testing.T) {
	tmpDir := t.TempDir()
	vaultDir := filepath.Join(tmpDir, "vault")

	v, err := New(vaultDir)
	if err != nil {
		t.Fatalf("New() failed: %v", err)
	}
	if v == nil {
		t.Fatal("New() returned nil vault")
	}

	// Check directory exists with 0700 permissions
	info, err := os.Stat(vaultDir)
	if err != nil {
		t.Fatalf("vault dir not created: %v", err)
	}
	if info.Mode().Perm() != 0700 {
		t.Errorf("vault dir permissions: got %o, want 0700", info.Mode().Perm())
	}
}

// TestSafePath_Valid tests valid paths.
func TestSafePath_Valid(t *testing.T) {
	tmpDir := t.TempDir()
	v, _ := New(tmpDir)

	tests := []struct {
		id  string
		ext string
	}{
		{"abc", ".pdf"},
		{"ABC123", ".md"},
		{"test-file_123", ".txt"},
		{"a", ".html"},
		{strings.Repeat("a", 80), ".bin"},
	}

	for _, tc := range tests {
		path, err := v.SafePath(tc.id, tc.ext)
		if err != nil {
			t.Errorf("SafePath(%q, %q) failed: %v", tc.id, tc.ext, err)
		}
		if !strings.HasPrefix(path, tmpDir) {
			t.Errorf("SafePath returned path outside vault: %s", path)
		}
	}
}

// TestSafePath_InvalidID tests invalid IDs.
func TestSafePath_InvalidID(t *testing.T) {
	tmpDir := t.TempDir()
	v, _ := New(tmpDir)

	tests := []string{
		"",                      // empty
		"a/b",                   // path traversal
		"../etc/passwd",         // path traversal
		"/etc/passwd",           // absolute path
		"a b",                   // space
		"a@b",                   // special char
		"a.b",                   // dot
		strings.Repeat("a", 81), // too long
		"a\\b",                  // backslash
	}

	for _, id := range tests {
		_, err := v.SafePath(id, ".pdf")
		if err == nil {
			t.Errorf("SafePath(%q, .pdf) should have failed", id)
		}
	}
}

// TestSafePath_InvalidExt tests invalid extensions.
func TestSafePath_InvalidExt(t *testing.T) {
	tmpDir := t.TempDir()
	v, _ := New(tmpDir)

	tests := []string{
		".exe",
		".sh",
		".js",
		".php",
		".zip",
		".tar.gz",
	}

	for _, ext := range tests {
		_, err := v.SafePath("validid", ext)
		if err == nil {
			t.Errorf("SafePath(validid, %q) should have failed", ext)
		}
	}

	// Test that normalization works for valid extensions
	validExts := []string{".PDF", ".Md", "pdf", "md", "PDF", "MD"}
	for _, ext := range validExts {
		_, err := v.SafePath("validid", ext)
		if err != nil {
			t.Errorf("SafePath(validid, %q) should work after normalization: %v", ext, err)
		}
	}
}

// TestSafePath_PathTraversal tests path traversal attempts.
func TestSafePath_PathTraversal(t *testing.T) {
	tmpDir := t.TempDir()
	v, _ := New(tmpDir)

	// These should all be caught by the id regex validation
	attacks := []string{
		"../etc/passwd",
		"..\\windows\\system32",
		"/etc/passwd",
		"a/../../etc/passwd",
		"subdir/../../etc/passwd",
	}

	for _, attack := range attacks {
		_, err := v.SafePath(attack, ".pdf")
		if err == nil {
			t.Errorf("SafePath(%q, .pdf) should have failed", attack)
		}
	}
}

// TestWriteFile_Atomic tests atomic write with temp file and rename.
func TestWriteFile_Atomic(t *testing.T) {
	tmpDir := t.TempDir()
	v, _ := New(tmpDir)

	data := []byte("hello world")
	hash, size, err := v.WriteFile("test1", ".txt", data)
	if err != nil {
		t.Fatalf("WriteFile failed: %v", err)
	}

	// Verify hash
	expectedHash := sha256.Sum256(data)
	expectedHex := hex.EncodeToString(expectedHash[:])
	if hash != expectedHex {
		t.Errorf("hash mismatch: got %s, want %s", hash, expectedHex)
	}

	// Verify size
	if size != int64(len(data)) {
		t.Errorf("size mismatch: got %d, want %d", size, len(data))
	}

	// Verify file exists and has correct content
	content, err := v.ReadFile("test1", ".txt")
	if err != nil {
		t.Fatalf("ReadFile failed: %v", err)
	}
	if string(content) != "hello world" {
		t.Errorf("content mismatch: got %q", string(content))
	}

	// Verify file permissions (0600)
	path := filepath.Join(tmpDir, "test1.txt")
	info, err := os.Stat(path)
	if err != nil {
		t.Fatalf("stat failed: %v", err)
	}
	if info.Mode().Perm() != 0600 {
		t.Errorf("file permissions: got %o, want 0600", info.Mode().Perm())
	}
}

// TestWriteFile_Overwrite tests overwriting a file atomically.
func TestWriteFile_Overwrite(t *testing.T) {
	tmpDir := t.TempDir()
	v, _ := New(tmpDir)

	// Write initial data
	_, _, err := v.WriteFile("test1", ".txt", []byte("initial"))
	if err != nil {
		t.Fatalf("first WriteFile failed: %v", err)
	}

	// Overwrite with new data
	_, _, err = v.WriteFile("test1", ".txt", []byte("updated"))
	if err != nil {
		t.Fatalf("second WriteFile failed: %v", err)
	}

	content, err := v.ReadFile("test1", ".txt")
	if err != nil {
		t.Fatalf("ReadFile failed: %v", err)
	}
	if string(content) != "updated" {
		t.Errorf("content not overwritten: got %q", string(content))
	}
}

// TestReadFile_NotFound tests reading a non-existent file.
func TestReadFile_NotFound(t *testing.T) {
	tmpDir := t.TempDir()
	v, _ := New(tmpDir)

	_, err := v.ReadFile("nonexistent", ".txt")
	if err == nil {
		t.Error("ReadFile should fail for non-existent file")
	}
}

// TestDeleteAll tests deleting all extensions for an ID.
func TestDeleteAll(t *testing.T) {
	tmpDir := t.TempDir()
	v, _ := New(tmpDir)

	// Create files with multiple extensions
	v.WriteFile("test1", ".txt", []byte("text"))
	v.WriteFile("test1", ".md", []byte("markdown"))
	v.WriteFile("test1", ".pdf", []byte("pdf"))

	// Delete all
	err := v.DeleteAll("test1")
	if err != nil {
		t.Fatalf("DeleteAll failed: %v", err)
	}

	// Verify all are gone
	for _, ext := range []string{".txt", ".md", ".pdf"} {
		_, err := v.ReadFile("test1", ext)
		if err == nil {
			t.Errorf("file with ext %s still exists after DeleteAll", ext)
		}
	}
}

// TestDeleteAll_InvalidID tests DeleteAll with invalid ID.
func TestDeleteAll_InvalidID(t *testing.T) {
	tmpDir := t.TempDir()
	v, _ := New(tmpDir)

	err := v.DeleteAll("../etc/passwd")
	if err == nil {
		t.Error("DeleteAll should fail for invalid ID")
	}
}

// TestSHA256Hex tests the SHA256Hex function.
func TestSHA256Hex(t *testing.T) {
	data := []byte("test data")
	hash := SHA256Hex(data)

	expected := sha256.Sum256(data)
	expectedHex := hex.EncodeToString(expected[:])

	if hash != expectedHex {
		t.Errorf("SHA256Hex mismatch: got %s, want %s", hash, expectedHex)
	}

	// Test empty data
	emptyHash := SHA256Hex([]byte{})
	expectedEmpty := sha256.Sum256([]byte{})
	expectedEmptyHex := hex.EncodeToString(expectedEmpty[:])
	if emptyHash != expectedEmptyHex {
		t.Errorf("SHA256Hex empty mismatch: got %s, want %s", emptyHash, expectedEmptyHex)
	}
}

// TestExtractFolderID tests extracting folder IDs from various inputs.
func TestExtractFolderID(t *testing.T) {
	tests := []struct {
		input    string
		expected string
	}{
		// Bare valid IDs
		{"11KessZ_abcdefghijklmnopqrstuv", "11KessZ_abcdefghijklmnopqrstuv"},
		{"abcdefghijklmnopqrstuvwxyz12345", "abcdefghijklmnopqrstuvwxyz12345"},

		// URLs
		{"https://drive.google.com/drive/folders/11KessZ_abcdefghijklmnopqrstuv?usp=sharing", "11KessZ_abcdefghijklmnopqrstuv"},
		{"https://drive.google.com/drive/u/0/folders/11KessZ_abcdefghijklmnopqrstuv", "11KessZ_abcdefghijklmnopqrstuv"},
		{"https://drive.google.com/drive/folders/abcdefghijklmnopqrstuvwxyz12345?usp=drive_link", "abcdefghijklmnopqrstuvwxyz12345"},

		// Invalid
		{"", ""},
		{"not-a-valid-id", ""},
		{"short", ""},
		{"https://example.com/folders/11KessZ_abcdefghijklmnopqrstuv", ""},       // wrong domain
		{"https://drive.google.com/file/d/11KessZ_abcdefghijklmnopqrstuv", ""},   // file not folder
		{"  11KessZ_abcdefghijklmnopqrstuv  ", "11KessZ_abcdefghijklmnopqrstuv"}, // with whitespace
	}

	for _, tc := range tests {
		result := ExtractFolderID(tc.input)
		if result != tc.expected {
			t.Errorf("ExtractFolderID(%q) = %q, want %q", tc.input, result, tc.expected)
		}
	}
}

// TestParseDriveIDsJSON tests parsing drive-ids.json.
func TestParseDriveIDsJSON(t *testing.T) {
	jsonData := []byte(`{
		"track1": {
			"folder": "11KessZ_abcdefghijklmnopqrstuv",
			"files": {"file1": "fileid1", "file2": "fileid2"},
			"days": {"day1": "dayid1"}
		},
		"track2": {
			"folder": "abcdefghijklmnopqrstuvwxyz12345",
			"files": {},
			"days": {}
		}
	}`)

	result, err := ParseDriveIDsJSON(jsonData)
	if err != nil {
		t.Fatalf("ParseDriveIDsJSON failed: %v", err)
	}

	if len(result) != 2 {
		t.Errorf("expected 2 tracks, got %d", len(result))
	}

	track1, ok := result["track1"]
	if !ok {
		t.Fatal("track1 not found")
	}
	if track1.Folder != "11KessZ_abcdefghijklmnopqrstuv" {
		t.Errorf("track1 folder: got %q", track1.Folder)
	}
	if len(track1.Files) != 2 {
		t.Errorf("track1 files: expected 2, got %d", len(track1.Files))
	}
	if len(track1.Days) != 1 {
		t.Errorf("track1 days: expected 1, got %d", len(track1.Days))
	}

	// Test invalid JSON
	_, err = ParseDriveIDsJSON([]byte("{invalid}"))
	if err == nil {
		t.Error("ParseDriveIDsJSON should fail for invalid JSON")
	}
}

// TestParseFoldersEnv tests parsing the FOLDERS environment variable.
func TestParseFoldersEnv(t *testing.T) {
	tests := []struct {
		input    string
		expected []FolderEntry
	}{
		{
			"folder1=11KessZ_abcdefghijklmnopqrstuv",
			[]FolderEntry{{Key: "folder1", Name: "folder1", FolderID: "11KessZ_abcdefghijklmnopqrstuv"}},
		},
		{
			"folder1=11KessZ_abcdefghijklmnopqrstuv,folder2=abcdefghijklmnopqrstuvwxyz12345",
			[]FolderEntry{
				{Key: "folder1", Name: "folder1", FolderID: "11KessZ_abcdefghijklmnopqrstuv"},
				{Key: "folder2", Name: "folder2", FolderID: "abcdefghijklmnopqrstuvwxyz12345"},
			},
		},
		{
			"folder1=11KessZ_abcdefghijklmnopqrstuv;folder2=abcdefghijklmnopqrstuvwxyz12345",
			[]FolderEntry{
				{Key: "folder1", Name: "folder1", FolderID: "11KessZ_abcdefghijklmnopqrstuv"},
				{Key: "folder2", Name: "folder2", FolderID: "abcdefghijklmnopqrstuvwxyz12345"},
			},
		},
		{
			"11KessZ_abcdefghijklmnopqrstuv,abcdefghijklmnopqrstuvwxyz12345",
			[]FolderEntry{
				{Key: "folder1", Name: "folder1", FolderID: "11KessZ_abcdefghijklmnopqrstuv"},
				{Key: "folder2", Name: "folder2", FolderID: "abcdefghijklmnopqrstuvwxyz12345"},
			},
		},
		{
			"folder1=https://drive.google.com/drive/folders/11KessZ_abcdefghijklmnopqrstuv?usp=sharing",
			[]FolderEntry{{Key: "folder1", Name: "folder1", FolderID: "11KessZ_abcdefghijklmnopqrstuv"}},
		},
		{
			"", // empty
			nil,
		},
		{
			"  ", // whitespace only
			nil,
		},
		{
			"invalid=short,folder2=11KessZ_abcdefghijklmnopqrstuv", // one invalid, one valid
			[]FolderEntry{{Key: "folder2", Name: "folder2", FolderID: "11KessZ_abcdefghijklmnopqrstuv"}},
		},
	}

	for _, tc := range tests {
		result := ParseFoldersEnv(tc.input)
		if len(result) != len(tc.expected) {
			t.Errorf("ParseFoldersEnv(%q): expected %d entries, got %d", tc.input, len(tc.expected), len(result))
			continue
		}
		for i, exp := range tc.expected {
			if result[i].Key != exp.Key || result[i].FolderID != exp.FolderID {
				t.Errorf("ParseFoldersEnv(%q)[%d]: got %+v, want %+v", tc.input, i, result[i], exp)
			}
		}
	}
}

// TestDecideSync tests the 2-way sync decision engine.
func TestDecideSync(t *testing.T) {
	tests := []struct {
		name              string
		localSyncStatus   string
		localUpdatedAt    string
		localDriveModTime string
		localRemoteMD5    string
		remoteModTime     string
		remoteMD5         string
		expected          SyncDecision
	}{
		// Noop cases
		{
			name:              "neither changed - synced",
			localSyncStatus:   "synced",
			localDriveModTime: "2024-01-01T00:00:00Z",
			localRemoteMD5:    "abc123",
			remoteModTime:     "2024-01-01T00:00:00Z",
			remoteMD5:         "abc123",
			expected:          Noop,
		},
		{
			name:              "neither changed - first sync (local empty, remote empty)",
			localSyncStatus:   "synced",
			localDriveModTime: "",
			localRemoteMD5:    "",
			remoteModTime:     "",
			remoteMD5:         "",
			expected:          Noop,
		},

		// PushLocalToDrive cases
		{
			name:              "local dirty, remote unchanged",
			localSyncStatus:   "pending_upload",
			localDriveModTime: "2024-01-01T00:00:00Z",
			localRemoteMD5:    "abc123",
			remoteModTime:     "2024-01-01T00:00:00Z",
			remoteMD5:         "abc123",
			expected:          PushLocalToDrive,
		},
		{
			name:              "local dirty, remote empty (new file)",
			localSyncStatus:   "pending_upload",
			localDriveModTime: "",
			localRemoteMD5:    "",
			remoteModTime:     "",
			remoteMD5:         "",
			expected:          PushLocalToDrive,
		},

		// PullDriveToLocal cases
		{
			name:              "remote changed (modTime), local clean",
			localSyncStatus:   "synced",
			localDriveModTime: "2024-01-01T00:00:00Z",
			localRemoteMD5:    "abc123",
			remoteModTime:     "2024-01-02T00:00:00Z",
			remoteMD5:         "abc123",
			expected:          PullDriveToLocal,
		},
		{
			name:              "remote changed (MD5), local clean",
			localSyncStatus:   "synced",
			localDriveModTime: "2024-01-01T00:00:00Z",
			localRemoteMD5:    "abc123",
			remoteModTime:     "2024-01-01T00:00:00Z",
			remoteMD5:         "def456",
			expected:          PullDriveToLocal,
		},
		{
			name:              "first time seeing Drive-backed item (local empty, remote present)",
			localSyncStatus:   "synced",
			localDriveModTime: "",
			localRemoteMD5:    "",
			remoteModTime:     "2024-01-01T00:00:00Z",
			remoteMD5:         "abc123",
			expected:          PullDriveToLocal,
		},

		// ConflictCopy cases
		{
			name:              "both changed (modTime)",
			localSyncStatus:   "pending_upload",
			localDriveModTime: "2024-01-01T00:00:00Z",
			localRemoteMD5:    "abc123",
			remoteModTime:     "2024-01-02T00:00:00Z",
			remoteMD5:         "abc123",
			expected:          ConflictCopy,
		},
		{
			name:              "both changed (MD5)",
			localSyncStatus:   "pending_upload",
			localDriveModTime: "2024-01-01T00:00:00Z",
			localRemoteMD5:    "abc123",
			remoteModTime:     "2024-01-01T00:00:00Z",
			remoteMD5:         "def456",
			expected:          ConflictCopy,
		},
		{
			name:              "both changed (modTime and MD5)",
			localSyncStatus:   "pending_upload",
			localDriveModTime: "2024-01-01T00:00:00Z",
			localRemoteMD5:    "abc123",
			remoteModTime:     "2024-01-02T00:00:00Z",
			remoteMD5:         "def456",
			expected:          ConflictCopy,
		},
	}

	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			result := DecideSync(
				tc.localSyncStatus,
				tc.localUpdatedAt,
				tc.localDriveModTime,
				tc.localRemoteMD5,
				tc.remoteModTime,
				tc.remoteMD5,
			)
			if result != tc.expected {
				t.Errorf("DecideSync() = %s, want %s", result, tc.expected)
			}
		})
	}
}

// TestDecideSync_AntiPingPong tests idempotency - after a sync decision is acted upon,
// the next decision should be Noop.
func TestDecideSync_AntiPingPong(t *testing.T) {
	// Scenario: local has pending upload, remote unchanged -> PushLocalToDrive
	// After pushing, local sync status becomes "synced", localDriveModTime/MD5 updated to match remote
	// Next call should be Noop

	// Initial state: local dirty, remote same
	decision1 := DecideSync("pending_upload", "", "2024-01-01T00:00:00Z", "abc123", "2024-01-01T00:00:00Z", "abc123")
	if decision1 != PushLocalToDrive {
		t.Errorf("first decision: got %s, want PushLocalToDrive", decision1)
	}

	// After push: local now synced, metadata matches remote
	decision2 := DecideSync("synced", "", "2024-01-01T00:00:00Z", "abc123", "2024-01-01T00:00:00Z", "abc123")
	if decision2 != Noop {
		t.Errorf("second decision (after push): got %s, want Noop", decision2)
	}

	// Scenario: remote changed, local clean -> PullDriveToLocal
	// After pulling, local metadata updated to match remote
	// Next call should be Noop

	decision3 := DecideSync("synced", "", "2024-01-01T00:00:00Z", "abc123", "2024-01-02T00:00:00Z", "def456")
	if decision3 != PullDriveToLocal {
		t.Errorf("third decision: got %s, want PullDriveToLocal", decision3)
	}

	// After pull: local metadata matches remote
	decision4 := DecideSync("synced", "", "2024-01-02T00:00:00Z", "def456", "2024-01-02T00:00:00Z", "def456")
	if decision4 != Noop {
		t.Errorf("fourth decision (after pull): got %s, want Noop", decision4)
	}

	// Scenario: ConflictCopy - both changed
	// After conflict resolution (save Drive copy, keep local), local metadata updated
	// Next call should be Noop

	decision5 := DecideSync("pending_upload", "", "2024-01-01T00:00:00Z", "abc123", "2024-01-02T00:00:00Z", "def456")
	if decision5 != ConflictCopy {
		t.Errorf("fifth decision: got %s, want ConflictCopy", decision5)
	}

	// After conflict resolution: local synced, metadata matches remote (we saved Drive version as copy)
	decision6 := DecideSync("synced", "", "2024-01-02T00:00:00Z", "def456", "2024-01-02T00:00:00Z", "def456")
	if decision6 != Noop {
		t.Errorf("sixth decision (after conflict): got %s, want Noop", decision6)
	}
}

// TestSyncDecision_String tests the String() method.
func TestSyncDecision_String(t *testing.T) {
	tests := []struct {
		decision SyncDecision
		expected string
	}{
		{Noop, "Noop"},
		{PushLocalToDrive, "PushLocalToDrive"},
		{PullDriveToLocal, "PullDriveToLocal"},
		{ConflictCopy, "ConflictCopy"},
		{SyncDecision(99), "SyncDecision(99)"},
	}

	for _, tc := range tests {
		if tc.decision.String() != tc.expected {
			t.Errorf("%d.String() = %q, want %q", tc.decision, tc.decision.String(), tc.expected)
		}
	}
}

// TestNormalizeExt tests the normalizeExt helper.
func TestNormalizeExt(t *testing.T) {
	tests := []struct {
		input    string
		expected string
	}{
		{".pdf", ".pdf"},
		{".PDF", ".pdf"},
		{"pdf", ".pdf"},
		{"PDF", ".pdf"},
		{".Md", ".md"},
		{"md", ".md"},
		{".TXT", ".txt"},
		{"", "."}, // edge case: empty becomes just "."
	}

	for _, tc := range tests {
		result := normalizeExt(tc.input)
		if result != tc.expected {
			t.Errorf("normalizeExt(%q) = %q, want %q", tc.input, result, tc.expected)
		}
	}
}

// TestConcurrentWrite tests concurrent writes to different files.
func TestConcurrentWrite(t *testing.T) {
	tmpDir := t.TempDir()
	v, _ := New(tmpDir)

	done := make(chan error, 10)
	for i := 0; i < 10; i++ {
		go func(id string) {
			data := []byte("data for " + id)
			_, _, err := v.WriteFile(id, ".txt", data)
			done <- err
		}(fmt.Sprintf("file%d", i))
	}

	for i := 0; i < 10; i++ {
		if err := <-done; err != nil {
			t.Errorf("concurrent write failed: %v", err)
		}
	}

	// Verify all files exist
	for i := 0; i < 10; i++ {
		content, err := v.ReadFile(fmt.Sprintf("file%d", i), ".txt")
		if err != nil {
			t.Errorf("read file%d failed: %v", i, err)
		}
		expected := "data for file" + fmt.Sprintf("%d", i)
		if string(content) != expected {
			t.Errorf("file%d content mismatch: got %q, want %q", i, string(content), expected)
		}
	}
}
