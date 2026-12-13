import { describe, expect, it } from "vitest";
import { buildBlockState } from "../bench/block-cases";
import { NOW } from "../bench/cases";
import { parseCourseTeacherPeriod, syncCanvas, syncCourseContexts, type Fetcher } from "../src/core/canvas";
import { buildStudyGraph } from "../src/core/studyGraph";
import { classNotesLines, fitContext, schoolClassLines } from "../src/ai/context";
import { contextSections } from "../src/ai/llmClient";
import { intendedTools, validateCalls, type ToolCall } from "../src/ai/heuristics";
import { Engine, inspectKnowledge, needsKnowledgeFollowUp, summarizeCanvas } from "../src/app/engine";
import { smallPlan, type AskJSON } from "../src/ai/smallModel";
import { LLMClient } from "../src/ai/llmClient";
import { Store } from "../src/core/store";
import type { State } from "../src/core/types";

const at = NOW;

function withKnowledge(): State {
  const st = buildBlockState();
  st.course_contexts = [
    { course: "Biology", course_id: "5", teacher: "Nguyen", period: "Period 04",
      syllabus: "Biology syllabus: cells, genetics, evolution. Grading: tests 50%, labs 30%. " + "x".repeat(2000),
      current_unit: "Cell Respiration", modules: ["Unit 1 Cells", "Unit 2 Genetics", "Cell Respiration"], updated_at: at.toISOString() },
    { course: "Chemistry", course_id: "6", teacher: "Patel", period: "Period 06",
      syllabus: "Chemistry syllabus: stoichiometry and moles.", current_unit: "Stoichiometry", modules: ["Moles"] },
  ];
  st.teacher_profiles = [
    { class_name: "Biology", teacher: "Nguyen", subject: "Biology",
      keywords: { mitochondria: 9, atp: 7, glycolysis: 5 }, hours: Array(24).fill(0), weekdays: Array(7).fill(0),
      note_count: 4, confirmed_count: 2, updated_at: at.toISOString() },
  ];
  st.class_notes = [
    { id: "n1", class_name: "Biology", file_name: "bio1.md", summary: "Covered glycolysis and the Krebs cycle; mitochondria make ATP.",
      created_at: "2026-11-18T16:00:00", chars: 1200, teacher: "Nguyen", nodes_count: 6 },
    { id: "n2", class_name: "Chemistry", file_name: "chem1.md", summary: "Mole conversions and limiting reactants.",
      created_at: "2026-11-17T16:00:00", chars: 900 },
  ];
  st.class_note_nodes = [
    { id: "cn1", class_name: "Biology", label: "mitochondria", detail: "ATP production", seen_count: 5, last_seen_at: "2026-11-18" },
    { id: "cn2", class_name: "Biology", label: "glycolysis", seen_count: 3, last_seen_at: "2026-11-18" },
  ];
  st.tasks.push(
    { id: "t-bio", source: "canvas", course: "Biology", title: "Cell respiration worksheet",
      description: "Problems 1-10: label the mitochondria diagram and explain ATP yield.",
      comments: ["Show your work for each step"], category: "homework", task_type: "HW",
      due_at: "2026-11-23T23:59", cognitive_load: 3, llm_minutes: 45, estimated_minutes: 45, confidence: 0.8,
      recommended_45m_blocks: [], est_source: "heuristic", logged_minutes: 0, status: "open" },
  );
  return st;
}

describe("parseCourseTeacherPeriod", () => {
  it("extracts teacher and period from ESUHSD-style names", () => {
    expect(parseCourseTeacherPeriod("P-BIOLOGY - Q2000XX - NGUYEN - Period 04"))
      .toEqual({ course: "Biology", teacher: "Nguyen", period: "Period 04" });
    expect(parseCourseTeacherPeriod("P-AP CALCULUS BC - M4700XP - KUANG - Period 03"))
      .toEqual({ course: "AP Calculus BC", teacher: "Kuang", period: "Period 03" });
  });
  it("leaves plain names alone and handles parenthesised teachers", () => {
    expect(parseCourseTeacherPeriod("AP Physics C: Mechanics")).toEqual({ course: "AP Physics C: Mechanics" });
    expect(parseCourseTeacherPeriod("Biology (Nguyen)")).toMatchObject({ teacher: "Nguyen" });
    expect(parseCourseTeacherPeriod("Chemistry - Period 06")).toMatchObject({ period: "Period 06" });
  });
});

