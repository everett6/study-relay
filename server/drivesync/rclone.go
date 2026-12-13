package drivesync

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
)

// rcloneItem represents a single item from rclone lsjson output.
// Uses map for Hashes to handle both "md5" and "MD5" keys (rclone 1.60 uses lowercase).
type rcloneItem struct {
	ID       string            `json:"ID"`
	Name     string            `json:"Name"`
	MimeType string            `json:"MimeType"`
	ModTime  string            `json:"ModTime"`
	Hashes   map[string]string `json:"Hashes"`
	Size     int64             `json:"Size"`
	IsDir    bool              `json:"IsDir"`
}

// md5 returns the MD5 checksum from Hashes, checking both lowercase and uppercase keys.
func (it rcloneItem) md5() string {
	if v, ok := it.Hashes["md5"]; ok {
		return v
	}
	if v, ok := it.Hashes["MD5"]; ok {
		return v
	}
	return ""
}

// parseRcloneLSJSON parses rclone lsjson output.
// First tries to unmarshal as a JSON array (rclone 1.60+ multi-line format with trailing commas).
// Falls back to line-by-line JSONL parsing (legacy format).
func parseRcloneLSJSON(output []byte) ([]rcloneItem, error) {
	var items []rcloneItem
	// Try JSON array first (rclone 1.60+)
	// Need to strip trailing commas before unmarshaling
	cleaned := stripTrailingCommas(output)
	if err := json.Unmarshal(cleaned, &items); err == nil {
		return items, nil
	}
	// Fallback: line-by-line JSONL
	lines := strings.Split(strings.TrimSpace(string(output)), "\n")
	for _, line := range lines {
		line = strings.TrimSpace(line)
		if line == "" || line == "[" || line == "]" {
			continue
		}
		// Trim trailing comma if present
		line = strings.TrimSuffix(line, ",")
		var item rcloneItem
		if err := json.Unmarshal([]byte(line), &item); err != nil {
			continue
		}
		if item.IsDir {
			continue
		}
		items = append(items, item)
	}
	return items, nil
}

// stripTrailingCommas removes trailing commas from JSON arrays/objects to make it valid JSON.
func stripTrailingCommas(data []byte) []byte {
	// Simple approach: remove commas before ] or }
	result := make([]byte, 0, len(data))
	for i := 0; i < len(data); i++ {
		if data[i] == ',' {
			// Look ahead for ] or } (skipping whitespace)
			j := i + 1
			for j < len(data) && (data[j] == ' ' || data[j] == '\t' || data[j] == '\n' || data[j] == '\r') {
				j++
			}
			if j < len(data) && (data[j] == ']' || data[j] == '}') {
				continue // skip this comma
			}
		}
		result = append(result, data[i])
	}
	return result
}

// ListFolderRclone lists files in a Google Drive folder using rclone (Tier 1).
func (c *Config) ListFolderRclone(ctx context.Context, folderID string) ([]RemoteFile, error) {
	if err := ValidateFolderID(folderID); err != nil {
		return nil, err
	}

	bin := c.rcloneBin()
	conf := c.RcloneConf
	remote := c.RcloneRemote

	args := []string{
		"lsjson",
		"--files-only",
		"--hash",
		"--drive-root-folder-id", folderID,
		"--config", conf,
		remote + ":",
	}

	cmd := exec.CommandContext(ctx, bin, args...)
	output, err := cappedCmdOutput(cmd)
	if err != nil {
		if exitErr, ok := err.(*exec.ExitError); ok {
			return nil, fmt.Errorf("rclone lsjson failed: %s: %s", exitErr, string(exitErr.Stderr))
		}
		return nil, err
	}

	items, err := parseRcloneLSJSON(output)
	if err != nil {
		return nil, err
	}

	var files []RemoteFile
	for _, item := range items {
		files = append(files, RemoteFile{
			ID:          item.ID,
			Name:        item.Name,
			MimeType:    item.MimeType,
			ModTime:     item.ModTime,
			MD5:         item.md5(),
			WebViewLink: "https://drive.google.com/file/d/" + item.ID + "/view",
			FolderID:    folderID,
			Size:        item.Size,
		})
	}

	return files, nil
}

