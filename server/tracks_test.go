package main

import (
	"encoding/json"
	"testing"
)

func TestTracksRoundTrip(t *testing.T) {
	raw, _ := json.Marshal(&State{Tracks: map[string]json.RawMessage{
		"PHYSICS": json.RawMessage(`{"done":[1,2]}`),
		"AIME":    json.RawMessage(`{"done":[1]}`),
	}})
	var back State
	if err := json.Unmarshal(raw, &back); err != nil || string(back.Tracks["PHYSICS"]) != `{"done":[1,2]}` || len(back.Tracks) != 2 {
		t.Fatalf("round trip: %v %v", err, back.Tracks)
	}
}
