package main

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"testing"
	"time"
)

func seedStudyGraphTestState(now time.Time) *State {
	st := DefaultState()
	st.Grades = []CourseGrade{
		{
			Course: "AP Physics 1",
			Score:  ptr(84.0),
			Grade:  ptr("B"),
			History: []GradePoint{
				{Date: now.AddDate(0, 0, -7).Format(dateLayout), Score: 92.0},
				{Date: now.Format(dateLayout), Score: 84.0},
			},
			Updated: now.Format(localLayout),
		},
	}
	st.Flags = []WorkFlag{
		{
			ID:        "flag-mom",
			Course:    "AP Physics 1",
			Title:     "Momentum Collision Lab",
			Kind:      "missing",
			Points:    25,
			CanSubmit: true,
			Status:    "open",
			TaskID:    "t-torque",
			Seen:      now.Format(dateLayout),
		},
	}
	st.Problems = []ProblemLog{
		{
			ID:        "p-crt",
			Bucket:    "AIME",
			Topic:     "Chinese Remainder Theorem",
			Attempted: 10,
			Solved:    4,
			ErrorType: "concept",
			At:        now.Format(localLayout),
		},
	}
	st.Sessions = []Session{
		{
			ID:        "sess-phys",
			Bucket:    "PHYSICS",
			TaskID:    "t-torque",
			ActualMin: 45,
			Outcome:   "partial",
			Note:      "Struggled with rotational torque sign convention",
			Subtimers: []Subtimer{
				{
					ID:         "sub-1",
					Label:      "Momentum & Rotational Torque #4",
					State:      "done",
					ElapsedSec: 840, // >= 720s slow split
					Status:     "review",
				},
			},
			EndedAt: now.Format(localLayout),
		},
	}
	st.Worksheets = []Worksheet{
		{
			ID:             "ws-torque",
			Title:          "Momentum & Rotational Torque Practice",
			Track:          "PHYSICS",
			Subtitle:       "Free-body diagrams and angular momentum",
			AssignedTaskID: "t-torque",
			Problems: []Problem{
				{
					Number: 1, Prompt: "Compute net rotational torque and momentum impulse.",
				},
			},
		},
		{
			ID:       "ws-crt",
			Title:    "Modular Arithmetic & CRT Drill",
			Track:    "AIME",
			Subtitle: "Congruences and Chinese Remainder Theorem",
		},
	}
	st.Tasks = []Task{
		{
			ID:            "t-torque",
			Source:        "canvas",
			Course:        "AP Physics 1",
			Title:         "Rotational Torque Problem Set 7",
			Description:   "Solve momentum and rotational torque problems 1-8.",
			Category:      "homework",
			TaskType:      "HW",
			DueAt:         now.Add(24 * time.Hour).Format(localLayout),
			CognitiveLoad: 4,
			EstMinutes:    45,
			Status:        "open",
			Priority:      "high",
			WorksheetID:   "ws-torque",
		},
		{
			ID:          "t-cw",
			Source:      "canvas",
			Course:      "AP Physics 1",
			Title:       "In-Class Kinematics Warmup",
			WorkMode:    "classwork",
			Category:    "homework",
			TaskType:    "HW",
			EstMinutes:  15,
			Status:      "open",
			Description: "Done in class",
		},
	}
	st.Goals = []StudentGoal{
		{
			ID:    "g-aime",
			Text:  "Qualify for AIME and strengthen rotational torque",
			Kind:  "goal",
			Added: now.Format(dateLayout),
		},
	}
	return st
}

