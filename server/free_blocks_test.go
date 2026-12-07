package main

import (
	"testing"
	"time"
)

// A finished task drops its future blocks, keeps past ones as done, and leaves the refill to the page.
func TestFreeTaskBlocks(t *testing.T) {
	s, _, _ := newTestServer(t, Config{})
	now := time.Date(2026, 11, 19, 15, 0, 0, 0, la)
	st := &State{Blocks: []Block{
		{ID: "past", TaskID: "t1", Status: "planned", Start: "2026-11-19T13:00", End: "2026-11-19T14:00"},
		{ID: "future", TaskID: "t1", Status: "planned", Start: "2026-11-19T16:00", End: "2026-11-19T17:00"},
		{ID: "other", TaskID: "t2", Status: "planned", Start: "2026-11-19T17:00", End: "2026-11-19T18:00"},
	}}
	s.freeTaskBlocks(st, "t1", now, true)
	if len(st.Blocks) != 2 || st.Blocks[0].ID != "past" || st.Blocks[0].Status != "done" || st.Blocks[1].ID != "other" {
		t.Fatalf("blocks = %+v", st.Blocks)
	}
	if !st.Meta.NeedsReplan {
		t.Fatal("needs_replan not set")
	}
}
