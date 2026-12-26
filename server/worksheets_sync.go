package main

// Worksheets ↔ Google Drive two-way sync. The vault (local files) is the source of
// truth for content; Drive is a mirror. Every decision goes through
// drivevault.DecideSync so a synced item is never pushed and pulled back and forth
// (anti ping-pong). No Drive folder/file ID is ever hardcoded here: they come from
// GOOGLE_DRIVE_FOLDERS / DRIVE_IDS_FILE or from the web UI.

import (
	"context"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"study-relay/drivepdf"
	"study-relay/drivesync"
	"study-relay/drivevault"
)

const driveSyncEvery = 3 * time.Minute

// worksheetVault returns the worksheet vault, lazily creating it under worksheetsDir.
// When worksheetsDir is empty (unit tests) a temp dir is used so nothing is written to /.
func (s *Server) worksheetVault() (*drivevault.Vault, error) {
	dir := s.worksheetsDir
	if dir == "" {
		dir = filepath.Join(os.TempDir(), "study-relay-worksheets-test")
	}
	v, err := drivevault.New(dir)
	if err != nil {
		return nil, err
	}
	return v, nil
}

// worksheetExt maps a format to the vault file extension.
func worksheetExt(format string) string {
	switch strings.ToLower(strings.TrimSpace(format)) {
	case "pdf":
		return ".pdf"
	case "html":
		return ".html"
	case "md", "markdown":
		return ".md"
	case "txt":
		return ".txt"
	case "":
		return ".pdf"
	default:
		e := strings.ToLower(strings.TrimSpace(format))
		if !strings.HasPrefix(e, ".") {
			e = "." + e
		}
		return e
	}
}

// driveConfig returns the live Drive transport configuration (never copied: it holds a mutex).
func (s *Server) driveConfig() *drivesync.Config {
	return &s.integ().Drive
}

// driveStatus reports the live transport status.
func (s *Server) driveStatus() drivesync.Status {
	return s.driveConfig().Status()
}

// driveReady reports whether Drive can be read (and folders are configured).
func (s *Server) driveReady() bool {
	in := s.integ()
	return in.Drive.Status().Read && len(s.driveFoldersLocked()) > 0
}

// driveFoldersLocked returns the connected folders (nil-safe).
func (s *Server) driveFoldersLocked() []DriveFolder {
	_, st, err := s.store.Get()
	if err != nil || st == nil {
		return nil
	}
	return st.DriveFolders
}

// worksheetByIDLocked finds a worksheet by id.
func worksheetByID(st *State, id string) *Worksheet {
	for i := range st.Worksheets {
		if st.Worksheets[i].ID == id {
			return &st.Worksheets[i]
		}
	}
	return nil
}

// folderByKeyLocked finds a connected folder by key or folder id.
func folderByKey(st *State, key string) *DriveFolder {
	for i := range st.DriveFolders {
		if st.DriveFolders[i].Key == key || st.DriveFolders[i].FolderID == key {
			return &st.DriveFolders[i]
		}
	}
	return nil
}

// syncStats accumulates the outcome of one 2-way sync pass.
type syncStats struct {
	Pushed    int      `json:"pushed"`
	Pulled    int      `json:"pulled"`
	Conflicts int      `json:"conflicts"`
	Errors    []string `json:"errors"`
}

func (s *Server) errf(st *syncStats, format string, args ...any) {
	st.Errors = append(st.Errors, fmt.Sprintf(format, args...))
	s.integ().setErr("drive", fmt.Errorf(format, args...))
}

// renderedFile is one rendered worksheet format, computed purely (no I/O).
type renderedFile struct {
	ext  string
	data []byte
}

