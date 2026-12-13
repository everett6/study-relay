package drivevault

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"strings"
)

// Vault represents a local worksheet vault for storing files securely.
type Vault struct {
	dir string
}

// Allowed extensions for vault files.
var allowedExts = map[string]bool{
	".pdf":  true,
	".md":   true,
	".html": true,
	".txt":  true,
	".docx": true,
	".xlsx": true,
	".pptx": true,
	".png":  true,
	".jpg":  true,
	".bin":  true,
}

// ID regex: alphanumeric, underscore, hyphen, 1-80 chars.
var idRegex = regexp.MustCompile(`^[A-Za-z0-9_-]{1,80}$`)

// New creates a new Vault at the given directory path.
// The directory is created with 0700 permissions if it doesn't exist.
func New(dir string) (*Vault, error) {
	if err := os.MkdirAll(dir, 0700); err != nil {
		return nil, fmt.Errorf("create vault dir: %w", err)
	}
	// Ensure directory permissions are 0700
	if err := os.Chmod(dir, 0700); err != nil {
		return nil, fmt.Errorf("chmod vault dir: %w", err)
	}
	return &Vault{dir: dir}, nil
}

// SafePath validates the id and extension, and returns the safe absolute path.
// It ensures the path does not escape the vault directory.
func (v *Vault) SafePath(id, ext string) (string, error) {
	if !idRegex.MatchString(id) {
		return "", errors.New("invalid id: must match ^[A-Za-z0-9_-]{1,80}$")
	}

	ext = normalizeExt(ext)
	if !allowedExts[ext] {
		return "", fmt.Errorf("extension %q not allowed", ext)
	}

	filename := id + ext
	joined := filepath.Join(v.dir, filename)

	// Ensure the path doesn't escape the vault directory
	rel, err := filepath.Rel(v.dir, joined)
	if err != nil {
		return "", fmt.Errorf("rel path: %w", err)
	}
	if strings.HasPrefix(rel, "..") || filepath.IsAbs(rel) {
		return "", errors.New("path traversal attempt detected")
	}

	return joined, nil
}

// normalizeExt ensures extension starts with a dot and is lowercase.
func normalizeExt(ext string) string {
	ext = strings.ToLower(strings.TrimSpace(ext))
	if ext == "" || ext[0] != '.' {
		ext = "." + ext
	}
	return ext
}

// WriteFile atomically writes data to a file in the vault.
// Returns the SHA-256 hex digest and the byte length written.
func (v *Vault) WriteFile(id, ext string, data []byte) (sha256Hex string, size int64, err error) {
	path, err := v.SafePath(id, ext)
	if err != nil {
		return "", 0, err
	}

	// Create temp file in the same directory for atomic rename.
	// os.CreateTemp uses O_EXCL with a random suffix, so a pre-planted
	// symlink at a predictable ".tmp" path cannot redirect the write.
	f, err := os.CreateTemp(v.dir, ".tmp-*")
	if err != nil {
		return "", 0, fmt.Errorf("create temp file: %w", err)
	}
	tmpPath := f.Name()
	cleanup := func() { _ = os.Remove(tmpPath) }

	// Restrict permissions before any data lands in the file.
	if err := f.Chmod(0600); err != nil {
		f.Close()
		cleanup()
		return "", 0, fmt.Errorf("chmod temp file: %w", err)
	}

	n, err := f.Write(data)
	if err != nil {
		f.Close()
		cleanup()
		return "", 0, fmt.Errorf("write temp file: %w", err)
	}

	if err := f.Sync(); err != nil {
		f.Close()
		cleanup()
		return "", 0, fmt.Errorf("sync temp file: %w", err)
	}

	if err := f.Close(); err != nil {
		cleanup()
		return "", 0, fmt.Errorf("close temp file: %w", err)
	}

	if err := os.Rename(tmpPath, path); err != nil {
		cleanup()
		return "", 0, fmt.Errorf("rename temp file: %w", err)
	}

	// Best-effort fsync of the directory so the rename itself is durable.
	if dirF, err := os.Open(v.dir); err == nil {
		_ = dirF.Sync()
		_ = dirF.Close()
	}

	hash := SHA256Hex(data)
	return hash, int64(n), nil
}

// ReadFile reads a file from the vault.
func (v *Vault) ReadFile(id, ext string) ([]byte, error) {
	path, err := v.SafePath(id, ext)
	if err != nil {
		return nil, err
	}
	data, err := os.ReadFile(path)
	if err != nil {
		return nil, fmt.Errorf("read file: %w", err)
	}
	return data, nil
}

// Delete removes a single vault file for id+ext (no-op if absent).
func (v *Vault) Delete(id, ext string) error {
	path, err := v.SafePath(id, ext)
	if err != nil {
		return err
	}
	if err := os.Remove(path); err != nil && !os.IsNotExist(err) {
		return fmt.Errorf("remove %s: %w", path, err)
	}
	return nil
}

// DeleteAll removes all files with the given id and any allowed extension.
func (v *Vault) DeleteAll(id string) error {
	if !idRegex.MatchString(id) {
		return errors.New("invalid id: must match ^[A-Za-z0-9_-]{1,80}$")
	}

	var errs []error
	for ext := range allowedExts {
		path, err := v.SafePath(id, ext)
		if err != nil {
			// Should not happen since we validated id and ext is from allowedExts
			continue
		}
		if err := os.Remove(path); err != nil && !os.IsNotExist(err) {
			errs = append(errs, fmt.Errorf("remove %s: %w", path, err))
		}
	}

	if len(errs) > 0 {
		return fmt.Errorf("delete errors: %v", errs)
	}
	return nil
}