describe("syncCourseContexts / syncCanvas", () => {
  const fetcher: Fetcher = async (body) => {
    const path = body.path ?? body.url ?? "";
    if (path.startsWith("/api/v1/courses?"))
      return { status: 200, json: [{ id: 5, name: "P-BIOLOGY - Q2000XX - NGUYEN - Period 04", enrollments: [{ computed_current_score: 91 }] }], text: "", next: null };
    if (path.includes("/assignments"))
      return { status: 200, json: [{ id: 50, name: "Mitosis storyboard", due_at: "2026-11-25T07:59:00Z" }], text: "", next: null };
    if (path.includes("syllabus_body"))
      return { status: 200, json: { id: 5, name: "P-BIOLOGY - Q2000XX - NGUYEN - Period 04", syllabus_body: `<p>${"Syllabus line. ".repeat(300)}</p>` }, text: "", next: null };
    if (path.includes("/modules"))
      return { status: 200, json: [{ name: "Unit 1" }, { name: "Unit 2" }, { name: "Cell Respiration" }], text: "", next: null };
    return { status: 404, json: null, text: "", next: null };
  };

  it("clips syllabus to 1800 chars, keeps up to 8 modules, and sets current_unit", async () => {
    const ctxs = await syncCourseContexts(fetcher, [{ id: 5, name: "P-BIOLOGY - Q2000XX - NGUYEN - Period 04" }], at);
    expect(ctxs).toHaveLength(1);
    expect(ctxs[0]).toMatchObject({ course: "Biology", course_id: "5", teacher: "Nguyen", period: "Period 04", current_unit: "Cell Respiration" });
    expect((ctxs[0].syllabus ?? "").length).toBeLessThanOrEqual(1800);
    expect(ctxs[0].modules).toEqual(["Unit 1", "Unit 2", "Cell Respiration"]);
  });

  it("syncCanvas also returns courseContexts without breaking existing fields", async () => {
    const r = await syncCanvas(fetcher, at);
    expect(r.courses).toEqual(["Biology"]);
    expect(r.tasks.map((t) => t.title)).toEqual(["Mitosis storyboard"]);
    expect(r.courseContexts[0]).toMatchObject({ course: "Biology", teacher: "Nguyen" });
  });

  it("is non-fatal when syllabus/modules endpoints 403/404", async () => {
    const dead: Fetcher = async (body) => {
      const path = body.path ?? "";
      if (path.startsWith("/api/v1/courses?")) return { status: 200, json: [{ id: 9, name: "Chemistry" }], text: "", next: null };
      return { status: 403, json: null, text: "", next: null };
    };
    const ctxs = await syncCourseContexts(dead, [{ id: 9, name: "Chemistry" }], at);
    expect(ctxs).toEqual([expect.objectContaining({ course: "Chemistry" })]);
    expect(ctxs[0].syllabus).toBeUndefined();
  });
});

describe("study graph indexes course contexts and class notes", () => {
  it("links syllabus/current unit and lecture summaries to subject, concepts and open tasks", () => {
    const g = buildStudyGraph(withKnowledge(), at);
    const ctx = g.nodes.find((n) => n.id === "coursectx:biology");
    expect(ctx).toBeTruthy();
    expect(ctx!.meta).toMatchObject({ teacher: "Nguyen", period: "Period 04", currentUnit: "Cell Respiration" });
    expect(g.edges.some((e) => e.source === ctx!.id && e.relation === "belongs_to")).toBe(true);
    const note = g.nodes.find((n) => n.id.startsWith("classnote-summary:"));
    expect(note).toBeTruthy();
    expect(String(note!.detail ?? "")).toMatch(/glycolysis/i);
    expect(g.edges.some((e) => e.source === note!.id)).toBe(true);
  });
});

