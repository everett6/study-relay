import { describe, expect, it } from "vitest";
import { parseHabit, ruleParse, validateCalls } from "../src/ai/heuristics";
import { plan } from "../src/core/schedule";
import { Engine } from "../src/app/engine";
import { LLMClient } from "../src/ai/llmClient";
import { Store } from "../src/core/store";
import { defaultState, type Task } from "../src/core/types";

const NOW = new Date(2026, 10, 30, 15, 0); // Monday 3 PM

describe("daily routines", () => {
  it("reads a routine, and asks for the length instead of guessing", () => {
    expect(parseHabit("add affecienta vocab 15 min every day")).toEqual({ tool: "set_habit", args: { title: "Affecienta vocab", minutes: 15, days: null, bucket: null } });
    expect(parseHabit("scales 20 minutes every monday and wednesday")?.args).toMatchObject({ title: "Scales", minutes: 20, days: [1, 3] });
    const q = parseHabit("add a block for affecienta every day");
    expect(q?.tool).toBe("ask_user");
    expect(q?.args.question).toMatch(/How long should Affecienta/);
    expect(parseHabit("stop affecienta every day")).toEqual({ tool: "set_habit", args: { title: "Affecienta", remove: true } });
    // clock times are protected time, not a routine
    expect(parseHabit("lunch 1-1:45 every day")).toBeNull();
    expect(ruleParse("add affecienta vocab 15 min every day", NOW, defaultState().buckets)[0].tool).toBe("set_habit");
    expect(validateCalls([{ tool: "set_habit", args: { title: "Vocab", minutes: 500 } }])).toEqual([]);
    expect(validateCalls([{ tool: "ask_user", args: { question: "Every day or once?", options: ["Every day", "Once", 3] } }])[0].args.options).toEqual(["Every day", "Once", "3"]);
  });
  it("puts exactly one block on each day, of the routine's length", () => {
    const s = defaultState();
    s.rules.habits = [{ id: "h1", title: "Affecienta vocab", minutes: 15, bucket: "ACT" }];
    const blocks = plan(s, NOW).blocks.filter((b) => b.habit === "h1");
    const days = blocks.map((b) => b.date);
    expect(new Set(days).size).toBe(days.length);
    expect(days.length).toBeGreaterThanOrEqual(6);
    expect(blocks.every((b) => (new Date(b.end).getTime() - new Date(b.start).getTime()) / 60000 === 15)).toBe(true);
    // set days only
    s.rules.habits = [{ id: "h2", title: "Scales", minutes: 20, days: [2, 4] }];
    const d2 = plan(s, NOW).blocks.filter((b) => b.habit === "h2").map((b) => new Date(b.date + "T12:00").getDay());
    expect(d2.sort()).toEqual([2, 4]);
  });
  it("replaces an old one-off task for the same routine", async () => {
    const store = new Store(null, false);
    store.state = defaultState();
    store.state.tasks.push({ id: "aff", source: "mcp", course: "ACT / Vocabulary", title: "Affecienta ACT Vocab Session (15m)", category: "homework", task_type: "HW",
      due_at: "2026-11-22T22:00", cognitive_load: 2, llm_minutes: 15, estimated_minutes: 15, human_minutes: 15, confidence: 0.4, recommended_45m_blocks: [15],
      est_source: "human", logged_minutes: 0, status: "open" } as Task);
    const engine = new Engine(store, new LLMClient(), () => NOW);
    const out = await engine.run("affecienta vocab 15 min every day");
    expect(out.map((r) => r.text).join(" ")).toMatch(/15 min every day.*Replaced the one-off task/);
    expect(store.state.tasks.some((t) => t.id === "aff")).toBe(false);
    expect(store.state.rules.habits?.[0]).toMatchObject({ minutes: 15, bucket: "ACT" });
    expect(store.state.blocks.filter((b) => b.habit && b.date === "2026-12-01").length).toBe(1);
  });
});

describe("asking instead of guessing", () => {
  it("asks, changes nothing, then acts on the answer", async () => {
    const store = new Store(null, false);
    store.state = defaultState();
    const engine = new Engine(store, new LLMClient(), () => NOW);
    const before = JSON.stringify(store.state.rules);
    const q = await engine.run("add a block for affecienta every day");
    expect(q[0].text).toMatch(/How long/);
    expect(engine.pendingAsk?.options).toContain("15 min");
    expect(JSON.stringify(store.state.rules)).toBe(before);
    const a = await engine.run("15 min");
    expect(a.map((r) => r.text).join(" ")).toMatch(/Affecienta: 15 min every day/);
    expect(engine.pendingAsk).toBeNull();
  });
});