// renderWorksheetFiles computes the rendered formats for w WITHOUT any I/O
// (pure CPU), returning the files to write plus the flag/primary updates to
// apply to the stored worksheet. Callers holding no lock should compute here,
// write via writeWorksheetFiles, then apply the flags inside a short
// store.Update — so PDF rendering never blocks Get/Put under store.mu.
func renderWorksheetFiles(w *Worksheet) (files []renderedFile, primary string, hasPDF, hasMD, hasHTML bool) {
	if w.MimeType != "" { // an uploaded or pulled file: never redraw
		return nil, worksheetExt(w.LocalExt), w.HasPDF, w.HasMD, w.HasHTML
	}
	problems := w.Problems
	content := w.Content
	if content == "" && len(problems) > 0 {
		var b strings.Builder
		for _, p := range problems {
			fmt.Fprintf(&b, "%d. %s\n", p.Number, p.Prompt)
			if p.Hint != "" {
				fmt.Fprintf(&b, "   Hint: %s\n", p.Hint)
			}
			if p.Answer != "" {
				fmt.Fprintf(&b, "   Answer: %s\n", p.Answer)
			}
		}
		content = b.String()
	}
	ext := worksheetExt(w.Format)
	if w.LocalExt != "" {
		ext = worksheetExt(w.LocalExt)
	}
	primary = ext
	hasPDF, hasMD, hasHTML = w.HasPDF, w.HasMD, w.HasHTML
	if ext == ".pdf" {
		files = append(files, renderedFile{".pdf", drivepdf.RenderPDF(w.Title, w.Course, w.Subtitle, content, problems)})
		hasPDF = true
	}
	if w.HasMD || ext == ".md" {
		files = append(files, renderedFile{".md", []byte(drivepdf.RenderMarkdown(w.Title, w.Course, w.Subtitle, content, problems))})
		hasMD = true
	}
	if w.HasHTML || ext == ".html" {
		files = append(files, renderedFile{".html", []byte(drivepdf.RenderHTML(w.Title, w.Course, w.Subtitle, content, problems))})
		hasHTML = true
	}
	if !hasPDF && !hasMD && !hasHTML {
		// Rendered nothing yet: default to PDF so downloads always work.
		files = append(files, renderedFile{".pdf", drivepdf.RenderPDF(w.Title, w.Course, w.Subtitle, content, problems)})
		hasPDF = true
		primary = ".pdf"
	}
	return files, primary, hasPDF, hasMD, hasHTML
}

// writeWorksheetFiles writes rendered files to the vault (disk I/O — call
// WITHOUT holding store.mu) and returns per-ext sizes.
func (s *Server) writeWorksheetFiles(id string, files []renderedFile) (map[string]int64, error) {
	v, err := s.worksheetVault()
	if err != nil {
		return nil, err
	}
	sizes := map[string]int64{}
	for _, f := range files {
		_, sz, err := v.WriteFile(id, f.ext, f.data)
		if err != nil {
			return sizes, err
		}
		sizes[f.ext] = sz
	}
	return sizes, nil
}

// applyRenderedFlags stamps render results onto a stored worksheet.
func applyRenderedFlags(w *Worksheet, primary string, hasPDF, hasMD, hasHTML bool, sizes map[string]int64) {
	w.HasPDF, w.HasMD, w.HasHTML = hasPDF, hasMD, hasHTML
	w.LocalExt = primary
	w.DownloadURL = "/api/worksheets/" + w.ID + "/download?format=" + strings.TrimPrefix(primary, ".")
	if sz := sizes[primary]; sz > 0 {
		w.SizeBytes = sz
	}
}

// renderWorksheetLocked fills the vault with the rendered formats for w and flags them.
// Kept for callers that already hold a worksheet pointer; new callers should
// prefer renderWorksheetFiles + writeWorksheetFiles + applyRenderedFlags so
// rendering/writing happens outside store.mu.
func (s *Server) renderWorksheetLocked(w *Worksheet) (*drivevault.Vault, string, error) {
	v, err := s.worksheetVault()
	if err != nil {
		return nil, "", err
	}
	if w.MimeType != "" { // an uploaded or pulled file: the vault copy is the original, never redraw it
		return v, worksheetExt(w.LocalExt), nil
	}
	files, primary, hasPDF, hasMD, hasHTML := renderWorksheetFiles(w)
	sizes, err := s.writeWorksheetFiles(w.ID, files)
	if err != nil {
		return nil, "", err
	}
	applyRenderedFlags(w, primary, hasPDF, hasMD, hasHTML, sizes)
	return v, primary, nil
}

