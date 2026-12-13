package main

import (
	"fmt"
	"math"
	"slices"
	"sort"
	"strings"
	"time"
)

// StudyGraphNode is one vertex in the server-side study knowledge graph.
type StudyGraphNode struct {
	ID          string  `json:"id"`
	Label       string  `json:"label"`
	Kind        string  `json:"kind"` // subject|concept|worksheet|task|weakness|goal|session
	Subject     string  `json:"subject,omitempty"`
	Weight      float64 `json:"weight"`
	Detail      string  `json:"detail,omitempty"`
	TaskID      string  `json:"task_id,omitempty"`
	WorksheetID string  `json:"worksheet_id,omitempty"`
}

// StudyGraphEdge is one typed, provenance-tagged link between two study graph nodes.
type StudyGraphEdge struct {
	Source     string  `json:"source"`
	Target     string  `json:"target"`
	Relation   string  `json:"relation"`
	Confidence string  `json:"confidence"` // EXTRACTED|INFERRED
	Score      float64 `json:"score"`
}

// StudyGraphBridge is a ranked multi-hop path from a weakness/signal through a concept/subject to an actionable worksheet or task.
type StudyGraphBridge struct {
	Summary     string   `json:"summary"`
	Subject     string   `json:"subject"`
	Concept     string   `json:"concept,omitempty"`
	TaskID      string   `json:"task_id,omitempty"`
	WorksheetID string   `json:"worksheet_id,omitempty"`
	Score       float64  `json:"score"`
	Hops        []string `json:"hops"`
}

// StudyGraphStats summarizes counts and provenance balance of the graph.
type StudyGraphStats struct {
	NodeCount      int `json:"node_count"`
	EdgeCount      int `json:"edge_count"`
	ExtractedEdges int `json:"extracted_edges"`
	InferredEdges  int `json:"inferred_edges"`
	WeaknessCount  int `json:"weakness_count"`
	ConceptCount   int `json:"concept_count"`
}

// StudyGraphReport is the JSON payload returned by QueryStudyGraph and GET /api/study-graph.
type StudyGraphReport struct {
	Stats        StudyGraphStats    `json:"stats"`
	SummaryLines []string           `json:"summary_lines"`
	QueryHits    []StudyGraphNode   `json:"query_hits,omitempty"`
	TopBridges   []StudyGraphBridge `json:"top_bridges"`
	Nodes        []StudyGraphNode   `json:"nodes,omitempty"`
	Edges        []StudyGraphEdge   `json:"edges,omitempty"`
}

type studyAdjEntry struct {
	edge  StudyGraphEdge
	other int
}

// StudyGraph holds the materialized nodes, edges, bridges, stats, and adjacency list.
type StudyGraph struct {
	Nodes      []StudyGraphNode
	Edges      []StudyGraphEdge
	TopBridges []StudyGraphBridge
	Stats      StudyGraphStats

	nodeIdx map[string]int
	edgeSet map[string]int
	adj     [][]studyAdjEntry
}

type conceptRule struct {
	Slug     string
	Label    string
	Subject  string
	Core     bool
	Keywords []string
}

type prereqRule struct {
	From string
	To   string
	Core bool
}

var studyConceptRules = []conceptRule{
	// Math / AIME / Calculus
	{Slug: "modular_arithmetic", Label: "Modular Arithmetic", Subject: "AIME", Core: true, Keywords: []string{"modular", "modulo", "congruence", "fermat", "totient", "remainder"}},
	{Slug: "crt", Label: "Chinese Remainder Theorem", Subject: "AIME", Core: true, Keywords: []string{"crt", "chinese remainder"}},
	{Slug: "diophantine", Label: "Diophantine Equations", Subject: "AIME", Core: true, Keywords: []string{"diophantine", "pell", "bezout", "integer solution"}},
	{Slug: "counting", Label: "Counting & Combinatorics", Subject: "AIME", Core: true, Keywords: []string{"counting", "combinatoric", "permutation", "combination", "bijection", "pigeonhole", "inclusion-exclusion"}},
	{Slug: "probability", Label: "Probability", Subject: "AIME", Core: true, Keywords: []string{"probability", "conditional", "bayes", "random"}},
	{Slug: "expected_value", Label: "Expected Value", Subject: "AIME", Core: true, Keywords: []string{"expected value", "expectation", "linearity of expectation"}},
	{Slug: "polynomials", Label: "Polynomials", Subject: "AIME", Keywords: []string{"polynomial", "roots of unity"}},
	{Slug: "vieta", Label: "Vieta's Formulas", Subject: "AIME", Keywords: []string{"vieta", "symmetric sum"}},
	{Slug: "sequences", Label: "Sequences & Series", Subject: "AIME", Keywords: []string{"sequence", "series", "telescoping"}},
	{Slug: "recurrences", Label: "Recurrence Relations", Subject: "AIME", Keywords: []string{"recurrence", "fibonacci", "characteristic equation"}},
	{Slug: "triangles", Label: "Triangle Geometry", Subject: "AIME", Keywords: []string{"triangle", "ceva", "menelaus", "incenter", "circumcenter"}},
	{Slug: "circles_pop", Label: "Circles & Power of a Point", Subject: "AIME", Keywords: []string{"circle", "power of a point", "radical axis", "cyclic"}},
	{Slug: "limits_derivatives", Label: "Limits & Derivatives", Subject: "SCHOOL", Keywords: []string{"limit", "derivative", "differentiation", "chain rule", "related rates"}},
	{Slug: "integration", Label: "Integration & Series", Subject: "SCHOOL", Keywords: []string{"integral", "integration", "antiderivative", "riemann", "taylor", "maclaurin", "differential equation"}},

	// Physics
	{Slug: "kinematics", Label: "Kinematics", Subject: "PHYSICS", Core: true, Keywords: []string{"kinematic", "projectile", "velocity", "acceleration", "free fall"}},
	{Slug: "newton_laws", Label: "Newton's Laws & Forces", Subject: "PHYSICS", Keywords: []string{"newton", "free-body", "free body", "friction", "tension", "force"}},
	{Slug: "work_energy", Label: "Work & Energy", Subject: "PHYSICS", Keywords: []string{"kinetic energy", "potential energy", "conservation of energy", "work-energy"}},
	{Slug: "momentum", Label: "Momentum & Collisions", Subject: "PHYSICS", Core: true, Keywords: []string{"momentum", "impulse", "collision", "center of mass"}},
	{Slug: "rotational_torque", Label: "Rotational Torque & Dynamics", Subject: "PHYSICS", Core: true, Keywords: []string{"torque", "rotational", "angular momentum", "moment of inertia", "rolling"}},

	// CS / USAAIO
	{Slug: "linear_algebra", Label: "Linear Algebra", Subject: "USAAIO", Core: true, Keywords: []string{"linear algebra", "matrix", "matrices", "eigenvalue", "eigenvector", "svd", "dot product", "vector space"}},
	{Slug: "backprop", Label: "Backpropagation & Gradients", Subject: "USAAIO", Core: true, Keywords: []string{"backprop", "backpropagation", "gradient", "autograd", "loss function"}},
	{Slug: "neural_nets", Label: "Neural Networks", Subject: "USAAIO", Keywords: []string{"neural net", "mlp", "cnn", "activation", "dropout", "batch norm"}},
	{Slug: "transformers", Label: "Transformers & Attention", Subject: "USAAIO", Core: true, Keywords: []string{"transformer", "attention", "self-attention", "multi-head", "positional encoding", "softmax"}},
	{Slug: "python_numpy", Label: "Python & PyTorch", Subject: "USAAIO", Keywords: []string{"numpy", "pytorch", "tensor", "vectoriz"}},
	{Slug: "graphs_dp", Label: "Graphs & Dynamic Programming", Subject: "USAAIO", Keywords: []string{"dynamic programming", "dijkstra", "shortest path", "graph algorithm"}},

	// Humanities / Economics
	{Slug: "macro_policy", Label: "Macroeconomic Policy", Subject: "SCHOOL", Keywords: []string{"macro", "fiscal", "monetary", "gdp", "inflation", "federal reserve"}},
	{Slug: "fx_capital_flows", Label: "FX & Capital Flows", Subject: "SCHOOL", Keywords: []string{"exchange rate", "capital flow", "balance of payments", "forex"}},
	{Slug: "rhetoric_thesis", Label: "Rhetoric & Essay Synthesis", Subject: "SCHOOL", Keywords: []string{"rhetoric", "synthesis", "argument", "thesis", "essay"}},
}

