package main

import (
	"testing"
	"time"
)

// Same cases as web/tests/schedule.test.ts "dinner moves out of an evening class".
func TestDinnerMovesOutOfEveningClass(t *testing.T) {
	wed := time.Date(2026, 11, 25, 12, 0, 0, 0, time.Local)
	ev := func(title, s, e string) Event {
		return Event{ID: title, Title: title, Kind: "blackout", Start: "2026-11-25T" + s, End: "2026-11-25T" + e}
	}
	class := []Event{ev("Drive to class", "17:30", "18:00"), ev("ThinkAcademy Class", "18:00", "21:00"), ev("Drive home", "21:00", "21:30")}
	dinner := func(r Rules, events []Event) string {
		for _, f := range FixedSpans(r, wed, events) {
			if f.Kind == "dinner" {
				return f.S.Format("15:04") + "-" + f.E.Format("15:04")
			}
		}
		return ""
	}
	r := DefaultState().Rules
	r.DinnerMin = 60
	if got := dinner(r, class); got != "16:30-17:30" {
		t.Fatalf("class night dinner = %s, want 16:30-17:30", got)
	}
	if got := dinner(r, nil); got != "19:00-20:00" {
		t.Fatalf("plain dinner = %s", got)
	}
	if got := dinner(r, []Event{ev("Dinner with grandma", "18:30", "20:30")}); got != "19:00-20:00" {
		t.Fatalf("dinner event moved dinner: %s", got)
	}
	banquet := ev("Banquet", "18:30", "21:00")
	banquet.Kind = "event"
	if got := dinner(r, []Event{banquet, ev("No study after Banquet", "18:30", "22:30")}); got != "19:00-20:00" {
		t.Fatalf("banquet night dinner moved: %s", got)
	}
	gone := append([]Event(nil), class...)
	for i := range gone {
		gone[i].DeletedAt = 1
	}
	if got := dinner(r, gone); got != "19:00-20:00" {
		t.Fatalf("deleted class still moved dinner: %s", got)
	}
	for _, f := range FixedSpans(r, wed, gone) {
		if f.Kind == "blackout" {
			t.Fatalf("deleted event still protects time: %s", f.Title)
		}
	}
	if got := dinner(r, []Event{ev("Practice", "16:30", "19:30")}); got != "19:30-20:30" {
		t.Fatalf("after-practice dinner = %s", got)
	}
}