// pushWorksheet uploads w's primary vault file outside the state lock (an upload can take
// minutes), then records the result in a second short save.
func (s *Server) pushWorksheet(ctx context.Context, id string) error {
	s.drivePushMu.Lock() // one upload at a time, so a second push reuses the first one's Drive file
	defer s.drivePushMu.Unlock()
	cfg := s.driveConfig()
	if !cfg.Status().Write {
		return fmt.Errorf("drive is not writable")
	}
	_, st, err := s.store.Get()
	if err != nil {
		return err
	}
	w := worksheetByID(st, id)
	if w == nil {
		return fmt.Errorf("worksheet %s not found", id)
	}
	folder := w.DriveFolderID
	if folder == "" {
		if len(st.DriveFolders) == 0 {
			return fmt.Errorf("no drive folder connected")
		}
		folder = st.DriveFolders[0].FolderID
	}
	if err := drivesync.ValidateFolderID(folder); err != nil {
		return err
	}
	v, err := s.worksheetVault()
	if err != nil {
		return err
	}
	ext := worksheetExt(w.LocalExt)
	data, err := v.ReadFile(id, ext)
	if err != nil {
		return fmt.Errorf("read vault file: %w", err)
	}
	name := drivepdf.SanitizeFilename(w.Title, strings.TrimPrefix(ext, "."))
	if w.DriveFileID != "" && w.DriveFilename != "" {
		// Reuse the existing remote name so the rclone path (copyto by name)
		// overwrites the same Drive file instead of creating a duplicate on
		// every title edit (REST PATCHes by ID; rclone has no ID upload).
		name = w.DriveFilename
	}
	remote, upErr := cfg.UploadFile(ctx, folder, name, data, w.DriveFileID)
	_, _, err = s.store.Update(func(st *State) error {
		cur := worksheetByID(st, id)
		if cur == nil {
			return errNoChange
		}
		if upErr != nil {
			if cur.SyncStatus == "pending_upload" && cur.SyncError == upErr.Error() {
				return errNoChange // same failure as last pass: no rewrite
			}
			cur.SyncStatus, cur.SyncError = "pending_upload", upErr.Error()
			return nil
		}
		cur.DriveFolderID, cur.DriveFileID, cur.DriveURL = folder, remote.ID, remote.WebViewLink
		cur.DriveModTime, cur.RemoteMD5 = remote.ModTime, remote.MD5
		cur.SyncError = ""
		cur.SizeBytes = int64(len(data))
		if cur.UpdatedAt == w.UpdatedAt { // edited during the upload: stays pending for the next pass
			cur.SyncStatus = "synced"
		}
		return nil
	})
	if upErr != nil {
		return upErr
	}
	if err == errNoChange {
		err = nil
	}
	return err
}

// driveSyncTimes returns the folders and last-sync time with the in-memory sync times laid
// over them; the state stores them only when a folder's error or file count changes.
func (s *Server) driveSyncTimes(st *State) ([]DriveFolder, string) {
	folders := append([]DriveFolder{}, st.DriveFolders...)
	for i := range folders {
		if t, ok := s.driveSyncedAt.Load(folders[i].Key); ok {
			folders[i].LastSync = t.(string)
		}
	}
	last := st.Meta.LastDriveSync
	if t, ok := s.driveSyncedAt.Load(""); ok {
		last = t.(string)
	}
	return folders, last
}

