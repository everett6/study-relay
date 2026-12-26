package main

import (
	"encoding/json"
	"fmt"
	"slices"
	"strings"
	"time"

	"study-relay/drivepdf"
)

// State is the single JSON document shared by the browser client and the relay.
// The browser owns planning, LLM inference and CfC training; the relay stores the
// document and applies small, deterministic edits requested over MCP.
type State struct {
	Rules    Rules             `json:"rules"`
	Buckets  []Bucket          `json:"buckets"`
	Tasks    []Task            `json:"tasks"`
	Events   []Event           `json:"events"`
	Blocks   []Block           `json:"blocks"`
	Timer    Timer             `json:"timer"`
	Sessions []Session         `json:"sessions"`
	Feedback []Feedback        `json:"feedback"` // pending CfC training items (browser consumes)
	CfC      json.RawMessage   `json:"cfc,omitempty"`
	Momentum json.RawMessage   `json:"momentum,omitempty"` // browser-owned adaptive baseline
	Inbox    []InboxItem       `json:"inbox"`
	Drafts   []Draft           `json:"drafts"`
	Meta     Meta              `json:"meta"`
	Grades   []CourseGrade     `json:"grades,omitempty"` // Canvas grades + daily history (planner uses them)
	Flags    []WorkFlag        `json:"flags,omitempty"`  // zeros and missing work found on Canvas
	Problems []ProblemLog      `json:"problems,omitempty"`
	AIMemory []AIMemoryMessage `json:"ai_memory"`
	// Goals are the student's long-range goals and lasting preferences; the AI plans around them.
	Goals []StudentGoal `json:"goals,omitempty"`
	// Decisions are lasting changes the student asked for in chat (weekly hours, goal days, routine).
	Decisions []ChatDecision `json:"decisions,omitempty"`
	// AINotes is what the assistant learned about the student (profile, lessons, slang).
	AINotes []AINote `json:"ai_notes,omitempty"`
	// USAAIO is the browser-owned USAAIO roadmap progress ({"done":[1,2,...]}); kept as-is.
	USAAIO json.RawMessage `json:"usaaio,omitempty"`
	// Tracks is browser-owned progress for the other built-in session tracks (PHYSICS, AIME),
	// one {"done":[...],"updated_at":n} blob per track key; merged per key.
	Tracks map[string]json.RawMessage `json:"tracks,omitempty"`
	// Worksheets are the student's worksheet library (local vault + Drive sync).
	Worksheets []Worksheet `json:"worksheets"`
	// DriveFolders are the connected Google Drive folders for worksheet sync.
	DriveFolders []DriveFolder `json:"drive_folders"`
	// BrowserUsage tracks synced focus guard settings and domain-only browser habits.
	BrowserUsage *BrowserUsage `json:"browser_usage,omitempty"`
	// LinkedAccounts are named contributor links (Mom, Dad, Tutor, ...) with scoped permissions.
	LinkedAccounts []LinkedAccount `json:"linked_accounts,omitempty"`
	// ClassNotes is the recent history of voice-transcribed class notes saved to Drive.
	ClassNotes []ClassNoteRecord `json:"class_notes,omitempty"`
	// ClassNoteNodes are persistent concept nodes distilled from lectures; they prime
	// transcription context and feed the Study Graph. Capped at 200 (see normalizeWeek).
	ClassNoteNodes []ClassNoteNode `json:"class_note_nodes,omitempty"`
	// CourseContexts are per-course syllabus/teacher/unit snapshots (mirrors web
	// types.ts CourseContext). Capped at 40.
	CourseContexts []CourseContext `json:"course_contexts,omitempty"`
	// TeacherProfiles are learned per-class teacher/voice/keyword profiles used by
	// the class-note classifier (mirrors web types.ts TeacherClassProfile). Capped at 40.
	TeacherProfiles []TeacherClassProfile `json:"teacher_profiles,omitempty"`
}

// LinkedAccount is one named contributor link. The raw token is shown to the owner once at
// creation; only its SHA-256 hash is stored here, and it is never serialised back out.
type LinkedAccount struct {
	ID              string `json:"id"`
	Name            string `json:"name"`
	Role            string `json:"role,omitempty"`
	TokenHash       string `json:"token_hash,omitempty"` // persisted in SQLite; stripped by sanitizeStateForClient from EVERY API-bound State copy (sync/409/export)
	CanAddTasks     bool   `json:"can_add_tasks"`
	CanAddEvents    bool   `json:"can_add_events"`
	CanViewSchedule bool   `json:"can_view_schedule"`
	AutoSchedule    bool   `json:"auto_schedule"`
	DefaultCourse   string `json:"default_course,omitempty"`
	CreatedAt       string `json:"created_at"`
	LastUsedAt      string `json:"last_used_at,omitempty"`
	Revoked         bool   `json:"revoked,omitempty"`
}

