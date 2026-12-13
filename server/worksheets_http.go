package main

// HTTP API for the worksheet vault. The JSON shapes match web/src/app/worksheetsApi.ts
// exactly (WorksheetItem, DriveFolderItem, DriveStatusInfo, DriveSyncReport).

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"path/filepath"
	"strings"
	"time"

	"study-relay/drivepdf"
	"study-relay/drivesync"
	"study-relay/drivevault"
)

// AssignWorksheetInput is the body of POST /api/worksheets/{id}/assign.
type AssignWorksheetInput struct {
	Title            string  `json:"title"`
	Course           string  `json:"course"`
	DueAt            *string `json:"due_at"`
	EstimatedMinutes int     `json:"estimated_minutes"`
	CognitiveLoad    int     `json:"cognitive_load"`
}

// CreateWorksheetInput is the body of POST /api/worksheets.
type CreateWorksheetInput struct {
	ID               string    `json:"id"`
	Title            string    `json:"title"`
	Course           string    `json:"course"`
	Track            string    `json:"track"`
	Subtitle         string    `json:"subtitle"`
	Format           string    `json:"format"`
	Content          string    `json:"content"`
	Problems         []Problem `json:"problems"`
	FolderID         string    `json:"folder_id"`
	PushToDrive      *bool     `json:"push_to_drive"`
	AssignTask       bool      `json:"assign_task"`
	DueAt            string    `json:"due_at"`
	EstimatedMinutes int       `json:"estimated_minutes"`
	CognitiveLoad    int       `json:"cognitive_load"`
}

// worksheetsStatus builds the DriveStatusInfo payload (never any secret).
func (s *Server) worksheetsStatus() map[string]any {
	st := s.integ().Status()
	_, state, _ := s.store.Get()
	folders := []DriveFolder{}
	if state != nil {
		folders, _ = s.driveSyncTimes(state)
	}
	return map[string]any{
		"read":    st["google_drive_read"],
		"write":   st["google_drive_write"],
		"mode":    st["google_drive_mode"],
		"folders": folders,
	}
}

// GET /api/worksheets
func (s *Server) listWorksheetsHTTP(w http.ResponseWriter, r *http.Request) {
	q := strings.ToLower(strings.TrimSpace(r.URL.Query().Get("q")))
	track := strings.TrimSpace(r.URL.Query().Get("track"))
	_, st, err := s.store.Get()
	if err != nil {
		httpError(w, http.StatusInternalServerError, err.Error())
		return
	}
	out := []Worksheet{}
	for _, item := range st.Worksheets {
		if track != "" && item.Track != track {
			continue
		}
		if q != "" && !strings.Contains(strings.ToLower(item.Title+" "+item.Subtitle+" "+item.Course+" "+item.Track), q) {
			continue
		}
		out = append(out, item)
	}
	folders, last := s.driveSyncTimes(st)
	writeJSON(w, http.StatusOK, map[string]any{
		"worksheets": out,
		"folders":    folders,
		"status":     s.worksheetsStatus(),
		"last_sync":  last,
	})
}