var studyPrereqRules = []prereqRule{
	{From: "modular_arithmetic", To: "crt", Core: true},
	{From: "crt", To: "diophantine", Core: true},
	{From: "counting", To: "probability", Core: true},
	{From: "probability", To: "expected_value", Core: true},
	{From: "kinematics", To: "momentum", Core: true},
	{From: "momentum", To: "rotational_torque", Core: true},
	{From: "linear_algebra", To: "backprop", Core: true},
	{From: "backprop", To: "transformers", Core: true},
	{From: "polynomials", To: "vieta"},
	{From: "sequences", To: "recurrences"},
	{From: "triangles", To: "circles_pop"},
	{From: "limits_derivatives", To: "integration"},
	{From: "kinematics", To: "newton_laws"},
	{From: "newton_laws", To: "work_energy"},
	{From: "work_energy", To: "momentum"},
	{From: "backprop", To: "neural_nets"},
	{From: "neural_nets", To: "transformers"},
	{From: "macro_policy", To: "fx_capital_flows"},
}

var studyStopWords = map[string]bool{
	"the": true, "a": true, "an": true, "and": true, "or": true, "in": true,
	"of": true, "to": true, "for": true, "my": true, "on": true, "with": true,
	"is": true, "are": true, "what": true, "how": true, "should": true, "i": true,
}

func sgSlug(s string) string {
	s = strings.ToLower(strings.TrimSpace(s))
	var b strings.Builder
	prevDash := false
	for _, r := range s {
		if (r >= 'a' && r <= 'z') || (r >= '0' && r <= '9') {
			b.WriteRune(r)
			prevDash = false
		} else if !prevDash && b.Len() > 0 {
			b.WriteByte('_')
			prevDash = true
		}
	}
	return strings.Trim(b.String(), "_")
}

func (g *StudyGraph) addNode(n StudyGraphNode) int {
	if idx, ok := g.nodeIdx[n.ID]; ok {
		cur := &g.Nodes[idx]
		if n.Weight > cur.Weight {
			cur.Weight = n.Weight
		}
		if cur.Subject == "" && n.Subject != "" {
			cur.Subject = n.Subject
		}
		if cur.Detail == "" && n.Detail != "" {
			cur.Detail = n.Detail
		}
		if cur.TaskID == "" && n.TaskID != "" {
			cur.TaskID = n.TaskID
		}
		if cur.WorksheetID == "" && n.WorksheetID != "" {
			cur.WorksheetID = n.WorksheetID
		}
		return idx
	}
	idx := len(g.Nodes)
	g.Nodes = append(g.Nodes, n)
	g.adj = append(g.adj, nil)
	g.nodeIdx[n.ID] = idx
	return idx
}

func (g *StudyGraph) addEdge(e StudyGraphEdge) {
	if e.Source == "" || e.Target == "" || e.Source == e.Target {
		return
	}
	srcIdx, ok1 := g.nodeIdx[e.Source]
	dstIdx, ok2 := g.nodeIdx[e.Target]
	if !ok1 || !ok2 {
		return
	}
	key := e.Source + "|" + e.Relation + "|" + e.Target
	if existingIdx, ok := g.edgeSet[key]; ok {
		cur := &g.Edges[existingIdx]
		if (e.Confidence == "EXTRACTED" && cur.Confidence != "EXTRACTED") || e.Score > cur.Score {
			*cur = e
			// Update matching entries in adj lists to remove stale pre-upgrade data
			for i := range g.adj[srcIdx] {
				entry := &g.adj[srcIdx][i]
				if entry.other == dstIdx && entry.edge.Source == e.Source && entry.edge.Relation == e.Relation && entry.edge.Target == e.Target {
					entry.edge = *cur
				}
			}
			for i := range g.adj[dstIdx] {
				entry := &g.adj[dstIdx][i]
				if entry.other == srcIdx && entry.edge.Source == e.Source && entry.edge.Relation == e.Relation && entry.edge.Target == e.Target {
					entry.edge = *cur
				}
			}
		}
		return
	}
	edgeIdx := len(g.Edges)
	g.Edges = append(g.Edges, e)
	g.edgeSet[key] = edgeIdx
	g.adj[srcIdx] = append(g.adj[srcIdx], studyAdjEntry{edge: e, other: dstIdx})
	g.adj[dstIdx] = append(g.adj[dstIdx], studyAdjEntry{edge: e, other: srcIdx})
}

func matchConcepts(text string) []conceptRule {
	low := " " + strings.ToLower(text) + " "
	var hits []conceptRule
	for _, rule := range studyConceptRules {
		matched := strings.Contains(low, strings.ReplaceAll(rule.Slug, "_", " "))
		if !matched {
			for _, kw := range rule.Keywords {
				if strings.Contains(low, kw) {
					matched = true
					break
				}
			}
		}
		if matched {
			hits = append(hits, rule)
		}
	}
	return hits
}

