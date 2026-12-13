package main

import (
	"encoding/json"
	"fmt"
	"slices"
	"sort"
	"strconv"
	"strings"
	"time"
)

// Extended MCP tools: recurring schedules, batch mutations + instant replan,
// Canvas ROI triage, competition problem-set tracking, and 1-call block swap.

var mcpToolsV2 = []tool{
	{
		Name:        "approve_all",
		Description: "Accept all new inbox items (status becomes \"accepted\"). Never sends email: drafts wait for the student to press Send in the web app.",
		InputSchema: obj(map[string]any{
			"replan": map[string]any{"type": "boolean", "description": "run server replan after (default true)"},
		}),
	},
	{
		Name: "set_daily_habit",
		Description: "Add, change or remove a routine the student does every day or on set weekdays (\"Affecienta vocab 15 min every day\", " +
			"\"30 min piano scales Mon/Wed/Fri\"). The planner puts exactly one block of that length on each of those days. " +
			"Use this instead of a task for anything recurring. Ask the student first if the length or the days are unclear.",
		InputSchema: obj(map[string]any{
			"title":   str("what the routine is, e.g. Affecienta ACT vocab"),
			"minutes": num("length of each day's block, 5-120"),
			"days":    map[string]any{"type": "array", "items": map[string]any{"type": "number"}, "description": "ISO weekdays 1=Mon .. 7=Sun; omit for every day except rest days"},
			"bucket":  str("weekly goal key it counts toward (AIME, USAAIO, RESEARCH, ACT, PHYSICS); optional"),
			"start":   str("fixed start time HH:MM (24h) when the student named one, e.g. 15:00 for 3:00-3:30; omit to let the planner pick"),
			"remove":  map[string]any{"type": "boolean", "description": "stop this routine"},
		}, "title"),
	},
	{
		Name:        "set_recurring_schedule",
		Description: "Define recurring weekly environment windows (quiet_home_alone, family_dinner, recurring_class) and rest_days, then replan.",
		InputSchema: obj(map[string]any{
			"kind":       map[string]any{"type": "string", "enum": []string{"quiet_home_alone", "family_dinner", "recurring_class", "rest_days"}},
			"days":       map[string]any{"type": "array", "items": map[string]any{"type": "number"}, "description": "ISO weekdays 1=Mon .. 7=Sun"},
			"start":      str("HH:MM"),
			"end":        str("HH:MM"),
			"title":      str("label for recurring_class, e.g. AP Physics 1"),
			"replan_now": map[string]any{"type": "boolean", "description": "replan immediately (default true)"},
		}, "kind"),
	},
	{
		Name:        "batch_update_schedule",
		Description: "One-shot atomic write tool: apply multiple mutations (complete, dismiss, add, move, cancel, swap, schedule_block, set_recurring, update_rules) in a single MCP round-trip, replan once, and return updated blocks.",
		InputSchema: obj(map[string]any{
			"actions": map[string]any{
				"type": "array",
				"items": map[string]any{
					"type": "object",
					"properties": map[string]any{
						"op":                      map[string]any{"type": "string", "enum": []string{"complete", "dismiss", "add", "move", "cancel", "swap", "schedule_block", "set_recurring", "update_rules"}},
						"task_id":                 str("for complete/schedule_block"),
						"match":                   str("substring match for complete/move/cancel/swap"),
						"block_id":                str("for move/cancel/swap"),
						"title":                   str("for add/swap/schedule_block/set_recurring"),
						"course":                  str("for add"),
						"bucket":                  str("for swap/schedule_block"),
						"category":                str("homework|quiz|test|lab|project"),
						"work_mode":               map[string]any{"type": "string", "enum": []string{"homework", "classwork"}},
						"priority":                map[string]any{"type": "string", "enum": []string{"high", "normal", "low"}},
						"due_at":                  str("YYYY-MM-DDTHH:MM"),
						"date":                    str("YYYY-MM-DD"),
						"start":                   str("HH:MM"),
						"end":                     str("HH:MM"),
						"locked":                  map[string]any{"type": "boolean", "description": "for schedule_block (default true)"},
						"estimated_minutes":       num("minutes"),
						"cognitive_load":          num("1-5"),
						"kind":                    map[string]any{"type": "string", "enum": []string{"quiet_home_alone", "family_dinner", "recurring_class", "rest_days"}},
						"days":                    map[string]any{"type": "array", "items": map[string]any{"type": "number"}, "description": "ISO weekdays 1=Mon .. 7=Sun for set_recurring"},
						"after_school_break_min":  num("for update_rules"),
						"between_block_break_min": num("for update_rules"),
						"default_block_min":       num("for update_rules"),
						"dinner_start":            str("HH:MM for update_rules"),
						"dinner_min":              num("for update_rules"),
						"sleep_cutoff":            str("HH:MM for update_rules"),
						"school_start":            str("HH:MM for update_rules"),
						"school_end":              str("HH:MM for update_rules"),
					},
				},
			},
			"replan": map[string]any{"type": "boolean", "description": "run server replan after batch (default true)"},
		}, "actions"),
	},
	{
		Name:        "replan_now",
		Description: "Immediately recompute the 7-day block schedule on the server and return today's blocks and at_risk tasks.",
		InputSchema: obj(map[string]any{"date": str("optional YYYY-MM-DD; defaults to today")}),
	},
	{
		Name:        "triage_canvas_opportunities",
		Description: "Rank missing/zero and extra-credit Canvas work by points-per-minute ROI and optionally auto-slot the top items into open buffers.",
		InputSchema: obj(map[string]any{
			"auto_slot": map[string]any{"type": "boolean", "description": "schedule top ROI items into today's free slots"},
			"max_items": num("max items to return/slot (default 5)"),
		}),
	},
	{
		Name:        "log_problem_set",
		Description: "Log competition/problem-set accuracy (topic, attempted, solved, error_type) and auto-create a targeted review task if accuracy < 75%.",
		InputSchema: obj(map[string]any{
			"bucket":     str("AIME | USAAIO | PHYSICS | ACT | RESEARCH"),
			"topic":      str("e.g. Combinatorics, Rotational Dynamics, Self-Attention"),
			"attempted":  num("number of problems attempted"),
			"solved":     num("number of problems solved"),
			"error_type": map[string]any{"type": "string", "enum": []string{"concept", "algebra", "time"}},
			"minutes":    num("optional minutes spent to log to the bucket"),
		}, "bucket", "topic", "attempted", "solved"),
	},
	{
		Name:        "get_next_problems",
		Description: "Return topic mastery stats from logged problem sets and recommend the weakest topic / next worksheet to open.",
		InputSchema: obj(map[string]any{"bucket": str("optional bucket filter")}),
	},
	{
		Name:        "swap_block_focus",
		Description: "Immediately reassign an existing planned block to a different task or bucket in one call without waiting for a full replan.",
		InputSchema: obj(map[string]any{
			"block_id":  str("existing block id"),
			"match":     str("substring of current block title or bucket"),
			"new_title": str("new title for the block"),
			"bucket":    str("optional new bucket key (AIME, USAAIO, RESEARCH, ACT, PHYSICS, SCHOOL)"),
			"task_id":   str("optional task id to link"),
		}, "new_title"),
	},
	{
		Name:        "get_daily_briefing",
		Description: "One-shot daily context loader for Gemini: returns today's blocks, free gaps, timer, buckets, grades summary, top Canvas ROI opportunities, weak competition topics, and unread inbox count.",
		InputSchema: obj(map[string]any{"date": str("optional YYYY-MM-DD; defaults to today")}),
	},
	{
		Name:        "get_planning_context",
		Description: "Preferred 1-call full planning snapshot: returns today + multi-day week blocks, open tasks, rules/breaks/cutoff, momentum/energy, buckets, grades, upcoming events, and free slots in a single call.",
		InputSchema: obj(map[string]any{
			"date": str("optional start YYYY-MM-DD; defaults to today"),
			"days": num("number of days for week/slots (1-14, default 7)"),
		}),
	},
	{
		Name:        "find_free_slots",
		Description: "Find open study time slots across one or more days respecting school, breaks, dinner, sleep, events, and existing blocks.",
		InputSchema: obj(map[string]any{
			"date":        str("start YYYY-MM-DD (default today)"),
			"days":        num("number of days to scan (1-7, default 3)"),
			"min_minutes": num("minimum slot length in minutes (default 20)"),
		}),
	},
	{
		Name:        "reschedule_missed_blocks",
		Description: "Clear any planned blocks whose end time has already passed without completion and immediately replan remaining work into later free slots.",
		InputSchema: obj(map[string]any{"date": str("optional YYYY-MM-DD; defaults to today")}),
	},
	{
		Name:        "search_tasks",
		Description: "Search and filter tasks by keyword, course, status (open|done|all), or due window without dumping the whole matrix.",
		InputSchema: obj(map[string]any{
			"query":           str("substring match on title or description"),
			"course":          str("course filter"),
			"status":          map[string]any{"type": "string", "enum": []string{"open", "done", "all", "dismissed"}},
			"due_within_days": num("only tasks due within N days"),
		}),
	},
	{
		Name:        "delete_task_or_event",
		Description: "Remove a duplicate/cancelled task or calendar event and its planned blocks, optionally replanning immediately.",
		InputSchema: obj(map[string]any{
			"task_id":  str("task id to remove"),
			"event_id": str("event id to remove"),
			"replan":   map[string]any{"type": "boolean", "description": "replan immediately (default true)"},
		}),
	},
	{
		Name:        "get_assignment_details",
		Description: "Read full hidden assignment directions, teacher/submission comments, and estimation rationale for a task by task_id or title/course substring.",
		InputSchema: obj(map[string]any{
			"task_id": str("task id"),
			"match":   str("substring match on task title or course"),
		}),
	},
}

