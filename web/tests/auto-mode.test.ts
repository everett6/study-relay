import { afterEach, describe, expect, it, vi } from "vitest";
import { LLMClient, MODELS } from "../src/ai/llmClient";
import { ACTIONS, isSmallModel, shapeHint } from "../src/ai/smallModel";
import { defaultState } from "../src/core/types";
import { Engine } from "../src/app/engine";
import { Store } from "../src/core/store";

const NOW = new Date(2026, 10, 30, 15, 0);
afterEach(() => vi.unstubAllGlobals());

/** Auto mode with a fake relay and, optionally, a fake on-device model. */
async function auto(device?: (system: string) => unknown, answer: (model: string) => string = () => JSON.stringify({ calls: [], reply: "ok" }), relayFails = false) {
  const sent: string[] = [];
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    if (String(input) === "/api/llm/status") return Response.json({ ok: true, model: "free/model:free", url: "https://openrouter.ai/api/v1" });
    const body = JSON.parse(String(init?.body)) as { model: string };
    sent.push(body.model);
    if (relayFails) return Response.json({ error: "relay unavailable" }, { status: 503 });
    return Response.json({ content: answer(body.model), model: `${body.model}-2026`,
      usage: { prompt_tokens: 10, completion_tokens: 2, reasoning_tokens: 0, cached_tokens: 0, cost: 0, context_window: 100000 } });
  }));
  const client = new LLMClient();
  await client.load("relay:auto");
  const asked: string[] = [];
  if (device) (client as unknown as { deviceEngine: unknown }).deviceEngine = {
    chat: async (r: { messages: { content: string }[] }) => { asked.push(r.messages[0].content); return JSON.stringify(device(r.messages[0].content)); },
  };
  const say = (text: string) => client.command(text, defaultState(), NOW);
  return { client, say, sent, asked };
}
const picks = (action: string, fields: object) => (system: string) => (system.startsWith("You label") ? { actions: [action] } : fields);

describe("auto mode", () => {
  it("is not mistaken for a small model by its name", () => {
    expect(isSmallModel(MODELS.find((m) => m.id === "relay:auto")!.label)).toBe(false);
  });
  it("sends a simple rules-understood change to OpenRouter first", async () => {
    const a = await auto(picks("question", {}));
    const r = await a.say("no studying after 8 tonight");
    expect(r.calls).toEqual([]);
    expect(a.sent).toEqual(["openai/gpt-6-luna"]);
    expect(a.asked).toEqual([]);
  });
  it("passes on an assignment the rules can't find", async () => {
    const a = await auto(picks("question", {}));
    await a.say("im done w the bio study guide");
    expect(a.sent).toEqual(["openai/gpt-6-luna"]);
  });
  it("does not let the on-device model intercept a change before OpenRouter", async () => {
    const a = await auto(picks("goal_days", { goal: "AIME", days: ["friday"] }));
    const r = await a.say("AIME is a fridays thing for me");
    expect(r.calls).toEqual([]);
    expect(a.asked).toEqual([]);
    expect(a.sent).toEqual(["openai/gpt-6-luna"]);
  });
  it("uses the relay response instead of querying the on-device model", async () => {
    const a = await auto(picks("goal_days", { goal: "nonsense", days: [] }));
    await a.say("AIME is a fridays thing for me");
    expect(a.asked).toEqual([]);
    expect(a.sent).toEqual(["openai/gpt-6-luna"]);
    expect(a.client.lastBy).toBe("GPT-6 Luna");
  });
  it("uses the on-device model only after OpenRouter fails", async () => {
    const a = await auto(picks("goal_days", { goal: "AIME", days: ["friday"] }), undefined, true);
    const r = await a.say("AIME is a fridays thing for me");
    expect(a.sent).toEqual(["openai/gpt-6-luna"]);
    expect(a.asked.length).toBeGreaterThan(0);
    expect(r.calls).toEqual([{ tool: "set_goal_days", args: { bucket: "AIME", days: [5] } }]);
    expect(a.client.lastOnDevice).toBe(true);
    expect(a.client.lastError).toBe("relay unavailable");
  });
  it("sends planning to Haiku and questions to Luna, skipping the device", async () => {
    const a = await auto(picks("clear_day", { day: "friday" }));
    await a.say("help me plan for AIME this semester");
    expect(a.client.lastBy).toBe("Claude Haiku 5.5");
    await a.say("when is my bio work due?");
    expect(a.sent).toEqual(["anthropic/claude-haiku-5.5", "openai/gpt-6-luna"]);
    expect(a.asked).toEqual([]);
  });
  it("sends simple changes to the relay even when the device model is off", async () => {
    const a = await auto();
    await a.say("no studying after 8 tonight");
    expect(a.sent).toEqual(["openai/gpt-6-luna"]);
    expect(a.client.device.state).toBe("off");
    await a.say("AIME is a fridays thing for me");
    expect(a.sent).toEqual(["openai/gpt-6-luna", "openai/gpt-6-luna"]);
  });
  it("gives Haiku one try when Luna's answer can't be used", async () => {
    const a = await auto(undefined, (m) => (m.includes("luna") ? "I think the student wants" : JSON.stringify({ calls: [{ tool: "set_goal_days", args: { bucket: "AIME", days: [5] } }], reply: "" })));
    const r = await a.say("AIME is a fridays thing for me");
    expect(a.sent).toEqual(["openai/gpt-6-luna", "openai/gpt-6-luna", "anthropic/claude-haiku-5.5"]);
    expect(r.calls).toHaveLength(1);
    expect(a.client.lastBy).toBe("Claude Haiku 5.5 (Luna's answer didn't work)");
  });
  it("sends several requests at once to Haiku", async () => {
    const a = await auto();
    await a.say("AIME on fridays, more ACT this week, and push chess to sunday morning");
    expect(a.sent).toEqual(["anthropic/claude-haiku-5.5"]);
    expect(a.client.lastBy).toBe("Claude Haiku 5.5 (several requests at once)");
  });
  it("spells out the answer's shape for runtimes without schema support", () => {
    const fields = ACTIONS.move.fields({ now: NOW, state: defaultState(), goals: ["AIME"], tasks: ["Bio: lab"] });
    const hint = shapeHint({ type: "object", properties: fields });
    expect(hint).toContain('"what": one of "AIME", "Bio: lab"');
    expect(hint).toContain('"time_of_day": one of "morning"');
  });
});

