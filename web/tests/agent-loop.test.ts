import { describe, expect, it } from "vitest";
import { buildBlockState } from "../bench/block-cases";
import { NOW } from "../bench/cases";
import type { ToolCall } from "../src/ai/heuristics";
import { LLMClient } from "../src/ai/llmClient";
import { Engine } from "../src/app/engine";
import { Store } from "../src/core/store";
import { betterTry, inventedTimes, keptChanges } from "../src/app/turn";
import { ungroundedClaims } from "../src/ai/memory";

const SAT = "2026-11-21";
type Turn = { calls: ToolCall[]; reply?: string };
/** An engine whose model says `first`, and `fix` if it is shown a failed try. */
function make(first: Turn, fix?: Turn) {
  const store = new Store(null, false);
  store.state = buildBlockState();
  const llm = new LLMClient();
  const notes: string[] = [];
  let asked = 0;
  llm.command = async (text) => {
    asked++;
    llm.lastSelfChecked = false;
    llm.chatHistory.push({ role: "user", content: text }, { role: "assistant", content: first.reply ?? "" });
    return { calls: structuredClone(first.calls), modelCalls: [], reply: first.reply ?? "", thinking: "", via: "llm" as const };
  };
  llm.repair = async (_t, _s, _n, _tried, note) => { notes.push(note); return fix ? { calls: structuredClone(fix.calls), reply: fix.reply ?? "" } : null; };
  const engine = new Engine(store, llm, () => NOW);
  return { store, engine, notes, llm, asked: () => asked };
}
const find = (s: Store, id: string) => s.state.blocks.find((b) => b.id === id);
const move = (target: string): ToolCall => ({ tool: "edit_block", args: { target, date: SAT, start: "16:00" } });

describe("check, then answer", () => {
  it("shows the model the failure and applies the better second try, once", async () => {
    const { store, engine, notes } = make({ calls: [move("chemistry lab that isn't there")], reply: "Moved it to 4 PM." }, { calls: [move("PHYSICS")], reply: "Moved Physics to 4 PM." });
    const out = await engine.run("move my physics block saturday to 4");
    expect(notes).toHaveLength(1);
    expect(notes[0]).toMatch(/FAILED/);
    expect(find(store, "sat-phys")).toMatchObject({ start: `${SAT}T16:00` });
    expect(out.some((o) => o.text === "Moved Physics to 4 PM.")).toBe(true);
    expect(engine.undoLastAI()).not.toBeNull();
    expect(find(store, "sat-phys")!.start).toBe(buildBlockState().blocks.find((b) => b.id === "sat-phys")!.start);
  });
  it("makes no extra request when everything worked", async () => {
    const { notes, engine } = make({ calls: [move("PHYSICS")], reply: "Moved Physics to 4 PM." });
    await engine.run("move my physics block saturday to 4");
    expect(notes).toHaveLength(0);
  });
  it("trying on a copy leaves the real plan alone until it is applied", async () => {
    const { store, engine } = make({ calls: [{ tool: "clear_day", args: { date: SAT } }] });
    const before = JSON.stringify(store.state.blocks);
    await engine.run("clear my saturday");
    expect(JSON.stringify(store.state.blocks)).toBe(before);
    expect(engine.pendingAsk?.options).toEqual(["Apply", "Cancel"]);
  });
  it("a second try can't win by leaving out the part that failed", () => {
    const ok = { tone: "ok", text: "a" }, bad = { tone: "warn", text: "b" };
    expect(betterTry([ok, bad], [ok])).toBe(false);
    expect(betterTry([ok, bad], [ok, ok])).toBe(true);
    expect(betterTry([ok], [bad])).toBe(false);
  });
  it("never runs timers or email twice", async () => {
    const { engine, notes } = make({ calls: [{ tool: "draft_email", args: { to: "counselor", subject: "Hi", reason: "x", body: "Hello" } }, move("nothing like this")] });
    await engine.run("email my counselor and move the thing");
    expect(notes).toHaveLength(0);
    expect((engine.state.drafts ?? []).length).toBeLessThanOrEqual(1);
  });
});