// SHA256Hex returns the hex-encoded SHA-256 hash of the data.
func SHA256Hex(data []byte) string {
	h := sha256.Sum256(data)
	return hex.EncodeToString(h[:])
}

// SeedTrack represents a track entry in drive-ids.json.
type SeedTrack struct {
	Folder string            `json:"folder"`
	Files  map[string]string `json:"files"`
	Days   map[string]string `json:"days"`
}

// FolderEntry represents a parsed folder from the FOLDERS environment variable.
type FolderEntry struct {
	Key      string
	Name     string
	FolderID string
}

// ExtractFolderID extracts a valid Drive folder ID from either a bare ID or a URL.
// Returns empty string if the input is not a valid folder ID.
func ExtractFolderID(input string) string {
	input = strings.TrimSpace(input)
	if input == "" {
		return ""
	}

	// Check if it's a URL
	if strings.Contains(input, "drive.google.com") {
		// Match patterns like:
		// https://drive.google.com/drive/folders/11KessZ_...?usp=...
		// https://drive.google.com/drive/u/0/folders/11KessZ_...
		re := regexp.MustCompile(`/folders/([A-Za-z0-9_-]{16,})`)
		matches := re.FindStringSubmatch(input)
		if len(matches) == 2 {
			return matches[1]
		}
		return ""
	}

	// Bare ID: validate format (Drive folder IDs are 20+ chars, alphanumeric + underscore + hyphen)
	if regexp.MustCompile(`^[A-Za-z0-9_-]{16,}$`).MatchString(input) {
		return input
	}

	return ""
}

// ParseDriveIDsJSON parses the drive-ids.json content into a map of SeedTrack.
func ParseDriveIDsJSON(raw []byte) (map[string]SeedTrack, error) {
	var result map[string]SeedTrack
	if err := json.Unmarshal(raw, &result); err != nil {
		return nil, fmt.Errorf("unmarshal drive-ids.json: %w", err)
	}
	return result, nil
}

// ParseFoldersEnv parses the FOLDERS environment variable.
// Format: comma/semicolon-separated KEY=idOrUrl or bare idOrUrl tokens.
// For bare tokens, a sequential key (folder1, folder2, ...) is assigned.
func ParseFoldersEnv(raw string) []FolderEntry {
	raw = strings.TrimSpace(raw)
	if raw == "" {
		return nil
	}

	// Split by comma or semicolon
	tokens := regexp.MustCompile(`[;,]`).Split(raw, -1)

	var entries []FolderEntry
	autoIndex := 1

	for _, token := range tokens {
		token = strings.TrimSpace(token)
		if token == "" {
			continue
		}

		var key, value string
		if idx := strings.Index(token, "="); idx >= 0 {
			key = strings.TrimSpace(token[:idx])
			value = strings.TrimSpace(token[idx+1:])
		} else {
			key = fmt.Sprintf("folder%d", autoIndex)
			autoIndex++
			value = token
		}

		folderID := ExtractFolderID(value)
		if folderID == "" {
			// Skip invalid entries
			continue
		}

		entries = append(entries, FolderEntry{
			Key:      key,
			Name:     key,
			FolderID: folderID,
		})
	}

	return entries
}

// SyncDecision represents the result of a sync decision.
type SyncDecision int

const (
	// Noop means no sync action needed.
	Noop SyncDecision = iota
	// PushLocalToDrive means local changes should be pushed to Drive.
	PushLocalToDrive
	// PullDriveToLocal means Drive changes should be pulled to local.
	PullDriveToLocal
	// ConflictCopy means both sides changed; save Drive version as a copy to avoid data loss.
	ConflictCopy
)

// String returns the string representation of the SyncDecision.
func (d SyncDecision) String() string {
	switch d {
	case Noop:
		return "Noop"
	case PushLocalToDrive:
		return "PushLocalToDrive"
	case PullDriveToLocal:
		return "PullDriveToLocal"
	case ConflictCopy:
		return "ConflictCopy"
	default:
		return fmt.Sprintf("SyncDecision(%d)", d)
	}
}

// DecideSync determines the sync action based on local and remote state.
// Parameters:
//   - localSyncStatus: local sync status ("pending_upload", "synced", etc.)
//   - localUpdatedAt: local last updated timestamp (RFC3339 or empty)
//   - localDriveModTime: the Drive modTime we last synced with (RFC3339 or empty)
//   - localRemoteMD5: the Drive MD5 we last synced with (or empty)
//   - remoteModTime: current Drive modTime (RFC3339 or empty)
//   - remoteMD5: current Drive MD5 (or empty)
//
// Returns the appropriate SyncDecision.
func DecideSync(localSyncStatus, localUpdatedAt, localDriveModTime, localRemoteMD5, remoteModTime, remoteMD5 string) SyncDecision {
	// Check if remote has changed
	remoteChanged := false
	if remoteModTime != "" && remoteModTime != localDriveModTime {
		remoteChanged = true
	}
	if remoteMD5 != "" && localRemoteMD5 != "" && remoteMD5 != localRemoteMD5 {
		remoteChanged = true
	}

	// Check if local has pending upload (dirty)
	localDirty := localSyncStatus == "pending_upload"

	// Decision matrix
	switch {
	case localDirty && remoteChanged:
		// Both sides changed - conflict, save Drive version as copy
		return ConflictCopy
	case localDirty:
		// Only local has changes - push to Drive
		return PushLocalToDrive
	case remoteChanged:
		// Only remote changed (or first time seeing a Drive-backed item) - pull from Drive
		return PullDriveToLocal
	default:
		// Neither changed - noop
		return Noop
	}
}
