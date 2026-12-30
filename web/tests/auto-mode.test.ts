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
    expect(a.sent).toEqual(["meta/muse-ember-1.1"]);
    expect(a.asked).toEqual([]);
  });
  it("passes on an assignment the rules can't find", async () => {
    const a = await auto(picks("question", {}));
    await a.say("im done w the bio study guide");
    expect(a.sent).toEqual(["meta/muse-ember-1.1"]);
  });
  it("does not let the on-device model intercept a change before OpenRouter", async () => {
    const a = await auto(picks("goal_days", { goal: "AIME", days: ["friday"] }));
    const r = await a.say("AIME is a fridays thing for me");
    expect(r.calls).toEqual([]);
    expect(a.asked).toEqual([]);
    expect(a.sent).toEqual(["meta/muse-ember-1.1"]);
  });
  it("uses the relay response instead of querying the on-device model", async () => {
    const a = await auto(picks("goal_days", { goal: "nonsense", days: [] }));
    await a.say("AIME is a fridays thing for me");
    expect(a.asked).toEqual([]);
    expect(a.sent).toEqual(["meta/muse-ember-1.1"]);
    expect(a.client.lastBy).toBe("Meta Muse Ember 1.1");
  });
  it("uses the on-device model only after OpenRouter fails", async () => {
    const a = await auto(picks("goal_days", { goal: "AIME", days: ["friday"] }), undefined, true);
    const r = await a.say("AIME is a fridays thing for me");
    expect(a.sent).toEqual(["meta/muse-ember-1.1"]);
    expect(a.asked.length).toBeGreaterThan(0);
    expect(r.calls).toEqual([{ tool: "set_goal_days", args: { bucket: "AIME", days: [5] } }]);
    expect(a.client.lastOnDevice).toBe(true);
    expect(a.client.lastError).toBe("relay unavailable");
  });
  it("sends planning and questions to Muse Ember 1.1, skipping the device", async () => {
    const a = await auto(picks("clear_day", { day: "friday" }));
    await a.say("help me plan for AIME this semester");
    expect(a.client.lastBy).toBe("Meta Muse Ember 1.1");
    await a.say("when is my bio work due?");
    expect(a.sent).toEqual(["meta/muse-ember-1.1", "meta/muse-ember-1.1"]);
    expect(a.asked).toEqual([]);
  });
  it("sends simple changes to the relay even when the device model is off", async () => {
    const a = await auto();
    await a.say("no studying after 8 tonight");
    expect(a.sent).toEqual(["meta/muse-ember-1.1"]);
    expect(a.client.device.state).toBe("off");
    await a.say("AIME is a fridays thing for me");
    expect(a.sent).toEqual(["meta/muse-ember-1.1", "meta/muse-ember-1.1"]);
  });
  it("retries Muse Ember 1.1 with plan depth when the first answer can't be used", async () => {
    let calls = 0;
    const a = await auto(undefined, () => (++calls <= 2 ? "I think the student wants" : JSON.stringify({ calls: [{ tool: "set_goal_days", args: { bucket: "AIME", days: [5] } }], reply: "" })));
    const r = await a.say("AIME is a fridays thing for me");
    expect(a.sent).toEqual(["meta/muse-ember-1.1", "meta/muse-ember-1.1", "meta/muse-ember-1.1"]);
    expect(r.calls).toHaveLength(1);
    expect(a.client.lastBy).toBe("Meta Muse Ember 1.1 (previous answer didn't work)");
  });
  it("sends several requests at once to Muse Ember 1.1", async () => {
    const a = await auto();
    await a.say("AIME on fridays, more ACT this week, and push chess to sunday morning");
    expect(a.sent).toEqual(["meta/muse-ember-1.1"]);
    expect(a.client.lastBy).toBe("Meta Muse Ember 1.1 (several requests at once)");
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
    expect(sent).toEqual(["meta/muse-ember-1.1", "openrouter/free"]);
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
    expect(a.sent).toEqual(["meta/muse-ember-1.1"]);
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

describe("audit #524 #5/#7: trial clone + repair trace", () => {
  it("cloneForTrial shares readiness/engine without mutating the parent's trace state", async () => {
    memoryStorage();
    const a = await auto();
    a.client.lastNotice = "parent notice";
    a.client.lastRepairs = ["parent repair"];
    const clone = a.client.cloneForTrial();
    expect(clone.ready).toBe(true);
    expect(clone.status.state).toBe("ready");
    expect(clone.lastNotice).toBe("");
    expect(clone.lastRepairs).toEqual([]);
    // The trial path (breakDown) must reach the model, not the template fallback.
    // The fake relay answers every chat with the default {calls:[],reply:"ok"} JSON,
    // which checkSteps rejects — so assert the model was actually CALLED (the relay
    // saw a breakdown request) rather than the by:"model" outcome. The shared native
    // engine writes lastNotice on the PARENT during chat (it closes over `this`), so
    // snapshot/restore it around the trial exactly like a real trial would need to.
    const savedNotice = a.client.lastNotice;
    const savedRepairs = a.client.lastRepairs;
    const before = a.sent.length;
    const bd = await clone.breakDown(
      { course: "Biology", title: "Lab report", description: "Write up the mitosis lab", comments: [], points: null, category: "homework" },
      60, 3, 15,
    );
    a.client.lastNotice = savedNotice;
    a.client.lastRepairs = savedRepairs;
    expect(a.sent.length).toBeGreaterThan(before);
    expect(bd.steps.length).toBeGreaterThan(0);
    // Parent untouched by the trial.
    expect(a.client.lastNotice).toBe("parent notice");
    expect(a.client.lastRepairs).toEqual(["parent repair"]);
  });

  it("a fresh LLMClient is not ready (the old tryOut bug)", () => {
    expect(new LLMClient().ready).toBe(false);
  });

  it("command preserves the dropped-tools repair note alongside repairCalls fixes (audit #524 #7)", async () => {
    memoryStorage();
    // First relay answer: an unoffered tool (delete_task) that must be dropped,
    // plus a surviving set_schedule call that repairCalls rewrites into a one-day
    // shift_day ("I woke up late" + weekend_start, no permanent wording). The
    // second answer satisfies the ungrounded-claims re-ask with a grounded reply.
    let n = 0;
    const sent: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input) === "/api/llm/status") return Response.json({ ok: true, model: "free/model:free", url: "https://openrouter.ai/api/v1" });
      const body = JSON.parse(String(init?.body)) as { model: string };
      sent.push(body.model);
      n++;
      if (n === 1) return Response.json({
        model: body.model,
        content: JSON.stringify({
          calls: [
            { tool: "delete_task", args: { task_query: "essay" } },
            { tool: "set_schedule", args: { weekend_start: "09:45" } },
          ],
          reply: "I shifted today's schedule to start at 9:45.",
        }),
      });
      return Response.json({
        model: body.model,
        content: JSON.stringify({ calls: [{ tool: "shift_day", args: { date: "2026-11-30", start: "09:45", override: false } }], reply: "I shifted today's schedule to start at 9:45." }),
      });
    }));
    const client = new LLMClient();
    await client.load("relay:luna");
    const r = await client.command("I woke up late, move the schedule to 9:45", defaultState(), NOW);
    expect(r.calls.some((c) => c.tool === "shift_day")).toBe(true);
    expect(client.lastRepairs.some((s) => /dropped 1 call\(s\) for tools not offered/.test(s))).toBe(true);
    expect(client.lastRepairs.some((s) => /became a one-day move/.test(s))).toBe(true);
  });
});