describe("large changes wait for a yes", () => {
  it("Apply does it without asking the model again", async () => {
    const m = make({ calls: [{ tool: "clear_day", args: { date: SAT } }] });
    const [q] = await m.engine.run("clear my saturday");
    expect(q.text).toMatch(/Clear Saturday/);
    await m.engine.run("Apply");
    expect(m.asked()).toBe(1);
    expect(m.store.state.blocks.filter((b) => b.date === SAT && b.status === "planned")).toHaveLength(0);
  });
  it("Cancel changes nothing, and the next message starts clean", async () => {
    const m = make({ calls: [{ tool: "clear_day", args: { date: SAT } }] });
    const before = JSON.stringify(m.store.state.blocks);
    await m.engine.run("clear my saturday");
    expect((await m.engine.run("cancel"))[0].text).toMatch(/Nothing changed/);
    expect(JSON.stringify(m.store.state.blocks)).toBe(before);
    expect(m.engine.pendingAsk).toBeNull();
  });
  it("a routine change the message didn't name is asked about; one it named is not", async () => {
    const sneaky = make({ calls: [{ tool: "set_schedule", args: { dinner_start: "18:15" } }] });
    const was = sneaky.store.state.rules.dinner_start;
    await sneaky.engine.run("make things a bit earlier");
    expect(sneaky.engine.pendingAsk?.question).toMatch(/every week/);
    expect(sneaky.store.state.rules.dinner_start).toBe(was);
    const plain = make({ calls: [{ tool: "set_schedule", args: { dinner_start: "18:15" } }] });
    await plain.engine.run("dinner is at 6:15 now");
    expect(plain.store.state.rules.dinner_start).toBe("18:15");
  });
});

describe("one question per request", () => {
  it("after an answer, a second question is replaced by acting", async () => {
    const question: ToolCall = { tool: "ask_user", args: { question: "Which day?", options: ["Saturday", "Sunday"] } };
    const m = make({ calls: [question] }, { calls: [move("PHYSICS")], reply: "Moved Physics to 4 PM." });
    await m.engine.run("move physics");
    expect(m.engine.pendingAsk).not.toBeNull();
    await m.engine.run("Saturday");
    expect(m.engine.pendingAsk).toBeNull();
    expect(find(m.store, "sat-phys")).toMatchObject({ start: `${SAT}T16:00` });
  });
});

describe("the reply must match what happened", () => {
  it("claims of moving or renaming need a call that does it", () => {
    expect(ungroundedClaims("I moved your block to Friday.", ["remember"])).toContain("moved it");
    expect(ungroundedClaims("Renamed it to Essay.", ["remember"])).toContain("renamed it");
    expect(ungroundedClaims("Renamed it to Essay.", ["edit_block"])).toEqual([]);
    expect(ungroundedClaims("Want me to move it? I could have moved it.", [])).toEqual([]);
  });
  it("hides a reply that states a time nothing is set to", async () => {
    const { engine } = make({ calls: [move("PHYSICS")], reply: "Moved Physics to 2:20 PM." });
    const out = await engine.run("move my physics block saturday to 4");
    expect(out.map((o) => o.text).join(" ")).not.toMatch(/2:20/);
  });
  it("accepts times from the outcome, the calendar and the student's words, and ignores suggestions", () => {
    const st = buildBlockState();
    expect(inventedTimes("Moved it to 4 PM.", [{ text: "Moved to Sat 4:00 PM" }], "", st, NOW)).toEqual([]);
    expect(inventedTimes("Moved it to 3:05.", [], "put it at 3:05", st, NOW)).toEqual([]);
    expect(inventedTimes("You could try a break at 3:05 AM.", [], "", st, NOW)).toEqual([]);
  });
  it("only counts blocks the student placed, not the planner's own reshuffling", () => {
    const a = buildBlockState(), z = structuredClone(a);
    for (const b of z.blocks) if (b.status === "planned") { b.locked = false; b.start = b.start.replace(/T\d\d/, "T11"); }
    expect(keptChanges(a, z)).toEqual([]);
  });
});
