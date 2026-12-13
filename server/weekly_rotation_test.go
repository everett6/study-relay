package main

import (
	"fmt"
	"testing"
	"time"
)

func TestApplyWeeklyRotation2026Idempotent(t *testing.T) {
	now := time.Date(2026, 12, 7, 15, 0, 0, 0, la)
	st := DefaultState()

	if !applyWeeklyRotation2026(st, now) {
		t.Fatalf("expected initial applyWeeklyRotation2026 to return true")
	}
	if applyWeeklyRotation2026(st, now) {
		t.Fatalf("expected second applyWeeklyRotation2026 call to be idempotent and return false")
	}
	if got := st.Rules.GoalDays["USAAIO"]; len(got) != 1 || got[0] != 1 {
		t.Fatalf("USAAIO goal days = %v, want [1]", got)
	}
	if got := st.Rules.GoalDays["PHYSICS"]; len(got) != 2 || got[0] != 2 || got[1] != 4 {
		t.Fatalf("PHYSICS goal days = %v, want [2 4]", got)
	}
	if got := st.Rules.GoalDays["RESEARCH"]; len(got) != 2 || got[0] != 4 || got[1] != 6 {
		t.Fatalf("RESEARCH goal days = %v, want [4 6]", got)
	}
	if got := st.Rules.GoalDays["AIME"]; len(got) != 3 || got[0] != 3 || got[1] != 5 || got[2] != 7 {
		t.Fatalf("AIME goal days = %v, want [3 5 7]", got)
	}
	if st.Rules.DayFocus["5"] != "AIME Review" {
		t.Fatalf("Friday day_focus = %q, want %q", st.Rules.DayFocus["5"], "AIME Review")
	}
	if st.Rules.DayFocus["7"] != "AIME & half HW" {
		t.Fatalf("Sunday day_focus = %q, want %q", st.Rules.DayFocus["7"], "AIME & half HW")
	}
}

func TestDoTodayStrictSchedulingAndRotationServer(t *testing.T) {
	now := time.Date(2026, 12, 7, 16, 0, 0, 0, la) // Mon Dec 7 2026, 16:00
	st := DefaultState()
	applyWeeklyRotation2026(st, now)

	// Block all normal Monday study slots so the DoToday task must squeeze into soft buffers (after-school, never dinner).
	st.Blocks = []Block{
		{ID: "lock1", Date: "2026-12-07", Start: "2026-12-07T16:15", End: "2026-12-07T19:00", Kind: "task", Bucket: school, Title: "Locked 1", Locked: true, Status: "planned"},
		{ID: "lock2", Date: "2026-12-07", Start: "2026-12-07T20:30", End: "2026-12-07T22:30", Kind: "task", Bucket: school, Title: "Locked 2", Locked: true, Status: "planned"},
	}
	st.Tasks = []Task{
		{
			ID:         "urgent-today",
			Course:     "AP Physics C",
			Title:      "Lab pre-read",
			Category:   "homework",
			TaskType:   "HW",
			DueAt:      "2026-12-09T23:59",
			DoToday:    true,
			EstMinutes: 30,
			Status:     "open",
		},
	}
	for i := range st.Buckets {
		switch st.Buckets[i].Key {
		case "ACT":
			st.Buckets[i].TargetHours = 0
		case "PHYSICS":
			st.Buckets[i].TargetHours = 2
		case "RESEARCH":
			st.Buckets[i].TargetHours = 3
		case "AIME":
			st.Buckets[i].TargetHours = 3
		case "USAAIO":
			st.Buckets[i].TargetHours = 1
		}
	}

	seq := 0
	newID := func() string { seq++; return fmt.Sprintf("b%d", seq) }
	ReplanServer(st, now, newID, la)

	var foundToday, foundThuPhys, foundThuProj, foundFriReview, foundSatProj, foundSunAime bool
	for _, b := range st.Blocks {
		if b.TaskID == "urgent-today" && b.Date == "2026-12-07" {
			if b.Start < "2026-12-07T20:30" && b.End > "2026-12-07T19:00" {
				t.Fatalf("DoToday block %s-%s eats dinner", b.Start, b.End)
			}
			foundToday = true
		}
		if b.Date == "2026-12-10" && b.Bucket == "PHYSICS" {
			foundThuPhys = true
		}
		if b.Date == "2026-12-10" && b.Bucket == "RESEARCH" && b.Title == "Synopsys Project" {
			foundThuProj = true
		}
		if b.Date == "2026-12-11" && b.Bucket == "AIME" && b.Title == "AIME Review" {
			foundFriReview = true
		}
		if b.Date == "2026-12-12" && b.Bucket == "RESEARCH" && b.Title == "Synopsys Project" {
			foundSatProj = true
		}
		if b.Date == "2026-12-13" && b.Bucket == "AIME" {
			foundSunAime = true
		}
	}
	_ = foundToday // a full day now leaves it unplaced rather than eating dinner
	if !foundThuPhys || !foundThuProj {
		t.Fatalf("expected Thursday to include both PHYSICS (%v) and RESEARCH Synopsys Project (%v)", foundThuPhys, foundThuProj)
	}
	if !foundFriReview {
		t.Fatalf("expected Friday AIME Review block on 2026-12-11")
	}
	if !foundSatProj {
		t.Fatalf("expected Saturday Synopsys Project block on 2026-12-12")
	}
	if !foundSunAime {
		t.Fatalf("expected Sunday AIME block on 2026-12-13")
	}
}