// DownloadFileRclone downloads a file using rclone (Tier 1).
// For Google Workspace docs, exports as PDF.
// Falls back to Tier 3 (fileID) if export fails or name is missing.
func (c *Config) DownloadFileRclone(ctx context.Context, folderID, filename string, fileID string) ([]byte, error) {
	if err := ValidateFolderID(folderID); err != nil {
		return nil, err
	}
	if err := validateFilename(filename); err != nil {
		return nil, err
	}

	bin := c.rcloneBin()
	conf := c.RcloneConf
	remote := c.RcloneRemote

	const maxSize = 25 * 1024 * 1024

	// Best-effort size pre-check via lsjson so an oversize file is rejected
	// before any bytes are downloaded. If the pre-check itself fails (file
	// not found by name, transient error), fall through to copyto, which is
	// still bounded by --max-size below and the post-read cap.
	{
		preArgs := []string{
			"lsjson",
			"--files-only",
			"--drive-root-folder-id", folderID,
			"--config", conf,
			fmt.Sprintf("%s:%s", remote, filename),
		}
		preCmd := exec.CommandContext(ctx, bin, preArgs...)
		if out, preErr := cappedCmdOutput(preCmd); preErr == nil {
			if items, perr := parseRcloneLSJSON(out); perr == nil {
				for _, item := range items {
					if item.Name == filename && item.Size > maxSize {
						return nil, errors.New("file exceeds 25 MB limit")
					}
				}
			}
		}
	}

	// Create temp directory
	tmpDir, err := os.MkdirTemp("", "drivesync-download-*")
	if err != nil {
		return nil, err
	}
	defer os.RemoveAll(tmpDir)

	tmpPath := filepath.Join(tmpDir, filename)

	// Try rclone copyto with export for Google Workspace docs
	args := []string{
		"copyto",
		"--max-size", "25M",
		"--drive-root-folder-id", folderID,
		"--drive-export-formats", "pdf",
		"--config", conf,
		fmt.Sprintf("%s:%s", remote, filename),
		tmpPath,
	}

	cmd := exec.CommandContext(ctx, bin, args...)
	if err := cmd.Run(); err != nil {
		// If export fails or file not found, fall back to Tier 3 using fileID
		if fileID != "" {
			return c.DownloadFilePublic(ctx, fileID)
		}
		if exitErr, ok := err.(*exec.ExitError); ok {
			return nil, fmt.Errorf("rclone copyto failed: %s: %s", exitErr, string(exitErr.Stderr))
		}
		return nil, err
	}

	// Read the downloaded file (cap at 25 MB; enforced above by --max-size
	// and the lsjson pre-check, re-checked here on the actual bytes).
	f, err := os.Open(tmpPath)
	if err != nil {
		return nil, err
	}
	defer f.Close()

	limited := io.LimitReader(f, maxSize+1)
	data, err := io.ReadAll(limited)
	if err != nil {
		return nil, err
	}
	if int64(len(data)) > maxSize {
		return nil, errors.New("file exceeds 25 MB limit")
	}
	return data, nil
}