// ClassNoteRecord is one saved class-note transcript in the recent-history list.
type ClassNoteRecord struct {
	ID                       string  `json:"id"`
	ClassName                string  `json:"class_name"`
	FileName                 string  `json:"file_name"`
	URL                      string  `json:"url,omitempty"`
	Summary                  string  `json:"summary,omitempty"`
	CreatedAt                string  `json:"created_at"`
	Chars                    int     `json:"chars"`
	Seconds                  float64 `json:"seconds,omitempty"`
	Teacher                  string  `json:"teacher,omitempty"`
	NodesCount               int     `json:"nodes_count,omitempty"`
	ClassificationConfidence float64 `json:"classification_confidence,omitempty"`
	AutoSent                 bool    `json:"auto_sent,omitempty"`
	DistilledAt              string  `json:"distilled_at,omitempty"`
	// ClientID is the web client's stable per-transcript idempotency key
	// (cn-…); POST /api/class-notes dedupes on it so lost-response retries
	// do not double-upload or double-count teacher profiles.
	ClientID string `json:"client_id,omitempty"`
}

// CourseContext mirrors web types.ts CourseContext: one course's syllabus,
// teacher, period, current unit, modules and announcements.
// Modules/Announcements are []json.RawMessage so object entries (with
// arbitrary scalar fields, as web store.ts preserves) round-trip losslessly;
// plain-string entries stay plain strings. See decodeStringList.
type CourseContext struct {
	Course        string            `json:"course"`
	CourseID      string            `json:"course_id,omitempty"`
	Teacher       string            `json:"teacher,omitempty"`
	Period        string            `json:"period,omitempty"`
	Syllabus      string            `json:"syllabus,omitempty"`
	CurrentUnit   string            `json:"current_unit,omitempty"`
	Modules       []json.RawMessage `json:"modules,omitempty"`
	Announcements []json.RawMessage `json:"announcements,omitempty"`
	UpdatedAt     string            `json:"updated_at,omitempty"`
}

// moduleNames extracts display names from module/announcement entries
// (plain string, or object name/title/label/text field).
func moduleNames(list []json.RawMessage) []string {
	out := make([]string, 0, len(list))
	for _, raw := range list {
		var s string
		if err := json.Unmarshal(raw, &s); err == nil {
			if strings.TrimSpace(s) != "" {
				out = append(out, strings.TrimSpace(s))
			}
			continue
		}
		var o map[string]any
		if err := json.Unmarshal(raw, &o); err != nil {
			continue
		}
		for _, k := range []string{"name", "title", "label", "text"} {
			if v, ok := o[k].(string); ok && strings.TrimSpace(v) != "" {
				out = append(out, strings.TrimSpace(v))
				break
			}
		}
	}
	return out
}

// UnmarshalJSON tolerates modules/announcements given as objects
// ({"name":...}) as well as plain strings, preserving entries verbatim.
func (c *CourseContext) UnmarshalJSON(data []byte) error {
	type alias CourseContext
	aux := &struct {
		Modules       json.RawMessage `json:"modules"`
		Announcements json.RawMessage `json:"announcements"`
		*alias
	}{alias: (*alias)(c)}
	if err := json.Unmarshal(data, &aux); err != nil {
		return err
	}
	c.Modules = decodeStringList(aux.Modules)
	c.Announcements = decodeStringList(aux.Announcements)
	return nil
}

func decodeStringList(raw json.RawMessage) []json.RawMessage {
	if len(raw) == 0 || string(raw) == "null" {
		return nil
	}
	var items []json.RawMessage
	if err := json.Unmarshal(raw, &items); err != nil {
		return nil
	}
	out := make([]json.RawMessage, 0, len(items))
	for _, it := range items {
		// Keep strings and objects verbatim; drop other scalars.
		trimmed := bytesTrimSpace(it)
		if len(trimmed) == 0 {
			continue
		}
		if trimmed[0] == '"' || trimmed[0] == '{' {
			out = append(out, append(json.RawMessage(nil), it...))
		}
	}
	if len(out) == 0 {
		return nil
	}
	return out
}

func bytesTrimSpace(b []byte) []byte {
	for len(b) > 0 && (b[0] == ' ' || b[0] == '\t' || b[0] == '\n' || b[0] == '\r') {
		b = b[1:]
	}
	return b
}

// VoiceSignature is a teacher's voice fingerprint (mirrors web types.ts).
// Fields are required (no omitempty) to match the TS required numbers.
type VoiceSignature struct {
	CentroidHz float64 `json:"centroid_hz"`
	ZCR        float64 `json:"zcr"`
	Energy     float64 `json:"energy"`
	Samples    int     `json:"samples"`
}

