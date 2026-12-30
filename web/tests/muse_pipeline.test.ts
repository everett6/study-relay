import { afterEach, describe, expect, it, vi } from "vitest";
import { TOOL_SPECS, type ToolName } from "../src/ai/heuristics";
import { LLMClient, plannerSystem } from "../src/ai/llmClient";
import { buildStrictTools, stripNullArgs } from "../src/ai/toolSchemas";
import { defaultState } from "../src/core/types";

const NOW = new Date(2026, 11, 29, 19, 30);
afterEach(() => vi.unstubAllGlobals());

function assertStrictSchema(node: unknown, path: string) {
  if (!node || typeof node !== "object" || Array.isArray(node)) return;
  const obj = node as Record<string, unknown>;
  if (obj.type === "object" || (Array.isArray(obj.type) && obj.type.includes("object"))) {
    expect(obj.additionalProperties, `${path}.additionalProperties`).toBe(false);
    const props = (obj.properties ?? {}) as Record<string, unknown>;
    const req = (obj.required ?? []) as string[];
    expect(new Set(req), `${path}.required`).toEqual(new Set(Object.keys(props)));
    for (const [k, v] of Object.entries(props)) {
      assertStrictSchema(v, `${path}.${k}`);
    }
  }
  if (obj.items) assertStrictSchema(obj.items, `${path}[]`);
}

describe("Meta Muse Ember 1.1 strict tool pipeline", () => {
  it("provides strict OpenAI schemas for every TOOL_SPECS entry", () => {
    const tools = buildStrictTools();
    const expected = Object.keys(TOOL_SPECS).sort() as ToolName[];
    expect(tools.map((t) => t.function.name).sort()).toEqual(expected);
    for (const t of tools) {
      expect(t.type).toBe("function");
      expect(t.function.strict).toBe(true);
      assertStrictSchema(t.function.parameters, t.function.name);
    }
  });

  it("strips null optional args produced by strict mode", () => {
    expect(
      stripNullArgs({
        target: "English 1A",
        date: "2026-12-29",
        at: null,
        items: [{ what: "Chinese vocab", minutes: 60, note: null }],
        nested: { a: null, b: null },
      }),
    ).toEqual({
      target: "English 1A",
      date: "2026-12-29",
      items: [{ what: "Chinese vocab", minutes: 60 }],
    });
  });

  it("formats native-tool plannerSystem clearly without anti-reasoning rules", () => {
    const sys = plannerSystem(defaultState(), "remove both english blocks", { nativeTools: true, allTools: true });
    expect(sys).toContain("## Role");
    expect(sys).toContain("## Output & Tool Calling");
    expect(sys).not.toContain("Never write your reasoning");
    expect(sys).toContain("set_schedule");
    expect(sys).toContain("clear_day");
  });

  it("sends strict tools, mandatory thinking, and full token budget to Muse Ember 1.1", async () => {
    const sent: Record<string, unknown>[] = [];
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input) === "/api/llm/status") {
        return Response.json({ ok: true, model: "meta/muse-ember-1.1", url: "https://openrouter.ai/api/v1", cloud: true });
      }
      sent.push(JSON.parse(String(init?.body)));
      return Response.json({
        model: "meta/muse-ember-1.1",
        content: "Removing both English 1A blocks and clearing Tuesday.",
        reasoning: "User asked for all English 1A blocks today plus clearing Tuesday.",
        tool_calls: [
          { id: "c1", type: "function", function: { name: "remove_block", arguments: JSON.stringify({ target: "English 1A", date: "2026-12-29", at: null }) } },
          { id: "c2", type: "function", function: { name: "clear_day", arguments: JSON.stringify({ date: "2026-12-29" }) } },
        ],
        usage: { prompt_tokens: 1200, completion_tokens: 300, reasoning_tokens: 180, cached_tokens: 0, cost: 0.0002, context_window: 1000000 },
      });
    }));

    const client = new LLMClient();
    expect(await client.load("relay:auto", { thinking: false })).toBe(true);
    const res = await client.command("remove both English 1A blocks and clear today", defaultState(), NOW);
    expect(sent).toHaveLength(1);
    const req = sent[0];
    expect(req.model).toBe("meta/muse-ember-1.1");
    expect(req.enable_thinking).toBe(true);
    expect(req.tool_choice).toBe("auto");
    expect(Number(req.max_tokens)).toBeGreaterThanOrEqual(4096);
    expect((req.tools as unknown[]).length).toBe(Object.keys(TOOL_SPECS).length);
    expect(res.via).toBe("llm");
    expect(res.thinking).toContain("English 1A");
    expect(res.reply).toBe("Removing both English 1A blocks and clearing Tuesday.");
    expect(res.calls).toEqual([
      { tool: "remove_block", args: { target: "English 1A", date: "2026-12-29" } },
      { tool: "clear_day", args: { date: "2026-12-29" } },
    ]);
  });

  it("falls back cleanly to JSON content when an upstream model emits no tool_calls", async () => {
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      if (String(input) === "/api/llm/status") {
        return Response.json({ ok: true, model: "meta/muse-ember-1.1", url: "https://openrouter.ai/api/v1", cloud: true });
      }
      return Response.json({
        model: "free/fallback:free",
        content: '{"calls":[{"tool":"clear_day","args":{"date":"2026-12-29"}}],"reply":"Cleared Tuesday."}',
        reasoning: "",
      });
    }));

    const client = new LLMClient();
    expect(await client.load("relay:auto")).toBe(true);
    const res = await client.command("clear today", defaultState(), NOW);
    expect(res.calls).toEqual([{ tool: "clear_day", args: { date: "2026-12-29" } }]);
    expect(res.reply).toBe("Cleared Tuesday.");
  });
});