func matchPlannedBlock(b *Block, blockID, match string) bool {
	if blockID != "" && b.ID == blockID {
		return true
	}
	return match != "" && b.Status == "planned" && strings.Contains(strings.ToLower(b.Title+" "+b.Bucket), strings.ToLower(match))
}

// cancelBlock removes a planned block cleanly without blacking out the freed wall-clock slot;
// a goal with no remaining blocks that day is added to SkipGoalDates so it does not bounce back.
func (s *Server) cancelBlock(st *State, idx int) Block {
	gone := st.Blocks[idx]
	st.Blocks = append(st.Blocks[:idx], st.Blocks[idx+1:]...)
	today := s.now().In(s.loc).Format(dateLayout)
	if gone.Status != "planned" || gone.Date < today {
		return gone
	}
	key := gone.Bucket
	if gone.Habit != "" { // a routine is skipped that day by its own id
		key = gone.Habit
	} else if gone.Kind != "bucket" || key == "" || slices.ContainsFunc(st.Blocks, func(b Block) bool {
		return b.Date == gone.Date && b.Bucket == key && b.Kind == "bucket" && b.Status == "planned"
	}) {
		return gone
	}
	skip := map[string][]string{}
	for date, goals := range st.Rules.SkipGoalDates {
		if date >= today {
			skip[date] = goals
		}
	}
	if !slices.Contains(skip[gone.Date], key) {
		skip[gone.Date] = append(skip[gone.Date], key)
	}
	st.Rules.SkipGoalDates = skip
	return gone
}

func (s *Server) todaySnapshot(st *State, date string) map[string]any {
	ds := date
	if ds == "" {
		ds = s.now().Format(dateLayout)
	}
	blks := []Block{}
	for _, b := range st.Blocks {
		if b.Date == ds {
			blks = append(blks, b)
		}
	}
	return map[string]any{"date": ds, "today_blocks": blks, "at_risk": st.Meta.AtRisk}
}

func (s *Server) callToolV2(name string, raw json.RawMessage) (map[string]any, bool, error) {
	switch name {
	case "set_daily_habit":
		var a struct {
			Title   string `json:"title"`
			Minutes int    `json:"minutes"`
			Days    []int  `json:"days"`
			Bucket  string `json:"bucket"`
			Start   string `json:"start"`
			Remove  bool   `json:"remove"`
		}
		if err := json.Unmarshal(raw, &a); err != nil {
			return nil, true, err
		}
		res, err := s.toolSetHabit(a.Title, a.Minutes, a.Days, a.Bucket, a.Start, a.Remove)
		return res, true, err
	case "set_recurring_schedule":
		var a struct {
			Kind      string `json:"kind"`
			Days      []int  `json:"days"`
			Start     string `json:"start"`
			End       string `json:"end"`
			Title     string `json:"title"`
			ReplanNow *bool  `json:"replan_now"`
		}
		if err := json.Unmarshal(raw, &a); err != nil {
			return nil, true, err
		}
		res, err := s.toolSetRecurring(a.Kind, a.Days, a.Start, a.End, a.Title, a.ReplanNow == nil || *a.ReplanNow)
		return res, true, err
	case "batch_update_schedule":
		var a struct {
			Actions []json.RawMessage `json:"actions"`
			Replan  *bool             `json:"replan"`
		}
		if err := json.Unmarshal(raw, &a); err != nil {
			return nil, true, err
		}
		res, err := s.toolBatchUpdate(a.Actions, a.Replan == nil || *a.Replan)
		return res, true, err
	case "replan_now":
		var a struct {
			Date string `json:"date"`
		}
		if err := json.Unmarshal(raw, &a); err != nil {
			return nil, true, err
		}
		res, err := s.toolReplanNow(a.Date)
		return res, true, err
	case "triage_canvas_opportunities":
		var a struct {
			AutoSlot bool `json:"auto_slot"`
			MaxItems int  `json:"max_items"`
		}
		if err := json.Unmarshal(raw, &a); err != nil {
			return nil, true, err
		}
		res, err := s.toolTriageCanvas(a.AutoSlot, a.MaxItems)
		return res, true, err
	case "log_problem_set":
		var a struct {
			Bucket    string  `json:"bucket"`
			Topic     string  `json:"topic"`
			Attempted int     `json:"attempted"`
			Solved    int     `json:"solved"`
			ErrorType string  `json:"error_type"`
			Minutes   float64 `json:"minutes"`
		}
		if err := json.Unmarshal(raw, &a); err != nil {
			return nil, true, err
		}
		res, err := s.toolLogProblemSet(a.Bucket, a.Topic, a.Attempted, a.Solved, a.ErrorType, a.Minutes)
		return res, true, err
	case "get_next_problems":
		var a struct {
			Bucket string `json:"bucket"`
		}
		if err := json.Unmarshal(raw, &a); err != nil {
			return nil, true, err
		}
		res, err := s.toolGetNextProblems(a.Bucket)
		return res, true, err
	case "swap_block_focus":
		var a struct {
			BlockID  string `json:"block_id"`
			Match    string `json:"match"`
			NewTitle string `json:"new_title"`
			Bucket   string `json:"bucket"`
			TaskID   string `json:"task_id"`
		}
		if err := json.Unmarshal(raw, &a); err != nil {
			return nil, true, err
		}
		res, err := s.toolSwapBlockFocus(a.BlockID, a.Match, a.NewTitle, a.Bucket, a.TaskID)
		return res, true, err
	case "get_daily_briefing":
		var a struct {
			Date string `json:"date"`
		}
		if err := json.Unmarshal(raw, &a); err != nil {
			return nil, true, err
		}
		res, err := s.toolDailyBriefing(a.Date)
		return res, true, err
	case "get_planning_context":
		var a struct {
			Date string `json:"date"`
			Days int    `json:"days"`
		}
		if err := json.Unmarshal(raw, &a); err != nil {
			return nil, true, err
		}
		res, err := s.toolPlanningContext(a.Date, a.Days)
		return res, true, err
	case "find_free_slots":
		var a struct {
			Date       string `json:"date"`
			Days       int    `json:"days"`
			MinMinutes int    `json:"min_minutes"`
		}
		if err := json.Unmarshal(raw, &a); err != nil {
			return nil, true, err
		}
		res, err := s.toolFindFreeSlots(a.Date, a.Days, a.MinMinutes)
		return res, true, err
	case "reschedule_missed_blocks":
		var a struct {
			Date string `json:"date"`
		}
		if err := json.Unmarshal(raw, &a); err != nil {
			return nil, true, err
		}
		res, err := s.toolRescheduleMissed(a.Date)
		return res, true, err
	case "search_tasks":
		var a struct {
			Query         string `json:"query"`
			Course        string `json:"course"`
			Status        string `json:"status"`
			DueWithinDays int    `json:"due_within_days"`
		}
		if err := json.Unmarshal(raw, &a); err != nil {
			return nil, true, err
		}
		res, err := s.toolSearchTasks(a.Query, a.Course, a.Status, a.DueWithinDays)
		return res, true, err
	case "delete_task_or_event":
		var a struct {
			TaskID  string `json:"task_id"`
			EventID string `json:"event_id"`
			Replan  *bool  `json:"replan"`
		}
		if err := json.Unmarshal(raw, &a); err != nil {
			return nil, true, err
		}
		res, err := s.toolDeleteTaskOrEvent(a.TaskID, a.EventID, a.Replan == nil || *a.Replan)
		return res, true, err
	case "get_assignment_details":
		var a struct {
			TaskID string `json:"task_id"`
			Match  string `json:"match"`
		}
		if err := json.Unmarshal(raw, &a); err != nil {
			return nil, true, err
		}
		res, err := s.toolGetAssignmentDetails(a.TaskID, a.Match)
		return res, true, err
	case "approve_all":
		var a struct {
			Replan *bool `json:"replan"`
		}
		if err := json.Unmarshal(raw, &a); err != nil {
			return nil, true, err
		}
		res, err := s.toolApproveAll(a.Replan == nil || *a.Replan)
		return res, true, err
	}
	return nil, false, nil
}

