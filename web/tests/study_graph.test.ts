import { describe, expect, it } from "vitest";
import { BUDGETS, estimateTokens, fitContext, studyGraphLines } from "../src/ai/context";
import { contextSections } from "../src/ai/llmClient";
import {
  buildStudyGraph,
  CONCEPT_RULES,
  PREREQ_EDGES,
  queryStudyGraph,
} from "../src/core/studyGraph";
import { defaultState, type State, type Task } from "../src/core/types";

const NOW = new Date(2026, 11, 6, 15, 0); // Sun Dec 6, 2026 3:00 PM

function makeTask(over: Partial<Task> = {}): Task {
  return {
    id: "t1",
    source: "canvas",
    course: "AP Physics 1",
    title: "Physics Lesson 13 Momentum",
    category: "homework",
    task_type: "HW",
    due_at: "2026-12-08T23:59",
    cognitive_load: 4,
    llm_minutes: 45,
    estimated_minutes: 45,
    confidence: 0.9,
    recommended_45m_blocks: [45],
    est_source: "heuristic",
    logged_minutes: 0,
    status: "open",
    ...over,
  };
}

function richState(): State {
  const s = defaultState();
  s.goals = [
    { id: "g1", text: "Qualify for AIME and score 95% in AP Physics 1", kind: "goal", by: "2027-02-01", added: "2026-11-20" },
  ];
  s.grades = [
    {
      course: "AP Physics 1",
      score: 84,
      grade: "B",
      target: 93,
      history: [
        { date: "2026-11-22", score: 91 },
        { date: "2026-12-06", score: 84 },
      ],
      updated: "2026-12-06",
    },
    {
      course: "AP Macroeconomics",
      score: 96,
      grade: "A",
      target: 93,
      history: [{ date: "2026-12-06", score: 96 }],
      updated: "2026-12-06",
    },
  ];
  s.flags = [
    {
      id: "flag-mom",
      course: "AP Physics 1",
      title: "Momentum & Impulse Lab Check",
      kind: "missing",
      points: 20,
      score: null,
      can_submit: true,
      status: "open",
      seen: "2026-12-06",
    },
  ];
  s.worksheets = [
    {
      id: "ws-phys-13",
      title: "Physics Lesson 13 Momentum",
      course: "AP Physics 1",
      track: "PHYSICS",
      subtitle: "Conservation of linear momentum & collisions",
      sync_status: "synced",
      assigned_task_id: "t-phys-13",
    },
    {
      id: "ws-aime-1",
      title: "Think Academy AIME Week 1 Modular Arithmetic & CRT",
      course: "AIME",
      track: "AIME",
      subtitle: "Congruences and Chinese Remainder Theorem #1-#5",
      sync_status: "synced",
      assigned_task_id: "t-aime-1",
    },
  ];
  s.tasks = [
    makeTask({
      id: "t-phys-13",
      course: "AP Physics 1",
      title: "Physics Lesson 13 Momentum",
      worksheet_id: "ws-phys-13",
      priority: "high",
    }),
    makeTask({
      id: "t-aime-1",
      source: "manual",
      course: "AIME",
      title: "Think Academy Week 1 (#1-#5) Modular Arithmetic & CRT",
      worksheet_id: "ws-aime-1",
      cognitive_load: 5,
    }),
  ];
  s.sessions = [
    {
      id: "sess-aime-1",
      bucket: "AIME",
      task_id: "t-aime-1",
      planned_min: 45,
      actual_min: 54,
      energy: "med",
      outcome: "partial",
      ended_at: NOW.toISOString(),
      note: "Got stuck on CRT remainder step",
      subtimers: [
        { id: "sub-1", label: "#1", state: "done", elapsed_sec: 240, status: "solved" },
        { id: "sub-2", label: "#2", state: "done", elapsed_sec: 840, status: "open" }, // 14m slow split
        { id: "sub-3", label: "#3", state: "done", elapsed_sec: 510, status: "review" }, // marked review
      ],
    },
  ];
  (s as State & { problems?: unknown[] }).problems = [
    {
      id: "prob-1",
      bucket: "USAAIO",
      topic: "Gradients & Backprop chain rule",
      attempted: 10,
      solved: 4,
      error_type: "concept",
      at: "2026-12-05",
    },
    {
      id: "prob-2",
      bucket: "USAAIO",
      topic: "Vectorized NumPy broadcasting",
      attempted: 10,
      solved: 9,
      at: "2026-12-05",
    },
  ];
  return s;
}

