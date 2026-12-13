package main

// MCP tools for the worksheet vault: list/read/create/assign. The readable text of a
// Drive-backed worksheet is extracted on demand so the model can inspect it without a
// separate fetch.

import (
	"context"
	"encoding/json"
	"fmt"
	"strconv"
	"strings"
	"time"

	"study-relay/drivepdf"
)

func worksheetArgStr(m map[string]any, k string) string {
	s, _ := m[k].(string)
	return strings.TrimSpace(s)
}

func worksheetArgBool(m map[string]any, k string) *bool {
	b, ok := m[k].(bool)
	if !ok {
		return nil
	}
	v := b
	return &v
}

func worksheetArgInt(m map[string]any, k string) int {
	switch v := m[k].(type) {
	case float64:
		return int(v)
	case int:
		return v
	case string:
		s := strings.TrimSpace(v)
		if n, err := strconv.Atoi(s); err == nil {
			return n
		}
		if f, err := strconv.ParseFloat(s, 64); err == nil {
			return int(f)
		}
	}
	return 0
}

var mcpWorksheetTools = []tool{
	{
		Name: "list_worksheets",
		Description: "List the worksheet vault: every worksheet with its track, course, format, " +
			"Drive sync status and whether it is already assigned to a task. Use track or query to filter.",
		InputSchema: obj(map[string]any{
			"track":      str("filter by track key, e.g. AIME"),
			"query":      str("free-text match over title, subtitle, course and track"),
			"status":     str("filter by sync status: synced | pending_upload | drive_only | error"),
			"sync_drive": map[string]any{"type": "boolean", "description": "run a 2-way Drive sync before listing (default false)"},
		}),
	},
	{
		Name: "read_worksheet",
		Description: "Read one worksheet and return its readable text. Drive-only worksheets are " +
			"pulled and text-extracted on demand, so this works even when the file only exists in Google Drive.",
		InputSchema: obj(map[string]any{
			"worksheet_id": str("worksheet id"),
			"match":        str("substring of the title to find the worksheet"),
		}),
	},
	{
		Name: "create_worksheet",
		Description: "Create or update a worksheet (by worksheet_id). Renders PDF/Markdown/HTML into the " +
			"vault, copies it to the track's Drive folder, and can assign it as a scheduled task " +
			"(assign_task) so the student gets a downloadable file in the plan.",
		InputSchema: obj(map[string]any{
			"worksheet_id":      str("existing worksheet id to update"),
			"title":             str("worksheet title"),
			"course":            str("course name"),
			"track":             str("track key, e.g. AIME"),
			"subtitle":          str("optional subtitle"),
			"format":            str("pdf | md | html (default pdf)"),
			"content":           str("worksheet body text"),
			"folder_id":         str("Drive folder id or link (defaults to the track folder)"),
			"push_to_drive":     map[string]any{"type": "boolean", "description": "set false to keep it local"},
			"assign_task":       map[string]any{"type": "boolean", "description": "also schedule it as a task"},
			"due_at":            str("YYYY-MM-DDTHH:MM for the assigned task"),
			"estimated_minutes": num("estimated minutes for the assigned task"),
			"cognitive_load":    num("1-5 cognitive load for the assigned task"),
		}, "title"),
	},
	{
		Name: "assign_worksheet_task",
		Description: "Assign an existing worksheet as a downloadable scheduled task: links the task to the " +
			"worksheet, sets its download and Drive links, and immediately replans the schedule.",
		InputSchema: obj(map[string]any{
			"worksheet_id":      str("worksheet id"),
			"match":             str("substring of the worksheet title"),
			"title":             str("task title override"),
			"course":            str("task course override"),
			"due_at":            str("YYYY-MM-DDTHH:MM"),
			"estimated_minutes": num("estimated minutes"),
			"cognitive_load":    num("1-5 cognitive load"),
		}),
	},
}