// TeacherClassProfile mirrors web types.ts TeacherClassProfile: what the
// classifier learned about one class/teacher (keywords, typical hours and
// weekdays, voice fingerprint, note/confirmed counts). Keywords/hours/
// weekdays/note_count/updated_at are required in TS, so no omitempty here;
// sanitizeTeacherProfile guarantees non-nil map/slices.
type TeacherClassProfile struct {
	ClassName      string             `json:"class_name"`
	Teacher        string             `json:"teacher,omitempty"`
	Subject        string             `json:"subject,omitempty"`
	Keywords       map[string]float64 `json:"keywords"`
	Hours          []float64          `json:"hours"`
	Weekdays       []float64          `json:"weekdays"`
	Voice          *VoiceSignature    `json:"voice,omitempty"`
	NoteCount      int                `json:"note_count"`
	ConfirmedCount int                `json:"confirmed_count,omitempty"`
	UpdatedAt      string             `json:"updated_at"`
}

// ClassNoteNode is one persistent concept node distilled from class lectures
// (mirrors web/src/core/types.ts ClassNoteNode). Server-side sanitisation lives
// in sanitizeClassNoteNodes (family_notes.go).
type ClassNoteNode struct {
	ID         string `json:"id"`
	ClassName  string `json:"class_name"`
	Label      string `json:"label"`
	Detail     string `json:"detail,omitempty"`
	Kind       string `json:"kind,omitempty"`
	Subject    string `json:"subject,omitempty"`
	Source     string `json:"source,omitempty"`
	SeenCount  int    `json:"seen_count,omitempty"`
	LastSeenAt string `json:"last_seen_at,omitempty"`
	UpdatedAt  int64  `json:"updated_at,omitempty"`
}

// AINote is one remembered fact, lesson from a correction, or slang word.
type AINote struct {
	ID      string `json:"id"`
	Kind    string `json:"kind"`
	Text    string `json:"text"`
	Term    string `json:"term,omitempty"`
	Meaning string `json:"meaning,omitempty"`
	Date    string `json:"date"`
	Source  string `json:"source"`
	Hits    int    `json:"hits,omitempty"`
}

type ChatDecision struct {
	Date string `json:"date"`
	Said string `json:"said"`
	Did  string `json:"did"`
	Key  string `json:"key,omitempty"`
}

// mcpSaid marks decisions made through an assistant's MCP tools rather than the in-app chat.
const mcpSaid = "asked through the study assistant"

// recordDecision keeps a lasting change so plans months later still respect it. A newer decision
// about the same thing (same key) replaces the older one; the list keeps the latest 40.
func (st *State) recordDecision(key, did, said, date string) {
	out := st.Decisions[:0:0]
	for _, d := range st.Decisions {
		if d.Key != key {
			out = append(out, d)
		}
	}
	if len(did) > 160 {
		did = did[:160]
	}
	out = append(out, ChatDecision{Date: date, Said: said, Did: did, Key: key})
	if len(out) > 40 {
		out = out[len(out)-40:]
	}
	st.Decisions = out
}

type StudentGoal struct {
	ID    string `json:"id"`
	Text  string `json:"text"`
	Kind  string `json:"kind"` // goal | note
	By    string `json:"by,omitempty"`
	Added string `json:"added"`
}

type AIMemoryMessage struct {
	Role    string `json:"role"`
	Content string `json:"content"`
}

type ProblemLog struct {
	ID        string `json:"id"`
	Bucket    string `json:"bucket"`
	Topic     string `json:"topic"`
	Attempted int    `json:"attempted"`
	Solved    int    `json:"solved"`
	ErrorType string `json:"error_type,omitempty"` // concept | algebra | time
	At        string `json:"at"`
}