describe("context lines and budgets", () => {
  it("schoolClassLines carries teachers, periods, units and syllabus highlights", () => {
    const s = schoolClassLines(withKnowledge(), at);
    expect(s).toMatch(/School:/);
    expect(s).toMatch(/Biology \(Nguyen, Period 04\)/);
    expect(s).toMatch(/Cell Respiration/);
    expect(s).toMatch(/syllabus:/i);
  });
  it("classNotesLines carries recent summaries, teacher profiles and learned concepts", () => {
    const s = classNotesLines(withKnowledge(), at);
    expect(s).toMatch(/glycolysis/i);
    expect(s).toMatch(/Nguyen/);
    expect(s).toMatch(/mitochondria/);
  });
  it("contextSections exposes both sections and fitContext stays in budget", () => {
    const st = withKnowledge();
    const sections = contextSections(st, "plan my biology homework using the syllabus and class notes", at, true);
    expect(sections.map((s) => s.name)).toContain("School, classes & syllabus");
    expect(sections.map((s) => s.name)).toContain("Recent class notes & learned concepts");
    for (const budget of [300, 800, 1800, 3600]) {
      const fitted = fitContext(sections, budget);
      expect(fitted.tokens).toBeLessThanOrEqual(budget);
    }
  });
});

describe("inspect_knowledge tool", () => {
  it("validates topics and defaults to all", () => {
    expect(validateCalls([{ tool: "inspect_knowledge", args: {} }])[0].args.topic).toBe("all");
    expect(validateCalls([{ tool: "inspect_knowledge", args: { topic: "syllabus", course: "Biology" } }])).toHaveLength(1);
    expect(validateCalls([{ tool: "inspect_knowledge", args: { topic: "passwords" } }])).toHaveLength(0);
    expect(validateCalls([{ tool: "look_up", args: { source: "mine", topic: "syllabus", query: "bio" } }])).toHaveLength(1);
    expect(validateCalls([{ tool: "look_up", args: { source: "mine", topic: "class_notes", query: "bio" } }])).toHaveLength(1);
  });

  it("intendedTools offers knowledge tools for school/class/syllabus/planning prompts", () => {
    for (const text of [
      "plan my biology homework this week using the syllabus",
      "what are we doing in chem right now?",
      "who teaches biology and what period is it?",
      "use my class notes to plan studying for the test",
    ]) {
      const tools = intendedTools(text);
      expect(tools.has("inspect_knowledge"), text).toBe(true);
    }
    expect(intendedTools("plan my biology homework this week").has("plan_work")).toBe(true);
  });

  it("inspectKnowledge combines school, classes, homework directions, notes and graph", () => {
    const st = withKnowledge();
    const all = inspectKnowledge(st, "all", null, null, at);
    expect(all.summary).toMatch(/School:/);
    expect(all.summary).toMatch(/Nguyen/);
    expect(all.summary).toMatch(/Cell Respiration/);
    expect(all.summary).toMatch(/directions: Problems 1-10/);
    expect(all.summary).toMatch(/comments: Show your work/);
    expect(all.summary).toMatch(/glycolysis/i);
    const bio = inspectKnowledge(st, "homework", "Biology", null, at);
    expect(bio.records.some((r) => /Cell respiration worksheet/.test(r))).toBe(true);
    expect(bio.records.some((r) => /Chemistry:/.test(r))).toBe(false);
    const syl = inspectKnowledge(st, "syllabus", "Biology", null, at);
    expect(syl.records.join("\n").length).toBeGreaterThan(400);
  });

  it("summarizeCanvas raises the syllabus limit to 1800 and includes directions", () => {
    const long = "Syllabus body. ".repeat(200);
    expect(summarizeCanvas("syllabus", { syllabus: [{ course: "Biology", syllabus: long }] }).length).toBeLessThanOrEqual(1800);
    const a = summarizeCanvas("assignments", { assignments: [{ title: "WS", course: "Biology", due_at: "2026-11-23T23:59:00Z", description: "Problems 1-10 label the diagram", comments: ["Show work"] }] });
    expect(a).toMatch(/directions: Problems 1-10/);
    expect(a).toMatch(/comments: Show work/);
  });
});