// syncDriveAll runs one full 2-way pass: push local pending items, then reconcile
// every connected folder with drivevault.DecideSync.
func (s *Server) syncDriveAll(ctx context.Context) (map[string]any, error) {
	s.driveSyncMu.Lock()
	defer s.driveSyncMu.Unlock()
	stats := &syncStats{Errors: []string{}}
	cfg := s.driveConfig()
	report := func() map[string]any {
		_, st, _ := s.store.Get()
		folders := []DriveFolder{}
		worksheets := []Worksheet{}
		last := ""
		if st != nil {
			folders, last = s.driveSyncTimes(st)
			worksheets = st.Worksheets
		}
		return map[string]any{
			"pushed": stats.Pushed, "pulled": stats.Pulled, "conflicts": stats.Conflicts,
			"errors": stats.Errors, "folders": folders, "worksheets": worksheets,
			"last_sync": last,
		}
	}
	if !cfg.Status().Read {
		s.integ().setErr("drive", fmt.Errorf("drive is not configured"))
		stats.Errors = append(stats.Errors, "drive is not configured")
		return report(), nil
	}

	// 1. Push local pending items.
	pending := []string{}
	_, st, _ := s.store.Get()
	if st != nil {
		for _, w := range st.Worksheets {
			if w.SyncStatus == "pending_upload" {
				pending = append(pending, w.ID)
			}
		}
	}
	for _, id := range pending {
		if err := s.renderAndPush(ctx, id); err != nil {
			s.errf(stats, "push %s: %v", id, err)
			continue
		}
		stats.Pushed++
	}

	// 2. Reconcile each connected folder.
	_, st, _ = s.store.Get()
	if st == nil {
		return report(), nil
	}
	type folderResult struct {
		err   string
		count int
	}
	results := map[string]folderResult{}
	folders := append([]DriveFolder{}, st.DriveFolders...)
	for _, f := range folders {
		if f.FolderID == "" {
			continue
		}
		files, err := cfg.ListFolder(ctx, f.FolderID)
		if err != nil {
			s.errf(stats, "list %s: %v", f.Key, err)
			results[f.Key] = folderResult{err: err.Error(), count: f.FileCount}
			continue
		}
		var wg sync.WaitGroup
		sem := make(chan struct{}, 3)
		var statsMu sync.Mutex
		for _, rf := range files {
			if rf.MimeType == "application/vnd.google-apps.folder" {
				continue
			}
			wg.Add(1)
			sem <- struct{}{}
			go func(rf drivesync.RemoteFile) {
				defer wg.Done()
				defer func() { <-sem }()
				if err := s.reconcileRemote(ctx, f, rf, stats, &statsMu); err != nil {
					statsMu.Lock()
					s.errf(stats, "reconcile %s/%s: %v", f.Key, rf.Name, err)
					statsMu.Unlock()
				}
			}(rf)
		}
		wg.Wait()
		results[f.Key] = folderResult{count: len(files)}
	}

	// One save per pass, and only when a folder's error or file count changed.
	now := s.now().Format(localLayout)
	s.driveSyncedAt.Store("", now)
	for key := range results {
		s.driveSyncedAt.Store(key, now)
	}
	_, _, _ = s.store.Update(func(st *State) error {
		changed := false
		for i := range st.DriveFolders {
			f := &st.DriveFolders[i]
			r, ok := results[f.Key]
			if !ok || (f.Error == r.err && f.FileCount == r.count) {
				continue
			}
			f.Error, f.FileCount, f.LastSync = r.err, r.count, now
			changed = true
		}
		if !changed {
			return errNoChange
		}
		st.Meta.LastDriveSync = now
		return nil
	})
	s.integ().setErr("drive", nil)
	return report(), nil
}

// renderAndPush re-renders a written worksheet (stored files are kept as-is) and pushes it.
// Rendering + vault writes happen outside store.mu (on a snapshot copy);
// only the flag stamp takes the lock.
func (s *Server) renderAndPush(ctx context.Context, id string) error {
	_, st, err := s.store.Get()
	if err != nil {
		return err
	}
	w := worksheetByID(st, id)
	if w == nil {
		return fmt.Errorf("worksheet %s not found", id)
	}
	if w.MimeType != "" {
		return s.pushWorksheet(ctx, id)
	}
	snapshot := *w
	baseUpdatedAt := snapshot.UpdatedAt
	files, primary, hasPDF, hasMD, hasHTML := renderWorksheetFiles(&snapshot)
	// Back up any existing vault files so a stale/aborted stamp can restore
	// the bytes that match the stored state (state↔vault consistency).
	type vaultBackup struct {
		ext  string
		data []byte
	}
	var backups []vaultBackup
	if v, verr := s.worksheetVault(); verr == nil {
		for _, f := range files {
			if old, rerr := v.ReadFile(id, f.ext); rerr == nil {
				backups = append(backups, vaultBackup{f.ext, old})
			}
		}
	}
	restoreVault := func() {
		v, verr := s.worksheetVault()
		if verr != nil {
			return
		}
		backedUp := map[string]bool{}
		for _, b := range backups {
			backedUp[b.ext] = true
			_, _, _ = v.WriteFile(id, b.ext, b.data)
		}
		// Exts with no prior file: remove the just-written bytes (orphan cleanup).
		for _, f := range files {
			if !backedUp[f.ext] {
				_ = v.Delete(id, f.ext)
			}
		}
	}
	sizes, err := s.writeWorksheetFiles(id, files)
	if err != nil {
		restoreVault()
		return err
	}
	_, _, err = s.store.Update(func(st *State) error {
		cur := worksheetByID(st, id)
		if cur == nil {
			return fmt.Errorf("worksheet %s not found", id)
		}
		if cur.UpdatedAt != baseUpdatedAt {
			return errNoChange // changed since preview: discard stale render
		}
		applyRenderedFlags(cur, primary, hasPDF, hasMD, hasHTML, sizes)
		return nil
	})
	if err == errNoChange {
		restoreVault()
		return s.pushWorksheet(ctx, id)
	}
	if err != nil {
		restoreVault()
		return err
	}
	return s.pushWorksheet(ctx, id)
}