type Rules struct {
	SchoolDays  []int  `json:"school_days"` // 1=Mon .. 7=Sun
	RestDays    []int  `json:"rest_days,omitempty"`
	SchoolStart string `json:"school_start"`
	SchoolEnd   string `json:"school_end"`
	// SchoolEndByDay overrides SchoolEnd per ISO weekday ("1"=Mon .. "7"=Sun), e.g. block days.
	SchoolEndByDay map[string]string   `json:"school_end_by_day,omitempty"`
	CommuteMin     int                 `json:"commute_min,omitempty"`
	AfterSchoolMin int                 `json:"after_school_min"`
	DinnerStart    string              `json:"dinner_start"`
	DinnerMin      int                 `json:"dinner_min"`
	SleepCutoff    string              `json:"sleep_cutoff"`
	WeekendStart   string              `json:"weekend_start"`
	BlockMin       int                 `json:"block_min"`
	BreakMin       int                 `json:"break_min"`
	MinBlockMin    int                 `json:"min_block_min"`
	PreclearHours  int                 `json:"preclear_hours"`
	EventPrepMin   int                 `json:"event_prep_min"`
	QuietWeekday   []string            `json:"quiet_weekday"`
	QuietWeekend   []string            `json:"quiet_weekend"`
	QuietByDay     map[string][]string `json:"quiet_by_day,omitempty"`
	// DayFocus maps ISO weekday ("1"=Mon .. "7"=Sun) to its standing focus/split label.
	DayFocus map[string]string `json:"day_focus,omitempty"`
	// GoalDays limits a weekly goal (bucket key) to these ISO weekdays; missing = any day.
	GoalDays map[string][]int `json:"goal_days,omitempty"`
	// GoalWindows limits a weekly goal (bucket key) to time-of-day windows (morning, afternoon, evening).
	GoalWindows map[string][]string `json:"goal_windows,omitempty"`
	// NoSchoolDates are one-off YYYY-MM-DD days without school (breaks, sick days).
	NoSchoolDates []string `json:"no_school_dates,omitempty"`
	// ManualDays are YYYY-MM-DD dates where auto-planning of study and habit blocks is paused
	// while real free windows stay open and pinned/done blocks remain.
	ManualDays []string `json:"manual_days,omitempty"`
	// DailyStudyMin and DayCaps are the student's own study budget (minutes per day).
	// DailyStudyMin is a pointer so an explicit 0 (TS `??` semantics) is
	// distinguishable from unset (nil -> 150 default in studyCapGo).
	DailyStudyMin *int           `json:"daily_study_min,omitempty"`
	DayCaps       map[string]int `json:"day_caps,omitempty"`
	// SkipGoalDates are goals the student removed from a given day.
	SkipGoalDates map[string][]string `json:"skip_goal_dates,omitempty"`
	// WeeklyFocus is the one thing that matters most this week; the planner protects time for it.
	WeeklyFocus string `json:"weekly_focus,omitempty"`
	// Habits are short things done every day (or on set days), one block each day.
	Habits []Habit `json:"habits,omitempty"`
	// ClassNotesFolder is the Google Drive folder class-note transcripts (and audio) go to.
	ClassNotesFolder    string `json:"class_notes_folder,omitempty"`
	ClassNotesSaveAudio bool   `json:"class_notes_save_audio,omitempty"`
}

// Habit is a daily (or weekly-day) routine: one block of Minutes on each of Days.
type Habit struct {
	ID      string `json:"id"`
	Title   string `json:"title"`
	Minutes int    `json:"minutes"`
	Days    []int  `json:"days,omitempty"`   // ISO weekdays 1=Mon .. 7=Sun; empty = every day except rest days
	Bucket  string `json:"bucket,omitempty"` // weekly goal it counts toward
	Start   string `json:"start,omitempty"`  // fixed start "HH:MM"; empty = the planner picks
}

// On reports whether the habit runs on ISO weekday wd.
func (h Habit) On(wd int, rest []int) bool {
	if len(h.Days) > 0 {
		return slices.Contains(h.Days, wd)
	}
	return !slices.Contains(rest, wd)
}

type Bucket struct {
	Key           string  `json:"key"`
	Name          string  `json:"name"`
	TargetHours   float64 `json:"target_hours"`
	LoggedMinutes float64 `json:"logged_minutes"`
	Week          string  `json:"week"` // ISO week the logged minutes belong to
	Load          int     `json:"load"`
}

