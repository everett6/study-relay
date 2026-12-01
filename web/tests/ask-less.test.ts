import { describe, expect, it } from "vitest";
import { buildBlockState } from "../bench/block-cases";
import { NOW } from "../bench/cases";
import { intendedTools, type ToolCall } from "../src/ai/heuristics";
import { LLMClient, needlessOverlapAsk } from "../src/ai/llmClient";
import { Engine } from "../src/app/engine";
import { Store } from "../src/core/store";

/** A real client whose model gives these answers in turn. */
function make(...answers: unknown[]) {
  const llm = new LLMClient();
  const l = llm as unknown as Record<string, unknown>;
  l.status = { state: "ready", provider: "native", model: "relay", modelLabel: "big test model" };
  Object.defineProperty(llm, "ready", { get: () => true });
  l.native = true;
  l.refreshNative = async () => {};
  let n = 0;
  l.jsonCall = async () => { const v = answers[Math.min(n, answers.length - 1)]; n++; return { value: v, raw: JSON.stringify(v), thinking: "" }; };
  const store = new Store(null, false);
  store.state = buildBlockState();
  return { store, llm, engine: new Engine(store, llm, () => NOW), calls: () => n };
}
const ask = (question: string) => ({ calls: [{ tool: "ask_user", args: { question, options: ["A", "B"] } }], reply: "" });

describe("overlap questions", () => {
  it("are needless when the time was given, but school, sleep and questions still ask", () => {
    expect(needlessOverlapAsk("swim meet friday 5 to 6pm", "That overlaps your dentist. Which wins?")).toBe(true);
    expect(needlessOverlapAsk("study physics 1 to 2 tomorrow", "That overlaps school. Which wins?")).toBe(false);
    expect(needlessOverlapAsk("research tonight 11 to 11:45", "That runs into your sleep cutoff. OK?")).toBe(false);
    expect(needlessOverlapAsk("can i fit physics at 6 friday?", "That overlaps the dentist. Add anyway?")).toBe(false);
    expect(needlessOverlapAsk("add physics friday", "Which physics task, lab or homework?")).toBe(false);
  });
  it("does it, says what it overlaps, and can be undone", async () => {
    const { store, engine } = make(ask("Choir runs into your dentist appointment. Which wins?"),
      { calls: [{ tool: "add_event", args: { title: "Choir practice", date: "2026-11-20", start: "17:00", end: "18:00" } }], reply: "Choir is in; it overlaps the dentist." });
    const n = store.state.events.length;
    const out = await engine.run("choir practice 5pm to 6pm tomorrow");
    expect(engine.pendingAsk).toBeNull();
    expect(store.state.events.length).toBe(n + 1);
    expect(out.map((o) => o.text).join(" ")).toMatch(/overlaps .*dentist/i);
    expect(engine.undoLastAI()).not.toBeNull();
    expect(store.state.events.length).toBe(n);
  });
  it("still asks when no time was given", async () => {
    const { store, engine } = make(ask("That overlaps two blocks. Which one wins?"));
    const before = JSON.stringify([store.state.blocks, store.state.events]);
    await engine.run("put chess somewhere on friday");
    expect(engine.pendingAsk).not.toBeNull();
    expect(JSON.stringify([store.state.blocks, store.state.events])).toBe(before);
  });
});

describe("a false Done", () => {
  const bad = { calls: [{ tool: "set_schedule", args: { what: "sleep", at: "ten" } }], reply: "Done. Bedtime is now 10:00 PM." };
  it("is retried once, then applied", async () => {
    const { store, engine, calls } = make(bad, { calls: [{ tool: "set_schedule", args: { sleep_cutoff: "22:00" } }], reply: "Bedtime is 10:00 PM every night." });
    await engine.run("bedtime is 10pm from now on");
    expect(calls()).toBe(2);
    expect(store.state.rules.sleep_cutoff).toBe("22:00");
  });
  it("is never shown when nothing changed", async () => {
    const { store, engine, llm, calls } = make(bad);
    const before = JSON.stringify(store.state.rules);
    const out = await engine.run("bedtime is 10pm from now on");
    expect(calls()).toBe(2);
    expect(JSON.stringify(store.state.rules)).toBe(before);
    expect(engine.lastReply).toBe("");
    expect(out.map((o) => o.text).join(" ")).toMatch(/Nothing was changed/);
    expect(out.map((o) => o.text).join(" ")).not.toMatch(/Done/);
    expect(llm.chatHistory.at(-1)!.content).toMatch(/nothing was changed/);
  });
  it("hidden replies don't stay where the page shows them", async () => {
    const call: ToolCall = { tool: "remember", args: { text: "likes mornings", kind: "profile" } };
    const { engine } = make({ calls: [call], reply: "I renamed it to Orthodontist." });
    const out = await engine.run("remember that i like mornings");
    expect(engine.lastReply).not.toMatch(/renamed/);
    expect(out.map((o) => o.text).join(" ")).toMatch(/Not done/);
  });
});

it("a routine statement gets the routine tool; a one-off doesn't", () => {
  for (const t of ["school ends at 2:50 from now on", "dinner is at 6:30 every weekday", "classes start at 8:15"]) expect(intendedTools(t).has("set_schedule"), t).toBe(true);
  for (const t of ["move aime tonight to 5:30", "add a chess block saturday 2 to 3"]) expect(intendedTools(t).has("set_schedule"), t).toBe(false);
});
