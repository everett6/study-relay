package main

import (
	"fmt"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"testing"
)

func TestStorePutLockedSecondTrimPass(t *testing.T) {
	store, err := OpenStore(filepath.Join(t.TempDir(), "db"))
	if err != nil {
		t.Fatal(err)
	}
	defer store.Close()

	st := DefaultState()
	st.Sessions = make([]Session, 250)
	for i := range st.Sessions {
		st.Sessions[i] = Session{ID: fmt.Sprintf("s-%d", i), Outcome: "done"}
	}
	st.Inbox = make([]InboxItem, 250)
	for i := range st.Inbox {
		st.Inbox[i] = InboxItem{ID: fmt.Sprintf("i-%d", i), From: "teacher", Subject: "msg"}
	}
	bigPad := strings.Repeat("x", 16000)
	for i := 0; i < 150; i++ {
		st.Tasks = append(st.Tasks, Task{
			ID:            fmt.Sprintf("done-%d", i),
			Status:        "done",
			Title:         fmt.Sprintf("Old done %d %s", i, bigPad),
			CognitiveLoad: 2,
		})
	}
	for i := 0; i < 10; i++ {
		st.Tasks = append(st.Tasks, Task{
			ID:            fmt.Sprintf("active-%d", i),
			Status:        "open",
			Title:         fmt.Sprintf("Active %d", i),
			CognitiveLoad: 2,
		})
	}
	for i := 0; i < 300; i++ {
		st.Blocks = append(st.Blocks, Block{ID: fmt.Sprintf("b-%d", i), Title: "Block"})
	}
	for i := 0; i < 300; i++ {
		st.Events = append(st.Events, Event{ID: fmt.Sprintf("e-%d", i), Title: "Event"})
	}

	if _, err := store.Put(0, st); err != nil {
		t.Fatalf("Put should succeed after second trim pass, got: %v", err)
	}

	nonDoneCount, doneCount := 0, 0
	for _, tk := range st.Tasks {
		if tk.Status == "done" {
			doneCount++
		} else {
			nonDoneCount++
		}
	}
	if nonDoneCount != 10 {
		t.Fatalf("expected 10 non-done tasks preserved, got %d", nonDoneCount)
	}
	if doneCount != 100 {
		t.Fatalf("expected 100 done tasks kept, got %d", doneCount)
	}
	if len(st.Blocks) != 200 {
		t.Fatalf("expected 200 blocks, got %d", len(st.Blocks))
	}
	if len(st.Events) != 200 {
		t.Fatalf("expected 200 events, got %d", len(st.Events))
	}
}

func TestTrimMessagesToCtxTwoMessages(t *testing.T) {
	maxChars := 100
	msgs := []map[string]any{
		{"role": "system", "content": "This is a very long system prompt that definitely exceeds the maximum character limit significantly"},
		{"role": "user", "content": "This is a long user message that also exceeds the limit"},
	}
	origSys := msgs[0]["content"].(string)
	result := trimMessagesToCtx(msgs, int(float64(maxChars)/3.0))
	if len(result) != 2 {
		t.Fatalf("expected 2 messages, got %d", len(result))
	}
	if msgs[0]["content"] != origSys {
		t.Fatal("input slice map was mutated")
	}
	sysContent, _ := result[0]["content"].(string)
	userContent, _ := result[1]["content"].(string)
	if !strings.Contains(sysContent, "...[truncated]") || !strings.Contains(userContent, "...[truncated]") {
		t.Fatalf("expected truncation markers, got sys=%q user=%q", sysContent, userContent)
	}
	if len(sysContent)+len(userContent) > maxChars {
		t.Fatalf("combined trimmed length %d exceeds maxChars %d", len(sysContent)+len(userContent), maxChars)
	}
}

func TestTrimMessagesToCtxOneMessage(t *testing.T) {
	maxChars := 90
	msgs := []map[string]any{
		{"role": "user", "content": strings.Repeat("a", 200)},
	}
	result := trimMessagesToCtx(msgs, 30)
	if len(result) != 1 {
		t.Fatalf("expected 1 message, got %d", len(result))
	}
	if len(msgs[0]["content"].(string)) != 200 {
		t.Fatal("input slice map was mutated")
	}
	got, _ := result[0]["content"].(string)
	if !strings.Contains(got, "...[truncated]") || len(got) > maxChars {
		t.Fatalf("unexpected truncated len=%d content=%q", len(got), got)
	}
}

func TestMCPCORSAlwaysSetsVary(t *testing.T) {
	s, _, _ := newTestServer(t, Config{})
	corsHandler := s.mcpCORS(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusNoContent)
	})

	req := httptest.NewRequest("OPTIONS", "/mcp", nil)
	req.Header.Set("Origin", "https://claude.ai")
	rec := httptest.NewRecorder()
	corsHandler.ServeHTTP(rec, req)
	if rec.Header().Get("Vary") != "Origin" {
		t.Fatalf("expected Vary: Origin, got: %q", rec.Header().Get("Vary"))
	}
	if rec.Header().Get("Access-Control-Allow-Origin") != "https://claude.ai" {
		t.Fatalf("expected Access-Control-Allow-Origin: https://claude.ai, got: %q", rec.Header().Get("Access-Control-Allow-Origin"))
	}

	req2 := httptest.NewRequest("OPTIONS", "/mcp", nil)
	rec2 := httptest.NewRecorder()
	corsHandler.ServeHTTP(rec2, req2)
	if rec2.Header().Get("Vary") != "Origin" {
		t.Fatalf("expected Vary: Origin even without Origin header, got: %q", rec2.Header().Get("Vary"))
	}
	if rec2.Header().Get("Access-Control-Allow-Origin") != "*" {
		t.Fatalf("expected Access-Control-Allow-Origin: *, got: %q", rec2.Header().Get("Access-Control-Allow-Origin"))
	}
}

func TestDownloadWorksheetFilenameStripOrigExt(t *testing.T) {
	for _, ext := range []string{".pdf", ".md", ".html", ".txt", ".docx", ".xlsx", ".pptx", ".png", ".jpg", ".jpeg", ".tex"} {
		if !knownDocExt(ext) {
			t.Fatalf("expected %s to be a known doc ext", ext)
		}
	}
	for _, ext := range []string{".1", ".2", ".txt1"} {
		if knownDocExt(ext) {
			t.Fatalf("did not expect %s to be a known doc ext", ext)
		}
	}
}