type Task struct {
	ID            string   `json:"id"`
	Source        string   `json:"source"` // canvas | manual | mcp
	Course        string   `json:"course"`
	Title         string   `json:"title"`
	Description   string   `json:"description,omitempty"`
	Comments      []string `json:"comments,omitempty"`
	Category      string   `json:"category"`            // homework | quiz | test | lab | project
	TaskType      string   `json:"task_type"`           // HW | Quiz | Exam | Project | Lab
	WorkMode      string   `json:"work_mode,omitempty"` // homework | classwork
	Points        *float64 `json:"points,omitempty"`
	DueAt         string   `json:"due_at,omitempty"`
	CognitiveLoad int      `json:"cognitive_load"`
	LLMMinutes    int      `json:"llm_minutes"`
	EstMinutes    int      `json:"estimated_minutes"`
	HumanMinutes  *int     `json:"human_minutes,omitempty"`
	Confidence    float64  `json:"confidence"`
	Blocks        []int    `json:"recommended_45m_blocks"`
	EstSource     string   `json:"est_source"` // llm | heuristic | human
	EstWhy        string   `json:"est_why,omitempty"`
	// DueOverride is a due date the student changed by hand; Canvas sync keeps it.
	DueOverride   string  `json:"due_override,omitempty"`
	LoggedMinutes float64 `json:"logged_minutes"`
	Status        string  `json:"status"` // open | done | dismissed (deleted Canvas work, kept so sync does not add it again)
	PreclearBy    string  `json:"preclear_by,omitempty"`
	FirstStep     string  `json:"first_step,omitempty"`
	FirstStepDone bool    `json:"first_step_done,omitempty"`
	// Steps are the ordered pieces the work was broken into; each gets its own calendar block.
	Steps []WorkStep `json:"steps,omitempty"`
	// DoToday marks a task that must be scheduled today even if daily caps or soft buffers are full.
	DoToday bool `json:"do_today,omitempty"`
	// DoTodayDate is the YYYY-MM-DD the do_today pin was set for; once today
	// passes it, the pin expires (mirrors web types.ts Task.do_today_date).
	// Without it the browser's pin date is dropped on Go round-trip.
	DoTodayDate string `json:"do_today_date,omitempty"`
	// Priority: high pulls work forward, low yields to everything else; empty = normal.
	Priority string `json:"priority,omitempty"`
	// ReviewGap marks a spaced review: the planner keeps it off the days before it is due.
	ReviewGap int   `json:"review_gap,omitempty"`
	UpdatedAt int64 `json:"updated_at,omitempty"`
	DeletedAt int64 `json:"deleted_at,omitempty"`
	// Worksheet linkage
	WorksheetID string `json:"worksheet_id,omitempty"`
	DownloadURL string `json:"download_url,omitempty"`
	DriveURL    string `json:"drive_url,omitempty"`
	// AssignedBy names the linked contributor who added this task, when one did.
	AssignedBy string `json:"assigned_by,omitempty"`
}

type WorkStep struct {
	Title   string `json:"title"`
	Minutes int    `json:"minutes"`
	Load    int    `json:"load"`
	Done    bool   `json:"done,omitempty"`
}

type Event struct {
	ID        string `json:"id"`
	Title     string `json:"title"`
	Kind      string `json:"kind"` // event | blackout
	Start     string `json:"start"`
	End       string `json:"end"`
	UpdatedAt int64  `json:"updated_at,omitempty"`
	DeletedAt int64  `json:"deleted_at,omitempty"`
}

type Block struct {
	ID        string `json:"id"`
	Date      string `json:"date"`
	Start     string `json:"start"`
	End       string `json:"end"`
	Kind      string `json:"kind"` // task | bucket
	TaskID    string `json:"task_id,omitempty"`
	Habit     string `json:"habit,omitempty"`
	Bucket    string `json:"bucket"`
	Title     string `json:"title"`
	Load      int    `json:"load"`
	Quiet     bool   `json:"quiet"`
	Locked    bool   `json:"locked"`
	Status    string `json:"status"` // planned | done
	UpdatedAt int64  `json:"updated_at,omitempty"`
	DeletedAt int64  `json:"deleted_at,omitempty"`
}

type Subtimer struct {
	ID         string  `json:"id"`
	Label      string  `json:"label"`
	State      string  `json:"state"` // idle | running | paused | done
	ElapsedSec float64 `json:"elapsed_sec"`
	StartedAt  string  `json:"started_at,omitempty"`
	Status     string  `json:"status,omitempty"` // open | solved | review
}

type Timer struct {
	State            string     `json:"state"` // idle | running | paused
	Bucket           string     `json:"bucket,omitempty"`
	TaskID           string     `json:"task_id,omitempty"`
	BlockID          string     `json:"block_id,omitempty"`
	PlannedMin       int        `json:"planned_min,omitempty"`
	StartedAt        string     `json:"started_at,omitempty"` // RFC3339 of the current running stretch
	ElapsedSec       float64    `json:"elapsed_sec"`          // accumulated before StartedAt
	NextAction       string     `json:"next_action,omitempty"`
	Subtimers        []Subtimer `json:"subtimers,omitempty"`
	ActiveSubtimerID string     `json:"active_subtimer_id,omitempty"`
}

type Session struct {
	ID               string     `json:"id"`
	Bucket           string     `json:"bucket"`
	TaskID           string     `json:"task_id,omitempty"`
	PlannedMin       int        `json:"planned_min"`
	ActualMin        float64    `json:"actual_min"`
	Energy           string     `json:"energy"`
	Outcome          string     `json:"outcome"`
	Confidence       int        `json:"confidence,omitempty"`
	Note             string     `json:"note,omitempty"`
	Subtimers        []Subtimer `json:"subtimers,omitempty"`
	ActiveSubtimerID string     `json:"active_subtimer_id,omitempty"`
	EndedAt          string     `json:"ended_at"`
}

