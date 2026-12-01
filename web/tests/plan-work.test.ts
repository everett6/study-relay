import { describe, expect, it } from "vitest";
import { parseWorkList, ruleParse, validateCalls } from "../src/ai/heuristics";
import { placeWork } from "../src/app/planWork";
import { Engine } from "../src/app/engine";
import { LLMClient } from "../src/ai/llmClient";
import { Store } from "../src/core/store";
import { defaultState, type State } from "../src/core/types";
import { parseLocal } from "../src/core/time";

const NOW = new Date(2026, 10, 30, 15, 0); // Monday 3 PM
let n = 0;
const id = () => `id${n++}`;

describe("Plan it on the Board", () => {
  it("plans exactly that assignment, whatever its title says, and can be undone", async () => {
    for (const title of ["Romeo and Juliet essay", "1.4 Friday Homework", "AIME, AMC and physics notes"]) {
      const store = new Store(null, false);
      store.state = defaultState();
      store.update((s) => {
        s.tasks = ["x", "t1"].map((id) => ({ id, source: "canvas", course: "English", title, category: "homework", task_type: "HW", cognitive_load: 3, llm_minutes: 60,
          estimated_minutes: 60, confidence: 0.8, recommended_45m_blocks: [], est_source: "heuristic", logged_minutes: 0, status: "open", due_at: "2026-12-05T23:59" }) as State["tasks"][number]);
      });
      const engine = new Engine(store, new LLMClient(), () => NOW);
      expect(await engine.planTask("t1")).toMatch(/^On your calendar:/);
      expect(store.state.tasks.map((t) => t.id)).toEqual(["x", "t1"]);
      const mine = store.state.blocks.filter((b) => b.locked);
      expect(mine.length).toBeGreaterThan(0);
      expect(mine.every((b) => b.task_id === "t1")).toBe(true);
      await engine.run("/undo");
      expect(store.state.blocks.filter((b) => b.locked)).toEqual([]);
    }
  });
});