func applyRecurringRule(st *State, now time.Time, newID func() string, kind string, days []int, start, end, title string) error {
	for i, d := range days {
		if d == 0 {
			days[i] = 7 // some callers count Sunday as 0
		} else if d < 1 || d > 7 {
			return fmt.Errorf("days must be 1 (Mon) to 7 (Sun), got %d", d)
		}
	}
	for name, v := range map[string]string{"start": start, "end": end} {
		if v != "" {
			if err := checkClock(name, v); err != nil {
				return err
			}
		}
	}
	switch kind {
	case "quiet_home_alone":
		if start == "" || end == "" {
			return fmt.Errorf("start and end (HH:MM) required")
		}
		win := start + "-" + end
		if len(days) == 0 {
			st.Rules.QuietWeekday = []string{win}
		} else {
			if st.Rules.QuietByDay == nil {
				st.Rules.QuietByDay = map[string][]string{}
			}
			for _, d := range days {
				st.Rules.QuietByDay[fmt.Sprint(d)] = []string{win}
			}
		}
	case "family_dinner":
		if len(days) > 0 && len(days) < 7 {
			return fmt.Errorf("family_dinner applies to every day; leave days empty")
		}
		if start != "" {
			st.Rules.DinnerStart = start
		}
		if start != "" && end != "" {
			if sT, e1 := time.Parse("15:04", start); e1 == nil {
				if eT, e2 := time.Parse("15:04", end); e2 == nil && eT.After(sT) {
					st.Rules.DinnerMin = int(eT.Sub(sT).Minutes())
				}
			}
		}
	case "rest_days":
		st.Rules.RestDays = days
	case "recurring_class":
		if start == "" || end == "" || len(days) == 0 {
			return fmt.Errorf("days, start, and end required for recurring_class")
		}
		if title == "" {
			title = "Class"
		}
		daySet := map[int]bool{}
		for _, d := range days {
			daySet[d] = true
		}
		existing := map[string]bool{}
		for _, ev := range st.Events {
			if ev.DeletedAt == 0 {
				existing[ev.Title+"|"+ev.Kind+"|"+ev.Start+"|"+ev.End] = true
			}
		}
		for i := 0; i < 28; i++ {
			d := now.AddDate(0, 0, i)
			wd := int(d.Weekday())
			if wd == 0 {
				wd = 7
			}
			if !daySet[wd] {
				continue
			}
			ds := d.Format(dateLayout)
			key := title + "|blackout|" + ds + "T" + start + "|" + ds + "T" + end
			if existing[key] { // dedupe: repeated calls must not accumulate duplicates
				continue
			}
			existing[key] = true
			st.Events = append(st.Events, Event{
				ID: "rec-" + newID(), Title: title, Kind: "blackout",
				Start: ds + "T" + start, End: ds + "T" + end,
			})
		}
	default:
		return fmt.Errorf("unknown kind %q", kind)
	}
	return nil
}

func (s *Server) toolSetRecurring(kind string, days []int, start, end, title string, replan bool) (map[string]any, error) {
	now := s.now()
	var snap map[string]any
	_, st, err := s.store.Update(func(st *State) error {
		if err := applyRecurringRule(st, now, s.newID, kind, days, start, end, title); err != nil {
			return err
		}
		recordRecurring(st, now.In(s.loc), kind, days, start, end, title)
		if replan {
			ReplanServer(st, now, s.newID, s.loc)
		} else {
			st.Meta.NeedsReplan = true
		}
		snap = s.todaySnapshot(st, "")
		return nil
	})
	if err != nil {
		return nil, err
	}
	snap["rules"] = st.Rules
	return snap, nil
}