// reconcileRemote applies one Drive file to the local catalog per DecideSync.
func (s *Server) reconcileRemote(ctx context.Context, f DriveFolder, rf drivesync.RemoteFile, stats *syncStats, statsMu *sync.Mutex) error {
	_, st, err := s.store.Get()
	if err != nil || st == nil {
		return err
	}
	existing := worksheetByDriveFile(st, rf.ID)
	decision := drivevault.Noop
	localStatus, localUpdated, localMod, localMD5 := "", "", "", ""
	if existing != nil {
		localStatus, localUpdated, localMod, localMD5 = existing.SyncStatus, existing.UpdatedAt, existing.DriveModTime, existing.RemoteMD5
	}
	decision = drivevault.DecideSync(localStatus, localUpdated, localMod, localMD5, rf.ModTime, rf.MD5)

	switch decision {
	case drivevault.Noop:
		return nil
	case drivevault.PushLocalToDrive:
		if existing == nil {
			return nil
		}
		err := s.renderAndPush(ctx, existing.ID)
		if err == nil {
			statsMu.Lock()
			stats.Pushed++
			statsMu.Unlock()
		}
		return err
	case drivevault.PullDriveToLocal, drivevault.ConflictCopy:
		data, err := s.driveConfig().DownloadFileInFolder(ctx, f.FolderID, rf.ID, rf.Name)
		if err != nil {
			return err
		}
		ext := vaultExtForName(rf.Name)
		if decision == drivevault.ConflictCopy && existing != nil {
			statsMu.Lock()
			stats.Conflicts++
			statsMu.Unlock()
			if err := s.addDriveCopyLocked(f, rf, data, ext); err != nil {
				return err
			}
			return nil
		}
		if existing == nil {
			if err := s.addPulledLocked(f, rf, data, ext); err != nil {
				return err
			}
			statsMu.Lock()
			stats.Pulled++
			statsMu.Unlock()
			return nil
		}
		// Hoist the vault write BEFORE store.Update (disk I/O must not hold
		// store.mu); staleness is rechecked inside Update against the
		// snapshot taken above, and the prior bytes are restored on abort.
		var prevData []byte
		hasPrev := false
		if v, verr := s.worksheetVault(); verr != nil {
			return verr
		} else {
			if old, rerr := v.ReadFile(existing.ID, ext); rerr == nil {
				prevData, hasPrev = old, true
			}
			if _, _, verr := v.WriteFile(existing.ID, ext, data); verr != nil {
				return verr
			}
		}
		restorePrev := func() {
			if v, verr := s.worksheetVault(); verr == nil {
				if hasPrev {
					_, _, _ = v.WriteFile(existing.ID, ext, prevData)
				} else {
					_ = v.Delete(existing.ID, ext) // no prior file: remove orphan bytes
				}
			}
		}
		_, _, err = s.store.Update(func(st *State) error {
			w := worksheetByID(st, existing.ID)
			if w == nil {
				return errNoChange
			}
			if w.UpdatedAt != localUpdated || w.DriveModTime != localMod || w.RemoteMD5 != localMD5 {
				return errNoChange // local copy moved on since the decision
			}
			prevStatus := w.SyncStatus
			w.MimeType, w.Content, w.Problems = fileMime(rf.MimeType), "", nil // now a stored file
			w.LocalExt = ext
			w.SizeBytes = int64(len(data))
			w.DriveFileID = rf.ID
			w.DriveFilename = rf.Name
			w.DriveModTime = rf.ModTime
			w.RemoteMD5 = rf.MD5
			w.DriveURL = rf.WebViewLink
			w.DownloadURL = "/api/worksheets/" + w.ID + "/download?format=" + strings.TrimPrefix(ext, ".")
			w.SyncStatus = "synced"
			w.SyncError = ""
			w.UpdatedAt = s.now().Format(localLayout)
			if prevStatus == "drive_only" || w.Title == "" {
				w.Title = titleFromName(rf.Name)
			}
			setFormatFlags(w, ext)
			return nil
		})
		if err == errNoChange {
			restorePrev()
			return nil
		}
		if err != nil {
			restorePrev()
			return err
		}
		if err == nil {
			statsMu.Lock()
			stats.Pulled++
			statsMu.Unlock()
		}
		return err
	}
	return nil
}

