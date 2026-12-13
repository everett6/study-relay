package main

import (
	"bytes"
	"encoding/json"
	"fmt"
	"math"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

func TestSanitizeTeacherProfileCaps(t *testing.T) {
	kw := map[string]float64{}
	for i := 0; i < 200; i++ {
		kw[fmt.Sprintf("kw%03d", i)] = float64(i)
	}
	kw["bad"] = math.NaN()
	kw["inf"] = math.Inf(1)
	in := &TeacherClassProfile{
		ClassName:      strings.Repeat("A", 100),
		Teacher:        strings.Repeat("B", 100),
		Subject:        "Biology",
		Keywords:       kw,
		Hours:          []float64{9, math.NaN(), 99, -5},
		Weekdays:       []float64{2, 99},
		Voice:          &VoiceSignature{CentroidHz: math.Inf(1), ZCR: 5, Energy: -1, Samples: -3},
		NoteCount:      -5,
		ConfirmedCount: 999999,
	}
	out := sanitizeTeacherProfile(in)
	if out == nil {
		t.Fatal("expected profile")
	}
	if len([]rune(out.ClassName)) != 60 || len([]rune(out.Teacher)) != 60 {
		t.Fatalf("names not capped: %q %q", out.ClassName, out.Teacher)
	}
	if len(out.Keywords) > 80 {
		t.Fatalf("keywords %d > 80", len(out.Keywords))
	}
	for k, v := range out.Keywords {
		if math.IsNaN(v) || math.IsInf(v, 0) || v < 0 || v > 10 {
			t.Fatalf("keyword %q = %v not finite/clamped", k, v)
		}
	}
	for _, h := range out.Hours {
		if h < 0 || h > 23 {
			t.Fatalf("hour %v out of range", h)
		}
	}
	if out.NoteCount != 0 {
		t.Fatalf("negative note_count not clamped: %d", out.NoteCount)
	}
	if out.ConfirmedCount > 100000 {
		t.Fatalf("confirmed_count not clamped: %d", out.ConfirmedCount)
	}
	if out.Voice == nil || out.Voice.Samples != 0 || out.Voice.CentroidHz != 0 {
		t.Fatalf("voice not sanitised: %+v", out.Voice)
	}
	if sanitizeTeacherProfile(&TeacherClassProfile{ClassName: "  ", Teacher: ""}) != nil {
		t.Fatal("identity-less profile must be nil")
	}
	if sanitizeTeacherProfile(nil) != nil {
		t.Fatal("nil profile must stay nil")
	}
}

func TestMergeTeacherProfileIncremental(t *testing.T) {
	now := time.Date(2026, 11, 19, 15, 0, 0, 0, la)
	existing := []TeacherClassProfile{{
		ClassName: "Biology", Teacher: "Nguyen", Keywords: map[string]float64{"mitosis": 2},
		Hours: []float64{9}, NoteCount: 2, ConfirmedCount: 1,
		Voice: &VoiceSignature{CentroidHz: 100, Samples: 10},
	}}
	merged := mergeTeacherProfile(existing, &TeacherClassProfile{
		ClassName: "biology", Teacher: "Nguyen", Keywords: map[string]float64{"mitosis": 3, "meiosis": 1},
		Hours: []float64{11}, NoteCount: 1, ConfirmedCount: 2,
		Voice: &VoiceSignature{CentroidHz: 200, Samples: 10},
	}, now)
	if len(merged) != 1 {
		t.Fatalf("want 1 merged profile, got %+v", merged)
	}
	m := merged[0]
	if m.Keywords["mitosis"] != 5 || m.Keywords["meiosis"] != 1 {
		t.Fatalf("keywords not summed: %+v", m.Keywords)
	}
	if m.NoteCount != 3 || m.ConfirmedCount != 3 {
		t.Fatalf("counts not summed: %+v", m)
	}
	if len(m.Hours) != 24 || m.Hours[0] != 10 {
		t.Fatalf("hours not averaged (dense 24): %v", m.Hours)
	}
	if m.Voice == nil || m.Voice.CentroidHz != 150 || m.Voice.Samples != 20 {
		t.Fatalf("voice not averaged: %+v", m.Voice)
	}
	if m.UpdatedAt == "" {
		t.Fatal("updated_at not stamped")
	}
	// New profile appends; cap 40 enforced.
	many := []TeacherClassProfile{}
	for i := 0; i < 45; i++ {
		many = mergeTeacherProfile(many, &TeacherClassProfile{ClassName: fmt.Sprintf("C%d", i)}, now)
	}
	if len(many) != 40 {
		t.Fatalf("cap 40 not enforced: %d", len(many))
	}
}

func TestCourseContextJSONTagsAndObjectLists(t *testing.T) {
	raw := `{"course":"Biology","course_id":"42","teacher":"Nguyen","period":"4","syllabus":"Cells","current_unit":"Mitosis","modules":[{"name":"Unit 1"},{"title":"Unit 2"}],"announcements":["Lab Friday"],"updated_at":"2026-11-19T15:00"}`
	var c CourseContext
	if err := json.Unmarshal([]byte(raw), &c); err != nil {
		t.Fatal(err)
	}
	if c.Course != "Biology" || c.Teacher != "Nguyen" || c.Period != "4" || len(c.Modules) != 2 || len(moduleNames(c.Modules)) != 2 || moduleNames(c.Modules)[1] != "Unit 2" {
		t.Fatalf("decoded: %+v", c)
	}
	// Object entries round-trip verbatim (lossless vs web store.ts objects).
	if !strings.Contains(string(c.Modules[1]), `"title":"Unit 2"`) {
		t.Fatalf("module object not preserved verbatim: %s", c.Modules[1])
	}
	b, _ := json.Marshal(c)
	for _, want := range []string{`"course":"Biology"`, `"course_id":"42"`, `"current_unit":"Mitosis"`, `"updated_at"`} {
		if !strings.Contains(string(b), want) {
			t.Fatalf("missing %s in %s", want, b)
		}
	}
	// Teacher profile JSON tags.
	pb, _ := json.Marshal(TeacherClassProfile{ClassName: "Bio", Keywords: map[string]float64{"x": 1}, Voice: &VoiceSignature{CentroidHz: 120, ZCR: 0.1, Energy: 0.5, Samples: 3}, NoteCount: 2, ConfirmedCount: 1, UpdatedAt: "2026-11-19T15:00"})
	for _, want := range []string{`"class_name":"Bio"`, `"centroid_hz":120`, `"zcr":0.1`, `"note_count":2`, `"confirmed_count":1`} {
		if !strings.Contains(string(pb), want) {
			t.Fatalf("profile missing %s in %s", want, pb)
		}
	}
}

func TestKnowledgeAuditFixes(t *testing.T) {
	// Unknown topic errors (MCP + HTTP share knowledgeSnapshot).
	s, _, _ := newTestServer(t, Config{})
	seedKnowledgeState(t, s)
	if _, err := s.knowledgeSnapshot("bogus", "", "", false); err == nil {
		t.Fatal("unknown topic must error")
	}
	if _, err := s.knowledgeSnapshot("all", strings.Repeat("x", 121), "", false); err == nil {
		t.Fatal("overlong course filter must error")
	}
	// Sanitized profile always emits required TS fields with dense histograms.
	p := sanitizeTeacherProfile(&TeacherClassProfile{ClassName: "Bio", Keywords: map[string]float64{"Mitosis": 2, "zero": 0}, Hours: []float64{9}, Weekdays: []float64{2}})
	if p == nil || p.Keywords == nil || len(p.Hours) != 24 || len(p.Weekdays) != 7 {
		t.Fatalf("dense profile: %+v", p)
	}
	if _, ok := p.Keywords["mitosis"]; !ok {
		t.Fatalf("keywords must be lowercased: %v", p.Keywords)
	}
	if _, ok := p.Keywords["zero"]; ok {
		t.Fatalf("zero-weight keyword must be dropped: %v", p.Keywords)
	}
	b, _ := json.Marshal(p)
	for _, want := range []string{`"keywords"`, `"hours"`, `"weekdays"`, `"note_count"`, `"updated_at"`} {
		if !strings.Contains(string(b), want) {
			t.Fatalf("profile JSON missing %s: %s", want, b)
		}
	}
	// Positional histograms: NaN bin becomes 0 in place, no shift.
	p2 := sanitizeTeacherProfile(&TeacherClassProfile{ClassName: "Bio", Hours: []float64{1, math.NaN(), 3}})
	if p2.Hours[0] != 1 || p2.Hours[1] != 0 || p2.Hours[2] != 3 {
		t.Fatalf("histogram shifted: %v", p2.Hours[:4])
	}
	// Planning context rejects bad dates.
	if _, err := s.toolPlanningContext("not-a-date", 7); err == nil {
		t.Fatal("invalid planning date must error")
	}
	// Explicit clear_knowledge allows intentional wipe.
	h := s.Routes()
	v, cur, _ := s.store.Get()
	fresh := *cur
	fresh.TeacherProfiles = nil
	fresh.CourseContexts = nil
	fresh.ClassNoteNodes = nil
	fresh.ClassNotes = nil
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, httptest.NewRequest("POST", "/api/sync",
		bytes.NewReader(mustJSON(t, map[string]any{"base_version": v, "state": &fresh, "clear_knowledge": true}))))
	if rec.Code != 200 {
		t.Fatalf("clear sync: %d %s", rec.Code, rec.Body)
	}
	_, st, _ := s.store.Get()
	if len(st.TeacherProfiles) != 0 || len(st.CourseContexts) != 0 {
		t.Fatalf("clear_knowledge must wipe: profiles=%d contexts=%d", len(st.TeacherProfiles), len(st.CourseContexts))
	}
}

