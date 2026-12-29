import { describe, expect, it } from "vitest";
import { aheadLines, estimateTokens, fitContext, fitHistory, isPlanningRequest, progressDigest } from "../src/ai/context";
import { contextSections, LLMClient, MODELS } from "../src/ai/llmClient";
import { parseCommon } from "../src/ai/heuristics";
import { Engine } from "../src/app/engine";
import { Store } from "../src/core/store";
import { defaultState, type AIMemoryMessage } from "../src/core/types";
import { mockESUHSD } from "../src/core/canvas";

const NOW = new Date(2026, 10, 30, 15, 0);
const full = () => {
  const s = defaultState();
  s.tasks = mockESUHSD(NOW).map((t) => ({ ...t, estimated_minutes: t.estimated_minutes || 45 }));
  s.goals = [{ id: "g", text: "Qualify for AIME", kind: "goal", by: "2027-02-01", added: "2026-11-26" }];
  s.events = [{ id: "e", title: "AMC 12 exam", kind: "event", start: "2026-12-15T08:00", end: "2026-12-15T10:00" }];
  return s;
};

describe("context budget", () => {
  it("shortens, then leaves out, the least important parts first", () => {
    const f = fitContext([
      { name: "must", text: "a".repeat(350), keep: Infinity },
      { name: "plan", text: "b".repeat(700), keep: 9, short: () => "b".repeat(350) },
      { name: "extra", text: "c".repeat(350), keep: 1 },
    ], 220);
    expect(f.sections.map((s) => [s.name, s.state])).toEqual([["must", "full"], ["plan", "shortened"], ["extra", "left out"]]);
    expect(f.tokens).toBeLessThanOrEqual(220);
  });
  it("keeps recent turns and condenses older ones", () => {
    const history: AIMemoryMessage[] = Array.from({ length: 12 }, (_, i) => ({ role: i % 2 ? "assistant" : "user", content: `turn ${i} ${"x".repeat(600)}` }));
    const h = fitHistory(history, 400);
    expect(h.recent[0].role).toBe("user");
    expect(h.recent.at(-1)!.content.startsWith("turn 11")).toBe(true);
    expect(h.recent.reduce((n, m) => n + estimateTokens(m.content), 0)).toBeLessThanOrEqual(500);
    expect(h.earlier).toContain("turn 0");
  });
  it("always gives the goals, and the long view only when planning", () => {
    const quick = fitContext(contextSections(full(), "move AIME", NOW, false), 2500).text;
    const long = fitContext(contextSections(full(), "plan my semester", NOW, true), 9000).text;
    for (const t of [quick, long]) expect(t).toContain("Qualify for AIME — by 2027-02-01");
    expect(long).toContain("AMC 12 exam");
    expect(long).toContain("Last 4 weeks");
    expect(quick).not.toContain("Last 4 weeks");
    expect(aheadLines(full(), NOW)).toContain("2026-12-15 AMC 12 exam");
    expect(progressDigest(full(), NOW)).toContain("AIME: 0.0h logged");
  });
  it("tells planning requests from quick changes", () => {
    expect(isPlanningRequest("help me plan for AIME")).toBe(true);
    expect(isPlanningRequest("am i on track?")).toBe(true);
    expect(isPlanningRequest("what are my weekly goals?")).toBe(false);
    expect(isPlanningRequest("what goals should I plan for college over four years?")).toBe(true);
    expect(isPlanningRequest("no studying after 8 tonight")).toBe(false);
  });
});

describe("saved goals", () => {
  it("are understood without a model", () => {
    const one = (t: string) => parseCommon(t, NOW, defaultState().buckets);
    expect(one("My goal is to qualify for AIME.")).toEqual([{ tool: "save_goal", args: { text: "qualify for AIME", kind: "goal", by: null } }]);
    expect(one("remember that I focus best in the morning")).toEqual([{ tool: "save_goal", args: { text: "I focus best in the morning", kind: "note", by: null } }]);
    expect(one("forget the goal about AIME")).toEqual([{ tool: "remove_goal", args: { text: "AIME" } }]);
    expect(one("remember to bring my calculator tomorrow")).toEqual([]);
  });
  it("are saved once and removed by name", async () => {
    const store = new Store(null, false);
    store.state = defaultState();
    const engine = new Engine(store, new LLMClient(), () => NOW);
    const save = { tool: "save_goal" as const, args: { text: "Qualify for AIME", kind: "goal", by: null } };
    await engine.apply(save, "", NOW);
    await engine.apply(save, "", NOW);
    expect(store.state.goals?.map((g) => g.text)).toEqual(["Qualify for AIME"]);
    await engine.apply({ tool: "remove_goal", args: { text: "aime" } }, "", NOW);
    expect(store.state.goals).toEqual([]);
  });
});

describe("paid relay models", () => {
  it("offers Muse Ember 1.1, Haiku, Luna, and auto by task", () => {
    const by = Object.fromEntries(MODELS.filter((m) => m.relayModel).map((m) => [m.id, [m.relayModel, m.planModel]]));
    expect(by).toEqual({
      "relay:auto": ["meta/muse-ember-1.1", "meta/muse-ember-1.1"],
      "relay:muse": ["meta/muse-ember-1.1", undefined],
      "relay:haiku": ["anthropic/claude-haiku-5.5", undefined],
      "relay:luna": ["openai/gpt-6-luna", undefined],
    });
  });
  it("sends planning and quick changes to Muse Ember 1.1, and records what was used", async () => {
    const sent: { model?: string; purpose?: string }[] = [];
    const real = globalThis.fetch;
    globalThis.fetch = (async (url: string, init?: RequestInit) => {
      if (String(url).endsWith("/status")) return new Response(JSON.stringify({ ok: true, model: "x:free", url: "https://openrouter.ai/api/v1", cloud: true }));
      const body = JSON.parse(String(init!.body)); sent.push(body);
      return new Response(JSON.stringify({ content: '{"calls":[],"reply":"ok"}', model: body.model,
        usage: { prompt_tokens: 4000, completion_tokens: 100, reasoning_tokens: 0, cached_tokens: 0, cost: 0.0005, context_window: 100000 } }));
    }) as typeof fetch;
    try {
      const llm = new LLMClient();
      expect(await llm.load("relay:auto")).toBe(true);
      await llm.command("how am i doing on my goals?", full(), NOW);
      expect(llm.lastContext?.depth).toBe("long");
      await llm.command("what is on tonight?", full(), NOW);
      expect(sent.map((b) => [b.model, b.purpose])).toEqual([["meta/muse-ember-1.1", "plan"], ["meta/muse-ember-1.1", "quick"]]);
      expect(llm.lastUsage?.prompt_tokens).toBe(4000);
    } finally { globalThis.fetch = real; }
  });
});

describe("goalPace with a missing `added` date (audit round 5)", () => {
  it("does not crash contextSections when a goal has no `added` field", () => {
    const s = full();
    (s.goals ?? []).push({ id: "g2", text: "Keep up chess", kind: "goal", by: "2027-02-01", added: "" as unknown as string });
    expect(() => contextSections(s, "", NOW, false)).not.toThrow();
    const sections = contextSections(s, "", NOW, false);
    const goals = sections.find((sec) => sec.name === "Your goals");
    expect(goals?.text ?? "").not.toContain("chess:"); // no pace line for the dateless goal
  });
});