type Feedback struct {
	Kind        string  `json:"kind"` // correction | session
	TaskID      string  `json:"task_id,omitempty"`
	Bucket      string  `json:"bucket,omitempty"`
	TaskType    string  `json:"task_type"`
	Course      string  `json:"course,omitempty"`
	AIMinutes   float64 `json:"ai_minutes"`
	RealMinutes float64 `json:"real_minutes"`
	Energy      string  `json:"energy,omitempty"`
	At          string  `json:"at"`
}

type AtRisk struct {
	TaskID  string `json:"task_id"`
	Title   string `json:"title"`
	Minutes int    `json:"minutes"`
	Reason  string `json:"reason"`
}

type Meta struct {
	NeedsReplan bool     `json:"needs_replan"`
	AtRisk      []AtRisk `json:"at_risk"`
	UpdatedBy   string   `json:"updated_by"`
	UpdatedAt   string   `json:"updated_at"`
	// PlanKey fingerprints the planner inputs the current plan was built from (set by the browser).
	PlanKey        string `json:"plan_key,omitempty"`
	LastCanvasSync string `json:"last_canvas_sync,omitempty"`
	// PutID names the browser's last save, so a save whose reply was lost is not applied twice.
	PutID string `json:"put_id,omitempty"`
	// LastDriveSync is the timestamp of the last successful Drive sync.
	LastDriveSync string `json:"last_drive_sync,omitempty"`
}

// Problem is a single worksheet problem, matching drivepdf.Problem and worksheetsApi.ts WorksheetProblem.
type Problem = drivepdf.Problem

// Worksheet represents a worksheet item in the vault, matching worksheetsApi.ts WorksheetItem JSON keys
// plus internal sync tracking fields.
type Worksheet struct {
	ID             string    `json:"id"`
	Title          string    `json:"title"`
	Course         string    `json:"course,omitempty"`
	Track          string    `json:"track,omitempty"`
	Subtitle       string    `json:"subtitle,omitempty"`
	Format         string    `json:"format,omitempty"`
	MimeType       string    `json:"mime_type,omitempty"`
	Content        string    `json:"content,omitempty"`
	Problems       []Problem `json:"problems,omitempty"`
	SizeBytes      int64     `json:"size_bytes,omitempty"`
	LocalExt       string    `json:"local_ext,omitempty"`
	HasPDF         bool      `json:"has_pdf,omitempty"`
	HasMD          bool      `json:"has_md,omitempty"`
	HasHTML        bool      `json:"has_html,omitempty"`
	DriveFolderID  string    `json:"drive_folder_id,omitempty"`
	DriveFileID    string    `json:"drive_file_id,omitempty"`
	DriveFilename  string    `json:"drive_filename,omitempty"`
	DriveURL       string    `json:"drive_url,omitempty"`
	DriveModTime   string    `json:"drive_mod_time,omitempty"`
	DownloadURL    string    `json:"download_url,omitempty"`
	SyncStatus     string    `json:"sync_status,omitempty"`
	SyncError      string    `json:"sync_error,omitempty"`
	AssignedTaskID string    `json:"assigned_task_id,omitempty"`
	CreatedAt      string    `json:"created_at,omitempty"`
	UpdatedAt      string    `json:"updated_at,omitempty"`
	// Internal sync tracking (persisted so MD5 state survives restarts)
	RemoteMD5 string `json:"remote_md5,omitempty"`
	LocalHash string `json:"local_hash,omitempty"`
}

// DriveFolder represents a connected Google Drive folder.
type DriveFolder struct {
	Key       string `json:"key"`
	Name      string `json:"name"`
	FolderID  string `json:"folder_id"`
	DriveURL  string `json:"drive_url,omitempty"`
	LastSync  string `json:"last_sync,omitempty"`
	Error     string `json:"error,omitempty"`
	FileCount int    `json:"file_count"`
}

const (
	localLayout = "2006-01-02T15:04"
	dateLayout  = "2006-01-02"
	school      = "SCHOOL"
)

