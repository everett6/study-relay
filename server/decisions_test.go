package main

import (
	"strings"
	"testing"
)

func TestMCPChangesAreKeptAsDecisions(t *testing.T) {
	s, _, _ := newTestServer(t, Config{})
	h := s.Routes()
	if _, isErr := callTool(t, h, "set_bucket_target", map[string]any{"bucket": "aime", "target_hours": 4}); isErr {
		t.Fatal("set_bucket_target failed")
	}
	if _, isErr := callTool(t, h, "set_bucket_target", map[string]any{"bucket": "AIME", "target_hours": 6}); isErr {
		t.Fatal("set_bucket_target failed")
	}
	if _, isErr := callTool(t, h, "update_rules_and_breaks", map[string]any{"sleep_cutoff": "22:00", "break_min": 15}); isErr {
		t.Fatal("update_rules_and_breaks failed")
	}
	if _, isErr := callTool(t, h, "set_recurring_schedule", map[string]any{"kind": "recurring_class", "days": []int{2, 4}, "start": "17:00", "end": "18:30", "title": "Robotics", "replan_now": false}); isErr {
		t.Fatal("set_recurring_schedule failed")
	}
	_, st, err := s.store.Get()
	if err != nil {
		t.Fatal(err)
	}
	got := map[string]string{}
	for _, d := range st.Decisions {
		got[d.Key] = d.Did
		if d.Said != mcpSaid || d.Date != "2026-11-19" {
			t.Fatalf("decision %+v", d)
		}
	}
	if len(st.Decisions) != 3 {
		t.Fatalf("want 3 decisions (newer AIME target replaces older), got %+v", st.Decisions)
	}
	if got["set_bucket_target:AIME"] != "Adjust weekly goal: AIME is now 6 h/week" {
		t.Fatalf("bucket decision: %q", got["set_bucket_target:AIME"])
	}
	if d := got["set_schedule:break_min,sleep_cutoff"]; !strings.Contains(d, "sleep cutoff at 22:00") || !strings.Contains(d, "breaks between blocks 15 min") {
		t.Fatalf("rules decision: %q", d)
	}
	if d := got["set_recurring:recurring_class:2,4"]; d != "Weekly routine: Robotics on Tue, Thu 17:00-18:30" {
		t.Fatalf("recurring decision: %q", d)
	}
}

func TestDecisionListIsCapped(t *testing.T) {
	st := DefaultState()
	for i := 0; i < 45; i++ {
		st.recordDecision("k"+string(rune('a'+i%26))+string(rune('a'+i/26)), "did", "said", "2026-11-19")
	}
	if len(st.Decisions) != 40 {
		t.Fatalf("got %d", len(st.Decisions))
	}
}
