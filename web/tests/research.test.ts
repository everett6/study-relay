import { describe, expect, it } from "vitest";
import { Engine } from "../src/app/engine";
import { cushion, nextReviewGap, plan } from "../src/core/schedule";
import { Store, type Transport } from "../src/core/store";
import { defaultState, type State, type Task } from "../src/core/types";

const NOW = new Date(2026, 10, 19, 15, 0); // Thu
const task = (p: Partial<Task>): Task => ({ id: "t", source: "manual", course: "Bio", title: "Unit test", category: "test", task_type: "Exam",
  due_at: "2026-11-25T08:30", cognitive_load: 3, llm_minutes: 60, estimated_minutes: 60, human_minutes: null, confidence: 0.6,
  recommended_45m_blocks: [], est_source: "heuristic", logged_minutes: 0, status: "open", ...p });
const withTasks = (...t: Task[]): State => { const s = defaultState(); s.tasks = t; for (const b of s.buckets) b.target_hours = 0; return s; };
const review = (gap: number, due: string) => task({ id: "r", title: "Review: osmosis", category: "quiz", due_at: due, review_gap: gap, estimated_minutes: 20 });

describe("spaced review", () => {
  it("waits longer each time, restarts when shaky, and stops once it has stuck", () => {
    const s = withTasks();
    expect([0, 2, 5, 13].map((p) => nextReviewGap(s, NOW, "Bio", p))).toEqual([2, 5, 13, 33]);
    expect(nextReviewGap(s, NOW, "Bio", 13, true)).toBe(2);
    expect(nextReviewGap(s, NOW, "Bio", 33)).toBeNull();
  });
  it("lands before that course's test, and not at all when the test is tomorrow", () => {
    expect(nextReviewGap(withTasks(task({})), NOW, "Bio", 5)).toBe(5);
    expect(nextReviewGap(withTasks(task({ due_at: "2026-11-22T08:30" })), NOW, "Bio", 5)).toBe(2);
    expect(nextReviewGap(withTasks(task({ due_at: "2026-11-20T08:30" })), NOW, "Bio")).toBeNull();
    expect(nextReviewGap(withTasks(task({ course: "Math", due_at: "2026-11-20T08:30" })), NOW, "Bio")).toBe(2);
  });
  it("is not planned on the day it was learned", () => {
    const days = plan(withTasks(review(2, "2026-11-21T21:00")), NOW).blocks.map((b) => b.date);
    expect(days.length).toBeGreaterThan(0);
    expect(days).not.toContain("2026-11-19");
  });
  it("checking a review off queues the next one, and undo takes it back", () => {
    const t: Transport = { async get() { return { version: 1, state: withTasks() }; }, async put() { return { ok: true, version: 2 }; } };
    const store = new Store(t, false), e = new Engine(store, {} as never, () => NOW);
    store.update((s) => { s.tasks = [review(2, "2026-11-19T21:00")]; });
    e.markDone("r");
    expect(store.state.tasks.find((x) => x.id === "rev-r")).toMatchObject({ review_gap: 5, due_at: "2026-11-24T21:00", title: "Review: osmosis" });
    e.markDone("r", false);
    expect(store.state.tasks.map((x) => x.id)).toEqual(["r"]);
  });
});

it("test study is spread one block a day", () => {
  const days = plan(withTasks(task({ estimated_minutes: 135 })), NOW).blocks.filter((b) => b.task_id === "t").map((b) => b.date);
  expect(days.length).toBe(3);
  expect(new Set(days).size).toBe(3);
});

describe("cushion", () => {
  it("reports the tightest deadline, and goes negative when the work cannot fit", () => {
    const easy = task({ id: "a", estimated_minutes: 30, due_at: "2026-11-25T08:30" });
    const roomy = cushion(withTasks(easy), NOW)!;
    expect(roomy.minutes).toBeGreaterThan(300);
    const tight = cushion(withTasks(easy, task({ id: "b", estimated_minutes: 900, due_at: "2026-11-20T08:30" })), NOW)!;
    expect(tight.task.id).toBe("b");
    expect(tight.minutes).toBeLessThan(0);
    expect(cushion(withTasks(), NOW)).toBeNull();
  });
  it("does not count a pinned block's work twice", () => {
    const s = withTasks(task({ estimated_minutes: 45 })), before = cushion(s, NOW)!.minutes;
    s.blocks.push({ id: "p", date: "2026-11-21", start: "2026-11-21T14:00", end: "2026-11-21T14:45", kind: "task", task_id: "t", bucket: "SCHOOL",
      title: "x", load: 3, quiet: false, locked: true, status: "planned" });
    s.tasks.push(task({ id: "z", estimated_minutes: 5 }));
    expect(Math.abs(cushion(s, NOW)!.minutes - before)).toBeLessThanOrEqual(15);
  });
});