func DefaultState() *State {
	return &State{
		Rules: Rules{
			SchoolDays: []int{1, 2, 3, 4, 5}, SchoolStart: "08:30", SchoolEnd: "15:30",
			AfterSchoolMin: 45, DinnerStart: "19:00", DinnerMin: 90, SleepCutoff: "22:30",
			WeekendStart: "09:00", BlockMin: 45, BreakMin: 10, MinBlockMin: 20,
			PreclearHours: 48, EventPrepMin: 30,
			QuietWeekday: []string{"16:15-18:30"}, QuietWeekend: []string{"09:00-12:00", "14:00-17:00"},
		},
		Buckets: []Bucket{
			{Key: "AIME", Name: "AIME (Competition Math)", TargetHours: 6, Load: 5},
			{Key: "USAAIO", Name: "USAAIO (AI Olympiad)", TargetHours: 5, Load: 5},
			{Key: "RESEARCH", Name: "ISEF / Synopsys Research", TargetHours: 6, Load: 5},
			{Key: "ACT", Name: "ACT Prep", TargetHours: 3, Load: 4},
			{Key: "PHYSICS", Name: "Physics / Extra STEM", TargetHours: 3, Load: 3},
			{Key: school, Name: "Tier 1 School", TargetHours: 0, Load: 3},
		},
		Tasks: []Task{}, Events: []Event{}, Blocks: []Block{}, Sessions: []Session{},
		Feedback: []Feedback{}, Timer: Timer{State: "idle"}, Inbox: []InboxItem{}, Drafts: []Draft{},
		Worksheets: []Worksheet{}, DriveFolders: []DriveFolder{},
	}
}

func isoWeek(t time.Time) string {
	y, w := t.ISOWeek()
	return fmt.Sprintf("%d-W%02d", y, w)
}

// normalizeWeek resets weekly bucket totals when a new ISO week starts.
func (s *State) normalizeWeek(now time.Time) {
	wk := isoWeek(now)
	for i := range s.Buckets {
		if s.Buckets[i].Week != wk {
			s.Buckets[i].Week = wk
			s.Buckets[i].LoggedMinutes = 0
		}
	}
	if s.Worksheets == nil {
		s.Worksheets = []Worksheet{}
	}
	if s.DriveFolders == nil {
		s.DriveFolders = []DriveFolder{}
	}
	if len(s.ClassNotes) > 50 {
		s.ClassNotes = s.ClassNotes[len(s.ClassNotes)-50:]
	}
	if len(s.ClassNoteNodes) > 200 {
		s.ClassNoteNodes = s.ClassNoteNodes[len(s.ClassNoteNodes)-200:]
	}
	if len(s.CourseContexts) > 40 {
		s.CourseContexts = s.CourseContexts[len(s.CourseContexts)-40:]
	}
	if len(s.TeacherProfiles) > 40 {
		s.TeacherProfiles = s.TeacherProfiles[len(s.TeacherProfiles)-40:]
	}
}

const weeklyRotationDecisionKey = "weekly-rotation-2026-12"

// applyWeeklyRotation2026 configures Everett's recurring Mon-Sun goal days and day themes once
// without overwriting any later explicit decision by the student.
func applyWeeklyRotation2026(st *State, now time.Time) bool {
	for _, d := range st.Decisions {
		if d.Key == weeklyRotationDecisionKey {
			return false
		}
	}
	if st.Rules.GoalDays == nil {
		st.Rules.GoalDays = map[string][]int{}
	}
	st.Rules.GoalDays["USAAIO"] = []int{1}
	st.Rules.GoalDays["PHYSICS"] = []int{2, 4}
	st.Rules.GoalDays["RESEARCH"] = []int{4, 6}
	st.Rules.GoalDays["AIME"] = []int{3, 5, 7}
	if st.Rules.DayFocus == nil {
		st.Rules.DayFocus = map[string]string{}
	}
	st.Rules.DayFocus["1"] = "USAAIO + finish Think Academy AIME HW"
	st.Rules.DayFocus["2"] = "Physics"
	st.Rules.DayFocus["3"] = "Think Academy AIME Class"
	st.Rules.DayFocus["4"] = "Physics & Project"
	st.Rules.DayFocus["5"] = "AIME Review"
	st.Rules.DayFocus["6"] = "Synopsys Project"
	st.Rules.DayFocus["7"] = "AIME & half HW"
	st.recordDecision(
		weeklyRotationDecisionKey,
		"Mon USAAIO + AIME HW, Tue Physics, Wed AIME class, Thu Physics + Project, Fri AIME review, Sat Project, Sun AIME + half HW",
		"recurring weekly day focus",
		now.Format(dateLayout),
	)
	return true
}

func (s *State) bucket(key string) *Bucket {
	for i := range s.Buckets {
		if s.Buckets[i].Key == key {
			return &s.Buckets[i]
		}
	}
	return nil
}

// matchTask finds the one task with this status whose course and title contain q.
func (s *State) matchTask(q, status string) (*Task, error) {
	var hits []*Task
	names := []string{}
	for i := range s.Tasks {
		t := &s.Tasks[i]
		if t.Status == status && strings.Contains(strings.ToLower(t.Course+" "+t.Title), strings.ToLower(q)) {
			hits = append(hits, t)
			names = append(names, t.Title)
		}
	}
	switch len(hits) {
	case 0:
		return nil, fmt.Errorf("no %s task matches %q", status, q)
	case 1:
		return hits[0], nil
	}
	return nil, fmt.Errorf("ambiguous match %q: %s", q, strings.Join(names, "; "))
}