/** A localStorage that keeps values for the test. */
function memoryStorage() {
  const m = new Map<string, string>();
  vi.stubGlobal("localStorage", { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, v), removeItem: (k: string) => void m.delete(k) });
  return m;
}

describe("auto mode memory", () => {
  it("pauses paid models after OpenRouter refuses payment", async () => {
    memoryStorage();
    const sent: (string | undefined)[] = [];
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input) === "/api/llm/status") return Response.json({ ok: true, model: "free/model:free", url: "https://openrouter.ai/api/v1" });
      const body = JSON.parse(String(init?.body)) as { model?: string };
      sent.push(body.model);
      return Response.json({ content: JSON.stringify({ calls: [], reply: "ok" }), model: "free/model:free",
        notice: body.model && !/\/free$|:free$/i.test(body.model) ? `${body.model} needs OpenRouter credit and a key spending limit above $0, so free/model:free answered.` : undefined });
    }));
    const client = new LLMClient();
    await client.load("relay:auto");
    await client.command("when is my bio work due?", defaultState(), NOW);
    expect(client.paidPausedUntil).toBeGreaterThan(Date.now());
    expect(client.lastNotice).toMatch(/Auto uses the free model until/);
    await client.command("help me plan for AIME this semester", defaultState(), NOW);
    expect(sent).toEqual(["openai/gpt-6-luna", "openrouter/free"]);
    expect(client.lastNotice).toMatch(/tries them again after/);
  });
  it("does not distrust an on-device answer when the relay answered first", async () => {
    memoryStorage();
    const a = await auto(picks("goal_days", { goal: "AIME", days: ["friday"] }),
      () => JSON.stringify({ calls: [{ tool: "set_goal_days", args: { bucket: "AIME", days: [5] } }], reply: "" }));
    const store = new Store(null, false);
    store.state = defaultState();
    const engine = new Engine(store, a.client, () => NOW);
    await engine.run("AIME is a fridays thing for me");
    expect(a.sent).toEqual(["openai/gpt-6-luna"]);
    expect(a.client.lastOnDevice).toBe(false);
    a.client.resetDeviceTrust();
    expect(a.client.distrusted).toEqual([]);
  });
  it("doesn't distrust the device when the relay's answer is undone", async () => {
    memoryStorage();
    const a = await auto(undefined, () => JSON.stringify({ calls: [{ tool: "set_goal_days", args: { bucket: "AIME", days: [5] } }], reply: "" }));
    const store = new Store(null, false);
    store.state = defaultState();
    const engine = new Engine(store, a.client, () => NOW);
    await engine.run("AIME is a fridays thing for me");
    engine.undoLastAI();
    expect(a.client.distrusted).toEqual([]);
  });
});
