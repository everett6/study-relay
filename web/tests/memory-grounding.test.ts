import { describe, expect, it } from "vitest";
import { addNote, expandSlang, isCorrection, memoryText, repairCalls, ungroundedClaims } from "../src/ai/memory";
import { parseHabit, validateCalls } from "../src/ai/heuristics";
import { plan } from "../src/core/schedule";
import { Engine } from "../src/app/engine";
import { LLMClient } from "../src/ai/llmClient";
import { Store } from "../src/core/store";
import { defaultState } from "../src/core/types";

const NOW = new Date(2026, 10, 26, 18, 0); // Thursday 6 PM

/** an engine whose model answers from a script, one reply per call */
function scripted(replies: object[]) {
  const store = new Store(null, false);
  store.state = defaultState();
  const llm = new LLMClient();
  const seen: string[] = [];
  let i = 0;
  (llm as unknown as { engine: unknown }).engine = { chat: async (req: { messages: { content: string }[] }) => {
    seen.push(req.messages.map((m) => m.content).join("\n---\n"));
    return JSON.stringify(replies[Math.min(i++, replies.length - 1)]);
  } };
  (llm as unknown as { status: unknown }).status = { state: "ready" };
  return { store, llm, seen, engine: new Engine(store, llm, () => NOW) };
}

describe("memory notes", () => {
  it("dedups, counts hits and stays capped", () => {
    let n = addNote([], { kind: "slang", text: "affecient = Affecienta ACT vocab", term: "affecient", meaning: "Affecienta ACT vocab", source: "model" });
    n = addNote(n, { kind: "slang", text: "x", term: "Affecient", meaning: "Affecienta ACT vocab", source: "model" });
    expect(n).toHaveLength(1);
    expect(n[0].hits).toBe(2);
    for (let k = 0; k < 40; k++) n = addNote(n, { kind: "lesson", text: `lesson number ${k} about thing${k}`, source: "auto" });
    expect(n.filter((x) => x.kind === "lesson").length).toBe(24);
    expect(memoryText(n)).toMatch(/affecient = Affecienta ACT vocab/i);
  });
  it("expands texting slang and learned words for the rules", () => {
    const notes = addNote([], { kind: "slang", text: "", term: "affecient", meaning: "Affecienta ACT vocab", source: "model" });
    expect(expandSlang("add affecient 15 min every day tmr pls", notes)).toBe("add Affecienta ACT vocab 15 minutes every day tomorrow please");
    expect(expandSlang("unit test", notes)).toBe("unit test"); // "u" only as a whole word
  });
  it("spots corrections, not ordinary messages", () => {
    for (const t of ["no u fucking dumbass tommorow add it", "I said tomorrow", "that's not what i asked", "wtf why did you do that", "nope"])
      expect(isCorrection(t)).toBe(true);
    for (const t of ["add physics tomorrow", "know any good AIME books?", "notes for chem"]) expect(isCorrection(t)).toBe(false);
  });
});

describe("grounding", () => {
  it("flags claims that no call backs up", () => {
    expect(ungroundedClaims("Saved to memory: no AIME in the morning.", ["plan_work"])).toEqual(expect.arrayContaining(["saved it to memory"]));
    expect(ungroundedClaims("I put it on the actual calendar now, tomorrow.", ["set_bucket_target"])).toContain("put it on the calendar");
    expect(ungroundedClaims("Added 2h AIME tomorrow.", ["plan_work"])).toEqual([]);
    expect(ungroundedClaims("Want me to put it on the calendar tomorrow?", [])).toEqual([]);
  });
  it("turns a weekly goal used for a day into calendar blocks", () => {
    const calls = validateCalls([{ tool: "set_bucket_target", args: { bucket: "AIME", hours: 2 } }, { tool: "set_bucket_target", args: { bucket: "PHYSICS", hours: 2 } }]);
    const r = repairCalls("using the weekly calender add the aime blocks 2 hrs and physics block 2hr tomorrow", calls, NOW, defaultState());
    expect(r.calls).toEqual([{ tool: "plan_work", args: { items: [{ what: "AIME", minutes: 120 }, { what: "PHYSICS", minutes: 120 }], date: "2026-11-27", window: null } }]);
    // a real weekly target stays
    expect(repairCalls("i want aime 6 hours a week", calls.slice(0, 1), NOW, defaultState()).calls[0].tool).toBe("set_bucket_target");
  });
});

describe("timed routines", () => {
  it("reads a fixed time and places it there", () => {
    expect(parseHabit("affecient from 3:00-3:30 every day")).toMatchObject({ tool: "set_habit", args: { title: "Affecient", minutes: 30, start: "15:00" } });
    expect(parseHabit("lunch 12:00-12:45 every day")).toBeNull();
    const s = defaultState();
    s.rules.habits = [{ id: "h", title: "Scales", minutes: 30, start: "17:00" }];
    const b = plan(s, new Date(2026, 10, 30, 8, 0)).blocks.filter((x) => x.habit === "h");
    expect(b.filter((x) => x.start.endsWith("T17:00")).length).toBeGreaterThanOrEqual(5);
  });
});