func (s *Server) toolBatchUpdate(actions []json.RawMessage, replan bool) (map[string]any, error) {
	now := s.now()
	applied := []string{}
	warnings := []string{}
	itemErrors := []string{}
	var snap map[string]any
	_, st, err := s.store.Update(func(st *State) error {
		for _, raw := range actions {
			var op struct {
				Op             string   `json:"op"`
				TaskID         string   `json:"task_id"`
				Match          string   `json:"match"`
				BlockID        string   `json:"block_id"`
				Title          string   `json:"title"`
				Course         string   `json:"course"`
				Bucket         string   `json:"bucket"`
				Cat            string   `json:"category"`
				WorkMode       string   `json:"work_mode"`
				Priority       string   `json:"priority"`
				DueAt          string   `json:"due_at"`
				Date           string   `json:"date"`
				Start          string   `json:"start"`
				End            string   `json:"end"`
				Locked         *bool    `json:"locked"`
				EstMin         *float64 `json:"estimated_minutes"`
				Load           *float64 `json:"cognitive_load"`
				Kind           string   `json:"kind"`
				Days           []int    `json:"days"`
				AfterSchoolMin *int     `json:"after_school_break_min"`
				BreakMin       *int     `json:"between_block_break_min"`
				BlockMin       *int     `json:"default_block_min"`
				DinnerStart    *string  `json:"dinner_start"`
				DinnerMin      *int     `json:"dinner_min"`
				SleepCutoff    *string  `json:"sleep_cutoff"`
				SchoolStart    *string  `json:"school_start"`
				SchoolEnd      *string  `json:"school_end"`
			}
			if err := json.Unmarshal(raw, &op); err != nil {
				itemErrors = append(itemErrors, fmt.Sprintf("invalid action: %v", err))
				continue
			}
			switch op.Op {
			case "complete", "dismiss":
				t := st.task(op.TaskID)
				if t == nil && op.Match != "" {
					var err error
					if t, err = st.matchTask(op.Match, "open"); err != nil {
						itemErrors = append(itemErrors, fmt.Sprintf("%s: %v", op.Op, err))
						continue
					}
				}
				if t == nil {
					itemErrors = append(itemErrors, fmt.Sprintf("%s: no matching open task (task_id=%q match=%q)", op.Op, op.TaskID, op.Match))
					continue
				}
				if op.Op == "dismiss" {
					t.Status = "dismissed"
				} else {
					t.Status = "done"
				}
				s.freeTaskBlocks(st, t.ID, now, op.Op == "complete")
				applied = append(applied, op.Op+":"+t.Title)
			case "add":
				if strings.TrimSpace(op.Title) == "" {
					itemErrors = append(itemErrors, "add: title is required")
					continue
				}
				if op.EstMin != nil && (*op.EstMin < 5 || *op.EstMin > 1200) {
					itemErrors = append(itemErrors, fmt.Sprintf("add %q: estimated_minutes must be 5..1200, got %v", op.Title, *op.EstMin))
					continue
				}
				if op.Load != nil && (*op.Load < 1 || *op.Load > 5) {
					itemErrors = append(itemErrors, fmt.Sprintf("add %q: cognitive_load must be 1..5, got %v", op.Title, *op.Load))
					continue
				}
				if op.WorkMode != "" && op.WorkMode != "homework" && op.WorkMode != "classwork" {
					itemErrors = append(itemErrors, fmt.Sprintf("add %q: work_mode must be homework or classwork, got %q", op.Title, op.WorkMode))
					continue
				}
				if op.Priority != "" && op.Priority != "high" && op.Priority != "normal" && op.Priority != "low" {
					itemErrors = append(itemErrors, fmt.Sprintf("add %q: priority must be high, normal, or low, got %q", op.Title, op.Priority))
					continue
				}
				if op.DueAt != "" {
					if _, err := parseLocal(op.DueAt, s.loc); err != nil {
						itemErrors = append(itemErrors, fmt.Sprintf("add %q: due_at must be YYYY-MM-DDTHH:MM, got %q", op.Title, op.DueAt))
						continue
					}
				}
				est := 45
				if op.EstMin != nil {
					est = int(*op.EstMin + 0.5)
				}
				load := 3
				if op.Load != nil {
					load = int(*op.Load + 0.5)
				}
				cat := op.Cat
				if cat == "" {
					cat = "homework"
				}
				if _, ok := baseMinutes[cat]; !ok {
					itemErrors = append(itemErrors, fmt.Sprintf("add %q: unknown category %q (want homework|quiz|test|lab|project)", op.Title, cat))
					continue
				}
				pri := op.Priority
				if pri == "normal" {
					pri = ""
				}
				t := Task{
					ID: "mcp-" + s.newID(), Source: "mcp", Course: op.Course, Title: op.Title,
					Category: cat, TaskType: typeOf[cat], WorkMode: op.WorkMode, Priority: pri, DueAt: op.DueAt, CognitiveLoad: load,
					LLMMinutes: est, EstMinutes: est, Confidence: 0.85,
					Blocks: blocksFor(est, st.Rules.BlockMin, st.Rules.MinBlockMin), EstSource: "human", Status: "open",
				}
				st.Tasks = append(st.Tasks, t)
				applied = append(applied, "add:"+t.Title)
			case "cancel":
				matched := false
				for i := range st.Blocks {
					b := &st.Blocks[i]
					if matchPlannedBlock(b, op.BlockID, op.Match) {
						applied = append(applied, "cancel:"+s.cancelBlock(st, i).Title)
						matched = true
						break
					}
				}
				if !matched {
					itemErrors = append(itemErrors, fmt.Sprintf("cancel: no matching block (block_id=%q match=%q)", op.BlockID, op.Match))
				}
			case "move":
				matched := false
				for i := range st.Blocks {
					b := &st.Blocks[i]
					if matchPlannedBlock(b, op.BlockID, op.Match) {
						matched = true
						if op.Date != "" && op.Start != "" {
							dur := 45 * time.Minute
							if sT, e1 := time.ParseInLocation(localLayout, b.Start, s.loc); e1 == nil {
								if eT, e2 := time.ParseInLocation(localLayout, b.End, s.loc); e2 == nil && eT.After(sT) {
									dur = eT.Sub(sT)
								}
							}
							if ns, e1 := time.ParseInLocation(localLayout, op.Date+"T"+op.Start, s.loc); e1 == nil {
								ne := ns.Add(dur)
								if op.End != "" {
									if pe, e2 := time.ParseInLocation(localLayout, op.Date+"T"+op.End, s.loc); e2 == nil && pe.After(ns) {
										ne = pe
									}
								}
								candidate := *b
								candidate.Date, candidate.Start, candidate.End, candidate.Locked = op.Date, ns.Format(localLayout), ne.Format(localLayout), true
								if verr := ValidateBlock(st.Rules, st.Events, candidate, s.loc); verr != nil {
									itemErrors = append(itemErrors, fmt.Sprintf("move %q: %v", b.Title, verr))
								} else {
									b.Date, b.Start, b.End, b.Locked = candidate.Date, candidate.Start, candidate.End, candidate.Locked
									clearHiddenHoldsOver(st, b.Start, b.End, s.loc)
									applied = append(applied, "move:"+b.Title)
								}
							} else {
								itemErrors = append(itemErrors, fmt.Sprintf("move %q: invalid date/start/end (%q %q %q)", b.Title, op.Date, op.Start, op.End))
							}
						} else {
							itemErrors = append(itemErrors, fmt.Sprintf("move %q: date and start are required", b.Title))
						}
						break
					}
				}
				if !matched {
					itemErrors = append(itemErrors, fmt.Sprintf("move: no matching block (block_id=%q match=%q)", op.BlockID, op.Match))
				}
			case "swap":
				matched := false
				for i := range st.Blocks {
					b := &st.Blocks[i]
					if matchPlannedBlock(b, op.BlockID, op.Match) {
						if op.Title != "" {
							b.Title = op.Title
						}
						if op.Bucket != "" {
							b.Bucket = strings.ToUpper(op.Bucket)
						}
						b.Locked = true
						applied = append(applied, "swap:"+b.Title)
						matched = true
						break
					}
				}
				if !matched {
					itemErrors = append(itemErrors, fmt.Sprintf("swap: no matching block (block_id=%q match=%q)", op.BlockID, op.Match))
				}
			case "schedule_block":
				if op.Date == "" || op.Start == "" || op.End == "" || op.Title == "" {
					itemErrors = append(itemErrors, "schedule_block requires date, start, end, and title")
					continue
				}
				ns, e1 := time.ParseInLocation(localLayout, op.Date+"T"+op.Start, s.loc)
				ne, e2 := time.ParseInLocation(localLayout, op.Date+"T"+op.End, s.loc)
				if e1 != nil || e2 != nil || !ne.After(ns) {
					itemErrors = append(itemErrors, fmt.Sprintf("invalid schedule_block time range %s %s-%s", op.Date, op.Start, op.End))
					continue
				}
				locked := op.Locked == nil || *op.Locked
				b := Block{
					ID:     "blk-" + s.newID(),
					TaskID: op.TaskID,
					Bucket: strings.ToUpper(op.Bucket),
					Title:  op.Title,
					Date:   op.Date,
					Start:  ns.Format(localLayout),
					End:    ne.Format(localLayout),
					Status: "planned",
					Locked: locked,
				}
				if verr := ValidateBlock(st.Rules, st.Events, b, s.loc); verr != nil {
					itemErrors = append(itemErrors, fmt.Sprintf("schedule_block %q: %v", b.Title, verr))
					continue
				}
				st.Blocks = append(st.Blocks, b)
				clearHiddenHoldsOver(st, b.Start, b.End, s.loc)
				applied = append(applied, "schedule_block:"+b.Title)
			case "set_recurring":
				if err := applyRecurringRule(st, now, s.newID, op.Kind, op.Days, op.Start, op.End, op.Title); err != nil {
					itemErrors = append(itemErrors, fmt.Sprintf("set_recurring: %v", err))
					continue
				}
				applied = append(applied, "set_recurring:"+op.Kind)
			case "update_rules":
				did, err := applyRulesArgs(&st.Rules, rulesArgs{
					AfterSchoolMin: op.AfterSchoolMin,
					BreakMin:       op.BreakMin,
					BlockMin:       op.BlockMin,
					DinnerStart:    op.DinnerStart,
					DinnerMin:      op.DinnerMin,
					SleepCutoff:    op.SleepCutoff,
					SchoolStart:    op.SchoolStart,
					SchoolEnd:      op.SchoolEnd,
				})
				if err != nil {
					itemErrors = append(itemErrors, fmt.Sprintf("update_rules: %v", err))
					continue
				}
				if did {
					applied = append(applied, "update_rules")
				}
			default:
				itemErrors = append(itemErrors, fmt.Sprintf("unknown op %q", op.Op))
			}
		}
		if replan {
			ReplanServer(st, now, s.newID, s.loc)
		} else {
			st.Meta.NeedsReplan = true
		}
		snap = s.todaySnapshot(st, "")
		return nil
	})
	if err != nil {
		return nil, err
	}
	snap["applied"] = applied
	if len(itemErrors) > 0 {
		snap["errors"] = itemErrors
		if len(applied) == 0 {
			// Uniform policy: a batch where every action failed is an error,
			// so callers/tests see isError instead of a silent success snapshot.
			return snap, fmt.Errorf("%s", strings.Join(itemErrors, "; "))
		}
	}
	if len(warnings) > 0 {
		snap["warnings"] = warnings
	}
	snap["rules"] = st.Rules
	return snap, nil
}

