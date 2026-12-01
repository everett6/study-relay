package main

import (
	"testing"
	"time"
)

func TestServerPlannerKeepsReviewOffItsFirstDay(t *testing.T) {
	loc := time.UTC
	now := time.Date(2026, 11, 21, 10, 0, 0, 0, loc) // a Saturday with plenty of room
	st := DefaultState()
	st.Tasks = []Task{{ID: "r", Title: "Review", Status: "open", EstMinutes: 30, DueAt: "2026-11-23T21:00", ReviewGap: 2}}
	for i := range st.Buckets {
		st.Buckets[i].TargetHours = 0
	}
	ReplanServer(st, now, func() string { return "b" }, loc)
	if len(st.Blocks) != 1 || st.Blocks[0].Date != "2026-11-22" {
		t.Fatalf("review should wait until the day before it is due, got %+v", st.Blocks)
	}
}