func inferBucketKey(raw, text string, buckets []Bucket) string {
	up := strings.ToUpper(strings.TrimSpace(raw))
	for _, b := range buckets {
		if strings.EqualFold(b.Key, up) {
			return b.Key
		}
	}
	combined := strings.ToLower(raw + " " + text)
	switch {
	case strings.Contains(combined, "aime") || strings.Contains(combined, "think academy") || strings.Contains(combined, "amc"):
		return "AIME"
	case strings.Contains(combined, "usaaio") || strings.Contains(combined, "pytorch") || strings.Contains(combined, "transformer") || strings.Contains(combined, "backprop"):
		return "USAAIO"
	case strings.Contains(combined, "physics") || strings.Contains(combined, "torque") || strings.Contains(combined, "kinematic") || strings.Contains(combined, "momentum"):
		return "PHYSICS"
	case strings.Contains(combined, "research") || strings.Contains(combined, "isef") || strings.Contains(combined, "synopsys"):
		return "RESEARCH"
	case strings.Contains(combined, "act "):
		return "ACT"
	}
	for _, b := range buckets {
		if b.Key != "" && strings.Contains(combined, strings.ToLower(b.Key)) {
			return b.Key
		}
	}
	return ""
}

func ensureSubjectNode(g *StudyGraph, rawSubject, label string, weight float64, detail string, buckets []Bucket) string {
	slug := sgSlug(rawSubject)
	if slug == "" {
		return ""
	}
	id := "subject:" + slug
	if label == "" {
		label = rawSubject
	}
	g.addNode(StudyGraphNode{
		ID:      id,
		Label:   label,
		Kind:    "subject",
		Subject: rawSubject,
		Weight:  weight,
		Detail:  detail,
	})
	if bKey := inferBucketKey(rawSubject, label, buckets); bKey != "" && !strings.EqualFold(bKey, rawSubject) {
		bID := "subject:" + sgSlug(bKey)
		if _, ok := g.nodeIdx[bID]; !ok {
			g.addNode(StudyGraphNode{
				ID:      bID,
				Label:   bKey,
				Kind:    "subject",
				Subject: bKey,
				Weight:  2.0,
			})
		}
		g.addEdge(StudyGraphEdge{
			Source:     id,
			Target:     bID,
			Relation:   "belongs_to",
			Confidence: "INFERRED",
			Score:      0.85,
		})
	}
	return id
}

func ensureConceptNode(g *StudyGraph, rule conceptRule) string {
	id := "concept:" + rule.Slug
	g.addNode(StudyGraphNode{
		ID:      id,
		Label:   rule.Label,
		Kind:    "concept",
		Subject: rule.Subject,
		Weight:  2.0,
	})
	if rule.Subject != "" {
		subID := "subject:" + sgSlug(rule.Subject)
		if _, ok := g.nodeIdx[subID]; ok {
			g.addEdge(StudyGraphEdge{
				Source:     id,
				Target:     subID,
				Relation:   "belongs_to",
				Confidence: "INFERRED",
				Score:      0.8,
			})
		}
	}
	return id
}