describe("the engine learns and stays honest", () => {
  it("hides a reply that claims what didn't happen, and tells the model the truth next turn", async () => {
    const lie = { calls: [{ tool: "set_bucket_target", args: { bucket: "AIME", hours: 2 } }], reply: "Saved to memory: no AIME in the morning." };
    const { engine, store, llm } = scripted([lie, lie]);
    const out = await engine.run("dont start the morning with aime save that to memory");
    // set_bucket_target is not offered for this message, so every call is dropped and the
    // turn takes the "nothing was changed" path (reply hidden, truth recorded for next turn).
    expect(out.some((o) => /Nothing was changed/.test(o.text))).toBe(true);
    expect(out.some((o) => o.text.startsWith("Saved to memory"))).toBe(false);
    expect(llm.chatHistory.at(-1)!.content).toMatch(/What actually happened/);
    expect(store.state.ai_memory?.at(-1)?.content).toMatch(/nothing was changed/);
  });
  it("a self-check fixes a claim with the missing calls", async () => {
    // set_goal_days is NOT offered for a bare time-of-day preference ("dont start the morning
    // with aime" is a memory request), so the offered-tools filter drops it even when the
    // self-check reply includes it; only the remember call lands.
    const { engine, store } = scripted([
      { calls: [], reply: "Saved to memory: no AIME in the morning." },
      { calls: [{ tool: "set_goal_days", args: { bucket: "AIME", days: null, windows: ["afternoon", "evening"] } },
        { tool: "remember", args: { kind: "profile", text: "Doesn't want AIME in the morning" } }], reply: "AIME is now afternoons and evenings only." },
    ]);
    await engine.run("dont start the morning with aime save that to memory");
    expect(store.state.rules.goal_windows?.AIME).toBeUndefined();
    expect(store.state.ai_notes?.some((n) => n.kind === "profile" && /AIME/.test(n.text))).toBe(true);
  });
  it("self-checks a turn that did one part and only claimed the other", async () => {
    // set_goal_days is dropped by the offered-tools filter (see above), so the self-check
    // still runs (plan_work backs the calendar claim, the memory claim is unbacked) and the
    // essay lands, but no goal window is set.
    const { engine, store } = scripted([
      { calls: [{ tool: "plan_work", args: { items: [{ what: "English essay", minutes: 40 }], date: "2026-11-27" } }], reply: "Saved to memory: no AIME in the morning. Scheduled the essay." },
      { calls: [{ tool: "plan_work", args: { items: [{ what: "English essay", minutes: 40 }], date: "2026-11-27" } },
        { tool: "set_goal_days", args: { bucket: "AIME", days: null, windows: ["afternoon", "evening"] } }], reply: "AIME is afternoons and evenings now; the essay is on Friday." },
    ]);
    await engine.run("dont start the morning with aime save that to memory and add the english essay tomorrow");
    expect(store.state.rules.goal_windows?.AIME).toBeUndefined();
    expect(engine.lastTrace.join(" ")).toMatch(/Self-check/);
  });
  it("records a lesson when corrected and shows it in the next prompt", async () => {
    const { engine, store, seen } = scripted([
      { calls: [{ tool: "set_bucket_target", args: { bucket: "AIME", hours: 2 } }], reply: "AIME is now 2 h a week." },
      { calls: [{ tool: "remember", args: { kind: "slang", term: "affecient", meaning: "Affecienta ACT vocab" } }], reply: "Got it." },
      { calls: [], reply: "Sure." },
    ]);
    await engine.run("add aime 2 hrs");
    await engine.run("no u dumbass i said put it on the calendar, affecient means affecienta");
    expect(store.state.ai_notes?.some((n) => n.kind === "lesson" && n.source === "auto" && /add aime 2 hrs/.test(n.text))).toBe(true);
    expect(store.state.ai_notes?.some((n) => n.kind === "slang" && n.term === "affecient")).toBe(true);
    await engine.run("how's my week");
    expect(seen.at(-1)).toMatch(/Lessons from past mistakes/);
    expect(seen.at(-1)).toMatch(/affecient = Affecienta ACT vocab/);
  });
  it("goal sessions from chat respect time windows and aren't cut into slivers", async () => {
    const { engine, store } = scripted([{ calls: [{ tool: "plan_work", args: { items: [{ what: "AIME", minutes: 120 }], date: "2026-11-28" } }], reply: "" }]);
    store.state.rules.goal_windows = { AIME: ["afternoon", "evening"] };
    store.state.rules.block_min = 35; // the live setting that used to give 4 x 30-min pieces
    await engine.run("2 hr aime saturday");
    const aime = store.state.blocks.filter((b) => b.bucket === "AIME" && b.locked && b.date === "2026-11-28");
    expect(aime.length).toBeGreaterThan(0);
    expect(aime.every((b) => Number(b.start.slice(11, 13)) >= 12)).toBe(true);
    expect(aime.every((b) => !b.title.includes("—"))).toBe(true);
    expect(aime.every((b) => (Date.parse(b.end) - Date.parse(b.start)) / 60000 >= store.state.rules.min_block_min)).toBe(true);
    expect(aime.map((b) => (Date.parse(b.end) - Date.parse(b.start)) / 60000)).toEqual([60, 60]);
  });
  it("a calendar claim stands when the work landed on another day with a warning", async () => {
    const { engine, store } = scripted([{ calls: [{ tool: "plan_work", args: { items: [{ what: "AIME", minutes: 60 }], date: "2026-11-26" } }],
      reply: "I put AIME on your calendar." }]);
    store.state.events.push({ id: "ski", title: "Skiing", kind: "blackout", start: "2026-11-26T00:00", end: "2026-11-26T23:59" });
    const out = await engine.run("put aime on my calendar tn");
    expect(out.some((o) => /On your calendar:/.test(o.text))).toBe(true);
    expect(out.some((o) => /Not done/.test(o.text))).toBe(false);
  });
});
