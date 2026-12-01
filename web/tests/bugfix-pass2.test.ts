import { describe, expect, it } from "vitest";
import { fixedSpans, plan, studyWindow } from "../src/core/schedule";
import { decide, taskSignals } from "../src/core/matrix";
import { defaultState, type State, type Task } from "../src/core/types";

const NOW = new Date(2026, 10, 19, 15, 0); // Thu Nov 19 2026, 3 PM
let n = 0;
const id = () => `p${++n}`;
function task(p: Partial<Task>): Task {
  return { id: p.id ?? `t${++n}`, source: "manual", course: "AP Physics C", title: "PS7", category: "homework", task_type: "HW",
    due_at: "2026-11-20T23:59", cognitive_load: 3, llm_minutes: 60, estimated_minutes: 60, human_minutes: null, confidence: 0.6,
    recommended_45m_blocks: [45], est_source: "heuristic", logged_minutes: 0, status: "open", ...p };
}
function state(tasks: Task[] = []): State { const s = defaultState(); s.tasks = tasks; s.buckets = []; return s; }

describe("at-risk flags", () => {
  it("does not flag a high-priority task due far away just because the pulled-forward window is full", () => {
    const s = state([task({ id: "big", priority: "high", due_at: "2027-05-10T08:00", estimated_minutes: 1500 })]);
    const r = plan(s, NOW, { newId: id });
    expect(r.atRisk.find((a) => a.task_id === "big")).toBeUndefined();
    // and it still gets more than two days' worth of work over the week
    expect(r.blocks.filter((b) => b.task_id === "big").length).toBeGreaterThan(4);
  });
  it("never flags a task with no due date", () => {
    const s = state([task({ id: "nodue", due_at: undefined, estimated_minutes: 3000 })]);
    expect(plan(s, NOW, { newId: id }).atRisk.find((a) => a.task_id === "nodue")).toBeUndefined();
  });
  it("still flags a real deadline that cannot be met", () => {
    const s = state([task({ id: "tight", due_at: "2026-11-19T18:00", estimated_minutes: 600 })]);
    expect(plan(s, NOW, { newId: id }).atRisk.find((a) => a.task_id === "tight")).toBeDefined();
  });
});

describe("sleep cutoff after midnight", () => {
  it("caps at midnight instead of wiping the day", () => {
    const s = state();
    s.rules.sleep_cutoff = "00:30";
    const [ws, we] = studyWindow(s.rules, NOW);
    expect(we.getTime()).toBeGreaterThan(ws.getTime());
    expect(fixedSpans(s.rules, NOW, []).find((f) => f.kind === "sleep")).toBeUndefined();
  });
});

describe("matrix robustness", () => {
  it("bad dates do not produce NaN scores", () => {
    const t = task({ due_at: "garbage" });
    const sig = taskSignals(t, { tasks: [t], grades: [], flags: [] }, NOW);
    expect(Number.isFinite(sig.urgency)).toBe(true);
  });
  it("decide picks the true winner on a near-tie and handles junk weights", () => {
    const r = decide(["A", "B"], [{ name: "x", weight: 1 }], [[7.04], [7.06]])!;
    expect(r.winner).toBe("B");
    expect(r.robust).toBe(true);
    const j = decide(["A", "B"], [{ name: "x", weight: "2" as unknown as number }, { name: "y", weight: NaN }], [[9, 0], [1, 10]])!;
    expect(j.winner).toBe("A");
    expect(j.weights).toEqual([1, 0]);
  });
});