// callWorksheetTool dispatches the worksheet MCP tools. handled is false for other names.
func (s *Server) callWorksheetTool(name string, raw json.RawMessage) (map[string]any, bool, error) {
	var a map[string]any
	if len(raw) > 0 && string(raw) != "null" {
		if err := json.Unmarshal(raw, &a); err != nil {
			return nil, true, err
		}
	}
	switch name {
	case "list_worksheets":
		return s.toolListWorksheets(a)
	case "read_worksheet":
		return s.toolReadWorksheet(a)
	case "create_worksheet":
		return s.toolCreateWorksheet(a)
	case "assign_worksheet_task":
		return s.toolAssignWorksheetTask(a)
	}
	return nil, false, nil
}

func (s *Server) toolListWorksheets(a map[string]any) (map[string]any, bool, error) {
	track := worksheetArgStr(a, "track")
	q := strings.ToLower(worksheetArgStr(a, "query"))
	status := worksheetArgStr(a, "status")
	syncDrive := worksheetArgBool(a, "sync_drive")
	var syncReport map[string]any
	if syncDrive != nil && *syncDrive {
		cctx, cancel := context.WithTimeout(nilCtx(), 3*time.Minute)
		defer cancel()
		if rep, err := s.syncDriveAll(cctx); err != nil {
			syncReport = map[string]any{"error": err.Error()}
		} else {
			syncReport = rep
		}
	}
	_, st, err := s.store.Get()
	if err != nil {
		return nil, true, err
	}
	out := []map[string]any{}
	for _, w := range st.Worksheets {
		if track != "" && !strings.EqualFold(w.Track, track) {
			continue
		}
		if status != "" && w.SyncStatus != status {
			continue
		}
		if q != "" && !strings.Contains(strings.ToLower(w.Title+" "+w.Subtitle+" "+w.Course+" "+w.Track), q) {
			continue
		}
		m := worksheetToMap(&w)
		delete(m, "content")
		out = append(out, m)
	}
	folders, driveSyncErr := s.driveSyncTimes(st)
	res := map[string]any{
		"worksheets":   out,
		"folders":      folders,
		"count":        len(out),
		"status":       s.worksheetsStatus(),
		"drive_status": s.worksheetsStatus(),
	}
	if driveSyncErr != "" {
		res["drive_sync_error"] = driveSyncErr
	}
	if syncReport != nil {
		res["sync_report"] = syncReport
	}
	return res, true, nil
}

// resolveWorksheet finds a worksheet by id or title substring.
func resolveWorksheet(st *State, id, match string) *Worksheet {
	if id != "" {
		if w := worksheetByID(st, id); w != nil {
			return w
		}
	}
	if match != "" {
		for i := range st.Worksheets {
			if strings.Contains(strings.ToLower(st.Worksheets[i].Title), strings.ToLower(match)) {
				return &st.Worksheets[i]
			}
		}
	}
	return nil
}