describe("studyGraph", () => {
  it("covers the curated STEM & humanities concept taxonomy and prerequisite chains", () => {
    const ids = new Set(CONCEPT_RULES.map((r) => r.id));
    for (const req of [
      "modular_arithmetic", "crt", "diophantine", "polynomials", "vieta",
      "sequences", "recurrences", "counting", "probability", "expected_value",
      "triangles", "circles_pop", "trig_identities", "complex_roots",
      "limits_derivatives", "integration",
      "linear_algebra", "gradients_backprop", "neural_nets", "transformers_attention",
      "python_numpy", "pytorch_training", "graphs_dp", "search_opt",
      "kinematics", "newton_laws", "work_energy", "momentum", "rotational_torque",
      "macro_policy", "fx_capital_flows", "rhetoric_thesis", "essay_synthesis",
      "spanish_grammar", "mandarin_vocab",
    ]) {
      expect(ids.has(req)).toBe(true);
    }
    expect(PREREQ_EDGES).toContainEqual(["modular_arithmetic", "crt"]);
    expect(PREREQ_EDGES).toContainEqual(["crt", "diophantine"]);
    expect(PREREQ_EDGES).toContainEqual(["work_energy", "momentum"]);
    expect(PREREQ_EDGES).toContainEqual(["linear_algebra", "gradients_backprop"]);
  });

  it("discovers AP Physics 1 multi-hop bridge (grade slip / missing flag -> momentum -> synced worksheet/task)", () => {
    const g = buildStudyGraph(richState(), NOW);

    expect(g.stats.nodeCount).toBeGreaterThan(10);
    expect(g.stats.extractedEdges).toBeGreaterThan(0);
    expect(g.stats.inferredEdges).toBeGreaterThan(0);
    expect(g.stats.weaknessCount).toBeGreaterThanOrEqual(4);

    // Physics grade + flag weakness nodes exist
    expect(g.nodes.some((n) => n.kind === "weakness" && n.subject === "AP Physics 1" && n.label.includes("84%"))).toBe(true);
    expect(g.nodes.some((n) => n.kind === "weakness" && n.label.includes("Momentum & Impulse Lab Check"))).toBe(true);

    // Momentum concept and its prereq edges exist
    expect(g.nodes.some((n) => n.id === "concept:momentum")).toBe(true);
    expect(g.edges.some((e) => e.relation === "prereq_of" && e.source === "concept:work_energy" && e.target === "concept:momentum")).toBe(true);

    // Multi-hop bridge links Physics weakness -> Momentum & Collisions -> Physics Lesson 13 Momentum
    const physBridge = g.bridges.find(
      (b) =>
        b.subject === "AP Physics 1" &&
        b.concept === "Momentum & Collisions" &&
        b.taskId === "t-phys-13" &&
        b.worksheetId === "ws-phys-13",
    );
    expect(physBridge).toBeDefined();
    expect(physBridge!.hops.length).toBeGreaterThanOrEqual(3);
    expect(physBridge!.targetLabel).toContain("Physics Lesson 13 Momentum");
  });

  it("turns slow (>=12m) and review AIME subtimers into weakness & bridge nodes to Think Academy work", () => {
    const g = buildStudyGraph(richState(), NOW);

    // #2 (840s = 14m) and #3 (status: "review") become weakness nodes, while #1 (240s solved) does not
    const subWeaknesses = g.nodes.filter((n) => n.kind === "weakness" && n.meta?.kind === "subtimer");
    expect(subWeaknesses.map((n) => n.meta?.subtimerId)).toEqual(expect.arrayContaining(["sub-2", "sub-3"]));
    expect(subWeaknesses.some((n) => n.meta?.subtimerId === "sub-1")).toBe(false);

    // slow_split_on edges are EXTRACTED
    const slowEdges = g.edges.filter((e) => e.relation === "slow_split_on");
    expect(slowEdges.length).toBeGreaterThanOrEqual(2);
    expect(slowEdges.every((e) => e.confidence === "EXTRACTED")).toBe(true);

    // Prerequisite chain modular_arithmetic -> crt is materialized
    expect(g.edges.some((e) => e.relation === "prereq_of" && e.source === "concept:modular_arithmetic" && e.target === "concept:crt")).toBe(true);

    // Bridge connects slow/review AIME subtimer to Think Academy task/worksheet
    const aimeBridge = g.bridges.find(
      (b) => b.subject === "AIME" && (b.taskId === "t-aime-1" || b.worksheetId === "ws-aime-1"),
    );
    expect(aimeBridge).toBeDefined();
  });

  it("indexes low-solve ProblemLog entries (< 70%) as weaknesses and skips >= 70%", () => {
    const g = buildStudyGraph(richState(), NOW);
    const probWeaknesses = g.nodes.filter((n) => n.kind === "weakness" && n.meta?.kind === "problem_log");
    expect(probWeaknesses).toHaveLength(1);
    expect(probWeaknesses[0].label).toContain("Gradients & Backprop");
    expect(g.edges.some((e) => e.source === probWeaknesses[0].id && e.target === "concept:gradients_backprop")).toBe(true);
  });

  it("queryStudyGraph runs 2-hop BFS and respects strict maxTokens budgets", () => {
    const g = buildStudyGraph(richState(), NOW);

    for (const budget of [40, 130, 300]) {
      const res = queryStudyGraph(g, "momentum collision physics", budget);
      expect(res.lines.length).toBeGreaterThan(0);
      expect(res.tokensUsed).toBeLessThanOrEqual(budget);
      expect(estimateTokens(res.lines.join("\n"))).toBeLessThanOrEqual(budget);
      expect(res.matchedNodes.some((n) => n.id === "concept:momentum" || n.subject === "AP Physics 1")).toBe(true);
    }

    const broad = queryStudyGraph(g, "", 200);
    expect(broad.lines.length).toBeGreaterThan(0);
    expect(broad.tokensUsed).toBeLessThanOrEqual(200);
    expect(queryStudyGraph(g, "momentum", 0)).toEqual({ matchedNodes: [], edges: [], lines: [], tokensUsed: 0 });
  });

  it("integrates into studyGraphLines and contextSections within browser.quick and relay.long budgets", () => {
    // Empty defaultState returns empty string
    expect(studyGraphLines(defaultState(), "plan my week", NOW, 300)).toBe("");

    const st = richState();
    for (const cap of [80, 130, 300]) {
      const lines = studyGraphLines(st, "momentum physics and aime", NOW, cap);
      expect(lines.length).toBeGreaterThan(0);
      expect(estimateTokens(lines)).toBeLessThanOrEqual(cap);
    }

    const quickSecs = contextSections(st, "help with momentum physics", NOW, false);
    const quickSg = quickSecs.find((s) => s.name === "Study knowledge graph");
    expect(quickSg).toBeDefined();
    expect(quickSg!.keep).toBe(4.2);
    expect(quickSg!.text).toContain("Study Knowledge Graph");
    const quickFitted = fitContext(quickSecs, BUDGETS.browser.quick.context);
    expect(quickFitted.tokens).toBeLessThanOrEqual(BUDGETS.browser.quick.context);

    const longSecs = contextSections(st, "plan my semester and fix grades", NOW, true);
    const longSg = longSecs.find((s) => s.name === "Study knowledge graph");
    expect(longSg).toBeDefined();
    expect(longSg!.keep).toBe(5.8);
    const longFitted = fitContext(longSecs, BUDGETS.relay.long.context);
    expect(longFitted.tokens).toBeLessThanOrEqual(BUDGETS.relay.long.context);
    expect(longFitted.text).toContain("Study Knowledge Graph");
  });

  it("indexes persisted class-note nodes as concepts linked to their subject", () => {
    const st = richState();
    st.class_note_nodes = [
      { id: "krebs-cycle", class_name: "AP Bio", label: "Krebs Cycle", detail: "citric acid cycle", kind: "concept", seen_count: 4, last_seen_at: "2026-12-10T00:00:00Z" },
      { id: "momentum-notes", class_name: "AP Physics 1", label: "Momentum", detail: "p = mv", subject: "AP Physics 1", seen_count: 2 },
    ];
    const g = buildStudyGraph(st, NOW);
    const krebs = g.nodes.find((n) => n.id === "classnote:krebs-cycle");
    expect(krebs).toBeDefined();
    expect(krebs!.kind).toBe("concept");
    expect(krebs!.meta?.source).toBe("class_notes");
    const hasSubjectEdge = g.edges.some((e) => e.source === krebs!.id && e.relation === "belongs_to");
    expect(hasSubjectEdge).toBe(true);
    expect(g.nodes.some((n) => n.id === "classnote:momentum-notes")).toBe(true);
    // Empty/absent nodes must not change the graph.
    const empty = buildStudyGraph(defaultState(), NOW);
    expect(empty.nodes.some((n) => n.id.startsWith("classnote:"))).toBe(false);
  });
});