// addPulledLocked records a Drive-only file as a new local worksheet.
func (s *Server) addPulledLocked(f DriveFolder, rf drivesync.RemoteFile, data []byte, ext string) error {
	// Vault write BEFORE the store lock (disk I/O must not block Get/Put);
	// the id is minted here and the dedupe rechecked inside Update.
	id := "ws-" + s.newID()
	if v, verr := s.worksheetVault(); verr != nil {
		return verr
	} else if _, _, verr := v.WriteFile(id, ext, data); verr != nil {
		return verr
	}
	addedPulled := false
	_, _, err := s.store.Update(func(st *State) error {
		if worksheetByDriveFile(st, rf.ID) != nil {
			return nil
		}
		w := Worksheet{
			ID: id, Title: titleFromName(rf.Name), Track: f.Key, Format: strings.TrimPrefix(ext, "."),
			MimeType: fileMime(rf.MimeType), LocalExt: ext, SizeBytes: int64(len(data)),
			DriveFolderID: f.FolderID, DriveFileID: rf.ID, DriveFilename: rf.Name, DriveURL: rf.WebViewLink,
			DriveModTime: rf.ModTime, SyncStatus: "synced", CreatedAt: s.now().Format(localLayout),
			UpdatedAt: s.now().Format(localLayout),
		}
		w.RemoteMD5 = rf.MD5
		setFormatFlags(&w, ext)
		w.DownloadURL = "/api/worksheets/" + id + "/download?format=" + strings.TrimPrefix(ext, ".")
		st.Worksheets = append(st.Worksheets, w)
		addedPulled = true
		return nil
	})
	if err != nil || !addedPulled {
		if v, verr := s.worksheetVault(); verr == nil {
			_ = v.DeleteAll(id) // orphan cleanup: deduped or failed Update
		}
	}
	return err
}

// addDriveCopyLocked keeps the local item and adds the Drive version as a copy.
func (s *Server) addDriveCopyLocked(f DriveFolder, rf drivesync.RemoteFile, data []byte, ext string) error {
	// Fast-path dedupe before writing a vault file (avoids orphan files on
	// the every-3-minutes conflict path); rechecked again inside Update.
	if _, cur, gerr := s.store.Get(); gerr == nil && rf.ID != "" {
		for i := range cur.Worksheets {
			w := &cur.Worksheets[i]
			if w.DriveFileID == rf.ID && strings.HasSuffix(w.Title, "(Drive copy)") && (rf.MD5 == "" || w.RemoteMD5 == rf.MD5) {
				return nil
			}
		}
	}
	// Vault write BEFORE the store lock; id minted here.
	id := "ws-" + s.newID()
	if v, verr := s.worksheetVault(); verr != nil {
		return verr
	} else if _, _, verr := v.WriteFile(id, ext, data); verr != nil {
		return verr
	}
	added := false
	_, _, err := s.store.Update(func(st *State) error {
		// Dedupe on (DriveFileID, MD5): while a conflict persists this runs
		// every sync pass (3 min) and would otherwise add a new "(Drive copy)"
		// worksheet + vault file each time, growing without bound.
		if rf.ID != "" && rf.MD5 != "" {
			for i := range st.Worksheets {
				w := &st.Worksheets[i]
				if w.DriveFileID == rf.ID && w.RemoteMD5 == rf.MD5 && strings.HasSuffix(w.Title, "(Drive copy)") {
					return nil
				}
			}
		} else if rf.ID != "" {
			// No MD5 to key on: dedupe on DriveFileID alone for copy variants.
			for i := range st.Worksheets {
				w := &st.Worksheets[i]
				if w.DriveFileID == rf.ID && strings.HasSuffix(w.Title, "(Drive copy)") {
					return nil
				}
			}
		}
		w := Worksheet{
			ID: id, Title: titleFromName(rf.Name) + " (Drive copy)", Track: f.Key,
			Format: strings.TrimPrefix(ext, "."), MimeType: fileMime(rf.MimeType), LocalExt: ext,
			SizeBytes: int64(len(data)), DriveFolderID: f.FolderID, DriveFileID: rf.ID, DriveFilename: rf.Name,
			DriveURL: rf.WebViewLink, DriveModTime: rf.ModTime, SyncStatus: "synced",
			CreatedAt: s.now().Format(localLayout), UpdatedAt: s.now().Format(localLayout),
		}
		w.RemoteMD5 = rf.MD5
		setFormatFlags(&w, ext)
		w.DownloadURL = "/api/worksheets/" + id + "/download?format=" + strings.TrimPrefix(ext, ".")
		st.Worksheets = append(st.Worksheets, w)
		added = true
		return nil
	})
	if err != nil || !added {
		if v, verr := s.worksheetVault(); verr == nil {
			_ = v.DeleteAll(id)
		}
	}
	return err
}