func (s *Server) toolReplanNow(date string) (map[string]any, error) {
	now := s.now()
	var snap map[string]any
	_, _, err := s.store.Update(func(st *State) error {
		ReplanServer(st, now, s.newID, s.loc)
		snap = s.todaySnapshot(st, date)
		return nil
	})
	return snap, err
}

type triageOpp struct {
	ID     string  `json:"id"`
	Course string  `json:"course"`
	Title  string  `json:"title"`
	Kind   string  `json:"kind"`
	Points float64 `json:"points"`
	EstMin int     `json:"estimated_minutes"`
	ROIPts float64 `json:"points_per_min"`
	DueAt  string  `json:"due_at,omitempty"`
}

func triageOpportunities(st *State, maxItems int) []triageOpp {
	out := []triageOpp{}
	for _, t := range st.Tasks {
		if t.Status != "open" || t.DeletedAt > 0 {
			continue
		}
		pts := 10.0
		if t.Points != nil && *t.Points > 0 {
			pts = *t.Points
		}
		est := t.EstMinutes
		if t.HumanMinutes != nil {
			est = *t.HumanMinutes
		}
		if est < 5 {
			est = 30
		}
		low := strings.ToLower(t.Title)
		kind := ""
		if t.Source == "makeup" {
			kind = "zero_makeup"
		} else if strings.Contains(low, "extra credit") || strings.Contains(low, " ec") {
			kind = "extra_credit"
		} else if t.Points != nil && *t.Points >= 30 {
			kind = "high_points"
		}
		if kind != "" {
			out = append(out, triageOpp{ID: t.ID, Course: t.Course, Title: t.Title, Kind: kind, Points: pts, EstMin: est, ROIPts: round2(pts / float64(est)), DueAt: t.DueAt})
		}
	}
	sort.Slice(out, func(i, j int) bool { return out[i].ROIPts > out[j].ROIPts })
	if len(out) > maxItems {
		out = out[:maxItems]
	}
	return out
}

func (s *Server) toolTriageCanvas(autoSlot bool, maxItems int) (map[string]any, error) {
	if maxItems <= 0 {
		maxItems = 5
	}
	if !autoSlot {
		// Read-only path: plain Get, no version bump (daily briefing must not churn).
		_, st, err := s.store.Get()
		if err != nil {
			return nil, err
		}
		out := triageOpportunities(st, maxItems)
		snap := s.todaySnapshot(st, "")
		snap["opportunities"] = out
		return snap, nil
	}
	now := s.now()
	type opp struct {
		ID     string  `json:"id"`
		Course string  `json:"course"`
		Title  string  `json:"title"`
		Kind   string  `json:"kind"` // zero | makeup | extra_credit | high_points
		Points float64 `json:"points"`
		EstMin int     `json:"estimated_minutes"`
		ROIPts float64 `json:"points_per_min"`
		DueAt  string  `json:"due_at,omitempty"`
	}
	out := []opp{}
	var snap map[string]any
	_, _, err := s.store.Update(func(st *State) error {
		for _, t := range st.Tasks {
			if t.Status != "open" {
				continue
			}
			pts := 10.0
			if t.Points != nil && *t.Points > 0 {
				pts = *t.Points
			}
			est := t.EstMinutes
			if t.HumanMinutes != nil {
				est = *t.HumanMinutes
			}
			if est < 5 {
				est = 30
			}
			low := strings.ToLower(t.Title)
			kind := ""
			if t.Source == "makeup" {
				kind = "zero_makeup"
			} else if strings.Contains(low, "extra credit") || strings.Contains(low, " ec") {
				kind = "extra_credit"
			} else if t.Points != nil && *t.Points >= 30 {
				kind = "high_points"
			}
			if kind != "" {
				out = append(out, opp{
					ID: t.ID, Course: t.Course, Title: t.Title, Kind: kind,
					Points: pts, EstMin: est, ROIPts: round2(pts / float64(est)), DueAt: t.DueAt,
				})
			}
		}
		sort.Slice(out, func(i, j int) bool { return out[i].ROIPts > out[j].ROIPts })
		if len(out) > maxItems {
			out = out[:maxItems]
		}
		if autoSlot && len(out) > 0 {
			pre := now.Add(4 * time.Hour).Format(localLayout)
			for i := range st.Tasks {
				for _, o := range out {
					if st.Tasks[i].ID == o.ID && st.Tasks[i].PreclearBy == "" {
						st.Tasks[i].PreclearBy = pre
					}
				}
			}
			ReplanServer(st, now, s.newID, s.loc)
		}
		snap = s.todaySnapshot(st, "")
		return nil
	})
	if err != nil {
		return nil, err
	}
	snap["opportunities"] = out
	return snap, nil
}

func (s *Server) toolLogProblemSet(bucket, topic string, attempted, solved int, errType string, minutes float64) (map[string]any, error) {
	if attempted <= 0 || solved < 0 || solved > attempted {
		return nil, fmt.Errorf("attempted must be > 0 and 0 <= solved <= attempted")
	}
	now := s.now()
	acc := round2(float64(solved) / float64(attempted) * 100)
	var reviewTask *Task
	_, _, err := s.store.Update(func(st *State) error {
		bKey := strings.ToUpper(strings.TrimSpace(bucket))
		if bKey == "" || st.bucket(bKey) == nil {
			return fmt.Errorf("unknown bucket %q", bucket)
		}
		st.Problems = append(st.Problems, ProblemLog{
			ID: "prob-" + s.newID(), Bucket: bKey, Topic: topic, Attempted: attempted,
			Solved: solved, ErrorType: errType, At: now.Format(localLayout),
		})
		if len(st.Problems) > 200 {
			st.Problems = st.Problems[len(st.Problems)-200:]
		}
		if minutes > 0 {
			b := st.bucket(bKey)
			if b == nil {
				return fmt.Errorf("unknown bucket %q", bucket)
			}
			st.normalizeWeek(now)
			b.LoggedMinutes += minutes
		}
		if acc < 75 {
			t := Task{
				ID: "rev-" + s.newID(), Source: "mcp", Course: bKey,
				Title:    fmt.Sprintf("Review weak topic: %s (%d/%d, %s)", topic, solved, attempted, errType),
				Category: "quiz", TaskType: "Quiz", DueAt: now.AddDate(0, 0, 2).Format(dateLayout) + "T21:00",
				CognitiveLoad: 4, LLMMinutes: 30, EstMinutes: 30, Confidence: 0.9,
				Blocks: []int{30}, EstSource: "mcp", Status: "open", ReviewGap: 2,
			}
			st.Tasks = append(st.Tasks, t)
			reviewTask = &t
			ReplanServer(st, now, s.newID, s.loc)
		}
		return nil
	})
	if err != nil {
		return nil, err
	}
	return map[string]any{"accuracy_pct": acc, "review_scheduled": reviewTask}, nil
}