// POST /api/worksheets — create or update, render, push, optionally assign.
func (s *Server) createWorksheetHTTP(w http.ResponseWriter, r *http.Request) {
	var in CreateWorksheetInput
	if err := json.NewDecoder(io.LimitReader(r.Body, 4<<20)).Decode(&in); err != nil {
		httpError(w, http.StatusBadRequest, "invalid json")
		return
	}
	res, err := s.createOrUpdateWorksheet(r.Context(), in, in.ID != "")
	if err != nil {
		httpError(w, http.StatusBadRequest, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, res)
}

// PUT /api/worksheets/{id}
func (s *Server) updateWorksheetHTTP(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	var in CreateWorksheetInput
	if err := json.NewDecoder(io.LimitReader(r.Body, 4<<20)).Decode(&in); err != nil {
		httpError(w, http.StatusBadRequest, "invalid json")
		return
	}
	in.ID = id
	res, err := s.createOrUpdateWorksheet(r.Context(), in, true)
	if err != nil {
		httpError(w, http.StatusBadRequest, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, res)
}

// preRenderedWorksheet carries render results computed outside store.mu into
// the locked merge in createOrUpdateWorksheet.
type preRenderedWorksheet struct {
	id                     string
	primary                string
	hasPDF, hasMD, hasHTML bool
	sizes                  map[string]int64
	baseUpdatedAt          string // existing worksheet's UpdatedAt at preview time ("" = new)
	existedAtPreview       bool
	backup                 map[string][]byte // prior vault bytes per ext, for restore on abort
}

// createOrUpdateWorksheet is the shared create/update path for HTTP and MCP.
func (s *Server) createOrUpdateWorksheet(ctx context.Context, in CreateWorksheetInput, isUpdate bool) (map[string]any, error) {
	title := strings.TrimSpace(in.Title)
	if title == "" {
		return nil, fmt.Errorf("title is required")
	}
	push := in.PushToDrive == nil || *in.PushToDrive
	var id, taskID string
	var created bool
	var preRendered *preRenderedWorksheet
	// Render (CPU) + vault writes (disk I/O) BEFORE the store lock, mirroring
	// uploadWorksheetHTTP: store.mu must not be held across PDF rendering.
	// The preview mirrors the merge rules below; flags are re-applied inside
	// Update from these precomputed results.
	{
		preview := Worksheet{Title: title, Course: in.Course, Track: in.Track, Subtitle: in.Subtitle, Format: in.Format, Content: in.Content, Problems: in.Problems}
		var baseUpdatedAt string
		var existedAtPreview bool
		if isUpdate && in.ID != "" {
			if _, cur, gerr := s.store.Get(); gerr == nil {
				if ew := worksheetByID(cur, in.ID); ew != nil {
					existedAtPreview = true
					baseUpdatedAt = ew.UpdatedAt
					preview.HasPDF, preview.HasMD, preview.HasHTML = ew.HasPDF, ew.HasMD, ew.HasHTML
					preview.LocalExt = ew.LocalExt
					preview.MimeType = ew.MimeType
					if in.Content == "" && in.Problems == nil {
						preview.Content, preview.Problems = ew.Content, ew.Problems
						if preview.Format == "" {
							preview.Format = ew.Format
						}
					}
				}
			}
		}
		if in.Content != "" || in.Problems != nil {
			preview.MimeType, preview.LocalExt = "", ""
		}
		preview.ID = strings.TrimSpace(in.ID)
		if preview.ID == "" {
			preview.ID = "ws-" + s.newID()
		}
		files, primary, hasPDF, hasMD, hasHTML := renderWorksheetFiles(&preview)
		if len(files) > 0 {
			// Back up prior vault bytes (existing worksheets) for restore.
			backup := map[string][]byte{}
			if existedAtPreview {
				if v, verr := s.worksheetVault(); verr == nil {
					for _, f := range files {
						if old, rerr := v.ReadFile(preview.ID, f.ext); rerr == nil {
							backup[f.ext] = old
						}
					}
				}
			}
			sizes, werr := s.writeWorksheetFiles(preview.ID, files)
			if werr != nil {
				return nil, werr
			}
			// Stash for the locked merge below via closure variables.
			preRendered = &preRenderedWorksheet{id: preview.ID, primary: primary, hasPDF: hasPDF, hasMD: hasMD, hasHTML: hasHTML, sizes: sizes, baseUpdatedAt: baseUpdatedAt, existedAtPreview: existedAtPreview, backup: backup}
		}
	}
	_, _, err := s.store.Update(func(st *State) error {
		var w *Worksheet
		if isUpdate && in.ID != "" {
			w = worksheetByID(st, in.ID)
		}
		if preRendered != nil && preRendered.existedAtPreview && w != nil && w.UpdatedAt != preRendered.baseUpdatedAt {
			return errNoChange // changed since preview: discard stale pre-render
		}
		created = w == nil
		if created {
			id := strings.TrimSpace(in.ID)
			if preRendered != nil && preRendered.id != "" {
				id = preRendered.id // vault files were written under the preview id
			}
			if id == "" {
				id = "ws-" + s.newID()
			}
			w = &Worksheet{ID: id, CreatedAt: s.now().Format(localLayout)}
			st.Worksheets = append(st.Worksheets, *w)
			w = &st.Worksheets[len(st.Worksheets)-1]
		}
		w.Title = title
		if in.Course != "" {
			w.Course = in.Course
		}
		if in.Track != "" {
			w.Track = in.Track
		}
		if in.Subtitle != "" {
			w.Subtitle = in.Subtitle
		}
		if in.Format != "" {
			w.Format = in.Format
		}
		if in.Content != "" {
			w.Content = in.Content
		}
		if in.Problems != nil {
			w.Problems = in.Problems
		}
		if in.Content != "" || in.Problems != nil {
			w.MimeType, w.LocalExt = "", "" // written text again: render it instead of keeping a stored file
		}
		if in.FolderID != "" {
			if fid := drivevault.ExtractFolderID(in.FolderID); fid != "" {
				w.DriveFolderID = fid
			}
		}
		if w.DriveFolderID == "" && len(st.DriveFolders) > 0 {
			w.DriveFolderID = st.DriveFolders[0].FolderID
		}
		if push {
			w.SyncStatus = "pending_upload"
		} else {
			w.SyncStatus = "local"
		}
		w.UpdatedAt = s.now().Format(localLayout)

		if preRendered != nil {
			applyRenderedFlags(w, preRendered.primary, preRendered.hasPDF, preRendered.hasMD, preRendered.hasHTML, preRendered.sizes)
		} else if _, _, err := s.renderWorksheetLocked(w); err != nil {
			return err
		}
		id = w.ID
		if in.AssignTask {
			var err error
			if taskID, err = s.assignWorksheetLocked(st, w.ID, AssignWorksheetInput{
				DueAt: strPtr(in.DueAt), EstimatedMinutes: in.EstimatedMinutes, CognitiveLoad: in.CognitiveLoad,
			}); err != nil {
				return err
			}
		}
		return nil
	})
	if err == errNoChange {
		// Stale pre-render: restore prior vault bytes, then retry once
		// without pre-rendered files so the merge re-renders under lock.
		if preRendered != nil {
			if v, verr := s.worksheetVault(); verr == nil {
				if preRendered.existedAtPreview {
					for ext, data := range preRendered.backup {
						_, _, _ = v.WriteFile(preRendered.id, ext, data)
					}
					// Written exts with no prior bytes: remove orphans.
					for ext := range preRendered.sizes {
						if _, ok := preRendered.backup[ext]; !ok {
							_ = v.Delete(preRendered.id, ext)
						}
					}
				} else {
					_ = v.DeleteAll(preRendered.id)
				}
			}
		}
		preRendered = nil
		in2 := in
		// One retry: clear the flag by recursing with a fresh preview is
		// complex; instead re-run the merge path via a second Update that
		// renders under lock (renderWorksheetLocked fallback).
		_, _, err = s.store.Update(func(st *State) error {
			w := worksheetByID(st, in2.ID)
			if w == nil {
				return fmt.Errorf("worksheet %s not found", in2.ID)
			}
			w.Title = title
			if in2.Course != "" {
				w.Course = in2.Course
			}
			if in2.Track != "" {
				w.Track = in2.Track
			}
			if in2.Subtitle != "" {
				w.Subtitle = in2.Subtitle
			}
			if in2.Format != "" {
				w.Format = in2.Format
			}
			if in2.Content != "" {
				w.Content = in2.Content
			}
			if in2.Problems != nil {
				w.Problems = in2.Problems
			}
			if in2.Content != "" || in2.Problems != nil {
				w.MimeType, w.LocalExt = "", ""
			}
			if push {
				w.SyncStatus = "pending_upload"
			} else {
				w.SyncStatus = "local"
			}
			w.UpdatedAt = s.now().Format(localLayout)
			if _, _, rerr := s.renderWorksheetLocked(w); rerr != nil {
				return rerr
			}
			id = w.ID
			return nil
		})
		if err != nil {
			return nil, err
		}
	} else if err != nil {
		// Clean up orphaned vault files from the failed merge.
		if preRendered != nil {
			if v, verr := s.worksheetVault(); verr == nil {
				if preRendered.existedAtPreview {
					for ext, data := range preRendered.backup {
						_, _, _ = v.WriteFile(preRendered.id, ext, data)
					}
					// Written exts with no prior bytes: remove orphans.
					for ext := range preRendered.sizes {
						if _, ok := preRendered.backup[ext]; !ok {
							_ = v.Delete(preRendered.id, ext)
						}
					}
				} else {
					_ = v.DeleteAll(preRendered.id)
				}
			}
		}
		return nil, err
	}
	if push && s.driveConfig().Status().Write {
		_ = s.pushWorksheet(ctx, id) // a failure is saved on the worksheet and retried by the sync
	}
	res, err := s.worksheetResult(id)
	if err != nil {
		return nil, err
	}
	res["created"] = created
	if taskID != "" {
		res["task_id"] = taskID
	}
	return res, nil
}

// worksheetResult returns the saved worksheet as a response map.
func (s *Server) worksheetResult(id string) (map[string]any, error) {
	_, st, err := s.store.Get()
	if err != nil {
		return nil, err
	}
	w := worksheetByID(st, id)
	if w == nil {
		return nil, fmt.Errorf("worksheet %s not found", id)
	}
	return worksheetToMap(w), nil
}

// POST /api/worksheets/upload — 20 MB multipart upload into the vault.
func (s *Server) uploadWorksheetHTTP(w http.ResponseWriter, r *http.Request) {
	r.Body = http.MaxBytesReader(w, r.Body, 20<<20)
	if err := r.ParseMultipartForm(20 << 20); err != nil {
		httpError(w, http.StatusBadRequest, "upload must be under 20 MB")
		return
	}
	defer r.MultipartForm.RemoveAll()
	file, hdr, err := r.FormFile("file")
	if err != nil {
		httpError(w, http.StatusBadRequest, "file field is required")
		return
	}
	defer file.Close()
	data, err := io.ReadAll(io.LimitReader(file, 20<<20+1))
	if err != nil || int64(len(data)) > 20<<20 {
		httpError(w, http.StatusBadRequest, "upload must be under 20 MB")
		return
	}
	id := strings.TrimSpace(r.FormValue("worksheet_id"))
	folder := drivevault.ExtractFolderID(r.FormValue("folder_id"))
	name := filepath.Base(hdr.Filename)
	ext := vaultExtForName(name)
	if f := strings.TrimSpace(r.FormValue("format")); f != "" {
		ext = worksheetExt(f)
	}
	// Write the vault file BEFORE taking the store lock (20 MB of disk I/O
	// must not block every Get/Put). The id is minted here when creating.
	vaultID := id
	if vaultID == "" {
		vaultID = "ws-" + s.newID()
	}
	if v, verr := s.worksheetVault(); verr != nil {
		httpError(w, http.StatusBadRequest, verr.Error())
		return
	} else if _, _, verr := v.WriteFile(vaultID, ext, data); verr != nil {
		httpError(w, http.StatusBadRequest, verr.Error())
		return
	}
	_, _, err = s.store.Update(func(st *State) error {
		var w *Worksheet
		if id != "" {
			w = worksheetByID(st, id)
		}
		if w == nil {
			w = &Worksheet{ID: vaultID, CreatedAt: s.now().Format(localLayout)}
			st.Worksheets = append(st.Worksheets, *w)
			w = &st.Worksheets[len(st.Worksheets)-1]
		}
		w.Title = titleFromName(name)
		w.LocalExt = ext
		w.Format = strings.TrimPrefix(ext, ".")
		w.MimeType = fileMime(hdr.Header.Get("Content-Type"))
		w.Content, w.Problems = "", nil // text is read from the vault on demand
		w.SizeBytes = int64(len(data))
		if folder != "" {
			w.DriveFolderID = folder
		}
		if w.DriveFolderID == "" && len(st.DriveFolders) > 0 {
			w.DriveFolderID = st.DriveFolders[0].FolderID
		}
		w.SyncStatus = "pending_upload"
		w.UpdatedAt = s.now().Format(localLayout)
		w.DownloadURL = "/api/worksheets/" + w.ID + "/download?format=" + strings.TrimPrefix(ext, ".")
		setFormatFlags(w, ext)
		id = w.ID
		return nil
	})
	if err != nil {
		if id == "" {
			if v, verr := s.worksheetVault(); verr == nil {
				_ = v.DeleteAll(vaultID) // orphan cleanup on failed create
			}
		}
		httpError(w, http.StatusBadRequest, err.Error())
		return
	}
	if s.driveConfig().Status().Write {
		_ = s.pushWorksheet(r.Context(), id) // a failure is saved on the worksheet and retried by the sync
	}
	out, err := s.worksheetResult(id)
	if err != nil {
		httpError(w, http.StatusInternalServerError, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, out)
}

// GET /api/worksheets/{id}/download
func (s *Server) downloadWorksheetHTTP(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	format := strings.ToLower(strings.TrimSpace(r.URL.Query().Get("format")))
	if format == "" {
		format = "pdf"
	}
	_, st, err := s.store.Get()
	if err != nil {
		httpError(w, http.StatusInternalServerError, err.Error())
		return
	}
	item := worksheetByID(st, id)
	if item == nil {
		httpError(w, http.StatusNotFound, "worksheet not found")
		return
	}
	v, err := s.worksheetVault()
	if err != nil {
		httpError(w, http.StatusInternalServerError, err.Error())
		return
	}
	ext := worksheetExt(format)
	if format == "orig" {
		ext = worksheetExt(item.LocalExt)
		format = strings.TrimPrefix(ext, ".")
	}
	origName := item.DriveFilename
	if origName == "" {
		origName = item.Title + ext
	}
	data, err := v.ReadFile(id, ext)
	if err != nil && item.DriveFileID != "" {
		// On-demand pull from Drive when the local copy is missing. Prefer the
		// folder-scoped download (works for both shared and private folders).
		var d []byte
		var derr error
		if item.DriveFolderID != "" {
			d, derr = s.driveConfig().DownloadFileInFolder(r.Context(), item.DriveFolderID, item.DriveFileID, item.DriveFilename)
		} else {
			d, derr = s.driveConfig().DownloadFile(r.Context(), item.DriveFileID)
		}
		if derr == nil {
			data = d
			err = nil
			_, _, _ = v.WriteFile(id, ext, d)
		}
	}
	if err != nil && data == nil {
		httpError(w, http.StatusNotFound, "no local file; sync from Drive first")
		return
	}
	mime := map[string]string{"pdf": "application/pdf", "md": "text/markdown; charset=utf-8",
		"html": "text/html; charset=utf-8", "txt": "text/plain; charset=utf-8"}[format]
	if mime == "" {
		mime = "application/octet-stream"
	}
	baseName := origName
	if origExt := filepath.Ext(baseName); origExt != "" && (strings.EqualFold(origExt, "."+format) || origName == item.DriveFilename || knownDocExt(origExt)) {
		baseName = strings.TrimSuffix(baseName, origExt)
	}
	name := drivepdf.SanitizeFilename(baseName, format)
	w.Header().Set("Content-Type", mime)
	w.Header().Set("Content-Disposition", fmt.Sprintf(`attachment; filename="%s"`, name))
	w.Header().Set("Content-Length", fmt.Sprintf("%d", len(data)))
	_, _ = w.Write(data)
}

// POST /api/worksheets/{id}/assign
func (s *Server) assignWorksheetHTTP(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	var in AssignWorksheetInput
	if err := json.NewDecoder(io.LimitReader(r.Body, 64<<10)).Decode(&in); err != nil {
		httpError(w, http.StatusBadRequest, "invalid json")
		return
	}
	var taskID string
	_, _, err := s.store.Update(func(st *State) error {
		var err error
		taskID, err = s.assignWorksheetLocked(st, id, in)
		return err
	})
	if err != nil {
		httpError(w, http.StatusBadRequest, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"task_id": taskID, "worksheet_id": id})
}

// POST /api/worksheets/sync
func (s *Server) syncWorksheetsHTTP(w http.ResponseWriter, r *http.Request) {
	cctx, cancel := context.WithTimeout(r.Context(), 5*time.Minute)
	defer cancel()
	res, err := s.syncDriveAll(cctx)
	if err != nil {
		httpError(w, http.StatusInternalServerError, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, res)
}

// POST /api/worksheets/seed — merge {tracks: {key: {folder, files, days}}}.
func (s *Server) seedWorksheetsHTTP(w http.ResponseWriter, r *http.Request) {
	var in struct {
		Tracks map[string]struct {
			Folder string            `json:"folder"`
			Files  map[string]string `json:"files"`
			Days   map[string]string `json:"days"`
		} `json:"tracks"`
	}
	if err := json.NewDecoder(io.LimitReader(r.Body, 1<<20)).Decode(&in); err != nil {
		httpError(w, http.StatusBadRequest, "invalid json")
		return
	}
	added := 0
	mode := s.driveConfig().Status().Mode
	_, _, err := s.store.Update(func(st *State) error {
		for key, t := range in.Tracks {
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
			add := func(label, val string) {
				if label == "" {
					return
				}
				now := s.now().Format(localLayout)
				if looksLikeFileID(val) {
					// Real drive-ids.json: value is a Drive file ID. rclone/rest
					// list the real filenames during reconcile, so only seed a
					// placeholder row in public mode (which cannot list names).
					if mode != "public" || worksheetByDriveFile(st, val) != nil {
						return
					}
					id := "ws-" + s.newID()
					st.Worksheets = append(st.Worksheets, Worksheet{
						ID: id, Title: key + " " + label, Track: key, DriveFolderID: fid,
						DriveFileID: val, DriveURL: "https://drive.google.com/file/d/" + val + "/view",
						DownloadURL: "/api/worksheets/" + id + "/download?format=pdf", Format: "pdf",
						SyncStatus: "drive_only", CreatedAt: now, UpdatedAt: now,
					})
					added++
					return
				}
				// Filename value (tests send e.g. "a": "Seed Sheet.pdf").
				fname := label
				if strings.Contains(val, ".") {
					fname = val
				}
				if worksheetByDriveName(st, fname) != nil || worksheetByID(st, "ws-"+sanitizeKey(key+"-"+fname)) != nil {
					return
				}
				seedID := "ws-" + s.newID()
				st.Worksheets = append(st.Worksheets, Worksheet{
					ID: seedID, Title: titleFromName(fname), Track: key,
					DriveFolderID: fid, DriveFilename: fname,
					SyncStatus: "drive_only", Format: strings.TrimPrefix(filepath.Ext(fname), "."),
					CreatedAt: now, UpdatedAt: now,
				})
				added++
			}
			for name, val := range t.Files {
				add(name, val)
			}
			for name, val := range t.Days {
				add(name, val)
			}
		}
		return nil
	})
	if err != nil {
		httpError(w, http.StatusBadRequest, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true, "added": added, "folders": s.driveFoldersLocked()})
}

// POST /api/worksheets/folders — connect a Drive folder.
func (s *Server) addFolderHTTP(w http.ResponseWriter, r *http.Request) {
	var in struct {
		Key      string `json:"key"`
		Name     string `json:"name"`
		FolderID string `json:"folder_id"`
	}
	if err := json.NewDecoder(io.LimitReader(r.Body, 64<<10)).Decode(&in); err != nil {
		httpError(w, http.StatusBadRequest, "invalid json")
		return
	}
	fid := drivevault.ExtractFolderID(in.FolderID)
	if fid == "" {
		httpError(w, http.StatusBadRequest, "that doesn't look like a Drive folder link or ID")
		return
	}
	if err := drivesync.ValidateFolderID(fid); err != nil {
		httpError(w, http.StatusBadRequest, err.Error())
		return
	}
	key := strings.TrimSpace(in.Key)
	if key == "" {
		key = "folder-" + sanitizeKey(fid)
	}
	name := strings.TrimSpace(in.Name)
	if name == "" {
		name = key
	}
	var folder DriveFolder
	_, _, err := s.store.Update(func(st *State) error {
		if existing := folderByKey(st, key); existing != nil {
			existing.Name, existing.FolderID = name, fid
			existing.DriveURL = "https://drive.google.com/drive/folders/" + fid
			existing.Error = ""
			folder = *existing
			return nil
		}
		folder = DriveFolder{Key: key, Name: name, FolderID: fid,
			DriveURL: "https://drive.google.com/drive/folders/" + fid}
		st.DriveFolders = append(st.DriveFolders, folder)
		return nil
	})
	if err != nil {
		httpError(w, http.StatusInternalServerError, err.Error())
		return
	}
	// Sync straight away when the folder is readable.
	if s.driveConfig().Status().Read {
		cctx, cancel := context.WithTimeout(r.Context(), 5*time.Minute)
		_, _ = s.syncDriveAll(cctx)
		cancel()
	}
	_, st, _ := s.store.Get()
	if st != nil {
		for _, f := range st.DriveFolders {
			if f.Key == key {
				folder = f
			}
		}
	}
	writeJSON(w, http.StatusOK, folder)
}

// DELETE /api/worksheets/{id} — local catalog + vault only, never the Drive file.
func (s *Server) deleteWorksheetHTTP(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	removed := false
	_, _, err := s.store.Update(func(st *State) error {
		for i := range st.Worksheets {
			if st.Worksheets[i].ID != id {
				continue
			}
			st.Worksheets = append(st.Worksheets[:i:i], st.Worksheets[i+1:]...)
			removed = true
			break
		}
		return nil
	})
	if err != nil {
		httpError(w, http.StatusInternalServerError, err.Error())
		return
	}
	if v, err := s.worksheetVault(); err == nil {
		_ = v.DeleteAll(id)
	}
	if !removed {
		httpError(w, http.StatusNotFound, "worksheet not found")
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true, "id": id})
}

// ---------------------------------------------------------------- helpers

func worksheetToMap(w *Worksheet) map[string]any {
	b, _ := json.Marshal(w)
	var m map[string]any
	_ = json.Unmarshal(b, &m)
	return m
}

func strPtr(s string) *string {
	if strings.TrimSpace(s) == "" {
		return nil
	}
	v := s
	return &v
}

// knownDocExt reports whether ext is a known document extension.
func knownDocExt(ext string) bool {
	switch strings.ToLower(ext) {
	case ".pdf", ".md", ".html", ".htm", ".txt", ".docx", ".xlsx", ".pptx", ".png", ".jpg", ".jpeg", ".tex":
		return true
	}
	return false
}