// assignWorksheetLocked creates or links a downloadable Task for a worksheet and replans.
func (s *Server) assignWorksheetLocked(st *State, worksheetID string, in AssignWorksheetInput) (string, error) {
	w := worksheetByID(st, worksheetID)
	if w == nil {
		return "", fmt.Errorf("worksheet %s not found", worksheetID)
	}
	title := strings.TrimSpace(in.Title)
	if title == "" {
		title = w.Title
	}
	course := strings.TrimSpace(in.Course)
	if course == "" {
		course = w.Course
	}
	download := "/api/worksheets/" + w.ID + "/download?format=" + strings.TrimPrefix(worksheetExt(w.LocalExt), ".")
	taskID := w.AssignedTaskID
	if taskID == "" {
		taskID = "ws-task-" + s.newID()
	}
	est := in.EstimatedMinutes
	if est <= 0 {
		est = 25
	}
	load := in.CognitiveLoad
	if load <= 0 {
		load = 3
	}
	var due string
	if in.DueAt != nil {
		due = strings.TrimSpace(*in.DueAt)
	}
	found := false
	for i := range st.Tasks {
		if st.Tasks[i].ID != taskID {
			continue
		}
		found = true
		t := &st.Tasks[i]
		t.Title, t.Course = title, course
		t.WorksheetID, t.DownloadURL, t.DriveURL = w.ID, download, w.DriveURL
		t.EstMinutes, t.LLMMinutes, t.CognitiveLoad = est, est, load
		t.Status = "open"
		if due != "" {
			t.DueAt = due
		}
		break
	}
	if !found {
		st.Tasks = append(st.Tasks, Task{
			ID: taskID, Source: "mcp", Course: course, Title: title, Category: "homework",
			TaskType: "HW", DueAt: due, CognitiveLoad: load, LLMMinutes: est, EstMinutes: est,
			Confidence: 0.8, EstSource: "heuristic", EstWhy: "assigned worksheet", Status: "open",
			WorksheetID: w.ID, DownloadURL: download, DriveURL: w.DriveURL,
		})
	}
	w.AssignedTaskID = taskID
	w.DownloadURL = download
	ReplanServer(st, s.now(), s.newID, s.loc)
	return taskID, nil
}

// seedDriveOnStartup merges optional configured folders/tracks into the catalog.
func (s *Server) seedDriveOnStartup() {
	_, _, _ = s.store.Update(func(st *State) error {
		s.seedDriveTracksLocked(st)
		for i := range st.Worksheets {
			if st.Worksheets[i].MimeType != "" {
				st.Worksheets[i].Content = "" // a stored file's text is read from the vault on demand
			}
		}
		return nil
	})
}

// seedDriveTracksLocked merges GOOGLE_DRIVE_FOLDERS and DRIVE_IDS_FILE entries without
// overwriting anything that is already synced.
func (s *Server) seedDriveTracksLocked(st *State) {
	in := s.integ()
	for _, fe := range drivevault.ParseFoldersEnv(in.DriveFolders) {
		if folderByKey(st, fe.Key) != nil {
			continue
		}
		st.DriveFolders = append(st.DriveFolders, DriveFolder{
			Key: fe.Key, Name: fe.Name, FolderID: fe.FolderID,
			DriveURL: "https://drive.google.com/drive/folders/" + fe.FolderID,
		})
	}
	if in.DriveIDsFile == "" {
		return
	}
	raw, err := os.ReadFile(in.DriveIDsFile)
	if err != nil {
		return
	}
	tracks, err := drivevault.ParseDriveIDsJSON(raw)
	if err != nil {
		return
	}
	for key, t := range tracks {
		if t.Folder == "" {
			continue
		}
		fid := drivevault.ExtractFolderID(t.Folder)
		if fid == "" {
			continue
		}
		if folderByKey(st, key) == nil {
			st.DriveFolders = append(st.DriveFolders, DriveFolder{
				Key: key, Name: key, FolderID: fid,
				DriveURL: "https://drive.google.com/drive/folders/" + fid,
			})
		}
		seedTrackFilesLocked(st, s, key, fid, t, in.Drive.Status().Mode)
	}
}