func (s *Server) toolGetNextProblems(bucket string) (map[string]any, error) {
	_, st, err := s.store.Get()
	if err != nil {
		return nil, err
	}
	type stat struct {
		Bucket    string  `json:"bucket"`
		Topic     string  `json:"topic"`
		Attempted int     `json:"attempted"`
		Solved    int     `json:"solved"`
		Accuracy  float64 `json:"accuracy_pct"`
	}
	agg := map[string]*stat{}
	for _, p := range st.Problems {
		if bucket != "" && !strings.EqualFold(p.Bucket, bucket) {
			continue
		}
		k := p.Bucket + "|" + strings.ToLower(p.Topic)
		cur := agg[k]
		if cur == nil {
			cur = &stat{Bucket: p.Bucket, Topic: p.Topic}
			agg[k] = cur
		}
		cur.Attempted += p.Attempted
		cur.Solved += p.Solved
	}
	list := make([]stat, 0, len(agg))
	for _, v := range agg {
		if v.Attempted > 0 {
			v.Accuracy = round2(float64(v.Solved) / float64(v.Attempted) * 100)
		}
		list = append(list, *v)
	}
	sort.Slice(list, func(i, j int) bool { return list[i].Accuracy < list[j].Accuracy })
	rec := "All logged topics are >=75% mastery; pick a timed mock set."
	if len(list) > 0 && list[0].Accuracy < 80 {
		rec = fmt.Sprintf("Focus next on %s: %s (currently %.0f%% accuracy)", list[0].Bucket, list[0].Topic, list[0].Accuracy)
	}
	return map[string]any{"topics": list, "recommendation": rec}, nil
}

func (s *Server) toolSwapBlockFocus(blockID, match, newTitle, bucket, taskID string) (map[string]any, error) {
	var swapped *Block
	var snap map[string]any
	_, _, err := s.store.Update(func(st *State) error {
		if bucket != "" && st.bucket(strings.ToUpper(bucket)) == nil {
			return fmt.Errorf("unknown bucket %q", bucket)
		}
		if taskID != "" && st.task(taskID) == nil {
			return fmt.Errorf("no task %s", taskID)
		}
		for i := range st.Blocks {
			b := &st.Blocks[i]
			if matchPlannedBlock(b, blockID, match) {
				b.Title = newTitle
				if bucket != "" {
					b.Bucket = strings.ToUpper(bucket)
				}
				if taskID != "" {
					b.TaskID = taskID
					b.Kind = "task"
				}
				b.Locked = true
				cp := *b
				swapped = &cp
				break
			}
		}
		if swapped == nil {
			return fmt.Errorf("matching planned block not found")
		}
		snap = s.todaySnapshot(st, swapped.Date)
		return nil
	})
	if err != nil {
		return nil, err
	}
	snap["block"] = swapped
	return snap, nil
}

func (s *Server) toolDailyBriefing(date string) (map[string]any, error) {
	now := s.now()
	ds := date
	if ds == "" {
		ds = now.Format(dateLayout)
	}
	_, st, err := s.store.Get()
	if err != nil {
		return nil, err
	}
	snap := s.todaySnapshot(st, ds)
	slots, err := s.toolFindFreeSlots(ds, 1, 15)
	if err != nil {
		return nil, err
	}
	triage, err := s.toolTriageCanvas(false, 5)
	if err != nil {
		return nil, err
	}
	probs, err := s.toolGetNextProblems("")
	if err != nil {
		return nil, err
	}
	unread := 0
	for _, it := range st.Inbox {
		if it.Status == "new" {
			unread++
		}
	}
	openCount := 0
	for _, t := range st.Tasks {
		if t.Status == "open" {
			openCount++
		}
	}
	gradesSummary := make([]map[string]any, 0, len(st.Grades))
	for _, g := range st.Grades {
		gradesSummary = append(gradesSummary, map[string]any{
			"course": g.Course, "score": g.Score, "grade": g.Grade,
		})
	}
	targetDay, _ := time.ParseInLocation(dateLayout, ds, s.loc)
	holiday := schoolHolidayName(targetDay)
	visibleEvents := []Event{}
	for _, ev := range st.Events {
		if !isHiddenHoldEvent(ev) && strings.HasPrefix(ev.Start, ds) {
			visibleEvents = append(visibleEvents, ev)
		}
	}
	sg := QueryStudyGraph(st, now, "", 280)
	return map[string]any{
		"date":                  ds,
		"events":                visibleEvents,
		"grade_focus":           courseGradeFocusMap(st, now),
		"holiday":               holiday,
		"school_day":            isSchoolDay(st.Rules, targetDay),
		"now":                   now.Format(localLayout),
		"today_blocks":          snap["today_blocks"],
		"free_slots":            slots["slots"],
		"timer":                 st.Timer,
		"buckets":               st.Buckets,
		"open_task_count":       openCount,
		"at_risk":               st.Meta.AtRisk,
		"grades":                gradesSummary,
		"flags":                 st.Flags,
		"top_opportunities":     triage["opportunities"],
		"weak_topics":           probs["topics"],
		"problem_next_step":     probs["recommendation"],
		"unread_inbox_count":    unread,
		"active_quiet_by_day":   st.Rules.QuietByDay,
		"quiet_weekday_windows": st.Rules.QuietWeekday,
		"quiet_weekend_windows": st.Rules.QuietWeekend,
		"browser_focus":         ComputeBrowserInsights(st.BrowserUsage, now),
		"class_context_lines":   knowledgeSummaryLines(st, sanitizeCourseContexts(st.CourseContexts), now),
		"recent_class_notes":    recentClassNotes(st, 3),
		"study_graph": map[string]any{
			"stats":         sg.Stats,
			"summary_lines": sg.SummaryLines,
			"top_bridges":   sg.TopBridges,
		},
	}, nil
}

func recentClassNotes(st *State, limit int) []ClassNoteRecord {
	out := []ClassNoteRecord{}
	for i := len(st.ClassNotes) - 1; i >= 0 && len(out) < limit; i-- {
		out = append(out, st.ClassNotes[i])
	}
	return out
}