func (s *State) task(id string) *Task {
	for i := range s.Tasks {
		if s.Tasks[i].ID == id {
			return &s.Tasks[i]
		}
	}
	return nil
}

func (s *State) block(id string) *Block {
	for i := range s.Blocks {
		if s.Blocks[i].ID == id {
			return &s.Blocks[i]
		}
	}
	return nil
}

// fillDefaults repairs documents posted by older clients so the relay never panics on nil.
func (s *State) fillDefaults() {
	d := DefaultState()
	if s.Rules.SleepCutoff == "" {
		// Preserve custom school/quiet/etc. fields; only fill the empty cutoff.
		s.Rules.SleepCutoff = d.Rules.SleepCutoff
	}
	if len(s.Buckets) == 0 {
		s.Buckets = d.Buckets
	}
	if s.Tasks == nil {
		s.Tasks = []Task{}
	}
	if s.Events == nil {
		s.Events = []Event{}
	}
	if s.Blocks == nil {
		s.Blocks = []Block{}
	}
	if s.Sessions == nil {
		s.Sessions = []Session{}
	}
	if s.Feedback == nil {
		s.Feedback = []Feedback{}
	}
	if s.Inbox == nil {
		s.Inbox = []InboxItem{}
	}
	if s.Drafts == nil {
		s.Drafts = []Draft{}
	}
	if s.Worksheets == nil {
		s.Worksheets = []Worksheet{}
	}
	if s.DriveFolders == nil {
		s.DriveFolders = []DriveFolder{}
	}
	if len(s.ClassNotes) > 50 {
		s.ClassNotes = s.ClassNotes[len(s.ClassNotes)-50:]
	}
	if len(s.ClassNoteNodes) > 200 {
		s.ClassNoteNodes = s.ClassNoteNodes[len(s.ClassNoteNodes)-200:]
	}
	if len(s.CourseContexts) > 40 {
		s.CourseContexts = s.CourseContexts[len(s.CourseContexts)-40:]
	}
	if len(s.TeacherProfiles) > 40 {
		s.TeacherProfiles = s.TeacherProfiles[len(s.TeacherProfiles)-40:]
	}
	if len(s.Inbox) > 200 {
		s.Inbox = s.Inbox[len(s.Inbox)-200:]
	}
	if len(s.Drafts) > 100 {
		s.Drafts = s.Drafts[len(s.Drafts)-100:]
	}
	if s.Timer.State == "" {
		s.Timer.State = "idle"
	}
	if len(s.Sessions) > 500 { // keep the document small
		s.Sessions = s.Sessions[len(s.Sessions)-500:]
	}
	// Required-array fields must never serialise as JSON null (web types.ts
	// declares them required; schedule.ts/engine.ts call .map/.length on them).
	if s.Meta.AtRisk == nil {
		s.Meta.AtRisk = []AtRisk{}
	}
	if s.Rules.QuietWeekday == nil {
		s.Rules.QuietWeekday = []string{}
	}
	if s.Rules.QuietWeekend == nil {
		s.Rules.QuietWeekend = []string{}
	}
	if s.Rules.SchoolDays == nil {
		s.Rules.SchoolDays = []int{}
	}
	for i := range s.Tasks {
		if s.Tasks[i].Blocks == nil {
			s.Tasks[i].Blocks = []int{}
		}
		if s.Tasks[i].Comments == nil {
			s.Tasks[i].Comments = []string{}
		}
	}
	for i := range s.Sessions {
		if s.Sessions[i].Subtimers == nil {
			s.Sessions[i].Subtimers = []Subtimer{}
		}
	}
	if len(s.Feedback) > 200 {
		s.Feedback = s.Feedback[len(s.Feedback)-200:]
	}
}

// sanitizeStateForClient returns a copy of st that is safe to serialise to a
// browser/API client: linked-account token hashes are always blanked. The
// persisted document in SQLite (store.go) keeps the real hashes — this only
// affects API-bound copies (GET /api/sync, postSync 409s, /api/export/json).
// Every handler that serialises a full State to a client MUST pass it through
// here first (grep: "state": sanitizeStateForClient).
func sanitizeStateForClient(st State) State {
	if len(st.LinkedAccounts) == 0 {
		return st
	}
	out := st
	out.LinkedAccounts = make([]LinkedAccount, len(st.LinkedAccounts))
	for i, a := range st.LinkedAccounts {
		a.TokenHash = ""
		out.LinkedAccounts[i] = a
	}
	return out
}