describe("work lists become calendar blocks", () => {
  it("splits the student's message into separate pieces of work", () => {
    const w = parseWorkList("add task to friday, including finishing english homework paper managerie, english extra credit, and also physics worksheet and AIME", NOW);
    expect(w?.date).toBe("2026-12-04");
    expect(w?.items.map((i) => i.what)).toEqual(["english homework paper managerie", "english extra credit", "physics worksheet", "aime"]);
    expect(ruleParse("Finish english homework, english extra credit, physics and AIME tomorrow", NOW, defaultState().buckets)[0].tool).toBe("plan_work");
  });
  it("leaves other requests alone", () => {
    expect(parseWorkList("move AIME to friday and cancel physics", NOW)).toBeNull();
    expect(parseWorkList("what's due friday and monday?", NOW)).toBeNull();
    expect(parseWorkList("/calendar 1h AIME, english reading 30 min evening", NOW, true)).toEqual({
      items: [{ what: "aime", minutes: 60 }, { what: "english reading", minutes: 30 }], date: null, window: "evening" });
  });
  it("accepts the model's plan_work calls, even loosely shaped", () => {
    expect(validateCalls([{ tool: "plan_work", args: { items: ["physics worksheet", { what: "AIME", minutes: 45 }], date: "2026-12-04" } }])[0].args.items)
      .toEqual([{ what: "physics worksheet" }, { what: "AIME", minutes: 45 }]);
    expect(validateCalls([{ tool: "plan_work", args: { items: [] } }])).toEqual([]);
  });
  it("gives each piece its own kept block, hardest first, with breaks, around fixed time", () => {
    const s = defaultState();
    const plan = placeWork(s, [{ what: "english extra credit", minutes: 30 }, { what: "physics worksheet", minutes: 45 }, { what: "AIME" }], { date: "2026-12-04" }, NOW, id);
    expect(plan.blocks.length).toBeGreaterThanOrEqual(3);
    expect(new Set(plan.blocks.map((b) => b.date))).toEqual(new Set(["2026-12-04"]));
    expect(plan.blocks.every((b) => b.locked && b.status === "planned")).toBe(true);
    const sorted = [...plan.blocks].sort((a, b) => a.start.localeCompare(b.start));
    for (let i = 1; i < sorted.length; i++) {
      expect(parseLocal(sorted[i].start).getTime() - parseLocal(sorted[i - 1].end).getTime()).toBeGreaterThanOrEqual(s.rules.break_min * 60000);
    }
    expect(plan.blocks.find((b) => b.bucket === "AIME")?.kind).toBe("bucket");
    expect(plan.tasks.map((t) => t.course).sort()).toEqual(["English", "Physics"]);
    expect(plan.lines.join("\n")).toMatch(/Fri .* · Physics: Physics worksheet/);
  });
  it("moves work off a day that is blocked all day and says why", () => {
    const s: State = defaultState();
    s.events.push({ id: "ski", title: "Skiing", kind: "blackout", start: "2026-12-04T00:00", end: "2026-12-04T23:59" });
    const plan = placeWork(s, [{ what: "physics worksheet" }, { what: "AIME" }], { date: "2026-12-04" }, NOW, id);
    expect(plan.blocks.every((b) => b.date > "2026-12-04")).toBe(true);
    expect(plan.notes[0]).toBe("Friday is blocked (Skiing), so the work went to the next free time");
  });
  it("prefers the hours the student usually studies", () => {
    const s = defaultState();
    // a habit of starting at 8:45 PM, after dinner
    s.sessions = [1, 2, 3, 4, 5, 8, 9].map((d) => ({ id: `s${d}`, bucket: "AIME", planned_min: 45, actual_min: 45, energy: "med", outcome: "done",
      ended_at: new Date(2026, 10, 30 - d, 21, 30).toISOString() }));
    const plan = placeWork(s, [{ what: "physics worksheet", minutes: 40 }], { date: "2026-12-04" }, NOW, id);
    expect(plan.blocks[0].start).toBe("2026-12-04T20:30"); // same half hour as the habit, right after dinner
  });
  it("runs from the chat and from /calendar, and can be undone", async () => {
    const store = new Store(null, false);
    store.state = defaultState();
    const engine = new Engine(store, new LLMClient(), () => NOW);
    const out = await engine.run("/calendar english extra credit, physics worksheet and AIME friday");
    expect(out.map((r) => r.text).join("\n")).toMatch(/On your calendar:\nFri /);
    expect(store.state.blocks.filter((b) => b.locked && b.date === "2026-12-04").length).toBeGreaterThanOrEqual(3);
    expect(store.state.tasks.some((t) => /extra credit/i.test(t.title))).toBe(true);
    engine.undoLastAI();
    expect(store.state.tasks.some((t) => /extra credit/i.test(t.title))).toBe(false);
    expect((await engine.run("/help"))[0].text).toMatch(/\/calendar/);
    await engine.run("finish english homework and the physics worksheet tomorrow");
    expect(store.state.blocks.some((b) => b.locked && b.date === "2026-12-01")).toBe(true);
  });
  it("matches real assignments, never a saved milestone, and each only once", () => {
    const s = defaultState();
    const base = { category: "homework" as const, task_type: "HW" as const, cognitive_load: 3, llm_minutes: 40, estimated_minutes: 40, human_minutes: null,
      confidence: 0.5, recommended_45m_blocks: [40], est_source: "heuristic" as const, logged_minutes: 0, status: "open" as const };
    s.tasks = [
      { ...base, id: "ec", source: "canvas", course: "English 1A", title: "Alice In Wonderland EC", due_at: "2026-12-01T23:59" },
      { ...base, id: "lump", source: "assistant", course: "College Planning", title: "Finish English homework paper managerie, English extra credit, physics worksheet, and AIME", due_at: "2026-12-04T23:59" },
    ];
    const plan = placeWork(s, [{ what: "english homework paper managerie" }, { what: "physics worksheet" }], { date: "2026-12-04" }, NOW, id);
    expect(plan.blocks.some((b) => b.task_id === "lump")).toBe(false);
    expect(plan.tasks.map((t) => t.title)).toEqual(["English homework paper managerie", "Physics worksheet"]);
  });
});
