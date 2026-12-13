package main

import (
	"bytes"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"
)

func TestThinkAcademyHomeworkSpacing(t *testing.T) {
	loc := la
	now := time.Date(2026, 12, 6, 13, 0, 0, 0, loc) // Sunday Dec 6
	st := DefaultState()
	st.Tasks = []Task{
		{
			ID:            "ta-hw",
			Course:        "Think Academy",
			Title:         "Think Academy AIME Homework",
			Category:      "homework",
			TaskType:      "HW",
			DueAt:         "2026-12-09T18:30",
			CognitiveLoad: 5,
			EstMinutes:    90,
			Status:        "open",
		},
	}
	st.Events = []Event{
		// Wednesday drive + Think Academy class + drive back blackout
		{ID: "drv1", Title: "Drive to Think Academy", Kind: "blackout", Start: "2026-12-09T16:00", End: "2026-12-09T16:30"},
		{ID: "cls", Title: "Think Academy Class", Kind: "blackout", Start: "2026-12-09T16:30", End: "2026-12-09T18:30"},
		{ID: "drv2", Title: "Drive home", Kind: "blackout", Start: "2026-12-09T18:30", End: "2026-12-09T19:00"},
	}
	for i := range st.Buckets {
		st.Buckets[i].TargetHours = 0
	}

	n := 0
	id := func() string { n++; return fmt.Sprintf("b%d", n) }
	ReplanServer(st, now, id, loc)

	var taBlocks []Block
	for _, b := range st.Blocks {
		if b.TaskID == "ta-hw" {
			taBlocks = append(taBlocks, b)
		}
	}
	if len(taBlocks) != 2 {
		t.Fatalf("expected 2 Think Academy sittings, got %d: %+v", len(taBlocks), taBlocks)
	}
	if taBlocks[0].Date != "2026-12-06" || taBlocks[1].Date != "2026-12-08" {
		t.Fatalf("expected Sun 2026-12-06 and Tue 2026-12-08 (>=2 days apart), got %s and %s", taBlocks[0].Date, taBlocks[1].Date)
	}
	if minutesOf(taBlocks[0], loc)+minutesOf(taBlocks[1], loc) != 90 {
		t.Fatalf("expected total 90m across sittings, got %d + %d", minutesOf(taBlocks[0], loc), minutesOf(taBlocks[1], loc))
	}
	for _, b := range taBlocks {
		if b.Date == "2026-12-09" {
			t.Fatalf("must not schedule inside Wed Think Academy + drive blackout: %+v", b)
		}
	}

	// Fallback to distinct day (minGapDays = 1) when < 2 days remain before deadline.
	st2 := DefaultState()
	st2.Tasks = []Task{
		{
			ID:            "ta-hw-tight",
			Course:        "Think Academy",
			Title:         "AIME Problem Set",
			Category:      "homework",
			TaskType:      "HW",
			DueAt:         "2026-12-09T16:30",
			CognitiveLoad: 5,
			EstMinutes:    90,
			Status:        "open",
		},
	}
	st2.Events = []Event{
		{ID: "cls", Title: "Think Academy Class", Kind: "blackout", Start: "2026-12-09T15:30", End: "2026-12-09T19:00"},
	}
	for i := range st2.Buckets {
		st2.Buckets[i].TargetHours = 0
	}
	mon := time.Date(2026, 12, 7, 15, 30, 0, 0, loc) // Monday Dec 7; Wed blacked out before due
	n = 0
	ReplanServer(st2, mon, id, loc)
	taBlocks = nil
	for _, b := range st2.Blocks {
		if b.TaskID == "ta-hw-tight" {
			taBlocks = append(taBlocks, b)
		}
	}
	if len(taBlocks) != 2 || taBlocks[0].Date != "2026-12-07" || taBlocks[1].Date != "2026-12-08" {
		t.Fatalf("expected fallback to Mon 2026-12-07 and Tue 2026-12-08, got %+v", taBlocks)
	}
}