// BuildStudyGraph builds the live knowledge graph from State at time now.
func BuildStudyGraph(st *State, now time.Time) *StudyGraph {
	g := &StudyGraph{
		Nodes:      []StudyGraphNode{},
		Edges:      []StudyGraphEdge{},
		TopBridges: []StudyGraphBridge{},
		nodeIdx:    map[string]int{},
		edgeSet:    map[string]int{},
	}
	if st == nil {
		return g
	}

	// 1. Buckets -> Subject nodes
	for _, b := range st.Buckets {
		if strings.TrimSpace(b.Key) == "" {
			continue
		}
		label := b.Name
		if label == "" {
			label = b.Key
		}
		w := float64(b.Load)
		if w < 1 {
			w = 2
		}
		if b.TargetHours > 0 && b.LoggedMinutes < b.TargetHours*30 {
			w += 1.0
		}
		detail := ""
		if b.TargetHours > 0 {
			detail = fmt.Sprintf("%.1fh / %.1fh target", b.LoggedMinutes/60.0, b.TargetHours)
		}
		ensureSubjectNode(g, b.Key, label, w, detail, st.Buckets)
	}

	// 2. Core STEM concept nodes + prerequisite chains
	ruleBySlug := map[string]conceptRule{}
	for _, r := range studyConceptRules {
		ruleBySlug[r.Slug] = r
		if r.Core {
			ensureConceptNode(g, r)
		}
	}

	// 3. Worksheets
	wsConcepts := map[string][]string{}
	for _, w := range st.Worksheets {
		if strings.TrimSpace(w.ID) == "" || strings.TrimSpace(w.Title) == "" {
			continue
		}
		subj := w.Track
		if subj == "" {
			subj = w.Course
		}
		if subj == "" {
			subj = inferBucketKey("", w.Title+" "+w.Subtitle, st.Buckets)
		}
		subID := ""
		if subj != "" {
			subID = ensureSubjectNode(g, subj, subj, 2.5, "", st.Buckets)
		}
		wt := 2.5
		if len(w.Problems) > 0 {
			wt += 0.5
		}
		detail := w.Subtitle
		if detail == "" && len(w.Problems) > 0 {
			detail = fmt.Sprintf("%d problems", len(w.Problems))
		}
		wNodeID := "worksheet:" + w.ID
		g.addNode(StudyGraphNode{
			ID:          wNodeID,
			Label:       w.Title,
			Kind:        "worksheet",
			Subject:     subj,
			Weight:      wt,
			Detail:      detail,
			TaskID:      w.AssignedTaskID,
			WorksheetID: w.ID,
		})
		if subID != "" {
			g.addEdge(StudyGraphEdge{Source: wNodeID, Target: subID, Relation: "belongs_to", Confidence: "EXTRACTED", Score: 0.95})
		}
		text := w.Title + " " + w.Subtitle + " " + w.Track + " " + w.Course
		if len(w.Content) > 0 {
			snippet := w.Content
			if len([]rune(snippet)) > 800 {
				snippet = truncateRunes(snippet, 800)
			}
			text += " " + snippet
		}
		for i, p := range w.Problems {
			if i >= 6 {
				break
			}
			text += " " + p.Prompt
		}
		for _, c := range matchConcepts(text) {
			cID := ensureConceptNode(g, c)
			wsConcepts[wNodeID] = append(wsConcepts[wNodeID], cID)
			g.addEdge(StudyGraphEdge{Source: wNodeID, Target: cID, Relation: "covers_concept", Confidence: "INFERRED", Score: 0.85})
		}
	}

	// 4. Open non-classwork Tasks
	taskByID := map[string]Task{}
	courseConcepts := map[string][]string{}
	for _, t := range st.Tasks {
		if t.Status != "open" || t.DeletedAt > 0 || t.WorkMode == "classwork" {
			continue
		}
		taskByID[t.ID] = t
		subj := t.Course
		if subj == "" {
			subj = inferBucketKey("", t.Title+" "+t.Description, st.Buckets)
		}
		subID := ""
		if subj != "" {
			subID = ensureSubjectNode(g, subj, subj, 2.5, "", st.Buckets)
		}
		wt := 2.0 + float64(t.CognitiveLoad)*0.4
		if t.Priority == "high" {
			wt += 1.2
		}
		if t.DueAt != "" {
			if dt, err := parseLocal(t.DueAt, now.Location()); err == nil {
				hrs := dt.Sub(now).Hours()
				if hrs <= 48 {
					wt += 1.2
				}
			}
		}
		detail := ""
		if t.DueAt != "" {
			detail = "due " + strings.ReplaceAll(t.DueAt, "T", " ")
		}
		if t.EstMinutes > 0 {
			if detail != "" {
				detail += " · "
			}
			detail += fmt.Sprintf("%dm", t.EstMinutes)
		}
		tNodeID := "task:" + t.ID
		g.addNode(StudyGraphNode{
			ID:          tNodeID,
			Label:       t.Title,
			Kind:        "task",
			Subject:     subj,
			Weight:      wt,
			Detail:      detail,
			TaskID:      t.ID,
			WorksheetID: t.WorksheetID,
		})
		if subID != "" {
			g.addEdge(StudyGraphEdge{Source: tNodeID, Target: subID, Relation: "belongs_to", Confidence: "EXTRACTED", Score: 0.95})
		}
		if t.WorksheetID != "" {
			g.addEdge(StudyGraphEdge{Source: tNodeID, Target: "worksheet:" + t.WorksheetID, Relation: "linked_worksheet", Confidence: "EXTRACTED", Score: 1.0})
		}
		for _, c := range matchConcepts(t.Title + " " + t.Description + " " + t.Course) {
			cID := ensureConceptNode(g, c)
			g.addEdge(StudyGraphEdge{Source: tNodeID, Target: cID, Relation: "practices", Confidence: "INFERRED", Score: 0.85})
			if subj != "" {
				courseConcepts[normCourseName(subj)] = append(courseConcepts[normCourseName(subj)], cID)
			}
		}
	}
	// Link worksheets whose AssignedTaskID points to an open task
	for _, w := range st.Worksheets {
		if w.AssignedTaskID != "" {
			g.addEdge(StudyGraphEdge{Source: "task:" + w.AssignedTaskID, Target: "worksheet:" + w.ID, Relation: "linked_worksheet", Confidence: "EXTRACTED", Score: 1.0})
		}
	}

	// 5. ProblemLogs -> Weakness nodes + Concept nodes
	type probAgg struct {
		bucket    string
		topic     string
		attempted int
		solved    int
		errType   string
	}
	aggMap := map[string]*probAgg{}
	for _, p := range st.Problems {
		if p.Attempted <= 0 {
			continue
		}
		b := strings.ToUpper(strings.TrimSpace(p.Bucket))
		if b == "" {
			b = inferBucketKey("", p.Topic, st.Buckets)
		}
		k := b + "|" + strings.ToLower(strings.TrimSpace(p.Topic))
		cur := aggMap[k]
		if cur == nil {
			cur = &probAgg{bucket: b, topic: p.Topic}
			aggMap[k] = cur
		}
		cur.attempted += p.Attempted
		cur.solved += p.Solved
		if p.ErrorType != "" {
			cur.errType = p.ErrorType
		}
	}
	for _, a := range aggMap {
		acc := float64(a.solved) / float64(a.attempted)
		if acc >= 0.75 && !(acc < 0.80 && a.errType != "") {
			continue
		}
		subID := ""
		if a.bucket != "" {
			subID = ensureSubjectNode(g, a.bucket, a.bucket, 3.0, "", st.Buckets)
		}
		wID := "weakness:prob:" + sgSlug(a.bucket+"_"+a.topic)
		detail := fmt.Sprintf("%d/%d solved", a.solved, a.attempted)
		if a.errType != "" {
			detail += " (" + a.errType + ")"
		}
		g.addNode(StudyGraphNode{
			ID:      wID,
			Label:   fmt.Sprintf("Weak topic: %s (%.0f%%)", a.topic, acc*100),
			Kind:    "weakness",
			Subject: a.bucket,
			Weight:  3.5 + (1.0-acc)*4.0,
			Detail:  detail,
		})
		if subID != "" {
			g.addEdge(StudyGraphEdge{Source: wID, Target: subID, Relation: "weakness_in", Confidence: "EXTRACTED", Score: 0.95})
		}
		matched := matchConcepts(a.topic + " " + a.bucket)
		if len(matched) > 0 {
			for _, c := range matched {
				cID := ensureConceptNode(g, c)
				g.addEdge(StudyGraphEdge{Source: wID, Target: cID, Relation: "weakness_in", Confidence: "EXTRACTED", Score: 0.95})
			}
		} else if slug := sgSlug(a.topic); slug != "" {
			cID := "concept:" + slug
			g.addNode(StudyGraphNode{
				ID:      cID,
				Label:   a.topic,
				Kind:    "concept",
				Subject: a.bucket,
				Weight:  2.5,
			})
			if subID != "" {
				g.addEdge(StudyGraphEdge{Source: cID, Target: subID, Relation: "belongs_to", Confidence: "INFERRED", Score: 0.8})
			}
			g.addEdge(StudyGraphEdge{Source: wID, Target: cID, Relation: "weakness_in", Confidence: "EXTRACTED", Score: 0.95})
		}
	}

	// 6. Grades -> Slipping / below-target Weakness nodes
	for _, gf := range courseGradeFocusMap(st, now) {
		if gf.Level != "focus" && gf.Level != "watch" && gf.Gap < 2 && gf.Trend > -2 {
			continue
		}
		subID := ensureSubjectNode(g, gf.Course, gf.Course, 3.5, "", st.Buckets)
		wID := "weakness:grade:" + sgSlug(gf.Course)
		detail := fmt.Sprintf("%.1f%% vs %.0f%% target", gf.Score, gf.Target)
		if gf.Trend <= -1 {
			detail += fmt.Sprintf(", trend %.1f", gf.Trend)
		}
		g.addNode(StudyGraphNode{
			ID:      wID,
			Label:   fmt.Sprintf("Slipping grade in %s (%.1f%%)", gf.Course, gf.Score),
			Kind:    "weakness",
			Subject: gf.Course,
			Weight:  3.5 + math.Min(4.0, gf.Gap*0.4+math.Max(0, -gf.Trend)*0.5),
			Detail:  detail,
		})
		g.addEdge(StudyGraphEdge{Source: wID, Target: subID, Relation: "weakness_in", Confidence: "EXTRACTED", Score: 0.95})
		if bKey := inferBucketKey(gf.Course, "", st.Buckets); bKey != "" && !strings.EqualFold(bKey, gf.Course) {
			bSubID := ensureSubjectNode(g, bKey, bKey, 3.0, "", st.Buckets)
			g.addEdge(StudyGraphEdge{Source: wID, Target: bSubID, Relation: "weakness_in", Confidence: "INFERRED", Score: 0.85})
		}
		for _, cID := range courseConcepts[normCourseName(gf.Course)] {
			g.addEdge(StudyGraphEdge{Source: wID, Target: cID, Relation: "weakness_in", Confidence: "INFERRED", Score: 0.78})
		}
	}

	// 7. Flags (missing / zero Canvas work)
	for _, fl := range openFlags(st) {
		subID := ""
		if fl.Course != "" {
			subID = ensureSubjectNode(g, fl.Course, fl.Course, 3.0, "", st.Buckets)
		}
		wID := "weakness:flag:" + fl.ID
		wt := 4.0 + math.Min(3.0, fl.Points/20.0)
		if fl.CanSubmit {
			wt += 0.5
		}
		g.addNode(StudyGraphNode{
			ID:      wID,
			Label:   fmt.Sprintf("%s: %s (%.0f pts)", strings.ToUpper(fl.Kind), fl.Title, fl.Points),
			Kind:    "weakness",
			Subject: fl.Course,
			Weight:  wt,
			Detail:  fmt.Sprintf("kind=%s can_submit=%v", fl.Kind, fl.CanSubmit),
			TaskID:  fl.TaskID,
		})
		if subID != "" {
			g.addEdge(StudyGraphEdge{Source: wID, Target: subID, Relation: "weakness_in", Confidence: "EXTRACTED", Score: 0.95})
		}
		if fl.TaskID != "" {
			g.addEdge(StudyGraphEdge{Source: wID, Target: "task:" + fl.TaskID, Relation: "practices", Confidence: "EXTRACTED", Score: 0.95})
		}
		for _, c := range matchConcepts(fl.Title + " " + fl.Course) {
			cID := ensureConceptNode(g, c)
			g.addEdge(StudyGraphEdge{Source: wID, Target: cID, Relation: "weakness_in", Confidence: "INFERRED", Score: 0.85})
		}
	}

	// 8. Sessions + Subtimers (review or >= 720s slow splits)
	startSess := 0
	if len(st.Sessions) > 40 {
		startSess = len(st.Sessions) - 40
	}
	for idx, sess := range st.Sessions {
		hasSlow := slices.ContainsFunc(sess.Subtimers, func(sub Subtimer) bool {
			return sub.Status == "review" || sub.ElapsedSec >= 720
		})
		if idx < startSess && !hasSlow {
			continue
		}
		sessKey := sess.ID
		if sessKey == "" {
			sessKey = fmt.Sprintf("s%d", idx)
		}
		subj := sess.Bucket
		if subj == "" && sess.TaskID != "" {
			if tk, ok := taskByID[sess.TaskID]; ok {
				subj = tk.Course
			}
		}
		subID := ""
		if subj != "" {
			subID = ensureSubjectNode(g, subj, subj, 2.5, "", st.Buckets)
		}
		sNodeID := "session:" + sessKey
		sLabel := fmt.Sprintf("%s session (%.0fm)", subj, sess.ActualMin)
		if subj == "" {
			sLabel = fmt.Sprintf("Study session (%.0fm)", sess.ActualMin)
		}
		g.addNode(StudyGraphNode{
			ID:      sNodeID,
			Label:   sLabel,
			Kind:    "session",
			Subject: subj,
			Weight:  math.Min(5.0, math.Max(1.0, sess.ActualMin/20.0)),
			Detail:  strings.TrimSpace(sess.Outcome + " " + sess.Note),
			TaskID:  sess.TaskID,
		})
		if subID != "" {
			g.addEdge(StudyGraphEdge{Source: sNodeID, Target: subID, Relation: "belongs_to", Confidence: "EXTRACTED", Score: 0.90})
		}
		if sess.TaskID != "" {
			g.addEdge(StudyGraphEdge{Source: sNodeID, Target: "task:" + sess.TaskID, Relation: "practices", Confidence: "EXTRACTED", Score: 0.95})
		}
		for _, c := range matchConcepts(sess.Note + " " + subj) {
			cID := ensureConceptNode(g, c)
			g.addEdge(StudyGraphEdge{Source: sNodeID, Target: cID, Relation: "covers_concept", Confidence: "INFERRED", Score: 0.80})
		}
		for sIdx, sub := range sess.Subtimers {
			if sub.Status != "review" && sub.ElapsedSec < 720 {
				continue
			}
			subKey := sub.ID
			if subKey == "" {
				subKey = fmt.Sprintf("p%d", sIdx)
			}
			wID := "weakness:subtimer:" + sgSlug(sessKey+"_"+subKey)
			mins := math.Round(sub.ElapsedSec / 60.0)
			tag := "Slow split"
			if sub.Status == "review" {
				tag = "Review split"
			}
			wt := 4.0 + math.Min(2.5, sub.ElapsedSec/900.0)
			if sub.Status == "review" {
				wt += 0.8
			}
			g.addNode(StudyGraphNode{
				ID:      wID,
				Label:   fmt.Sprintf("%s: %s (%.0fm)", tag, sub.Label, mins),
				Kind:    "weakness",
				Subject: subj,
				Weight:  wt,
				Detail:  fmt.Sprintf("status=%s elapsed=%.0fs", sub.Status, sub.ElapsedSec),
				TaskID:  sess.TaskID,
			})
			g.addEdge(StudyGraphEdge{Source: wID, Target: sNodeID, Relation: "slow_split_on", Confidence: "EXTRACTED", Score: 0.90})
			if subID != "" {
				g.addEdge(StudyGraphEdge{Source: wID, Target: subID, Relation: "weakness_in", Confidence: "EXTRACTED", Score: 0.85})
			}
			if sess.TaskID != "" {
				g.addEdge(StudyGraphEdge{Source: wID, Target: "task:" + sess.TaskID, Relation: "weakness_in", Confidence: "INFERRED", Score: 0.85})
			}
			for _, c := range matchConcepts(sub.Label + " " + sess.Note + " " + subj) {
				cID := ensureConceptNode(g, c)
				g.addEdge(StudyGraphEdge{Source: wID, Target: cID, Relation: "weakness_in", Confidence: "INFERRED", Score: 0.85})
			}
		}
	}

	// 9. Goals
	for i, goal := range st.Goals {
		if strings.TrimSpace(goal.Text) == "" {
			continue
		}
		gKey := goal.ID
		if gKey == "" {
			gKey = fmt.Sprintf("g%d", i)
		}
		gNodeID := "goal:" + gKey
		bKey := inferBucketKey("", goal.Text, st.Buckets)
		g.addNode(StudyGraphNode{
			ID:      gNodeID,
			Label:   goal.Text,
			Kind:    "goal",
			Subject: bKey,
			Weight:  3.0,
			Detail:  goal.Kind,
		})
		if bKey != "" {
			subID := ensureSubjectNode(g, bKey, bKey, 2.5, "", st.Buckets)
			conf := "INFERRED"
			score := 0.75
			if strings.Contains(strings.ToLower(goal.Text), strings.ToLower(bKey)) {
				conf = "EXTRACTED"
				score = 0.90
			}
			g.addEdge(StudyGraphEdge{Source: gNodeID, Target: subID, Relation: "supports_goal", Confidence: conf, Score: score})
		}
		for _, c := range matchConcepts(goal.Text) {
			cID := ensureConceptNode(g, c)
			g.addEdge(StudyGraphEdge{Source: gNodeID, Target: cID, Relation: "supports_goal", Confidence: "INFERRED", Score: 0.80})
		}
	}

	// 9.5 Class notes, distilled nodes, teacher profiles & course contexts.
	// These connect lectures/syllabi to subjects and concepts so queries like
	// "Nguyen biology" or a node label surface through get/query_study_graph.
	noteConcepts := map[string][]string{}
	for i, rec := range st.ClassNotes {
		subj := rec.ClassName
		if subj == "" {
			continue
		}
		subID := ensureSubjectNode(g, subj, subj, 2.5, "", st.Buckets)
		nID := "classnote:" + sgSlug(subj+"_"+rec.ID)
		if rec.ID == "" {
			nID = fmt.Sprintf("classnote:%s_%d", sgSlug(subj), i)
		}
		detail := rec.Summary
		if rec.Teacher != "" {
			if detail != "" {
				detail += " · "
			}
			detail += "Teacher: " + rec.Teacher
		}
		if rec.ClassificationConfidence > 0 {
			detail += fmt.Sprintf(" · confidence %.2f", rec.ClassificationConfidence)
		}
		if rec.NodesCount > 0 {
			detail += fmt.Sprintf(" · %d nodes", rec.NodesCount)
		}
		g.addNode(StudyGraphNode{ID: nID, Label: "Class note: " + subj, Kind: "class_note", Subject: subj, Weight: 2.5, Detail: detail})
		g.addEdge(StudyGraphEdge{Source: nID, Target: subID, Relation: "belongs_to", Confidence: "EXTRACTED", Score: 0.95})
		for _, c := range matchConcepts(rec.ClassName + " " + rec.Summary + " " + rec.Teacher) {
			cID := ensureConceptNode(g, c)
			noteConcepts[nID] = append(noteConcepts[nID], cID)
			g.addEdge(StudyGraphEdge{Source: nID, Target: cID, Relation: "covers_concept", Confidence: "INFERRED", Score: 0.80})
		}
	}
	for _, cn := range st.ClassNoteNodes {
		label := strings.TrimSpace(cn.Label)
		if label == "" {
			continue
		}
		subj := cn.ClassName
		if subj == "" {
			subj = cn.Subject
		}
		subID := ""
		if subj != "" {
			subID = ensureSubjectNode(g, subj, subj, 2.5, "", st.Buckets)
		}
		nodeID := "classnode:" + sgSlug(label)
		if cn.ID != "" {
			nodeID = "classnode:" + sgSlug(cn.ID+"_"+label)
		}
		wt := 2.0 + float64(cn.SeenCount)*0.15
		if wt > 5 {
			wt = 5
		}
		g.addNode(StudyGraphNode{ID: nodeID, Label: label, Kind: "concept", Subject: subj, Weight: wt, Detail: cn.Detail})
		if subID != "" {
			g.addEdge(StudyGraphEdge{Source: nodeID, Target: subID, Relation: "belongs_to", Confidence: "EXTRACTED", Score: 0.90})
		}
		for _, c := range matchConcepts(label + " " + cn.Detail + " " + subj) {
			cID := ensureConceptNode(g, c)
			g.addEdge(StudyGraphEdge{Source: nodeID, Target: cID, Relation: "covers_concept", Confidence: "INFERRED", Score: 0.80})
		}
		// Link this distilled node to same-class notes whose concepts overlap
		// (shared concept nodes), so class-note linkage is real, not a dead loop.
		if subj != "" {
			myConcepts := map[string]bool{}
			for _, c := range matchConcepts(label + " " + cn.Detail + " " + subj) {
				myConcepts[ensureConceptNode(g, c)] = true
			}
			for nID, cIDs := range noteConcepts {
				if _, ok := g.nodeIdx[nID]; !ok {
					continue
				}
				shared := false
				for _, cID := range cIDs {
					if myConcepts[cID] {
						shared = true
						break
					}
				}
				if shared {
					g.addEdge(StudyGraphEdge{Source: nodeID, Target: nID, Relation: "from_class_note", Confidence: "INFERRED", Score: 0.70})
				}
			}
		}
	}
	for _, p := range st.TeacherProfiles {
		subj := p.ClassName
		if subj == "" {
			subj = p.Subject
		}
		if subj == "" && p.Teacher == "" {
			continue
		}
		subID := ""
		if subj != "" {
			subID = ensureSubjectNode(g, subj, subj, 2.5, "", st.Buckets)
		}
		tID := "teacher:" + sgSlug(subj+"_"+p.Teacher)
		label := "Teacher profile: " + subj
		if p.Teacher != "" {
			label += " (" + p.Teacher + ")"
		}
		detail := fmt.Sprintf("%d notes, %d confirmed", p.NoteCount, p.ConfirmedCount)
		if len(p.Keywords) > 0 {
			kws := []string{}
			for k := range p.Keywords {
				kws = append(kws, k)
			}
			sort.Strings(kws)
			if len(kws) > 8 {
				kws = kws[:8]
			}
			detail += " · keywords: " + strings.Join(kws, ", ")
		}
		g.addNode(StudyGraphNode{ID: tID, Label: label, Kind: "teacher", Subject: subj, Weight: 2.5, Detail: detail})
		if subID != "" {
			g.addEdge(StudyGraphEdge{Source: tID, Target: subID, Relation: "teaches", Confidence: "EXTRACTED", Score: 0.90})
		}
		hay := subj + " " + p.Teacher + " " + p.Subject
		for k := range p.Keywords {
			hay += " " + k
		}
		for _, c := range matchConcepts(hay) {
			cID := ensureConceptNode(g, c)
			g.addEdge(StudyGraphEdge{Source: tID, Target: cID, Relation: "covers_concept", Confidence: "INFERRED", Score: 0.75})
		}
	}
	for _, cc := range st.CourseContexts {
		subj := cc.Course
		if subj == "" {
			continue
		}
		subID := ensureSubjectNode(g, subj, subj, 3.0, "", st.Buckets)
		cID := "course:" + sgSlug(subj)
		if cc.CourseID != "" {
			cID = "course:" + sgSlug(cc.CourseID+"_"+subj)
		}
		detail := ""
		if cc.Teacher != "" {
			detail += "Teacher: " + cc.Teacher
		}
		if cc.Period != "" {
			if detail != "" {
				detail += " · "
			}
			detail += "Period " + cc.Period
		}
		if cc.CurrentUnit != "" {
			if detail != "" {
				detail += " · "
			}
			detail += "Unit: " + cc.CurrentUnit
		}
		g.addNode(StudyGraphNode{ID: cID, Label: "Course: " + subj, Kind: "course", Subject: subj, Weight: 3.0, Detail: detail})
		g.addEdge(StudyGraphEdge{Source: cID, Target: subID, Relation: "belongs_to", Confidence: "EXTRACTED", Score: 0.95})
		syl := cc.Syllabus
		if len([]rune(syl)) > 400 {
			syl = string([]rune(syl)[:400])
		}
		hay := subj + " " + cc.Teacher + " " + cc.CurrentUnit + " " + syl + " " + strings.Join(moduleNames(cc.Modules), " ")
		for _, c := range matchConcepts(hay) {
			cID2 := ensureConceptNode(g, c)
			g.addEdge(StudyGraphEdge{Source: cID, Target: cID2, Relation: "covers_concept", Confidence: "INFERRED", Score: 0.80})
		}
	}

	// 10. Wire prerequisite edges for core chains and active concepts
	for _, pr := range studyPrereqRules {
		fromID := "concept:" + pr.From
		toID := "concept:" + pr.To
		_, hasFrom := g.nodeIdx[fromID]
		_, hasTo := g.nodeIdx[toID]
		if pr.Core || hasFrom || hasTo {
			if !hasFrom {
				if r, ok := ruleBySlug[pr.From]; ok {
					ensureConceptNode(g, r)
				}
			}
			if !hasTo {
				if r, ok := ruleBySlug[pr.To]; ok {
					ensureConceptNode(g, r)
				}
			}
			g.addEdge(StudyGraphEdge{
				Source:     fromID,
				Target:     toID,
				Relation:   "prereq_of",
				Confidence: "INFERRED",
				Score:      0.80,
			})
		}
	}

	// 11. Compute Stats & TopBridges
	g.computeStats()
	g.computeBridges()
	return g
}