func TestClassNotesClientIDDedupe(t *testing.T) {
	s, _, _ := newTestServer(t, Config{Token: "owner-secret"})
	h := s.Routes()
	owner := map[string]string{"X-Relay-Token": "owner-secret"}
	uploads := fakeDriveServer(t, s)
	body := `{"class":"Biology","text":"Mitosis lecture.","client_id":"cn-test-1","teacher_profile":{"class_name":"Biology","teacher":"Nguyen","keywords":{"mitosis":2},"note_count":1}}`
	rec := linkedDo(t, h, "POST", "/api/class-notes", owner, body)
	if rec.Code != 200 {
		t.Fatalf("first save: %d %s", rec.Code, rec.Body)
	}
	// Retry (lost response) with same client_id: deduped, no second upload, no double count.
	rec = linkedDo(t, h, "POST", "/api/class-notes", owner, body)
	if rec.Code != 200 || !strings.Contains(rec.Body.String(), `"deduped":true`) {
		t.Fatalf("retry must dedupe: %d %s", rec.Code, rec.Body)
	}
	if len(uploads()) != 1 {
		t.Fatalf("uploads = %d, want 1 (no re-upload)", len(uploads()))
	}
	_, st, _ := s.store.Get()
	if len(st.ClassNotes) != 1 || st.ClassNotes[0].ClientID != "cn-test-1" {
		t.Fatalf("records: %+v", st.ClassNotes)
	}
	if len(st.TeacherProfiles) != 1 || st.TeacherProfiles[0].NoteCount != 1 {
		t.Fatalf("profile double-counted: %+v", st.TeacherProfiles)
	}
	// client_note_id alias also dedupes.
	body2 := `{"class":"Biology","text":"Mitosis lecture.","client_note_id":"cn-test-1"}`
	rec = linkedDo(t, h, "POST", "/api/class-notes", owner, body2)
	if rec.Code != 200 || !strings.Contains(rec.Body.String(), `"deduped":true`) {
		t.Fatalf("alias dedupe: %d %s", rec.Code, rec.Body)
	}
	// Different client_id uploads normally.
	body3 := `{"class":"Biology","text":"Meiosis lecture.","client_id":"cn-test-2"}`
	rec = linkedDo(t, h, "POST", "/api/class-notes", owner, body3)
	if rec.Code != 200 || strings.Contains(rec.Body.String(), `"deduped":true`) {
		t.Fatalf("new client_id must upload: %d %s", rec.Code, rec.Body)
	}
	if len(uploads()) != 2 {
		t.Fatalf("uploads = %d, want 2", len(uploads()))
	}
}