describe("agentic knowledge follow-up in engine.run", () => {
  function make(first: ToolCall[], reply: string, fix: { calls: ToolCall[]; reply: string } | null) {
    const store = new Store(null, false);
    store.state = withKnowledge();
    const llm = new LLMClient();
    const repairNotes: string[] = [];
    llm.command = async (text) => {
      llm.chatHistory.push({ role: "user", content: text }, { role: "assistant", content: reply });
      return { calls: structuredClone(first), modelCalls: [], reply, thinking: "", via: "llm" as const };
    };
    llm.repair = async (_t, _s, _n, _tried, note) => { repairNotes.push(note); return fix ? structuredClone(fix) : null; };
    llm.summarize = async () => "";
    return { store, engine: new Engine(store, llm, () => at), repairNotes };
  }

  it("needsKnowledgeFollowUp distinguishes planning/synthesis from bare lookups", () => {
    expect(needsKnowledgeFollowUp("plan my biology homework this week using the syllabus")).toBe(true);
    expect(needsKnowledgeFollowUp("when is the AIME?")).toBe(false);
    expect(needsKnowledgeFollowUp("what was my chem grade last week?")).toBe(false);
    expect(needsKnowledgeFollowUp("what should I study for chem given what we covered in class?")).toBe(true);
    // K4: bare syllabus/notes lookups must NOT burn a follow-up round
    expect(needsKnowledgeFollowUp("what is on the biology syllabus?")).toBe(false);
    expect(needsKnowledgeFollowUp("what did we cover in biology class?")).toBe(false);
    expect(needsKnowledgeFollowUp("look at my AP Bio syllabus and open homework and class notes, then plan my study blocks for today and this week")).toBe(true);
  });

  it("topic=all summary keeps class_notes + graph sections even with many open tasks (K1)", () => {
    const st = withKnowledge();
    for (let i = 0; i < 14; i++) {
      st.tasks.push({ id: `bulk-${i}`, source: "canvas", course: "Chemistry", title: `Bulk HW ${i}`,
        description: "directions for bulk homework", category: "homework", task_type: "HW",
        cognitive_load: 3, llm_minutes: 30, estimated_minutes: 30, confidence: 0.8,
        recommended_45m_blocks: [], est_source: "heuristic", logged_minutes: 0, status: "open" });
    }
    const all = inspectKnowledge(st, "all", null, null, at);
    expect(all.summary).toMatch(/glycolysis/i);
    expect(all.summary).toMatch(/Learned concepts:/);
    expect(all.summary).toMatch(/Graph|bridges|Biology syllabus/i);
  });

  it("forces an inspect before blind planning when the model emits only actions (K2)", async () => {
    const { store, engine, repairNotes } = make(
      [{ tool: "schedule_task", args: { task_query: "Cell respiration worksheet", date: "2026-11-23" } }],
      "Scheduling it.",
      { calls: [{ tool: "schedule_task", args: { task_query: "Cell respiration worksheet", date: "2026-11-23" } }], reply: "Scheduled using your syllabus and class notes." },
    );
    await engine.run("plan my biology homework this week using the syllabus and class notes");
    expect(repairNotes).toHaveLength(1);
    expect(repairNotes[0]).toMatch(/Tool observations/);
    expect(repairNotes[0]).toMatch(/Nguyen/);
    expect(store.state.blocks.some((b) => b.task_id === "t-bio")).toBe(true);
  });

  it("feeds real inspect_knowledge observations back and applies the planned follow-up", async () => {
    const { store, engine, repairNotes } = make(
      [{ tool: "inspect_knowledge", args: { topic: "all", course: "Biology" } }],
      "Let me check.",
      { calls: [{ tool: "schedule_task", args: { task_query: "Cell respiration worksheet", date: "2026-11-23" } }], reply: "Scheduled your biology worksheet using the syllabus and class notes." },
    );
    const out = await engine.run("plan my biology homework this week using the syllabus and class notes");
    expect(repairNotes).toHaveLength(1);
    expect(repairNotes[0]).toMatch(/Tool observations/);
    expect(repairNotes[0]).toMatch(/Nguyen/);
    expect(repairNotes[0]).toMatch(/Cell Respiration/);
    expect(out.map((o) => o.text).join("\n")).toMatch(/Cell respiration worksheet|Scheduled/);
    expect(store.state.blocks.some((b) => b.task_id === "t-bio")).toBe(true);
  });

  it("does NOT run a follow-up for a plain 1-call lookup (existing tests stay 1-call)", async () => {
    const { engine, repairNotes } = make(
      [{ tool: "inspect_knowledge", args: { topic: "school" } }],
      "",
      { calls: [{ tool: "plan_work", args: { items: [{ what: "AIME", minutes: 60 }] } }], reply: "should not happen" },
    );
    const out = await engine.run("when is school out today?");
    expect(repairNotes).toHaveLength(0);
    expect(out.map((o) => o.text).join("\n")).toMatch(/School:/);
    expect(engine.undoLastAI()).toBeNull();
  });

  it("inspect_knowledge via engine.run is read-only (no undo step)", async () => {
    const { engine } = make([{ tool: "inspect_knowledge", args: { topic: "class_notes" } }], "", null);
    const out = await engine.run("what did we cover in biology class?");
    expect(out.map((o) => o.text).join("\n")).toMatch(/glycolysis/i);
    expect(engine.undoLastAI()).toBeNull();
  });

  it("look_up source mine supports syllabus/class_notes/school topics", async () => {
    const { engine } = make([{ tool: "look_up", args: { source: "mine", topic: "syllabus", query: "Biology" } }], "", null);
    const out = await engine.run("what is on the biology syllabus?");
    expect(out.map((o) => o.text).join("\n")).toMatch(/Nguyen/);
    expect(out.map((o) => o.text).join("\n")).toMatch(/syllabus/i);
  });
});