func TestAIMEBucketSpacingAndTier1Deduction(t *testing.T) {
	loc := la
	now := time.Date(2026, 12, 6, 10, 0, 0, 0, loc) // Sunday Dec 6
	st := DefaultState()
	st.Tasks = []Task{
		{
			ID:            "ta-hw",
			Course:        "Think Academy",
			Title:         "AIME Homework #5",
			Category:      "homework",
			TaskType:      "HW",
			DueAt:         "2026-12-09T20:00",
			CognitiveLoad: 5,
			EstMinutes:    90,
			Status:        "open",
		},
	}
	for i := range st.Buckets {
		if st.Buckets[i].Key == "AIME" {
			st.Buckets[i].TargetHours = 3 // 180m weekly total: 90m Tier 1 + 90m Tier 2 (2 x 45m)
		} else {
			st.Buckets[i].TargetHours = 0
		}
	}

	n := 0
	id := func() string { n++; return fmt.Sprintf("b%d", n) }
	ReplanServer(st, now, id, loc)

	var aimeDays []string
	var hwDays []string
	var bucketCount int
	for _, b := range st.Blocks {
		if b.TaskID == "ta-hw" {
			hwDays = append(hwDays, b.Date)
			aimeDays = append(aimeDays, b.Date)
		} else if b.Bucket == "AIME" {
			bucketCount++
			aimeDays = append(aimeDays, b.Date)
		}
	}
	if len(hwDays) != 2 {
		t.Fatalf("expected 2 homework sittings, got %v", hwDays)
	}
	// Audit round-2 (ISO-week bucket locks): the 7-day horizon from Sun Dec 6
	// spans ISO W49 (Dec 6 only) and W50 (Dec 7-12). Each week gets its own
	// 180m target minus that week's Tier-1 AIME minutes, so bucket blocks may
	// appear in both weeks — the old expectation (exactly 2 total) encoded the
	// pre-fix behaviour where next-week locks subtracted from this week and
	// next week was never planned. Assert per-week instead.
	bucketByWeek := map[string]int{}
	for _, b := range st.Blocks {
		if b.TaskID == "" && b.Bucket == "AIME" {
			d, _ := time.ParseInLocation(dateLayout, b.Date, loc)
			bucketByWeek[isoWeek(d)]++
		}
	}
	if bucketByWeek[isoWeek(now)] != 0 && bucketByWeek[isoWeek(now)] > 2 {
		t.Fatalf("current-week AIME bucket blocks = %d, want <=2 (%+v)", bucketByWeek[isoWeek(now)], st.Blocks)
	}
	if bucketCount < 2 {
		t.Fatalf("expected at least the current week's 2 AIME bucket blocks (180m - 90m Tier 1 = 90m), got %d (%+v)", bucketCount, st.Blocks)
	}

	seen := map[string]bool{}
	for _, ds := range aimeDays {
		if seen[ds] {
			t.Fatalf("duplicate AIME/Think Academy day %s in %v", ds, aimeDays)
		}
		seen[ds] = true
	}
	// Tier-1 Think Academy homework sittings keep the >=2-day spacing rule
	// (aimeGapOk gap=2, with gap=1 only as a last resort). Tier-2 bucket
	// blocks use the same preference ladder as TS (gap2 -> gap1 fallback),
	// so a bucket block may sit 1 day from a homework sitting when the week
	// is nearly full — assert spacing on the homework sittings themselves.
	for i := 1; i < len(hwDays); i++ {
		d0, _ := time.Parse(dateLayout, hwDays[i-1])
		d1, _ := time.Parse(dateLayout, hwDays[i])
		if int(d1.Sub(d0)/(24*time.Hour)) < 2 {
			t.Fatalf("expected >= 2 days between Think Academy homework sittings, got %s -> %s (all: %v)", hwDays[i-1], hwDays[i], hwDays)
		}
	}
}

