import { describe, expect, it } from "vitest";
import { addNote, isCorrection, removeNote, WEEKDAY_RE } from "../src/ai/memory";
import { parseHabit } from "../src/ai/heuristics";
import { decide, quadrant, rankTasks, taskSignals } from "../src/core/matrix";
import { Engine } from "../src/app/engine";
import { LLMClient } from "../src/ai/llmClient";
import { Store } from "../src/core/store";
import { defaultState, type AINote, type Task } from "../src/core/types";

const NOW = new Date(2026, 10, 26, 18, 0); // Thu 6 PM
const task = (id: string, over: Partial<Task>): Task => ({ id, source: "manual", course: "Bio", title: id, category: "homework", task_type: "HW",
  cognitive_load: 3, llm_minutes: 30, estimated_minutes: 30, confidence: 0.5, recommended_45m_blocks: [30], est_source: "heuristic",
  logged_minutes: 0, status: "open", ...over } as Task);

describe("priority matrix", () => {
  it("ranks an urgent graded test above a far-off small task", () => {
    const st = { tasks: [task("worksheet", { due_at: "2026-12-08T23:59", points: 5 }), task("unit test", { category: "test", due_at: "2026-11-27T08:00", points: 100 })], grades: [], flags: [] };
    const r = rankTasks(st, NOW);
    expect(r[0].task.id).toBe("unit test");
    expect(r[0].quadrant).toBe("do");
    expect(quadrant(taskSignals(st.tasks[0], st, NOW))).toBe("later");
  });
  it("overdue is fully urgent and high priority pulls importance up", () => {
    const st = { tasks: [task("late", { due_at: "2026-11-20T23:59", priority: "high" })], grades: [], flags: [] };
    const s = taskSignals(st.tasks[0], st, NOW);
    expect(s.urgency).toBe(1);
    expect(s.importance).toBeGreaterThanOrEqual(0.5);
  });
});

describe("decision matrix", () => {
  it("weights, flips lower-better criteria and reports robustness", () => {
    const r = decide(["PRIMES", "RSI"], [{ name: "prestige", weight: 5 }, { name: "cost", weight: 2, lower_better: true }, { name: "fit", weight: 4 }],
      [[8, 2, 9], [10, 6, 6]])!;
    expect(r.winner).toBe("PRIMES");
    expect(r.ranking[0].total).toBeGreaterThan(r.ranking[1].total);
    expect(typeof r.robust).toBe("boolean");
    expect(decide(["only one"], [{ name: "x", weight: 1 }], [[5]])).toBeNull();
  });
  it("the engine answers 'what should I do first' with the matrix and changes nothing", async () => {
    const store = new Store(null, false);
    store.state = defaultState();
    store.state.tasks.push(task("essay", { due_at: "2026-11-27T23:59", points: 50 }), task("reading", { due_at: "2026-12-09T23:59" }));
    const engine = new Engine(store, new LLMClient(), () => NOW);
    const before = store.state.tasks.length;
    const out = await engine.run("what should i do first");
    expect(out.map((o) => o.text).join(" ")).toMatch(/priority matrix[\s\S]*1\. Bio: essay/);
    expect(engine.lastMatrix?.kind).toBe("tasks");
    expect(store.state.tasks.length).toBe(before);
    // the suggestion button's own wording must work without a model too
    for (const q of ["What should I work on next?", "Help me plan my week"]) {
      const out2 = await engine.run(q);
      expect(out2.map((o) => o.text).join(" ")).toMatch(/priority matrix[\s\S]*1\. Bio: essay/);
    }
    expect(store.state.tasks.length).toBe(before);
  });
});

describe("bug-check fixes", () => {
  it("a school start time change is a rule, never a 9-hour weekly goal", async () => {
    for (const q of ["Change my regular school start time to 9 AM", "set my school start time to 9am"]) {
      const store = new Store(null, false);
      store.state = defaultState();
      const goal = store.state.buckets.find((b) => b.key === "SCHOOL")?.target_hours;
      await new Engine(store, new LLMClient(), () => NOW).run(q);
      expect(store.state.rules.school_start).toBe("09:00");
      expect(store.state.buckets.find((b) => b.key === "SCHOOL")?.target_hours).toBe(goal);
    }
  });
  it("routines don't delete unrelated tasks or overwrite similar routines", async () => {
    const store = new Store(null, false);
    store.state = defaultState();
    store.state.tasks.push(task("ws", { course: "Physics", title: "Physics worksheet 4" }));
    store.state.rules.habits = [{ id: "h1", title: "Piano scales", minutes: 20 }];
    const engine = new Engine(store, new LLMClient(), () => NOW);
    await engine.run("physics 20 min every day");
    expect(store.state.tasks.some((t) => t.id === "ws")).toBe(true);
    await engine.run("piano 15 min every day");
    expect(store.state.rules.habits!.find((h) => h.id === "h1")).toMatchObject({ title: "Piano scales", minutes: 20 });
  });
  it("parses lengths, noon and weekdays correctly", () => {
    expect(parseHabit("scales 15-20 min every day")?.args).toMatchObject({ minutes: 15 });
    expect(parseHabit("vocab 15 min every day at 12:30")?.args).toMatchObject({ start: "12:30" });
    const sat = parseHabit("satire reading 20 min every day")!;
    expect(sat.args).toMatchObject({ days: null });
    expect(String(sat.args.title).toLowerCase()).toContain("satire");
    expect(parseHabit("drop-in tutoring 30 min every day")?.args.remove).toBeUndefined();
    expect(parseHabit("stop piano every day")?.args.remove).toBe(true);
    expect("satisfied".match(WEEKDAY_RE)).toBeNull();
    expect("thursday".match(WEEKDAY_RE)?.[1]).toBe("thu");
  });
  it("memory notes merge, evict and forget safely", () => {
    let n: AINote[] = addNote([], { kind: "profile", text: "Has AP Physics exam in May", source: "model" });
    n = addNote(n, { kind: "profile", text: "AP", source: "model" });
    expect(n.some((x) => x.text === "Has AP Physics exam in May")).toBe(true);
    let l: AINote[] = [];
    for (let i = 0; i < 24; i++) l = addNote(l, { kind: "lesson", text: `model lesson number ${i} about topic${i}`, source: "model" });
    l = addNote(l, { kind: "lesson", text: "brand new correction about calendars", source: "auto" });
    expect(l.some((x) => x.text === "brand new correction about calendars")).toBe(true);
    const r = removeNote([{ id: "1", kind: "profile", text: "Knows calculus", date: "2026-11-26", source: "model" }], "no");
    expect(r.removed.length).toBe(0);
    expect(isCorrection("No thanks, that is all")).toBe(false);
    expect(isCorrection("no u dumbass tomorrow")).toBe(true);
  });
});

describe("matrix keyboard nav over visible tasks (audit round 5)", () => {
  it("j/k walk the filtered list, not the hidden full ranking", async () => {
    const src = await (await import("node:fs/promises")).readFile("src/app/matrixView.ts", "utf8");
    // latestRankedIds must be derived from `filtered` (updated inside refilter),
    // never from the unfiltered allRanked.
    expect(src).toContain("latestRankedIds = filtered.map((r) => r.task.id);");
    expect(src).not.toContain("latestRankedIds = allRanked.map");
  });
});