func TestBuildAndQueryStudyGraph(t *testing.T) {
	now := time.Date(2026, 12, 6, 15, 0, 0, 0, la)
	st := seedStudyGraphTestState(now)

	g := BuildStudyGraph(st, now)
	if g.Stats.NodeCount == 0 || g.Stats.EdgeCount == 0 {
		t.Fatalf("expected non-empty graph stats, got %+v", g.Stats)
	}
	if g.Stats.ExtractedEdges == 0 || g.Stats.InferredEdges == 0 {
		t.Fatalf("expected both EXTRACTED and INFERRED edges, got %+v", g.Stats)
	}
	if g.Stats.WeaknessCount < 3 {
		t.Fatalf("expected >= 3 weaknesses (grade, prob, flag, subtimer), got %d", g.Stats.WeaknessCount)
	}
	if g.Stats.ConceptCount < 12 {
		t.Fatalf("expected >= 12 core STEM concepts, got %d", g.Stats.ConceptCount)
	}

	// Ensure open non-classwork task is present and classwork task is excluded.
	hasTorqueTask := false
	for _, n := range g.Nodes {
		if n.TaskID == "t-cw" {
			t.Fatalf("classwork task should be excluded from study graph, found %+v", n)
		}
		if n.TaskID == "t-torque" && n.Kind == "task" {
			hasTorqueTask = true
		}
	}
	if !hasTorqueTask {
		t.Fatalf("expected open non-classwork task t-torque in graph nodes")
	}

	// Verify core prerequisite chains are wired.
	hasPrereq := func(from, to string) bool {
		return slices.ContainsFunc(g.Edges, func(e StudyGraphEdge) bool {
			return e.Source == "concept:"+from && e.Target == "concept:"+to && e.Relation == "prereq_of"
		})
	}
	for _, pair := range [][2]string{
		{"modular_arithmetic", "crt"},
		{"crt", "diophantine"},
		{"counting", "probability"},
		{"probability", "expected_value"},
		{"kinematics", "momentum"},
		{"momentum", "rotational_torque"},
		{"linear_algebra", "backprop"},
		{"backprop", "transformers"},
	} {
		if !hasPrereq(pair[0], pair[1]) {
			t.Fatalf("missing prereq_of edge %s -> %s", pair[0], pair[1])
		}
	}

	// Verify multi-hop TopBridges link weakness -> concept -> worksheet/task.
	if len(g.TopBridges) == 0 {
		t.Fatalf("expected non-empty TopBridges")
	}
	foundConceptBridge := false
	for _, b := range g.TopBridges {
		if b.Concept != "" && len(b.Hops) >= 3 && (b.TaskID != "" || b.WorksheetID != "") {
			foundConceptBridge = true
			break
		}
	}
	if !foundConceptBridge {
		t.Fatalf("expected at least one multi-hop concept bridge to task/worksheet, got %+v", g.TopBridges)
	}

	// Verify QueryStudyGraph filters by query and enforces token budget.
	rep := QueryStudyGraph(st, now, "CRT", 110)
	if len(rep.QueryHits) == 0 {
		t.Fatalf("expected QueryHits for CRT")
	}
	if !slices.ContainsFunc(rep.QueryHits, func(n StudyGraphNode) bool {
		return n.ID == "concept:crt" || strings.Contains(strings.ToLower(n.Label), "crt")
	}) {
		t.Fatalf("expected CRT hit in QueryHits, got %+v", rep.QueryHits)
	}
	totalChars := 0
	for _, line := range rep.SummaryLines {
		totalChars += len(line) + 1
	}
	maxChars := int(110 * 3.5)
	if totalChars > maxChars {
		t.Fatalf("SummaryLines exceeded budget: %d chars > %d max", totalChars, maxChars)
	}

	// Verify non-nil slice JSON serialization on empty state.
	emptyRep := QueryStudyGraph(DefaultState(), now, "", 0)
	raw, err := json.Marshal(emptyRep)
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(raw), `"summary_lines":null`) || strings.Contains(string(raw), `"top_bridges":null`) {
		t.Fatalf("expected non-nil empty arrays in JSON, got %s", string(raw))
	}
}

func TestStudyGraphHTTPAuthAndQuery(t *testing.T) {
	s, clock, _ := newTestServer(t, Config{Token: "sg-secret"})
	if _, _, err := s.store.Update(func(st *State) error {
		*st = *seedStudyGraphTestState(clock.Now())
		return nil
	}); err != nil {
		t.Fatal(err)
	}
	h := s.Routes()

	// 401 without token
	recUnauth := httptest.NewRecorder()
	h.ServeHTTP(recUnauth, httptest.NewRequest(http.MethodGet, "/api/study-graph", nil))
	if recUnauth.Code != http.StatusUnauthorized {
		t.Fatalf("expected 401 without token, got %d: %s", recUnauth.Code, recUnauth.Body.String())
	}

	// 200 with X-Relay-Token (compact mode: no full nodes/edges)
	req := httptest.NewRequest(http.MethodGet, "/api/study-graph", nil)
	req.Header.Set("X-Relay-Token", "sg-secret")
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("expected 200 with token, got %d: %s", rec.Code, rec.Body.String())
	}
	var compact StudyGraphReport
	if err := json.Unmarshal(rec.Body.Bytes(), &compact); err != nil {
		t.Fatal(err)
	}
	if compact.Stats.NodeCount == 0 || len(compact.TopBridges) == 0 {
		t.Fatalf("expected populated stats and top_bridges, got %+v", compact)
	}
	if len(compact.Nodes) != 0 || len(compact.Edges) != 0 {
		t.Fatalf("expected nodes/edges omitted when full!=1, got %d nodes / %d edges", len(compact.Nodes), len(compact.Edges))
	}

	// 200 with ?q=momentum&full=1&budget=220
	reqFull := httptest.NewRequest(http.MethodGet, "/api/study-graph?q=momentum&full=1&budget=220", nil)
	reqFull.Header.Set("Authorization", "Bearer sg-secret")
	recFull := httptest.NewRecorder()
	h.ServeHTTP(recFull, reqFull)
	if recFull.Code != http.StatusOK {
		t.Fatalf("expected 200 for full query, got %d: %s", recFull.Code, recFull.Body.String())
	}
	var full StudyGraphReport
	if err := json.Unmarshal(recFull.Body.Bytes(), &full); err != nil {
		t.Fatal(err)
	}
	if len(full.Nodes) == 0 || len(full.Edges) == 0 {
		t.Fatalf("expected full=1 to return nodes and edges")
	}
	if len(full.QueryHits) == 0 || !slices.ContainsFunc(full.QueryHits, func(n StudyGraphNode) bool {
		return strings.Contains(strings.ToLower(n.ID+" "+n.Label), "momentum")
	}) {
		t.Fatalf("expected momentum hit in QueryHits, got %+v", full.QueryHits)
	}
}