func (s *Server) toolPlanningContext(date string, days int) (map[string]any, error) {
	now := s.now()
	ds := date
	if ds == "" {
		ds = now.Format(dateLayout)
	}
	if _, err := time.ParseInLocation(dateLayout, ds, s.loc); err != nil {
		return nil, fmt.Errorf("date must be YYYY-MM-DD")
	}
	if days <= 0 {
		days = 7
	}
	if days > 14 {
		days = 14
	}
	week, err := s.toolWeekOverview(ds, days)
	if err != nil {
		return nil, err
	}
	mom, err := s.toolMomentumAndSessions(0)
	if err != nil {
		return nil, err
	}
	delete(mom, "sessions")
	slotDays := days
	if slotDays > 3 {
		slotDays = 3
	}
	slots, err := s.toolFindFreeSlots(ds, slotDays, 15)
	if err != nil {
		return nil, err
	}
	_, st, err := s.store.Get()
	if err != nil {
		return nil, err
	}
	focus := courseGradeFocusMap(st, now)
	openTasks := []map[string]any{}
	for _, t := range st.Tasks {
		if t.Status != "open" {
			continue
		}
		score := taskPriorityScore(t, st, focus, now, s.loc)
		openTasks = append(openTasks, map[string]any{
			"id":                t.ID,
			"course":            t.Course,
			"title":             t.Title,
			"due_at":            t.DueAt,
			"est_minutes":       t.EstMinutes,
			"cognitive_load":    t.CognitiveLoad,
			"category":          t.Category,
			"work_mode":         t.WorkMode,
			"priority":          t.Priority,
			"preclear_by":       t.PreclearBy,
			"remaining_minutes": taskRemainingMin(t),
			"priority_score":    score,
			"first_step":        t.FirstStep,
		})
	}
	sort.SliceStable(openTasks, func(i, j int) bool {
		return openTasks[i]["priority_score"].(float64) > openTasks[j]["priority_score"].(float64)
	})
	// "Tomorrow" is relative to the requested date ds, not always now+1.
	baseDay, _ := time.ParseInLocation(dateLayout, ds, s.loc)
	tomorrow := baseDay.AddDate(0, 0, 1)
	tomorrowDate := tomorrow.Format(dateLayout)
	tomorrowBlocks := []Block{}
	for _, b := range st.Blocks {
		if b.Date == tomorrowDate {
			tomorrowBlocks = append(tomorrowBlocks, b)
		}
	}
	tomorrowEvents := []Event{}
	for _, ev := range st.Events {
		if !isHiddenHoldEvent(ev) && strings.HasPrefix(ev.Start, tomorrowDate) {
			tomorrowEvents = append(tomorrowEvents, ev)
		}
	}
	tomorrowPlan := map[string]any{
		"date": tomorrowDate, "blocks": tomorrowBlocks, "events": tomorrowEvents,
	}
	gradesSummary := make([]map[string]any, 0, len(st.Grades))
	for _, g := range st.Grades {
		gradesSummary = append(gradesSummary, map[string]any{
			"course": g.Course, "score": g.Score, "grade": g.Grade,
		})
	}
	targetDay, _ := time.ParseInLocation(dateLayout, ds, s.loc)
	recent := []map[string]any{}
	for i := len(st.Worksheets) - 1; i >= 0 && len(recent) < 10; i-- {
		w := st.Worksheets[i]
		m := worksheetToMap(&w)
		delete(m, "content")
		delete(m, "problems")
		recent = append(recent, m)
	}
	sg := QueryStudyGraph(st, now, "", 280)
	return map[string]any{
		"date":                 ds,
		"now":                  now.Format(localLayout),
		"school_day":           isSchoolDay(st.Rules, targetDay),
		"holiday":              schoolHolidayName(targetDay),
		"rules":                st.Rules,
		"momentum":             mom,
		"buckets":              st.Buckets,
		"grades":               gradesSummary,
		"goals":                st.Goals,     // the student's long-range goals and preferences
		"decisions":            st.Decisions, // lasting decisions from chat/AI
		"ai_notes":             st.AINotes,   // what the coach learned: profile facts, lessons from corrections, the student's slang
		"ai_memory":            st.AIMemory,  // persistent agentic chat memory
		"flags":                st.Flags,
		"at_risk":              st.Meta.AtRisk,
		"open_tasks":           openTasks,
		"grade_focus":          focus,
		"tomorrow_plan":        tomorrowPlan,
		"week":                 week,
		"multi_day_free_slots": slots["slots"],
		"worksheets_count":     len(st.Worksheets),
		"drive_folders":        st.DriveFolders,
		"recent_worksheets":    recent,
		"class_context_lines":  knowledgeSummaryLines(st, sanitizeCourseContexts(st.CourseContexts), now),
		"recent_class_notes":   recentClassNotes(st, 5),
		"browser_focus":        ComputeBrowserInsights(st.BrowserUsage, now),
		"study_graph": map[string]any{
			"stats":         sg.Stats,
			"summary_lines": sg.SummaryLines,
			"top_bridges":   sg.TopBridges,
		},
	}, nil
}

func (s *Server) toolFindFreeSlots(date string, days, minMinutes int) (map[string]any, error) {
	now := s.now()
	startDay := now
	if date != "" {
		if d, err := time.ParseInLocation(dateLayout, date, s.loc); err == nil {
			startDay = d
		}
	}
	if days <= 0 {
		days = 3
	}
	if days > 7 {
		days = 7
	}
	if minMinutes <= 0 {
		minMinutes = 20
	}
	_, st, err := s.store.Get()
	if err != nil {
		return nil, err
	}
	type slot struct {
		Date    string `json:"date"`
		Weekday string `json:"weekday"`
		Start   string `json:"start"`
		End     string `json:"end"`
		Minutes int    `json:"minutes"`
		Quiet   bool   `json:"quiet"`
	}
	out := []slot{}
	for d := 0; d < days; d++ {
		day := startDay.AddDate(0, 0, d)
		gaps := FreeGaps(st.Rules, day, st.Events, st.Blocks, now)
		for _, g := range gaps {
			mins := int(g.e.Sub(g.s).Minutes())
			if mins < minMinutes {
				continue
			}
			out = append(out, slot{
				Date:    day.Format(dateLayout),
				Weekday: day.Weekday().String()[:3],
				Start:   g.s.Format("15:04"),
				End:     g.e.Format("15:04"),
				Minutes: mins,
				Quiet:   isQuietAt(st.Rules, g.s),
			})
		}
	}
	return map[string]any{"slots": out, "min_minutes": minMinutes, "days": days}, nil
}

func isQuietAt(r Rules, t time.Time) bool {
	wd := int(t.Weekday())
	if wd == 0 {
		wd = 7
	}
	// Presence check (like schedQuietAt): a present-but-empty per-day list
	// means NO quiet windows that day, not the weekday/weekend fallback.
	wins, present := r.QuietByDay[fmt.Sprintf("%d", wd)]
	if !present {
		if isSchoolDay(r, t) {
			wins = r.QuietWeekday
		} else {
			wins = r.QuietWeekend
		}
	}
	cur := t.Hour()*60 + t.Minute()
	for _, w := range wins {
		parts := strings.SplitN(w, "-", 2)
		if len(parts) != 2 {
			continue
		}
		if cur >= hm(parts[0]) && cur < hm(parts[1]) {
			return true
		}
	}
	return false
}

func (s *Server) toolRescheduleMissed(date string) (map[string]any, error) {
	now := s.now()
	ds := date
	if ds == "" {
		ds = now.Format(dateLayout)
	}
	cleared := []string{}
	var snap map[string]any
	_, _, err := s.store.Update(func(st *State) error {
		kept := make([]Block, 0, len(st.Blocks))
		for _, b := range st.Blocks {
			if b.Date == ds && b.Status == "planned" && !b.Locked {
				if eT, eErr := time.ParseInLocation(localLayout, b.End, s.loc); eErr == nil && !eT.After(now) {
					cleared = append(cleared, b.Title)
					continue
				}
			}
			kept = append(kept, b)
		}
		st.Blocks = kept
		ReplanServer(st, now, s.newID, s.loc)
		snap = s.todaySnapshot(st, ds)
		return nil
	})
	if err != nil {
		return nil, err
	}
	snap["cleared_missed"] = cleared
	return snap, nil
}

func (s *Server) toolSearchTasks(query, course, status string, dueWithinDays int) (map[string]any, error) {
	_, st, err := s.store.Get()
	if err != nil {
		return nil, err
	}
	status = strings.ToLower(strings.TrimSpace(status))
	if status == "" {
		status = "open"
	}
	if status != "open" && status != "done" && status != "all" && status != "dismissed" {
		return nil, fmt.Errorf("status must be open, done, all, or dismissed")
	}
	q := strings.ToLower(strings.TrimSpace(query))
	cFilter := strings.ToLower(strings.TrimSpace(course))
	now := s.now()
	var cutoff time.Time
	var lowerBound time.Time
	if dueWithinDays > 0 {
		cutoff = now.AddDate(0, 0, dueWithinDays)
		// "due within N days" means upcoming, not overdue: exclude tasks already due.
		lowerBound = time.Date(now.Year(), now.Month(), now.Day(), 0, 0, 0, 0, now.Location())
	}
	matches := []Task{}
	for _, t := range st.Tasks {
		if status != "all" && t.Status != status {
			continue
		}
		if cFilter != "" && !strings.Contains(strings.ToLower(t.Course), cFilter) {
			continue
		}
		if q != "" && !strings.Contains(strings.ToLower(t.Title+" "+t.Description+" "+t.Course), q) {
			continue
		}
		if dueWithinDays > 0 {
			if t.DueAt == "" {
				continue
			}
			dt, err := parseLocal(t.DueAt, s.loc)
			if err != nil || dt.After(cutoff) || dt.Before(lowerBound) {
				continue
			}
		}
		matches = append(matches, t)
	}
	return map[string]any{"count": len(matches), "tasks": matches}, nil
}