func (g *StudyGraph) computeStats() {
	ext, inf, weak, conc := 0, 0, 0, 0
	for _, n := range g.Nodes {
		switch n.Kind {
		case "weakness":
			weak++
		case "concept":
			conc++
		}
	}
	for _, e := range g.Edges {
		if e.Confidence == "EXTRACTED" {
			ext++
		} else {
			inf++
		}
	}
	g.Stats = StudyGraphStats{
		NodeCount:      len(g.Nodes),
		EdgeCount:      len(g.Edges),
		ExtractedEdges: ext,
		InferredEdges:  inf,
		WeaknessCount:  weak,
		ConceptCount:   conc,
	}
}

func (g *StudyGraph) computeBridges() {
	type bridgeCand struct {
		key    string
		bridge StudyGraphBridge
	}
	best := map[string]StudyGraphBridge{}
	put := func(key string, b StudyGraphBridge) {
		if cur, ok := best[key]; !ok || b.Score > cur.Score {
			best[key] = b
		}
	}

	for wIdx, wNode := range g.Nodes {
		if wNode.Kind != "weakness" {
			continue
		}
		// 1-hop neighbors from weakness
		for _, hop1 := range g.adj[wIdx] {
			n1 := g.Nodes[hop1.other]
			switch n1.Kind {
			case "concept":
				// weakness -> concept -> task|worksheet
				for _, hop2 := range g.adj[hop1.other] {
					n2 := g.Nodes[hop2.other]
					if n2.Kind == "task" || n2.Kind == "worksheet" {
						subj := wNode.Subject
						if subj == "" {
							subj = n1.Subject
						}
						if subj == "" {
							subj = n2.Subject
						}
						score := wNode.Weight*1.2 + n2.Weight*0.8 + hop1.edge.Score + hop2.edge.Score + 2.0
						hops := []string{wNode.Label, n1.Label, n2.Label}
						put(wNode.ID+"|"+n2.ID, StudyGraphBridge{
							Summary:     fmt.Sprintf("%s -> %s -> %s", wNode.Label, n1.Label, n2.Label),
							Subject:     subj,
							Concept:     n1.Label,
							TaskID:      n2.TaskID,
							WorksheetID: n2.WorksheetID,
							Score:       round2(score),
							Hops:        hops,
						})
					} else if n2.Kind == "concept" && hop2.edge.Relation == "prereq_of" {
						// 3-hop: weakness -> concept -> prereq concept -> task|worksheet
						for _, hop3 := range g.adj[hop2.other] {
							n3 := g.Nodes[hop3.other]
							if n3.Kind != "task" && n3.Kind != "worksheet" {
								continue
							}
							subj := wNode.Subject
							if subj == "" {
								subj = n2.Subject
							}
							score := wNode.Weight*1.1 + n3.Weight*0.7 + hop1.edge.Score + hop2.edge.Score + hop3.edge.Score + 1.0
							hops := []string{wNode.Label, n1.Label, n2.Label, n3.Label}
							put(wNode.ID+"|"+n3.ID, StudyGraphBridge{
								Summary:     fmt.Sprintf("%s -> %s -> %s -> %s", wNode.Label, n1.Label, n2.Label, n3.Label),
								Subject:     subj,
								Concept:     n2.Label,
								TaskID:      n3.TaskID,
								WorksheetID: n3.WorksheetID,
								Score:       round2(score),
								Hops:        hops,
							})
						}
					}
				}
			case "subject":
				// weakness -> subject -> task|worksheet
				for _, hop2 := range g.adj[hop1.other] {
					n2 := g.Nodes[hop2.other]
					if n2.Kind != "task" && n2.Kind != "worksheet" {
						continue
					}
					subj := wNode.Subject
					if subj == "" {
						subj = n1.Subject
					}
					concept := ""
					for _, h3 := range g.adj[hop2.other] {
						if g.Nodes[h3.other].Kind == "concept" {
							concept = g.Nodes[h3.other].Label
							break
						}
					}
					score := wNode.Weight + n2.Weight*0.6 + hop1.edge.Score + hop2.edge.Score
					hops := []string{wNode.Label, n1.Label, n2.Label}
					put(wNode.ID+"|"+n2.ID, StudyGraphBridge{
						Summary:     fmt.Sprintf("%s -> %s -> %s", wNode.Label, n1.Label, n2.Label),
						Subject:     subj,
						Concept:     concept,
						TaskID:      n2.TaskID,
						WorksheetID: n2.WorksheetID,
						Score:       round2(score),
						Hops:        hops,
					})
				}
			case "task", "worksheet":
				subj := wNode.Subject
				if subj == "" {
					subj = n1.Subject
				}
				score := wNode.Weight + n1.Weight*0.7 + hop1.edge.Score + 0.5
				put(wNode.ID+"|"+n1.ID, StudyGraphBridge{
					Summary:     fmt.Sprintf("%s -> %s", wNode.Label, n1.Label),
					Subject:     subj,
					TaskID:      n1.TaskID,
					WorksheetID: n1.WorksheetID,
					Score:       round2(score),
					Hops:        []string{wNode.Label, n1.Label},
				})
			}
		}
	}

	out := make([]StudyGraphBridge, 0, len(best))
	for _, b := range best {
		out = append(out, b)
	}
	sort.Slice(out, func(i, j int) bool {
		if out[i].Score != out[j].Score {
			return out[i].Score > out[j].Score
		}
		return out[i].Summary < out[j].Summary
	})
	if len(out) > 8 {
		out = out[:8]
	}
	g.TopBridges = out
}