func TestControlStudyTimerSubtimersLifecycle(t *testing.T) {
	s, clock, _ := newTestServer(t, Config{})
	startAt := clock.Now().Format(time.RFC3339)
	_, _, err := s.store.Update(func(st *State) error {
		st.Timer = Timer{
			State:            "running",
			Bucket:           "AIME",
			PlannedMin:       45,
			StartedAt:        startAt,
			ElapsedSec:       120,
			ActiveSubtimerID: "p1",
			Subtimers: []Subtimer{
				{ID: "p1", Label: "Problem 1", State: "running", ElapsedSec: 30, StartedAt: startAt, Status: "open"},
				{ID: "p2", Label: "Problem 2", State: "paused", ElapsedSec: 45, Status: "solved"},
			},
		}
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}

	// Extension status includes Subtimers, ActiveSubtimerID, and active_subtimer label.
	req := httptest.NewRequest(http.MethodGet, "/api/extension/status", nil)
	rec := httptest.NewRecorder()
	s.Routes().ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("extension status code %d: %s", rec.Code, rec.Body.String())
	}
	var extResp map[string]any
	if err := json.Unmarshal(rec.Body.Bytes(), &extResp); err != nil {
		t.Fatal(err)
	}
	if extResp["active_subtimer"] != "Problem 1" {
		t.Fatalf("expected active_subtimer=Problem 1, got %v", extResp["active_subtimer"])
	}
	timerObj := extResp["timer"].(map[string]any)
	if timerObj["active_subtimer_id"] != "p1" {
		t.Fatalf("expected timer.active_subtimer_id=p1, got %v", timerObj["active_subtimer_id"])
	}
	if subs, ok := timerObj["subtimers"].([]any); !ok || len(subs) != 2 {
		t.Fatalf("expected 2 subtimers in extension status, got %v", timerObj["subtimers"])
	}

	// Status reports subtimers.
	statusOut, err := s.toolTimer(timerArgs{Action: "status"})
	if err != nil {
		t.Fatal(err)
	}
	if subs, ok := statusOut["subtimers"].([]Subtimer); !ok || len(subs) != 2 {
		t.Fatalf("status subtimers = %+v", statusOut["subtimers"])
	}

	// Advance 90s and pause: freezes running subtimer p1 to elapsed=120s, state=paused.
	clock.Add(90 * time.Second)
	pauseOut, err := s.toolTimer(timerArgs{Action: "pause"})
	if err != nil {
		t.Fatal(err)
	}
	pTimer := pauseOut["timer"].(Timer)
	if pTimer.State != "paused" || len(pTimer.Subtimers) != 2 {
		t.Fatalf("unexpected paused timer: %+v", pTimer)
	}
	if pTimer.Subtimers[0].State != "paused" || pTimer.Subtimers[0].StartedAt != "" || pTimer.Subtimers[0].ElapsedSec != 120 {
		t.Fatalf("expected p1 frozen at 120s paused, got %+v", pTimer.Subtimers[0])
	}

	// Advance 30s while paused, then resume: resumes active subtimer p1 cleanly.
	clock.Add(30 * time.Second)
	resumeOut, err := s.toolTimer(timerArgs{Action: "resume"})
	if err != nil {
		t.Fatal(err)
	}
	rTimer := resumeOut["timer"].(Timer)
	if rTimer.State != "running" || rTimer.Subtimers[0].State != "running" || rTimer.Subtimers[0].StartedAt == "" {
		t.Fatalf("expected p1 resumed, got %+v", rTimer.Subtimers[0])
	}
	if rTimer.Subtimers[1].State != "paused" || rTimer.Subtimers[1].ElapsedSec != 45 {
		t.Fatalf("expected p2 untouched, got %+v", rTimer.Subtimers[1])
	}

	// Advance 60s and complete: freezes p1 at 180s and saves Subtimers onto Session.
	clock.Add(60 * time.Second)
	compOut, err := s.toolTimer(timerArgs{Action: "complete", Finished: true})
	if err != nil {
		t.Fatal(err)
	}
	if subs, ok := compOut["subtimers"].([]Subtimer); !ok || len(subs) != 2 {
		t.Fatalf("complete subtimers = %+v", compOut["subtimers"])
	}
	_, st, err := s.store.Get()
	if err != nil {
		t.Fatal(err)
	}
	if len(st.Sessions) != 1 {
		t.Fatalf("expected 1 saved session, got %d", len(st.Sessions))
	}
	sess := st.Sessions[0]
	if len(sess.Subtimers) != 2 {
		t.Fatalf("expected 2 subtimers on saved Session, got %+v", sess.Subtimers)
	}
	if sess.Subtimers[0].State != "paused" || sess.Subtimers[0].StartedAt != "" || sess.Subtimers[0].ElapsedSec != 180 {
		t.Fatalf("expected frozen p1 (180s) on Session, got %+v", sess.Subtimers[0])
	}
	if st.Timer.State != "idle" || len(st.Timer.Subtimers) != 0 || st.Timer.ActiveSubtimerID != "" {
		t.Fatalf("expected timer reset to idle, got %+v", st.Timer)
	}
}