func TestParseCourseTeacherPeriod(t *testing.T) {
	teacher, period := parseCourseTeacherPeriod("P-BIOLOGY - Q2000XX - NGUYEN - Period 04")
	if teacher != "Nguyen" || period != "04" {
		t.Fatalf("got (%q,%q)", teacher, period)
	}
	teacher, period = parseCourseTeacherPeriod("AP Calculus BC")
	if teacher != "" || period != "" {
		t.Fatalf("plain name: (%q,%q)", teacher, period)
	}
	teacher, period = parseCourseTeacherPeriod("CHEM - SMITH - Period 2")
	if teacher != "Smith" || period != "2" {
		t.Fatalf("got (%q,%q)", teacher, period)
	}
}

func TestClassNotesTeacherMetadataAndProfileEndpoint(t *testing.T) {
	s, _, _ := newTestServer(t, Config{Token: "owner-secret"})
	h := s.Routes()
	owner := map[string]string{"X-Relay-Token": "owner-secret"}
	uploads := fakeDriveServer(t, s)

	body := `{"class":"Biology","text":"Mitosis lecture.","teacher":"Nguyen","classification_confidence":0.87,"auto_sent":true,` +
		`"teacher_profile":{"class_name":"Biology","teacher":"Nguyen","subject":"Biology","keywords":{"mitosis":2},"note_count":1},` +
		`"nodes":[{"label":"Mitosis","detail":"cell division"}]}`
	rec := linkedDo(t, h, "POST", "/api/class-notes", owner, body)
	if rec.Code != 200 {
		t.Fatalf("save: %d %s", rec.Code, rec.Body)
	}
	if !strings.Contains(rec.Body.String(), `"teacher":"Nguyen"`) || !strings.Contains(rec.Body.String(), `"classification_confidence":0.87`) {
		t.Fatalf("response missing teacher metadata: %s", rec.Body)
	}
	if !strings.Contains(rec.Body.String(), `"teacher_profile"`) {
		t.Fatalf("response missing merged profile: %s", rec.Body)
	}
	_, st, _ := s.store.Get()
	if len(st.ClassNotes) != 1 || st.ClassNotes[0].Teacher != "Nguyen" || st.ClassNotes[0].ClassificationConfidence != 0.87 || !st.ClassNotes[0].AutoSent || st.ClassNotes[0].NodesCount != 1 {
		t.Fatalf("record metadata: %+v", st.ClassNotes)
	}
	if len(st.TeacherProfiles) != 1 || st.TeacherProfiles[0].Teacher != "Nguyen" {
		t.Fatalf("profile not merged into state: %+v", st.TeacherProfiles)
	}
	// Drive markdown carries metadata (verified via helper; fake rclone only records size).
	md := classNotesMetaMarkdown("Nguyen", 0.87, true)
	if !strings.Contains(md, "Nguyen") || !strings.Contains(md, "0.87") || !strings.Contains(md, "Auto-sent") {
		t.Fatalf("meta markdown: %q", md)
	}
	if len(uploads()) != 1 {
		t.Fatalf("uploads: %v", uploads())
	}

	// Profile endpoint: owner-only, sanitised, merges counts.
	if rec := linkedDo(t, h, "POST", "/api/class-notes/profile", nil, `{"profile":{"class_name":"Biology","teacher":"Nguyen","confirmed_count":1}}`); rec.Code != http.StatusUnauthorized {
		t.Fatalf("profile without token: %d", rec.Code)
	}
	rec = linkedDo(t, h, "POST", "/api/class-notes/profile", owner,
		`{"profile":{"class_name":"Biology","teacher":"Nguyen","confirmed_count":2,"keywords":{"meiosis":1}}}`)
	if rec.Code != 200 {
		t.Fatalf("profile save: %d %s", rec.Code, rec.Body)
	}
	_, st, _ = s.store.Get()
	if len(st.TeacherProfiles) != 1 || st.TeacherProfiles[0].ConfirmedCount != 2 || st.TeacherProfiles[0].Keywords["meiosis"] != 1 {
		t.Fatalf("profile endpoint merge: %+v", st.TeacherProfiles)
	}
	if rec := linkedDo(t, h, "POST", "/api/class-notes/profile", owner, `{"profile":{"keywords":{"x":1}}}`); rec.Code != http.StatusBadRequest {
		t.Fatalf("identity-less profile must 400: %d %s", rec.Code, rec.Body)
	}

	// History + status expose teacher_profiles.
	for _, path := range []string{"/api/class-notes/history", "/api/class-notes/status"} {
		rec := linkedDo(t, h, "GET", path, owner, "")
		if rec.Code != 200 || !strings.Contains(rec.Body.String(), `"teacher_profiles"`) || !strings.Contains(rec.Body.String(), "Nguyen") {
			t.Fatalf("%s missing teacher_profiles: %d %s", path, rec.Code, rec.Body)
		}
	}
}