func TestMCPBriefingAndPlanningIncludeStudyGraph(t *testing.T) {
	s, clock, _ := newTestServer(t, Config{})
	if _, _, err := s.store.Update(func(st *State) error {
		*st = *seedStudyGraphTestState(clock.Now())
		return nil
	}); err != nil {
		t.Fatal(err)
	}
	h := s.Routes()

	for _, toolName := range []string{"get_daily_briefing", "get_planning_context"} {
		res, isErr := callTool(t, h, toolName, map[string]any{})
		if isErr {
			t.Fatalf("%s returned error: %+v", toolName, res)
		}
		sgRaw, ok := res["study_graph"].(map[string]any)
		if !ok {
			t.Fatalf("%s missing study_graph object: %+v", toolName, res)
		}
		stats, ok := sgRaw["stats"].(map[string]any)
		if !ok || stats["node_count"].(float64) <= 0 {
			t.Fatalf("%s expected non-empty study_graph.stats, got %+v", toolName, sgRaw["stats"])
		}
		bridges, ok := sgRaw["top_bridges"].([]any)
		if !ok || len(bridges) == 0 {
			t.Fatalf("%s expected non-empty study_graph.top_bridges, got %+v", toolName, sgRaw["top_bridges"])
		}
		lines, ok := sgRaw["summary_lines"].([]any)
		if !ok || len(lines) == 0 {
			t.Fatalf("%s expected non-empty study_graph.summary_lines, got %+v", toolName, sgRaw["summary_lines"])
		}
	}
}

func TestStudyGraphAddEdgeAdjUpdate(t *testing.T) {
	now := time.Date(2026, 12, 6, 15, 0, 0, 0, la)
	st := DefaultState()
	st.Goals = []StudentGoal{
		{ID: "g-test", Text: "Test goal", Kind: "goal", Added: now.Format(dateLayout)},
	}
	st.Tasks = []Task{
		{ID: "t-test", Source: "canvas", Course: "Test Course", Title: "Test Task", Description: "", Category: "homework", TaskType: "HW", EstMinutes: 10, Status: "open", Priority: "high"},
	}
	st2 := seedStudyGraphTestState(now)
	st2.Goals = append(st2.Goals, st.Goals...)
	g := BuildStudyGraph(st2, now)
	subjectID := "subject:" + sgSlug("AP Physics 1")
	initialEdge := StudyGraphEdge{
		Source:     "goal:g-test",
		Target:     subjectID,
		Relation:   "supports_goal",
		Confidence: "EXTRACTED",
		Score:      0.5,
	}
	g.addEdge(initialEdge)
	srcIdx, okSrc := g.nodeIdx["goal:g-test"]
	dstIdx, okDst := g.nodeIdx[subjectID]
	if !okSrc || !okDst {
		t.Fatalf("expected nodes goal:g-test and %s in graph", subjectID)
	}
	if len(g.adj[srcIdx]) == 0 {
		t.Fatalf("expected at least one adj entry for srcIdx %d", srcIdx)
	}
	// Now upgrade the edge with higher score
	upgradedEdge := StudyGraphEdge{
		Source:     "goal:g-test",
		Target:     subjectID,
		Relation:   "supports_goal",
		Confidence: "EXTRACTED",
		Score:      0.95,
	}
	g.addEdge(upgradedEdge)
	// After upgrade, adj entries should reflect the upgraded edge's Score
	updated := false
	for _, entry := range g.adj[srcIdx] {
		if entry.other == dstIdx && entry.edge.Source == "goal:g-test" && entry.edge.Relation == "supports_goal" && entry.edge.Target == subjectID {
			if entry.edge.Score != 0.95 {
				t.Fatalf("after upgrade, adj entry should have Score=0.95, got %+v", entry.edge)
			}
			updated = true
		}
	}
	if !updated {
		t.Fatal("expected adj entry to be updated after edge upgrade")
	}
	updatedDst := false
	for _, entry := range g.adj[dstIdx] {
		if entry.other == srcIdx && entry.edge.Source == "goal:g-test" && entry.edge.Relation == "supports_goal" && entry.edge.Target == subjectID {
			if entry.edge.Score != 0.95 {
				t.Fatalf("after upgrade (dst), adj entry should have Score=0.95, got %+v", entry.edge)
			}
			updatedDst = true
		}
	}
	if !updatedDst {
		t.Fatal("expected adj entry at dstIdx to be updated after edge upgrade")
	}
	t.Logf("PASS: adj entries correctly updated after edge upgrade")
}