// seedTrackFilesLocked adds tracked (not yet synced) file entries for a track. For public
// tracks we can list names before the first reconcile, so we add lightweight drive_only
// placeholders; private tracks are populated by the reconcile pass (which has access).
func seedTrackFilesLocked(st *State, s *Server, key, folderID string, t drivevault.SeedTrack, mode string) {
	if mode != "public" {
		return
	}
	now := s.now().Format(localLayout)
	add := func(label, fileID string) {
		if label == "" || fileID == "" {
			return
		}
		if worksheetByDriveFile(st, fileID) != nil {
			return
		}
		id := "ws-" + s.newID()
		st.Worksheets = append(st.Worksheets, Worksheet{
			ID: id, Title: key + " " + label, Track: key, DriveFolderID: folderID,
			DriveFileID: fileID, DriveURL: "https://drive.google.com/file/d/" + fileID + "/view",
			DownloadURL: "/api/worksheets/" + id + "/download?format=pdf",
			Format:      "pdf", SyncStatus: "drive_only", CreatedAt: now, UpdatedAt: now,
		})
	}
	for label, fileID := range t.Files {
		add(label, fileID)
	}
	for label, fileID := range t.Days {
		add(label, fileID)
	}
}

// driveSyncLoop periodically runs a 2-way sync. It does an initial pass shortly after
// startup (so freshly-seeded public tracks populate quickly) then every driveSyncEvery.
func (s *Server) driveSyncLoop(ctx context.Context) {
	t := time.NewTimer(10 * time.Second)
	defer t.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-t.C:
			if s.driveReady() {
				cctx, cancel := context.WithTimeout(ctx, 5*time.Minute)
				_, _ = s.syncDriveAll(cctx)
				cancel()
			}
			t.Reset(driveSyncEvery)
		}
	}
}

// ---------------------------------------------------------------- helpers

func worksheetByDriveFile(st *State, fileID string) *Worksheet {
	if fileID == "" {
		return nil
	}
	for i := range st.Worksheets {
		if st.Worksheets[i].DriveFileID == fileID {
			return &st.Worksheets[i]
		}
	}
	return nil
}

func worksheetByDriveName(st *State, name string) *Worksheet {
	for i := range st.Worksheets {
		if st.Worksheets[i].Title == titleFromName(name) {
			return &st.Worksheets[i]
		}
	}
	return nil
}

func vaultExtForName(name string) string {
	e := strings.ToLower(filepath.Ext(name))
	switch e {
	case ".pdf", ".md", ".html", ".txt", ".docx", ".xlsx", ".pptx", ".png", ".jpg":
		return e
	case "":
		return ".bin"
	default:
		return ".bin"
	}
}

func titleFromName(name string) string {
	base := strings.TrimSuffix(filepath.Base(name), filepath.Ext(name))
	base = strings.ReplaceAll(base, "_", " ")
	return strings.TrimSpace(base)
}

// looksLikeFileID reports whether s is a Google Drive file ID (not a human filename).
// Real Drive file IDs are long, base64-ish tokens that typically start with "1".
func looksLikeFileID(s string) bool {
	if len(s) < 25 {
		return false
	}
	for _, r := range s {
		if (r >= 'a' && r <= 'z') || (r >= 'A' && r <= 'Z') || (r >= '0' && r <= '9') || r == '-' || r == '_' {
			continue
		}
		return false
	}
	return true
}

func sanitizeKey(s string) string {
	var b strings.Builder
	for _, r := range strings.ToLower(s) {
		if (r >= 'a' && r <= 'z') || (r >= '0' && r <= '9') || r == '-' || r == '_' {
			b.WriteRune(r)
		} else {
			b.WriteRune('-')
		}
	}
	out := strings.Trim(b.String(), "-")
	if out == "" {
		return "file"
	}
	if len(out) > 40 {
		out = out[:40]
	}
	return out
}

// fileMime marks a worksheet as a stored file, which is never redrawn from text.
func fileMime(m string) string {
	if m == "" {
		return "application/octet-stream"
	}
	return m
}

func setFormatFlags(w *Worksheet, ext string) {
	switch strings.ToLower(ext) {
	case ".pdf":
		w.HasPDF, w.Format = true, "pdf"
	case ".md":
		w.HasMD, w.Format = true, "md"
	case ".html":
		w.HasHTML, w.Format = true, "html"
	}
}