func TestPostSyncPreservesServerBrowserUsage(t *testing.T) {
	s, clock, _ := newTestServer(t, Config{})
	today := clock.Now().Format(dateLayout)
	yesterday := clock.Now().AddDate(0, 0, -1).Format(dateLayout)

	_, _, err := s.store.Update(func(st *State) error {
		st.BrowserUsage = &BrowserUsage{
			Config: BrowserFocusConfig{
				Mode:          "strict_study",
				Blocklist:     []string{"youtube.com"},
				Allowlist:     []string{"artofproblemsolving.com"},
				BlockYTShorts: true,
				UpdatedAt:     "2026-11-19T15:00:00Z",
			},
			Days: map[string]BrowserUsageDay{
				yesterday: {
					Date:     yesterday,
					ByDomain: map[string]DomainUsageStat{"artofproblemsolving.com": {Category: "study", Seconds: 900, Visits: 2}},
				},
				today: {
					Date:            today,
					ByDomain:        map[string]DomainUsageStat{"youtube.com": {Category: "distraction", Seconds: 300, Blocked: 3}},
					BlockedAttempts: 3,
				},
			},
		}
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}

	h := s.Routes()

	// 1. Stale version still returns 409 conflict identically.
	v, st, _ := s.store.Get()
	stNoUsage := *st
	stNoUsage.BrowserUsage = nil
	recConflict := httptest.NewRecorder()
	h.ServeHTTP(recConflict, httptest.NewRequest(http.MethodPost, "/api/sync",
		bytes.NewReader(mustJSON(t, map[string]any{"base_version": v - 1, "state": stNoUsage}))))
	if recConflict.Code != http.StatusConflict {
		t.Fatalf("expected 409 on stale base_version, got %d: %s", recConflict.Code, recConflict.Body.String())
	}

	// 2. Post with matching base_version but BrowserUsage == nil preserves server BrowserUsage.
	recOK1 := httptest.NewRecorder()
	h.ServeHTTP(recOK1, httptest.NewRequest(http.MethodPost, "/api/sync",
		bytes.NewReader(mustJSON(t, map[string]any{"base_version": v, "state": stNoUsage}))))
	if recOK1.Code != http.StatusOK {
		t.Fatalf("postSync failed: %d %s", recOK1.Code, recOK1.Body.String())
	}
	v2, after1, _ := s.store.Get()
	if after1.BrowserUsage == nil || after1.BrowserUsage.Config.Mode != "strict_study" ||
		after1.BrowserUsage.Days[today].BlockedAttempts != 3 ||
		after1.BrowserUsage.Days[yesterday].ByDomain["artofproblemsolving.com"].Seconds != 900 {
		t.Fatalf("expected server BrowserUsage preserved when incoming is nil, got %+v", after1.BrowserUsage)
	}

	// 3. Post with older Config.UpdatedAt and fewer/older days preserves server BrowserUsage.
	stStaleUsage := *after1
	stStaleUsage.BrowserUsage = &BrowserUsage{
		Config: BrowserFocusConfig{
			Mode:      "off",
			UpdatedAt: "2026-11-18T10:00:00Z",
		},
		Days: map[string]BrowserUsageDay{
			yesterday: {
				Date:     yesterday,
				ByDomain: map[string]DomainUsageStat{"artofproblemsolving.com": {Category: "study", Seconds: 100}},
			},
		},
	}
	recOK2 := httptest.NewRecorder()
	h.ServeHTTP(recOK2, httptest.NewRequest(http.MethodPost, "/api/sync",
		bytes.NewReader(mustJSON(t, map[string]any{"base_version": v2, "state": stStaleUsage}))))
	if recOK2.Code != http.StatusOK {
		t.Fatalf("postSync failed: %d %s", recOK2.Code, recOK2.Body.String())
	}
	_, after2, _ := s.store.Get()
	if after2.BrowserUsage.Config.Mode != "strict_study" ||
		after2.BrowserUsage.Days[today].BlockedAttempts != 3 ||
		after2.BrowserUsage.Days[yesterday].ByDomain["artofproblemsolving.com"].Seconds != 900 {
		t.Fatalf("expected server BrowserUsage preserved over stale payload, got %+v", after2.BrowserUsage)
	}
}