describe("Engine.completeBlock (Today quick-Done)", () => {
  function makeEngine() {
    const store = new Store(null, false);
    const st = withKnowledge();
    st.blocks = st.blocks.filter((b) => b.status === "planned");
    if (!st.buckets.some((b) => b.key === "Biology"))
      st.buckets.push({ key: "Biology", name: "Biology", target_hours: 0, logged_minutes: 0, week: "", load: 3 });
    const d = "2026-11-19"; // NOW's day, so replan doesn't mark the fixture blocks missed
    st.blocks.push(
      { id: "cb-task", date: d, start: `${d}T16:00`, end: `${d}T16:45`,
        kind: "task", task_id: "t-bio", bucket: "Biology", title: "Cell respiration worksheet",
        load: 3, quiet: false, locked: true, status: "planned" },
      { id: "cb-other", date: d, start: `${d}T17:00`, end: `${d}T17:30`,
        kind: "bucket", bucket: "AIME", title: "AIME practice",
        load: 2, quiet: false, locked: true, status: "planned" },
    );
    store.state = st;
    const llm = new LLMClient();
    llm.command = async () => ({ calls: [], modelCalls: [], reply: "", thinking: "", via: "llm" as const });
    return { store, engine: new Engine(store, llm, () => at) };
  }

  it("logs the block's planned minutes, marks block+task done, credits bucket+task", () => {
    const { store, engine } = makeEngine();
    engine.completeBlock("cb-task");
    const st = store.state;
    expect(st.blocks.find((b) => b.id === "cb-task")?.status).toBe("done");
    const task = st.tasks.find((t) => t.id === "t-bio");
    expect(task?.status).toBe("done");
    expect(task?.logged_minutes).toBe(45); // planned 45m, never a 1-minute stub
    const ses = st.sessions.filter((s) => s.task_id === "t-bio");
    expect(ses).toHaveLength(1);
    expect(ses[0]).toMatchObject({ planned_min: 45, actual_min: 45, outcome: "done" });
    // bucket credited with the session's minutes (week rollover may zero a stale bucket first)
    expect(st.buckets.find((b) => b.key === "Biology")?.logged_minutes).toBeGreaterThanOrEqual(45);
    expect(st.timer.state).toBe("idle");
  });

  it("never clobbers another block's running timer, and respects an actual-minutes override", () => {
    const { store, engine } = makeEngine();
    store.state.timer = { state: "running", bucket: "AIME", block_id: "cb-other", planned_min: 30,
      started_at: at.toISOString(), elapsed_sec: 300 };
    engine.completeBlock("cb-task", 20);
    const st = store.state;
    expect(st.timer).toMatchObject({ state: "running", block_id: "cb-other", bucket: "AIME" });
    expect(st.blocks.find((b) => b.id === "cb-other")?.status).toBe("planned");
    const ses = st.sessions.filter((s) => s.task_id === "t-bio");
    expect(ses).toHaveLength(1);
    expect(ses[0]).toMatchObject({ planned_min: 45, actual_min: 20 });
    expect(st.tasks.find((t) => t.id === "t-bio")?.logged_minutes).toBe(20);
  });

  it("finishes this block's own running timer cleanly, topping up to planned minutes once", () => {
    const { store, engine } = makeEngine();
    store.state.timer = { state: "running", bucket: "Biology", task_id: "t-bio", block_id: "cb-task",
      planned_min: 45, started_at: at.toISOString(), elapsed_sec: 120 };
    engine.completeBlock("cb-task");
    const st = store.state;
    expect(st.timer.state).toBe("idle");
    expect(st.blocks.find((b) => b.id === "cb-task")?.status).toBe("done");
    const ses = st.sessions.filter((s) => s.task_id === "t-bio");
    expect(ses).toHaveLength(1); // exactly one session: finishSession's, topped up, no double-count
    expect(ses[0].actual_min).toBe(45);
    expect(st.tasks.find((t) => t.id === "t-bio")?.logged_minutes).toBe(45);
  });

  it("is a no-op for an already-done block", () => {
    const { store, engine } = makeEngine();
    engine.completeBlock("cb-task");
    const n = store.state.sessions.length;
    engine.completeBlock("cb-task");
    expect(store.state.sessions.length).toBe(n);
    expect(store.state.tasks.find((t) => t.id === "t-bio")?.logged_minutes).toBe(45);
  });
});

describe("small-model inspect_knowledge action (K3 on-device path)", () => {
  const fake: AskJSON = async (system) =>
    system.startsWith("You label")
      ? { actions: ["inspect_knowledge"] }
      : { topic: "syllabus", course: "Biology", query: "cell respiration" };

  it("maps fields to a validated inspect_knowledge call", async () => {
    const st = withKnowledge();
    const plan = await smallPlan(fake, "what is on the biology syllabus? plan my homework using class notes", st, at);
    expect(plan.calls).toEqual([{ tool: "inspect_knowledge", args: { topic: "syllabus", course: "Biology", query: "cell respiration" } }]);
    expect(validateCalls(plan.calls)).toHaveLength(1);
  });

  it("normalises empty/unknown course and query to null", async () => {
    const st = withKnowledge();
    const plan = await smallPlan(
      async (system) => (system.startsWith("You label") ? { actions: ["inspect_knowledge"] } : { topic: "all", course: "none", query: "none" }),
      "plan my homework using the syllabus and class notes",
      st, at,
    );
    expect(plan.calls).toEqual([{ tool: "inspect_knowledge", args: { topic: "all", course: null, query: null } }]);
  });
});