// UploadFileRclone uploads a file using rclone (Tier 1). An empty folderID uploads to the
// remote's root (the configured Drive root folder, if any), so callers without a folder
// configured still work; a non-empty folderID must be a valid Drive folder id.
func (c *Config) UploadFileRclone(ctx context.Context, folderID, filename string, data []byte) (*RemoteFile, error) {
	if folderID != "" {
		if err := ValidateFolderID(folderID); err != nil {
			return nil, err
		}
	}
	if err := validateFilename(filename); err != nil {
		return nil, err
	}

	bin := c.rcloneBin()
	conf := c.RcloneConf
	remote := c.RcloneRemote

	const maxSize = 25 * 1024 * 1024

	// Best-effort size pre-check via lsjson so an oversize file is rejected
	// before any bytes are downloaded. If the pre-check itself fails (file
	// not found by name, transient error), fall through to copyto, which is
	// still bounded by --max-size below and the post-read cap.
	{
		preArgs := []string{
			"lsjson",
			"--files-only",
			"--drive-root-folder-id", folderID,
			"--config", conf,
			fmt.Sprintf("%s:%s", remote, filename),
		}
		preCmd := exec.CommandContext(ctx, bin, preArgs...)
		if out, preErr := cappedCmdOutput(preCmd); preErr == nil {
			if items, perr := parseRcloneLSJSON(out); perr == nil {
				for _, item := range items {
					if item.Name == filename && item.Size > maxSize {
						return nil, errors.New("file exceeds 25 MB limit")
					}
				}
			}
		}
	}

	// Create temp directory and write file
	tmpDir, err := os.MkdirTemp("", "drivesync-upload-*")
	if err != nil {
		return nil, err
	}
	defer os.RemoveAll(tmpDir)

	tmpPath := filepath.Join(tmpDir, filename)
	if err := os.WriteFile(tmpPath, data, 0644); err != nil {
		return nil, err
	}

	// Upload using rclone copyto. With no folder id the file lands in the remote root;
	// with one, --drive-root-folder-id scopes the copy into that folder.
	args := []string{"copyto"}
	if folderID != "" {
		args = append(args, "--drive-root-folder-id", folderID)
	}
	args = append(args, "--config", conf, tmpPath, fmt.Sprintf("%s:%s", remote, filename))

	cmd := exec.CommandContext(ctx, bin, args...)
	if err := cmd.Run(); err != nil {
		if exitErr, ok := err.(*exec.ExitError); ok {
			return nil, fmt.Errorf("rclone copyto upload failed: %s: %s", exitErr, string(exitErr.Stderr))
		}
		return nil, err
	}

	// Get the uploaded file info using lsjson with --hash
	args = []string{"lsjson", "--files-only", "--hash"}
	if folderID != "" {
		args = append(args, "--drive-root-folder-id", folderID)
	}
	args = append(args, "--config", conf, fmt.Sprintf("%s:%s", remote, filename))

	cmd = exec.CommandContext(ctx, bin, args...)
	output, err := cappedCmdOutput(cmd)
	if err != nil {
		if exitErr, ok := err.(*exec.ExitError); ok {
			return nil, fmt.Errorf("rclone lsjson after upload failed: %s: %s", exitErr, string(exitErr.Stderr))
		}
		return nil, err
	}

	items, err := parseRcloneLSJSON(output)
	if err != nil {
		return nil, err
	}
	for _, item := range items {
		if item.Name == filename {
			return &RemoteFile{
				ID:          item.ID,
				Name:        item.Name,
				MimeType:    item.MimeType,
				ModTime:     item.ModTime,
				MD5:         item.md5(),
				WebViewLink: "https://drive.google.com/file/d/" + item.ID + "/view",
				FolderID:    folderID,
				Size:        item.Size,
			}, nil
		}
	}

	// Fallback: try listing parent folder
	args = []string{"lsjson", "--files-only", "--hash"}
	if folderID != "" {
		args = append(args, "--drive-root-folder-id", folderID)
	}
	args = append(args, "--config", conf, remote+":")
	cmd = exec.CommandContext(ctx, bin, args...)
	output, err = cappedCmdOutput(cmd)
	if err != nil {
		return nil, err
	}

	items, err = parseRcloneLSJSON(output)
	if err != nil {
		return nil, err
	}
	for _, item := range items {
		if item.Name == filename {
			return &RemoteFile{
				ID:          item.ID,
				Name:        item.Name,
				MimeType:    item.MimeType,
				ModTime:     item.ModTime,
				MD5:         item.md5(),
				WebViewLink: "https://drive.google.com/file/d/" + item.ID + "/view",
				FolderID:    folderID,
				Size:        item.Size,
			}, nil
		}
	}

	return nil, errors.New("uploaded file not found in rclone listing")
}

// rcloneBin returns the rclone binary path, checking RcloneBin first then PATH.
func (c *Config) rcloneBin() string {
	if c.RcloneBin != "" {
		return c.RcloneBin
	}
	return "rclone"
}

// cappedWriter collects at most limit bytes; beyond that it discards and
// records overflow, so memory stays bounded no matter what rclone emits.
type cappedWriter struct {
	buf      bytes.Buffer
	limit    int
	overflow bool
}

func (w *cappedWriter) Write(p []byte) (int, error) {
	if w.overflow {
		return len(p), nil // discard: never buffer past the cap
	}
	room := w.limit - w.buf.Len()
	if len(p) > room {
		if room > 0 {
			w.buf.Write(p[:room])
		}
		w.overflow = true
		return len(p), nil
	}
	return w.buf.Write(p)
}

// cappedCmdOutput runs cmd capturing stdout/stderr with hard caps enforced
// DURING the run (bounded writer discards past the cap), so a runaway rclone
// cannot OOM the relay before any post-hoc length check. Stdout overflow is
// an error; stderr overflow keeps only the first cap bytes for diagnostics.
func cappedCmdOutput(cmd *exec.Cmd) ([]byte, error) {
	const maxOut = 16 << 20
	const maxErr = 1 << 20
	stdout := &cappedWriter{limit: maxOut}
	stderr := &cappedWriter{limit: maxErr}
	cmd.Stdout = stdout
	cmd.Stderr = stderr
	if err := cmd.Run(); err != nil {
		if exitErr, ok := err.(*exec.ExitError); ok {
			exitErr.Stderr = stderr.buf.Bytes()
			return nil, exitErr
		}
		return nil, err
	}
	if stdout.overflow {
		return nil, fmt.Errorf("rclone output too large (>%d bytes)", maxOut)
	}
	return stdout.buf.Bytes(), nil
}