func TestPostSyncPreservesKnowledge(t *testing.T) {
	s, _, _ := newTestServer(t, Config{})
	h := s.Routes()
	now := s.now()
	_, _, _ = s.store.Update(func(st *State) error {
		st.ClassNotes = []ClassNoteRecord{{ID: "n1", ClassName: "Biology", FileName: "a.md", CreatedAt: now.Format(localLayout)}}
		st.ClassNoteNodes = []ClassNoteNode{{ID: "m1", ClassName: "Biology", Label: "Mitosis"}}
		st.TeacherProfiles = []TeacherClassProfile{{ClassName: "Biology", Teacher: "Nguyen"}}
		st.CourseContexts = []CourseContext{{Course: "Biology", Teacher: "Nguyen", Syllabus: "Cells"}}
		return nil
	})
	v, cur, _ := s.store.Get()
	// Fresh browser: same document but knowledge slices emptied.
	fresh := *cur
	fresh.ClassNotes = nil
	fresh.ClassNoteNodes = nil
	fresh.TeacherProfiles = nil
	fresh.CourseContexts = nil
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, httptest.NewRequest("POST", "/api/sync",
		bytes.NewReader(mustJSON(t, map[string]any{"base_version": v, "state": &fresh}))))
	if rec.Code != 200 {
		t.Fatalf("post sync: %d %s", rec.Code, rec.Body)
	}
	_, st, _ := s.store.Get()
	if len(st.ClassNotes) != 1 || len(st.ClassNoteNodes) != 1 || len(st.TeacherProfiles) != 1 || len(st.CourseContexts) != 1 {
		t.Fatalf("knowledge wiped by empty sync: notes=%d nodes=%d profiles=%d contexts=%d",
			len(st.ClassNotes), len(st.ClassNoteNodes), len(st.TeacherProfiles), len(st.CourseContexts))
	}
	// Non-empty client data still wins.
	v, cur, _ = s.store.Get()
	cur.TeacherProfiles = []TeacherClassProfile{{ClassName: "Chemistry", Teacher: "Smith"}}
	rec = httptest.NewRecorder()
	h.ServeHTTP(rec, httptest.NewRequest("POST", "/api/sync",
		bytes.NewReader(mustJSON(t, map[string]any{"base_version": v, "state": cur}))))
	if rec.Code != 200 {
		t.Fatalf("post sync 2: %d %s", rec.Code, rec.Body)
	}
	_, st, _ = s.store.Get()
	if len(st.TeacherProfiles) != 1 || st.TeacherProfiles[0].ClassName != "Chemistry" {
		t.Fatalf("non-empty client profiles must win: %+v", st.TeacherProfiles)
	}
}