func (s *Server) toolReadWorksheet(a map[string]any) (map[string]any, bool, error) {
	id := worksheetArgStr(a, "worksheet_id")
	match := worksheetArgStr(a, "match")
	_, st, err := s.store.Get()
	if err != nil {
		return nil, true, err
	}
	w := resolveWorksheet(st, id, match)
	if w == nil {
		return nil, true, fmt.Errorf("no worksheet matches %q", id+match)
	}
	text := w.Content
	ext := worksheetExt(w.LocalExt)
	if text == "" || w.SyncStatus == "drive_only" {
		v, verr := s.worksheetVault()
		if verr != nil {
			return nil, true, verr
		}
		data, rerr := v.ReadFile(w.ID, ext)
		if rerr != nil && w.DriveFileID != "" {
			// Folder-scoped download works for both shared and private folders.
			origName := w.DriveFilename
			if origName == "" {
				origName = w.Title + ext
			}
			cctx, cancel := context.WithTimeout(nilCtx(), 45*time.Second)
			defer cancel()
			if w.DriveFolderID != "" {
				data, rerr = s.driveConfig().DownloadFileInFolder(cctx, w.DriveFolderID, w.DriveFileID, origName)
			} else {
				data, rerr = s.driveConfig().DownloadFile(cctx, w.DriveFileID)
			}
			if rerr == nil {
				// Cache the pulled bytes in the vault so later reads are local.
				_, _, _ = v.WriteFile(w.ID, ext, data)
			}
		}
		if rerr == nil {
			text = drivepdf.ExtractReadableText(w.Title+ext, w.MimeType, data)
		}
		if rerr == nil && (w.SyncStatus == "drive_only" || w.SizeBytes != int64(len(data))) {
			_, _, _ = s.store.Update(func(st *State) error {
				if cur := worksheetByID(st, w.ID); cur != nil {
					cur.LocalExt = ext
					cur.SizeBytes = int64(len(data))
					if cur.SyncStatus == "drive_only" {
						cur.SyncStatus = "synced"
					}
					cur.UpdatedAt = s.now().Format(localLayout)
				}
				return nil
			})
		}
	}
	res := worksheetToMap(w)
	res["readable_text"] = text
	return res, true, nil
}

func (s *Server) toolCreateWorksheet(a map[string]any) (map[string]any, bool, error) {
	in := CreateWorksheetInput{
		ID: worksheetArgStr(a, "worksheet_id"), Title: worksheetArgStr(a, "title"),
		Course: worksheetArgStr(a, "course"), Track: worksheetArgStr(a, "track"),
		Subtitle: worksheetArgStr(a, "subtitle"), Format: worksheetArgStr(a, "format"),
		Content: worksheetArgStr(a, "content"), FolderID: worksheetArgStr(a, "folder_id"),
		PushToDrive: worksheetArgBool(a, "push_to_drive"),
		AssignTask:  worksheetArgBool(a, "assign_task") != nil && *worksheetArgBool(a, "assign_task"),
		DueAt:       worksheetArgStr(a, "due_at"),
	}
	in.EstimatedMinutes = worksheetArgInt(a, "estimated_minutes")
	in.CognitiveLoad = worksheetArgInt(a, "cognitive_load")
	cctx, cancel := context.WithTimeout(nilCtx(), 45*time.Second)
	defer cancel()
	res, err := s.createOrUpdateWorksheet(cctx, in, in.ID != "")
	if err != nil {
		return nil, true, err
	}
	return res, true, nil
}

func (s *Server) toolAssignWorksheetTask(a map[string]any) (map[string]any, bool, error) {
	id := worksheetArgStr(a, "worksheet_id")
	match := worksheetArgStr(a, "match")
	in := AssignWorksheetInput{
		Title: worksheetArgStr(a, "title"), Course: worksheetArgStr(a, "course"),
		DueAt: strPtr(worksheetArgStr(a, "due_at")),
	}
	in.EstimatedMinutes = worksheetArgInt(a, "estimated_minutes")
	in.CognitiveLoad = worksheetArgInt(a, "cognitive_load")
	var taskID, wsID, downloadURL, driveURL string
	_, _, err := s.store.Update(func(st *State) error {
		w := resolveWorksheet(st, id, match)
		if w == nil {
			return fmt.Errorf("no worksheet matches %q", id+match)
		}
		var err error
		taskID, err = s.assignWorksheetLocked(st, w.ID, in)
		if err != nil {
			return err
		}
		wsID = w.ID
		downloadURL = w.DownloadURL
		driveURL = w.DriveURL
		return nil
	})
	if err != nil {
		return nil, true, err
	}
	return map[string]any{
		"ok": true, "task_id": taskID, "worksheet_id": wsID,
		"download_url": downloadURL, "drive_url": driveURL,
	}, true, nil
}

// nilCtx gives the Drive client a background context when the caller has no request.
func nilCtx() context.Context { return context.Background() }