// QueryStudyGraph builds the knowledge graph and packs a token-budgeted GraphRAG report.
func QueryStudyGraph(st *State, now time.Time, query string, maxTokens int) StudyGraphReport {
	return queryBuiltStudyGraph(BuildStudyGraph(st, now), query, maxTokens)
}

func queryBuiltStudyGraph(g *StudyGraph, query string, maxTokens int) StudyGraphReport {
	if maxTokens <= 0 {
		maxTokens = 320
	} else if maxTokens < 80 {
		maxTokens = 80
	} else if maxTokens > 1200 {
		maxTokens = 1200
	}
	charBudget := int(float64(maxTokens) * 3.5)

	rep := StudyGraphReport{
		Stats:        g.Stats,
		SummaryLines: []string{},
		TopBridges:   append([]StudyGraphBridge{}, g.TopBridges...),
	}
	if rep.TopBridges == nil {
		rep.TopBridges = []StudyGraphBridge{}
	}

	q := strings.TrimSpace(query)
	candidates := []string{}
	seenLine := map[string]bool{}
	addLine := func(line string) {
		line = strings.TrimSpace(line)
		if line == "" || seenLine[line] {
			return
		}
		seenLine[line] = true
		candidates = append(candidates, line)
	}

	if q != "" {
		tokens := tokenizeStudyQuery(q)
		type scoredNode struct {
			idx   int
			score float64
		}
		var scored []scoredNode
		for idx, n := range g.Nodes {
			hay := strings.ToLower(n.ID + " " + n.Label + " " + n.Subject + " " + n.Detail)
			s := 0.0
			if strings.Contains(hay, strings.ToLower(q)) {
				s += 4.0
			}
			for _, tok := range tokens {
				if strings.Contains(hay, tok) {
					s += 2.0
				}
			}
			if s > 0 {
				s += n.Weight * 0.2
				if n.Kind == "concept" || n.Kind == "weakness" {
					s += 0.5
				}
				scored = append(scored, scoredNode{idx: idx, score: s})
			}
		}
		sort.Slice(scored, func(i, j int) bool {
			if scored[i].score != scored[j].score {
				return scored[i].score > scored[j].score
			}
			return g.Nodes[scored[i].idx].ID < g.Nodes[scored[j].idx].ID
		})
		if len(scored) > 12 {
			scored = scored[:12]
		}
		hits := make([]StudyGraphNode, 0, len(scored))
		hitIDs := map[string]bool{}
		for _, sn := range scored {
			n := g.Nodes[sn.idx]
			hits = append(hits, n)
			hitIDs[strings.ToLower(n.Label)] = true
			if n.Subject != "" {
				hitIDs[strings.ToLower(n.Subject)] = true
			}
		}
		rep.QueryHits = hits

		// Matching bridges first
		for _, b := range g.TopBridges {
			low := strings.ToLower(b.Summary + " " + b.Subject + " " + b.Concept)
			for _, tok := range tokens {
				if strings.Contains(low, tok) {
					addLine("[Bridge] " + b.Summary)
					break
				}
			}
		}
		// 2-hop neighborhood around top seed hits
		seedCount := len(scored)
		if seedCount > 5 {
			seedCount = 5
		}
		for i := 0; i < seedCount; i++ {
			seedIdx := scored[i].idx
			seed := g.Nodes[seedIdx]
			for _, hop1 := range g.adj[seedIdx] {
				n1 := g.Nodes[hop1.other]
				addLine(fmt.Sprintf("%s -[%s/%s]-> %s", seed.Label, hop1.edge.Relation, hop1.edge.Confidence, n1.Label))
				for _, hop2 := range g.adj[hop1.other] {
					n2 := g.Nodes[hop2.other]
					if n2.ID == seed.ID {
						continue
					}
					if n2.Kind == "worksheet" || n2.Kind == "task" || n2.Kind == "weakness" || n2.Kind == "concept" {
						addLine(fmt.Sprintf("%s -> %s -> %s", seed.Label, n1.Label, n2.Label))
					}
				}
			}
		}
	} else {
		for _, b := range g.TopBridges {
			addLine("[Bridge] " + b.Summary)
		}
		// Include top standalone weaknesses & high-weight open tasks/goals if any
		var extras []StudyGraphNode
		for _, n := range g.Nodes {
			if n.Kind == "weakness" || n.Kind == "task" || n.Kind == "goal" || n.Kind == "class_note" || n.Kind == "course" || n.Kind == "teacher" {
				extras = append(extras, n)
			}
		}
		sort.Slice(extras, func(i, j int) bool {
			if extras[i].Weight != extras[j].Weight {
				return extras[i].Weight > extras[j].Weight
			}
			return extras[i].ID < extras[j].ID
		})
		for _, n := range extras {
			if n.Kind == "weakness" {
				addLine(fmt.Sprintf("[Weakness] %s (%s)", n.Label, n.Subject))
			} else if n.Kind == "goal" {
				addLine(fmt.Sprintf("[Goal] %s", n.Label))
			} else if n.Kind == "class_note" {
				addLine(fmt.Sprintf("[ClassNote] %s (%s)", n.Label, n.Subject))
			} else if n.Kind == "course" {
				addLine(fmt.Sprintf("[Course] %s (%s)", n.Label, n.Subject))
			} else if n.Kind == "teacher" {
				addLine(fmt.Sprintf("[Teacher] %s (%s)", n.Label, n.Subject))
			} else if n.Kind == "task" {
				addLine(fmt.Sprintf("[Task] %s (%s)", n.Label, n.Subject))
			}
		}
	}

	used := 0
	for _, line := range candidates {
		if len([]rune(line)) > 180 {
			line = truncateRunes(line, 177) + "..."
		}
		need := len(line) + 1
		if used+need > charBudget {
			if len(rep.SummaryLines) == 0 && charBudget >= 24 {
				cut := charBudget - 4
				if n := len([]rune(line)); cut > n {
					cut = n
				}
				if cut < 0 {
					cut = 0
				}
				rep.SummaryLines = append(rep.SummaryLines, truncateRunes(line, cut)+"...")
			}
			break
		}
		rep.SummaryLines = append(rep.SummaryLines, line)
		used += need
	}
	return rep
}

func tokenizeStudyQuery(q string) []string {
	parts := strings.Fields(strings.ToLower(q))
	out := make([]string, 0, len(parts))
	for _, p := range parts {
		p = strings.Trim(p, ".,;:!?\"'()[]{}")
		if len(p) < 2 || studyStopWords[p] {
			continue
		}
		out = append(out, p)
	}
	if len(out) == 0 && strings.TrimSpace(q) != "" {
		out = append(out, strings.ToLower(strings.TrimSpace(q)))
	}
	return out
}