func seedKnowledgeState(t *testing.T, s *Server) {
	t.Helper()
	_, _, err := s.store.Update(func(st *State) error {
		st.CourseContexts = []CourseContext{{
			Course: "Biology", CourseID: "42", Teacher: "Nguyen", Period: "4",
			Syllabus: "Cells and mitosis", CurrentUnit: "Mitosis",
			Modules: []json.RawMessage{json.RawMessage(`"Unit 1"`)}, UpdatedAt: "2026-11-19T15:00",
		}}
		st.TeacherProfiles = []TeacherClassProfile{{
			ClassName: "Biology", Teacher: "Nguyen", Subject: "Biology",
			Keywords: map[string]float64{"mitosis": 3}, NoteCount: 4, ConfirmedCount: 2,
		}}
		st.ClassNotes = []ClassNoteRecord{{
			ID: "n1", ClassName: "Biology", FileName: "bio.md", Teacher: "Nguyen",
			Summary: "Mitosis phases", CreatedAt: "2026-11-19T15:00", Chars: 100,
			ClassificationConfidence: 0.9, NodesCount: 2,
		}}
		st.ClassNoteNodes = []ClassNoteNode{{ID: "m1", ClassName: "Biology", Label: "Mitosis", Detail: "cell division", SeenCount: 3}}
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
}

func TestGetSchoolKnowledgeMCPAndHTTP(t *testing.T) {
	s, _, _ := newTestServer(t, Config{}) // no relay token: MCP reachable loopback-style in tests
	seedKnowledgeState(t, s)
	h := s.Routes()

	// MCP tool (no Canvas token configured -> stored data only, no error).
	sc, isErr := callTool(t, h, "get_school_knowledge", map[string]any{"topic": "all"})
	if isErr {
		t.Fatalf("get_school_knowledge error: %v", sc)
	}
	for _, key := range []string{"school", "course_contexts", "open_homework", "class_notes", "class_note_nodes", "teacher_profiles", "graph", "summary_lines"} {
		if _, ok := sc[key]; !ok {
			t.Fatalf("missing key %q in %v", key, sc)
		}
	}
	ctxs, _ := sc["course_contexts"].([]any)
	if len(ctxs) != 1 {
		t.Fatalf("course_contexts: %v", sc["course_contexts"])
	}
	profs, _ := sc["teacher_profiles"].([]any)
	if len(profs) != 1 {
		t.Fatalf("teacher_profiles: %v", sc["teacher_profiles"])
	}
	// Topic + course filter narrows.
	sc, isErr = callTool(t, h, "get_school_knowledge", map[string]any{"topic": "teachers", "course": "biology"})
	if isErr {
		t.Fatalf("teachers topic: %v", sc)
	}
	if _, ok := sc["teacher_profiles"]; !ok {
		t.Fatalf("teachers topic missing profiles: %v", sc)
	}
	if _, ok := sc["school"]; ok {
		t.Fatalf("teachers topic must not include school section: %v", sc)
	}
	sc, _ = callTool(t, h, "get_school_knowledge", map[string]any{"topic": "teachers", "course": "chemistry"})
	if profs, _ := sc["teacher_profiles"].([]any); len(profs) != 0 {
		t.Fatalf("course filter must exclude Biology profile: %v", sc["teacher_profiles"])
	}

	// tools/list advertises the tool as read-only.
	_, out := rpc(t, h, `{"jsonrpc":"2.0","id":1,"method":"tools/list","params":{}}`)
	raw, _ := json.Marshal(out)
	if !strings.Contains(string(raw), "get_school_knowledge") {
		t.Fatalf("tools/list missing get_school_knowledge: %s", raw)
	}

	// HTTP snapshot: with no relay token configured the loopback guard applies;
	// exercise the handler through a token-configured server for the auth check.
	s2, _, _ := newTestServer(t, Config{Token: "owner-secret"})
	seedKnowledgeState(t, s2)
	h2 := s2.Routes()
	if rec := linkedDo(t, h2, "GET", "/api/knowledge", nil, ""); rec.Code != http.StatusUnauthorized {
		t.Fatalf("knowledge without token: %d", rec.Code)
	}
	rec := linkedDo(t, h2, "GET", "/api/knowledge?course=biology", map[string]string{"X-Relay-Token": "owner-secret"}, "")
	if rec.Code != 200 {
		t.Fatalf("knowledge: %d %s", rec.Code, rec.Body)
	}
	var snap map[string]any
	if err := json.Unmarshal(rec.Body.Bytes(), &snap); err != nil {
		t.Fatal(err)
	}
	for _, key := range []string{"school", "course_contexts", "class_notes", "teacher_profiles", "graph"} {
		if _, ok := snap[key]; !ok {
			t.Fatalf("snapshot missing %q: %s", key, rec.Body)
		}
	}
	if !strings.Contains(rec.Body.String(), "Nguyen") || !strings.Contains(rec.Body.String(), "Mitosis") {
		t.Fatalf("snapshot missing teacher/unit: %s", rec.Body)
	}
}

func TestStudyGraphIndexesKnowledge(t *testing.T) {
	s, _, _ := newTestServer(t, Config{})
	seedKnowledgeState(t, s)
	_, st, _ := s.store.Get()
	g := BuildStudyGraph(st, s.now())
	kinds := map[string]bool{}
	labels := ""
	for _, n := range g.Nodes {
		kinds[n.Kind] = true
		labels += n.Label + " " + n.Detail + " "
	}
	for _, want := range []string{"class_note", "teacher", "course"} {
		if !kinds[want] {
			t.Fatalf("graph missing kind %q (kinds=%v)", want, kinds)
		}
	}
	for _, want := range []string{"Nguyen", "Mitosis", "Biology"} {
		if !strings.Contains(labels, want) {
			t.Fatalf("graph labels missing %q: %s", want, labels)
		}
	}
	rep := QueryStudyGraph(st, s.now(), "Nguyen mitosis", 400)
	if len(rep.QueryHits) == 0 {
		t.Fatal("query_study_graph-style query returned no hits for knowledge")
	}
}

func TestPlanningContextIncludesClassLines(t *testing.T) {
	s, _, _ := newTestServer(t, Config{})
	seedKnowledgeState(t, s)
	h := s.Routes()
	sc, isErr := callTool(t, h, "get_planning_context", map[string]any{})
	if isErr {
		t.Fatalf("planning context: %v", sc)
	}
	lines, _ := sc["class_context_lines"].([]any)
	if len(lines) == 0 {
		t.Fatalf("planning context missing class_context_lines: %v", sc)
	}
	if _, ok := sc["recent_class_notes"]; !ok {
		t.Fatalf("planning context missing recent_class_notes")
	}
	sc, isErr = callTool(t, h, "get_daily_briefing", map[string]any{})
	if isErr {
		t.Fatalf("daily briefing: %v", sc)
	}
	if _, ok := sc["class_context_lines"]; !ok {
		t.Fatalf("daily briefing missing class_context_lines: %v", sc)
	}
}
