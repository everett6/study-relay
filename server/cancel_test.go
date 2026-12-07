package main

import (
	"slices"
	"testing"
	"time"
)

func TestCancelledBlockFreesTimeAndKeepsGoalOff(t *testing.T) {
	s, clock, _ := newTestServer(t, Config{})
	day := clock.Now().In(s.loc).AddDate(0, 0, 1).Format(dateLayout)
	block := func(id, bucket, start, end string) Block {
		return Block{ID: id, Date: day, Start: day + "T" + start, End: day + "T" + end, Kind: "bucket", Bucket: bucket, Title: bucket, Status: "planned"}
	}
	st := &State{
		Rules:  DefaultState().Rules,
		Blocks: []Block{block("a", "AIME", "16:00", "16:30"), block("b", "AIME", "17:00", "17:30"), block("c", "ACT", "18:00", "18:30")},
	}
	s.cancelBlock(st, 0)
	if len(st.Events) != 0 {
		t.Fatalf("cancelled block must not create hidden blackout hold: %+v", st.Events)
	}
	if len(st.Rules.SkipGoalDates) != 0 {
		t.Fatalf("another AIME block remains, so the goal stays on that day: %v", st.Rules.SkipGoalDates)
	}
	s.cancelBlock(st, 1)
	if !slices.Equal(st.Rules.SkipGoalDates[day], []string{"ACT"}) {
		t.Fatalf("the day's only ACT block was cancelled: %v", st.Rules.SkipGoalDates)
	}
}

func TestFreeGapsIgnoresLegacyRemovedAndSkippedHolds(t *testing.T) {
	loc := la
	now := time.Date(2026, 12, 6, 13, 0, 0, 0, loc) // Sunday Dec 6 2026 1:00 PM
	r := DefaultState().Rules
	events := []Event{
		{ID: "cut-1", Title: "Removed block", Kind: "blackout", Start: "2026-12-06T17:15", End: "2026-12-06T17:35"},
		{ID: "cut-2", Title: "Skipped block", Kind: "blackout", Start: "2026-12-06T20:00", End: "2026-12-06T20:35"},
		{ID: "span-1", Title: "Spanish Class", Kind: "blackout", Start: "2026-12-06T15:00", End: "2026-12-06T16:00"},
	}
	gaps := FreeGaps(r, now, events, nil, now)
	has1730 := false
	overlapsSpanish := false
	for _, g := range gaps {
		if g.s.Format("15:04") <= "17:15" && g.e.Format("15:04") >= "17:45" {
			has1730 = true
		}
		if g.s.Format("15:04") < "16:00" && g.e.Format("15:04") > "15:00" {
			overlapsSpanish = true
		}
	}
	if !has1730 {
		t.Fatalf("expected 17:15-17:35 Removed block hold not to block FreeGaps: %+v", gaps)
	}
	if overlapsSpanish {
		t.Fatalf("Spanish Class blackout must remain protected in FreeGaps: %+v", gaps)
	}
}
