package main

import (
	"encoding/json"
	"strings"
	"testing"
)

// Steps written by the web app must survive a sync through the server.
func TestTaskStepsRoundTrip(t *testing.T) {
	in := `{"id":"t1","title":"Essay","steps":[{"title":"Outline","minutes":30,"load":3},{"title":"Draft","minutes":60,"load":5,"done":true}]}`
	var task Task
	if err := json.Unmarshal([]byte(in), &task); err != nil {
		t.Fatal(err)
	}
	if len(task.Steps) != 2 || !task.Steps[1].Done || task.Steps[0].Minutes != 30 {
		t.Fatalf("steps lost: %+v", task.Steps)
	}
	out, _ := json.Marshal(task)
	if !strings.Contains(string(out), `"steps":[{"title":"Outline","minutes":30,"load":3},{"title":"Draft","minutes":60,"load":5,"done":true}]`) {
		t.Fatalf("steps not written back: %s", out)
	}
}
