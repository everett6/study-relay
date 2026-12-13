package main

import (
	"encoding/json"
	"fmt"
	"strings"
	"testing"
	"time"
)

func TestHabitUpsertAndPlacement(t *testing.T) {
	st := DefaultState()
	n := 0
	id := func() string { n++; return fmt.Sprintf("id%d", n) }
	msg, err := upsertHabit(st, id, "Affecienta vocab", 15, nil, "ACT", "", false)
	if err != nil || !strings.Contains(msg, "15 min") {
		t.Fatalf("upsert: %q %v", msg, err)
	}
	if _, err := upsertHabit(st, id, "Too long", 500, nil, "", "", false); err == nil {
		t.Fatal("expected minutes error")
	}
	loc := time.Local
	now := time.Date(2026, 11, 30, 15, 0, 0, 0, loc)
	ReplanServer(st, now, id, loc)
	perDay := map[string]int{}
	for _, b := range st.Blocks {
		if b.Habit == st.Rules.Habits[0].ID {
			perDay[b.Date]++
		}
	}
	if len(perDay) < 6 {
		t.Fatalf("habit on only %d days: %v", len(perDay), perDay)
	}
	for d, c := range perDay {
		if c != 1 {
			t.Fatalf("%s has %d habit blocks", d, c)
		}
	}
	ReplanServer(st, now, id, loc) // replanning again must not duplicate
	for _, b := range st.Blocks {
		if b.Habit != "" {
			perDay[b.Date]--
		}
	}
	for d, c := range perDay {
		if c != 0 {
			t.Fatalf("replan changed habit count on %s", d)
		}
	}
	// a fixed time is kept when that time is free
	if _, err := upsertHabit(st, id, "Scales", 30, nil, "", "17:00", false); err != nil {
		t.Fatal(err)
	}
	ReplanServer(st, now, id, loc)
	fixed := 0
	for _, b := range st.Blocks {
		if b.Title == "Scales" && strings.HasSuffix(b.Start, "T17:00") {
			fixed++
		}
	}
	if fixed < 5 {
		t.Fatalf("fixed-time routine landed at 17:00 on only %d days", fixed)
	}
	if _, err := upsertHabit(st, id, "Scales", 0, nil, "", "", true); err != nil {
		t.Fatal(err)
	}
	raw, _ := json.Marshal(st.Rules)
	var back Rules
	if err := json.Unmarshal(raw, &back); err != nil || len(back.Habits) != 1 || back.Habits[0].Minutes != 15 {
		t.Fatalf("round trip: %s", raw)
	}
	if _, err := upsertHabit(st, id, "affecienta", 0, nil, "", "", true); err != nil || len(st.Rules.Habits) != 0 {
		t.Fatalf("remove failed: %v", err)
	}
}

func TestHabitPartOfATitleNeverHitsAnotherRoutine(t *testing.T) {
	st := DefaultState()
	n := 0
	id := func() string { n++; return fmt.Sprintf("id%d", n) }
	for _, title := range []string{"ACT vocab", "ACT"} {
		if _, err := upsertHabit(st, id, title, 15, nil, "", "", false); err != nil {
			t.Fatal(err)
		}
	}
	if len(st.Rules.Habits) != 2 || st.Rules.Habits[0].Title != "ACT vocab" {
		t.Fatalf("adding overwrote a routine: %+v", st.Rules.Habits)
	}
	if _, err := upsertHabit(st, id, "ac", 0, nil, "", "", true); err == nil || len(st.Rules.Habits) != 2 {
		t.Fatalf("an ambiguous name removed a routine: %+v", st.Rules.Habits)
	}
	if _, err := upsertHabit(st, id, "ACT", 0, nil, "", "", true); err != nil || len(st.Rules.Habits) != 1 || st.Rules.Habits[0].Title != "ACT vocab" {
		t.Fatalf("exact removal took the wrong routine: %+v %v", st.Rules.Habits, err)
	}
}

func TestReplanServerFollowsGoalRules(t *testing.T) {
	st := DefaultState()
	st.Tasks, st.Events, st.Blocks = nil, nil, nil
	for i := range st.Buckets {
		st.Buckets[i].TargetHours = 0
		if st.Buckets[i].Key == "AIME" {
			st.Buckets[i].TargetHours = 12
		}
	}
	st.Rules.SkipGoalDates = map[string][]string{"2026-11-30": {"AIME"}}
	st.Rules.GoalDays = map[string][]int{"AIME": {1, 2, 3}}
	st.Rules.GoalWindows = map[string][]string{"AIME": {"evening"}}
	n := 0
	id := func() string { n++; return fmt.Sprintf("id%d", n) }
	ReplanServer(st, time.Date(2026, 11, 30, 7, 0, 0, 0, time.Local), id, time.Local) // a Monday
	days, beforeDinner := map[string]bool{}, false
	for _, b := range st.Blocks {
		days[b.Date] = true
		if b.Start[11:] < "17:00" {
			t.Errorf("block outside the evening window: %s", b.Start)
		}
		beforeDinner = beforeDinner || b.Start[11:] < "19:00"
	}
	if len(days) != 2 || !days["2026-12-01"] || !days["2026-12-02"] {
		t.Errorf("planned on %v, want only Tue and Wed", days)
	}
	if !beforeDinner {
		t.Error("the free time from 17:00 to dinner was not used")
	}
}

func TestSkippedRoutineStaysSkippedForThatDay(t *testing.T) {
	s, clock, _ := newTestServer(t, Config{})
	now := clock.Now().In(s.loc)
	day := now.AddDate(0, 0, 1).Format(dateLayout)
	st := DefaultState()
	st.Rules.Habits = []Habit{{ID: "h1", Title: "Anki", Minutes: 20}}
	ReplanServer(st, now, s.newID, s.loc)
	n := len(st.Blocks)
	for i, b := range st.Blocks {
		if b.Habit == "h1" && b.Date == day {
			s.cancelBlock(st, i)
			break
		}
	}
	ReplanServer(st, now, s.newID, s.loc)
	if hasHabitBlock(st.Blocks, "h1", day) || n == 0 {
		t.Fatal("the skipped routine came back")
	}
	if next := now.AddDate(0, 0, 2).Format(dateLayout); !hasHabitBlock(st.Blocks, "h1", next) {
		t.Fatal("the next day's routine must stay")
	}
}

func TestReplanServerKeepsDailyLimitAndLateBedtime(t *testing.T) {
	s, clock, _ := newTestServer(t, Config{})
	now := clock.Now().In(s.loc)
	st := DefaultState()
	st.Rules.SleepCutoff = "00:30"
	daily60 := 60
	st.Rules.DailyStudyMin = &daily60
	st.Buckets = []Bucket{{Key: "AIME", Name: "AIME", TargetHours: 40}}
	ReplanServer(st, now, s.newID, s.loc)
	perDay := map[string]int{}
	for _, b := range st.Blocks {
		perDay[b.Date] += minutesOf(b, s.loc)
	}
	if len(perDay) < 5 {
		t.Fatalf("a bedtime after midnight emptied the week: %v", perDay)
	}
	for d, m := range perDay {
		if m > 60 {
			t.Errorf("%s: %d min planned, limit 60", d, m)
		}
	}
	if !st.Meta.NeedsReplan {
		t.Error("the page should plan again with its full rules")
	}
}
