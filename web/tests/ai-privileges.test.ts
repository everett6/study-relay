import { describe, expect, it, vi, afterEach } from "vitest";
import { Store } from "../src/core/store";
import { defaultState } from "../src/core/types";
import { Engine } from "../src/app/engine";
import { contextSections, LLMClient } from "../src/ai/llmClient";
import { validateCalls } from "../src/ai/heuristics";

const NOW = new Date(2026, 10, 26, 15, 0);

describe("Relay AI full privileges & short-term vs long-term tools", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("validates and applies short-term edits (delete_task, delete_event, edit_task, triage_inbox)", async () => {
    const store = new Store(null, false);
    store.state = defaultState();
    store.update((st) => {
      st.tasks.push({
        id: "t1", source: "manual", course: "Chemistry", title: "Old Chem Lab",
        category: "lab", task_type: "Lab", due_at: "2026-11-28T23:59",
        cognitive_load: 3, llm_minutes: 45, estimated_minutes: 45, confidence: 0.8,
        recommended_45m_blocks: [45], est_source: "human", logged_minutes: 0, status: "open",
      });
      st.events.push({ id: "e1", title: "Dentist", kind: "event", start: "2026-11-26T17:00", end: "2026-11-26T18:00" });
      st.inbox.push({
        id: "i1", external_id: "x1", source: "email", from: "club@school.org",
        subject: "Robotics Meeting", text: "Bring laptop", received_at: "2026-11-26T10:00",
        tags: [], status: "new",
      });
    });

    const engine = new Engine(store, new LLMClient(), () => NOW);
    const calls = validateCalls([
      { tool: "edit_task", args: { task_query: "Old Chem", title: "New Chem Lab", first_step: "Read procedure" } },
      { tool: "delete_event", args: { title: "Dentist", date: "2026-11-26" } },
      { tool: "triage_inbox", args: { action: "to_task", query: "Robotics" } },
      { tool: "delete_task", args: { task_query: "New Chem" } },
    ]);
    expect(calls).toHaveLength(4);

    for (const c of calls) {
      const res = await engine.apply(c, "", NOW);
      expect(res.tone).toBe("ok");
    }
    expect(store.state.events).toHaveLength(0);
    expect(store.state.inbox[0].status).toBe("accepted");
    expect(store.state.tasks.some((t) => t.title === "Robotics Meeting")).toBe(true);
    expect(store.state.tasks.some((t) => t.id === "t1")).toBe(false);
  });

  it("breaks down a long-term goal into sequenced milestone tasks", async () => {
    const store = new Store(null, false);
    store.state = defaultState();
    const engine = new Engine(store, new LLMClient(), () => NOW);

    const [call] = validateCalls([{
      tool: "break_down_goal",
      args: {
        goal: "Qualify for AIME",
        course: "AIME",
        steps: [
          { title: "Complete 2024 AMC 12A", due_date: "2026-11-28", minutes: 75 },
          { title: "Review missed combinatorics", due_date: "2026-11-30", minutes: 45 },
        ],
      },
    }]);
    expect(call).toBeDefined();

    const res = await engine.apply(call, "", NOW);
    expect(res.tone).toBe("ok");
    expect(store.state.goals?.some((g) => g.text === "Qualify for AIME")).toBe(true);
    expect(store.state.tasks.filter((t) => t.course === "AIME")).toHaveLength(2);
  });

  it("enforces goal_windows so AIME stays out of morning slots", async () => {
    const store = new Store(null, false);
    store.state = defaultState();
    store.update((st) => {
      st.rules.rest_days = [];
      st.rules.no_school_dates = ["2026-11-27"];
      st.rules.weekend_start = "08:00";
      const aime = st.buckets.find((b) => b.key === "AIME")!;
      aime.target_hours = 2;
    });
    const engine = new Engine(store, new LLMClient(), () => NOW);
    const [call] = validateCalls([{
      tool: "set_goal_days",
      args: { bucket: "AIME", windows: ["afternoon", "evening"] },
    }]);
    expect(call).toBeDefined();
    const res = await engine.apply(call, "", NOW);
    expect(res.tone).toBe("ok");

    const aimeBlocks = store.state.blocks.filter((b) => b.bucket === "AIME" && b.status === "planned");
    expect(aimeBlocks.length).toBeGreaterThan(0);
    for (const b of aimeBlocks) {
      const hour = Number(b.start.slice(11, 13));
      expect(hour).toBeGreaterThanOrEqual(12);
    }
  });

  it("records AI pipeline self-improvement lessons and feeds them into contextSections", () => {
    const store = new Store(null, false);
    store.state = defaultState();
    const engine = new Engine(store, new LLMClient(), () => NOW);
    engine.recordLesson("Always emit valid JSON tool arguments.");
    engine.recordLesson("Always emit valid JSON tool arguments.");
    expect(store.state.ai_notes).toHaveLength(1);
    const secs = contextSections(store.state, "plan today", NOW, false, "");
    const lessonSec = secs.find((s) => s.name === "What you've learned");
    expect(lessonSec?.text).toContain("Always emit valid JSON tool arguments.");
    // shown once, not repeated in a second lessons section
    expect(secs.map((s) => s.text).join("\n").split("Always emit valid JSON tool arguments.").length - 1).toBe(1);
  });

  it("allows Relay AI to configure its own model pool, auto-route mode, and clear memory", async () => {
    const store = new Store(null, false);
    store.state = defaultState();
    store.update((st) => { st.ai_memory = [{ role: "user", content: "hi" }]; });

    vi.stubGlobal("localStorage", { getItem: () => null, setItem: () => {}, removeItem: () => {} });
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
      if (!init?.method || init.method === "GET") {
        return new Response(JSON.stringify({ local_llm_fallbacks: "google/gemma-4-31b-it:free" }), { status: 200 });
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    });
    vi.stubGlobal("fetch", fetchMock);

    const engine = new Engine(store, new LLMClient(), () => NOW);
    const [call] = validateCalls([{
      tool: "configure_ai",
      args: { add_fallback: "nvidia/nemotron:free", auto_route: "auto", clear_memory: true },
    }]);
    expect(call).toBeDefined();
    const res = await engine.apply(call, "", NOW);
    expect(res.tone).toBe("ok");
    expect(store.state.ai_memory).toEqual([]);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const postBody = JSON.parse(String(fetchMock.mock.calls[1][1]?.body));
    expect(postBody.local_llm_fallbacks).toBe("google/gemma-4-31b-it:free, nvidia/nemotron:free");
    expect(postBody.local_llm_auto_route).toBe("auto");
  });

  it("does not save AI models when the current list could not be read", async () => {
    vi.stubGlobal("localStorage", { getItem: () => null, setItem: () => {}, removeItem: () => {} });
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => init?.method === "POST" ? new Response("{}") : new Response("down", { status: 502 }));
    vi.stubGlobal("fetch", fetchMock);
    const engine = new Engine(new Store(null, false), new LLMClient(), () => NOW);
    const [call] = validateCalls([{ tool: "configure_ai", args: { add_fallback: "nvidia/nemotron:free" } }]);
    await engine.apply(call, "", NOW).catch(() => {});
    expect(fetchMock.mock.calls.some(([, init]) => init?.method === "POST")).toBe(false);
  });

  it("move_block finds and reschedules ongoing or overslept blocks on from_date", async () => {
    const store = new Store(null, false);
    store.state = defaultState();
    const at1020 = new Date(2026, 10, 27, 10, 20);
    store.update((st) => {
      st.rules.no_school_dates = ["2026-11-27", "2026-11-28"];
      st.blocks.push({
        id: "aime-ongoing", date: "2026-11-27", start: "2026-11-27T10:20", end: "2026-11-27T10:45",
        kind: "bucket", bucket: "AIME", title: "AIME", load: 5, quiet: false, locked: true, status: "planned",
      });
    });
    const engine = new Engine(store, new LLMClient(), () => at1020);
    const res = await engine.apply({
      tool: "move_block",
      args: { target: "AIME", from_date: "2026-11-27", to_date: "2026-11-28", window: "afternoon" },
    }, "", at1020);
    expect(res.tone).toBe("ok");
    expect(store.state.blocks.some((b) => b.bucket === "AIME" && b.date === "2026-11-28" && b.locked)).toBe(true);
  });
});