func (s *Server) toolDeleteTaskOrEvent(taskID, eventID string, replan bool) (map[string]any, error) {
	if taskID == "" && eventID == "" {
		return nil, fmt.Errorf("task_id or event_id is required")
	}
	now := s.now()
	removed := []string{}
	var snap map[string]any
	_, _, err := s.store.Update(func(st *State) error {
		if taskID != "" {
			nextTasks := make([]Task, 0, len(st.Tasks))
			for _, t := range st.Tasks {
				if t.ID == taskID {
					removed = append(removed, "task:"+t.Title)
					if t.Source == "canvas" { // a removed row would come back on the next Canvas sync
						t.Status = "dismissed"
						nextTasks = append(nextTasks, t)
					}
					continue
				}
				nextTasks = append(nextTasks, t)
			}
			st.Tasks = nextTasks
			s.freeTaskBlocks(st, taskID, now, false)
		}
		if eventID != "" {
			nextEvents := make([]Event, 0, len(st.Events))
			for _, e := range st.Events {
				if e.ID == eventID {
					removed = append(removed, "event:"+e.Title)
					continue
				}
				nextEvents = append(nextEvents, e)
			}
			st.Events = nextEvents
		}
		if len(removed) == 0 {
			return fmt.Errorf("matching task_id or event_id not found")
		}
		if replan {
			ReplanServer(st, now, s.newID, s.loc)
		} else {
			st.Meta.NeedsReplan = true
		}
		snap = s.todaySnapshot(st, "")
		return nil
	})
	if err != nil {
		return nil, err
	}
	snap["removed"] = removed
	return snap, nil
}

func (s *Server) toolGetAssignmentDetails(taskID, match string) (map[string]any, error) {
	if taskID == "" && match == "" {
		return nil, fmt.Errorf("task_id or match is required")
	}
	_, st, err := s.store.Get()
	if err != nil {
		return nil, err
	}
	q := strings.ToLower(strings.TrimSpace(match))
	found := []map[string]any{}
	for _, t := range st.Tasks {
		if (taskID != "" && t.ID == taskID) || (q != "" && strings.Contains(strings.ToLower(t.Title+" "+t.Course+" "+t.Description), q)) {
			cmts := t.Comments
			if cmts == nil {
				cmts = []string{}
			}
			found = append(found, map[string]any{
				"id":                t.ID,
				"course":            t.Course,
				"title":             t.Title,
				"status":            t.Status,
				"due_at":            t.DueAt,
				"points":            t.Points,
				"estimated_minutes": t.EstMinutes,
				"human_minutes":     t.HumanMinutes,
				"est_why":           t.EstWhy,
				"directions":        t.Description,
				"comments":          cmts,
			})
		}
	}
	return map[string]any{"count": len(found), "assignments": found}, nil
}

// recordRecurring keeps a weekly routine change as a lasting decision (one per kind and set of days).
// Days are 1-7 for Monday-Sunday (0 is also Sunday), as applyRecurringRule reads them.
func recordRecurring(st *State, now time.Time, kind string, days []int, start, end, title string) {
	names := []string{"Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"}
	ds, keys := make([]string, 0, len(days)), make([]string, 0, len(days))
	for _, d := range days {
		if d >= 0 && d <= 7 {
			ds = append(ds, names[d])
			keys = append(keys, strconv.Itoa(d))
		}
	}
	what := map[string]string{"quiet_home_alone": "quiet time at home", "family_dinner": "family dinner", "rest_days": "rest days"}[kind]
	if t := strings.TrimSpace(title); t != "" {
		what = t
	} else if what == "" {
		what = kind
	}
	did := "Weekly routine: " + what
	if len(ds) > 0 {
		did += " on " + strings.Join(ds, ", ")
	}
	if start != "" && end != "" {
		did += fmt.Sprintf(" %s-%s", start, end)
	} else if start != "" {
		did += " at " + start
	}
	st.recordDecision("set_recurring:"+kind+":"+strings.Join(keys, ","), did, mcpSaid, now.Format("2006-01-02"))
}

// upsertHabit adds or changes the routine whose whole title matches (case-insensitive), or removes it.
// It returns what changed in a few words.
func upsertHabit(st *State, newID func() string, title string, minutes int, days []int, bucket, start string, remove bool) (string, error) {
	title = strings.TrimSpace(title)
	if title == "" {
		return "", fmt.Errorf("title required")
	}
	idx := slices.IndexFunc(st.Rules.Habits, func(h Habit) bool { return strings.EqualFold(h.Title, title) })
	if remove {
		if idx < 0 {
			// part of a title is enough to remove a routine only when it names exactly one
			for i, h := range st.Rules.Habits {
				if !strings.Contains(strings.ToLower(h.Title), strings.ToLower(title)) {
					continue
				}
				if idx >= 0 {
					return "", fmt.Errorf("%q matches more than one routine; use the full title", title)
				}
				idx = i
			}
		}
		if idx < 0 {
			return "", fmt.Errorf("no routine called %q", title)
		}
		id := st.Rules.Habits[idx].ID
		title = st.Rules.Habits[idx].Title
		st.Rules.Habits = append(st.Rules.Habits[:idx], st.Rules.Habits[idx+1:]...)
		kept := st.Blocks[:0]
		for _, b := range st.Blocks {
			if b.Habit == id && b.Status == "planned" {
				continue
			}
			kept = append(kept, b)
		}
		st.Blocks = kept
		return "Stopped " + title, nil
	}
	if minutes < 5 || minutes > 120 {
		return "", fmt.Errorf("minutes must be 5-120")
	}
	ds := []int{}
	for _, d := range days {
		if d == 0 {
			d = 7
		}
		if d >= 1 && d <= 7 && !slices.Contains(ds, d) {
			ds = append(ds, d)
		}
	}
	slices.Sort(ds)
	start = strings.TrimSpace(start)
	if start != "" {
		t, err := time.Parse("15:04", start)
		if err != nil {
			return "", fmt.Errorf("start must be HH:MM (24h)")
		}
		start = t.Format("15:04") // "9:05" -> "09:05", the only form the planners read
	}
	h := Habit{Title: title, Minutes: minutes, Days: ds, Bucket: strings.ToUpper(strings.TrimSpace(bucket)), Start: start}
	if idx >= 0 {
		h.ID = st.Rules.Habits[idx].ID
		st.Rules.Habits[idx] = h
		// the old length or days no longer apply to planned blocks
		kept := st.Blocks[:0]
		for _, b := range st.Blocks {
			if b.Habit == h.ID && b.Status == "planned" {
				continue
			}
			kept = append(kept, b)
		}
		st.Blocks = kept
	} else {
		h.ID = "habit-" + newID()
		st.Rules.Habits = append(st.Rules.Habits, h)
	}
	when := "every day"
	if len(ds) > 0 {
		names := []string{"", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"}
		parts := make([]string, len(ds))
		for i, d := range ds {
			parts[i] = names[d]
		}
		when = strings.Join(parts, ", ")
	}
	return fmt.Sprintf("%s: %d min %s", title, minutes, when), nil
}

func (s *Server) toolSetHabit(title string, minutes int, days []int, bucket, start string, remove bool) (map[string]any, error) {
	now := s.now()
	var snap map[string]any
	_, st, err := s.store.Update(func(st *State) error {
		did, err := upsertHabit(st, s.newID, title, minutes, days, bucket, start, remove)
		if err != nil {
			return err
		}
		st.recordDecision("set_daily_habit:"+strings.ToLower(strings.TrimSpace(title)), "Routine: "+did, mcpSaid, now.In(s.loc).Format("2006-01-02"))
		ReplanServer(st, now, s.newID, s.loc)
		snap = s.todaySnapshot(st, "")
		snap["changed"] = did
		return nil
	})
	if err != nil {
		return nil, err
	}
	snap["habits"] = st.Rules.Habits
	return snap, nil
}
