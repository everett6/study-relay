package main

import (
	"slices"
	"testing"
)

func TestCancelledBlockStaysCancelled(t *testing.T) {
	s, clock, _ := newTestServer(t, Config{})
	day := clock.Now().In(s.loc).AddDate(0, 0, 1).Format(dateLayout)
	block := func(id, bucket, start, end string) Block {
		return Block{ID: id, Date: day, Start: day + "T" + start, End: day + "T" + end, Kind: "bucket", Bucket: bucket, Title: bucket, Status: "planned"}
	}
	st := &State{Blocks: []Block{block("a", "AIME", "16:00", "16:30"), block("b", "AIME", "17:00", "17:30"), block("c", "ACT", "18:00", "18:30")}}
	s.cancelBlock(st, 0)
	if len(st.Events) != 1 || st.Events[0].Kind != "blackout" || st.Events[0].Start != day+"T16:00" {
		t.Fatalf("freed time should be blacked out: %+v", st.Events)
	}
	if len(st.Rules.SkipGoalDates) != 0 {
		t.Fatalf("another AIME block remains, so the goal stays on that day: %v", st.Rules.SkipGoalDates)
	}
	s.cancelBlock(st, 1)
	if !slices.Equal(st.Rules.SkipGoalDates[day], []string{"ACT"}) {
		t.Fatalf("the day's only ACT block was cancelled: %v", st.Rules.SkipGoalDates)
	}
}
