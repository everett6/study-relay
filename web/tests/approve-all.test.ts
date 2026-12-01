import { afterEach, describe, expect, it, vi } from "vitest";
import { Store } from "../src/core/store";
import { defaultState } from "../src/core/types";
import { Engine } from "../src/app/engine";
import { LLMClient } from "../src/ai/llmClient";

const NOW = new Date(2026, 10, 19, 15, 0);

describe("approveAll & live sync", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("accepts all new inbox items, sends pending drafts, and reports partial failures", async () => {
    const store = new Store(null, false);
    store.state = defaultState();
    store.update((st) => {
      st.inbox = [
        { id: "i1", external_id: "e1", source: "email", from: "a@school.org", subject: "One", text: "hi", received_at: "2026-11-19T10:00", tags: [], status: "new" },
        { id: "i2", external_id: "e2", source: "discord", from: "club", subject: "Two", text: "yo", received_at: "2026-11-19T11:00", tags: [], status: "new" },
        { id: "i3", external_id: "e3", source: "email", from: "b@school.org", subject: "Old", text: "old", received_at: "2026-11-19T09:00", tags: [], status: "dismissed" },
      ];
      st.drafts = [
        { id: "d1", to: "counselor@school.org", subject: "1:1", body: "Hello", reason: "reply", status: "draft", created_at: "2026-11-19T12:00" },
        { id: "d2", to: "bad", subject: "Fail", body: "Oops", reason: "reply", status: "draft", created_at: "2026-11-19T12:05" },
        { id: "d3", to: "sent@school.org", subject: "Already", body: "Done", reason: "reply", status: "sent", created_at: "2026-11-19T08:00" },
      ];
    });

    vi.stubGlobal("localStorage", { getItem: () => null, setItem: () => {}, removeItem: () => {} });
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? "{}"));
      if (body.draft_id === "d2") {
        return new Response(JSON.stringify({ error: "invalid recipient" }), { status: 400 });
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    });
    vi.stubGlobal("fetch", fetchMock);

    const engine = new Engine(store, new LLMClient(), () => NOW);
    const res = await engine.approveAll();

    expect(res.accepted).toBe(2);
    expect(res.sent).toBe(1);
    expect(res.failed).toBe(1);
    expect(res.errors).toEqual(["invalid recipient"]);
    expect(store.state.inbox.map((i) => i.status)).toEqual(["accepted", "accepted", "dismissed"]);
    expect(store.state.drafts.find((d) => d.id === "d2")).toMatchObject({ status: "failed", error: "invalid recipient" });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("retries previously failed drafts in approveAll and clears failure on updateDraft", async () => {
    const getMock = vi.fn(async () => ({ version: 1, state: defaultState() }));
    const store = new Store({
      get: getMock,
      put: async () => ({ ok: true, version: 2 }),
    }, false);
    store.state = defaultState();
    store.version = 1;
    store.update((st) => {
      st.drafts = [
        { id: "d1", to: "bad", subject: "Retry", body: "Hello", reason: "reply", status: "failed", error: "old error", created_at: "2026-11-19T12:00" },
      ];
    });
    const engine = new Engine(store, new LLMClient(), () => NOW);

    engine.updateDraft("d1", { to: "counselor@school.org" });
    expect(store.state.drafts[0]).toMatchObject({ to: "counselor@school.org", status: "draft", error: undefined });

    store.update((st) => { st.drafts[0].status = "failed"; st.drafts[0].error = "temporary SMTP error"; });
    vi.stubGlobal("localStorage", { getItem: () => null, setItem: () => {}, removeItem: () => {} });
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ ok: true }), { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);

    const res = await engine.approveAll();
    expect(res).toEqual({ accepted: 0, sent: 1, failed: 0, errors: [] });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(getMock).toHaveBeenCalled();
  });

  it("never sends email from a chat action", async () => {
    const store = new Store(null, false);
    store.state = defaultState();
    store.update((st) => {
      st.inbox = [{ id: "i1", external_id: "e1", source: "email", from: "a@school.org", subject: "One", text: "hi", received_at: "2026-11-19T10:00", tags: [], status: "new" }];
      st.drafts = [{ id: "d1", to: "a@school.org", subject: "Hi", body: "Hello", reason: "reply", status: "draft", created_at: "2026-11-19T12:00" }];
    });
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const engine = new Engine(store, new LLMClient(), () => NOW);
    const r = await engine.apply({ tool: "triage_inbox", args: { action: "approve_all" } }, "approve all", NOW);
    expect(r.text).toMatch(/Accepted 1 inbox item\. 1 draft is still waiting/);
    expect(store.state.inbox[0].status).toBe("accepted");
    expect(store.state.drafts[0].status).toBe("draft");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("persists ai_memory and starts live polling at 5s", async () => {
    const store = new Store(null, false);
    store.state = defaultState();
    store.update((st) => {
      st.ai_memory = [{ role: "user", content: "I prefer studying math in the morning" }];
    });
    expect(store.state.ai_memory).toHaveLength(1);

    const setIntervalSpy = vi.spyOn(globalThis, "setInterval").mockReturnValue(123 as unknown as ReturnType<typeof setInterval>);
    const clearIntervalSpy = vi.spyOn(globalThis, "clearInterval").mockImplementation(() => {});
    store.startPolling();
    expect(setIntervalSpy).toHaveBeenCalledWith(expect.any(Function), 5000);
    store.stopPolling();
    expect(clearIntervalSpy).toHaveBeenCalled();
  });
});
