import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fitSteps } from "../src/ai/breakdown";
import { CfCScheduler, timespans } from "../src/ai/cfcScheduler";
import { Engine } from "../src/app/engine";
import { plan } from "../src/core/schedule";
import { RelayError, Store, type Transport } from "../src/core/store";
import { defaultState, type State } from "../src/core/types";
import { fmtDate, fmtLocal, parseLocal } from "../src/core/time";

interface Relay { version: number; doc: State; mode: "ok" | "lost" | "down" | "refuse"; write(fn: (s: State) => void): void; t: Transport }
function relay(): Relay {
  const r: Relay = {
    version: 1, doc: defaultState(), mode: "ok",
    write(fn) { fn(r.doc); r.version++; },
    t: {
      async get() { if (r.mode === "down") throw new Error("down"); return { version: r.version, state: structuredClone(r.doc) }; },
      async put(base: number, state: State) {
        if (r.mode === "down") throw new Error("down");
        if (r.mode === "refuse") throw new RelayError("state too large");
        if (base !== r.version) return { ok: false as const, version: r.version, state: structuredClone(r.doc) };
        r.doc = structuredClone(state); r.version++;
        if (r.mode === "lost") throw new Error("connection dropped");
        return { ok: true as const, version: r.version };
      },
    },
  };
  return r;
}

const addEvent = (store: Store, title: string) =>
  store.update((s) => { s.events.push({ id: `${title}-${Math.random()}`, title, kind: "event", start: "2026-11-19T19:00", end: "2026-11-19T21:00" }); });
const titles = (s: State) => s.events.map((e) => e.title).sort();

/** The few IndexedDB calls store.ts makes. */
function fakeIndexedDB() {
  const data = new Map<string, unknown>();
  const later = (o: Record<string, unknown>, key: string) => queueMicrotask(() => (o[key] as (() => void) | undefined)?.());
  const store = { get: (k: string) => { const q: Record<string, unknown> = { result: structuredClone(data.get(k)) }; later(q, "onsuccess"); return q; },
    put: (v: unknown, k: string) => { data.set(k, structuredClone(v)); } };
  const db = { transaction: () => { const tx: Record<string, unknown> = { objectStore: () => store }; later(tx, "oncomplete"); return tx; } };
  return { open: () => { const q: Record<string, unknown> = { result: db }; later(q, "onsuccess"); return q; } };
}

describe("sync never doubles or drops an edit", () => {
  it("a save whose reply was lost is not applied twice", async () => {
    const r = relay(), store = new Store(r.t, false);
    await store.load();
    r.mode = "lost";
    addEvent(store, "dentist");
    await store.flush();
    r.mode = "ok";
    addEvent(store, "concert");
    await store.flush();
    expect(titles(r.doc)).toEqual(["concert", "dentist"]);
    expect(titles(store.state)).toEqual(["concert", "dentist"]);
    expect(store.status).toBe("synced");
  });
  it("also when Claude changed the plan right after it", async () => {
    const r = relay(), store = new Store(r.t, false);
    await store.load();
    r.mode = "lost";
    addEvent(store, "dentist");
    await store.flush();
    r.mode = "ok";
    r.write((s) => { s.buckets[0].target_hours = 9; });
    await store.pull();
    expect(titles(r.doc)).toEqual(["dentist"]);
    expect(store.state.buckets[0].target_hours).toBe(9);
  });
  it("a poll during a save does not bring the edit in twice", async () => {
    const r = relay(), store = new Store(r.t, false);
    await store.load();
    const put = r.t.put, gate: { open?: () => void } = {};
    r.t.put = async (b, s) => { const res = await put(b, s); await new Promise<void>((ok) => { gate.open = ok; }); return res; };
    addEvent(store, "dentist"); // stored, but the reply is still on its way
    const poll = store.pull();
    await new Promise((ok) => setTimeout(ok, 5));
    gate.open!();
    await Promise.all([poll, store.flush()]);
    expect(titles(store.state)).toEqual(["dentist"]);
    expect(titles(r.doc)).toEqual(["dentist"]);
  });
  it("shows a refused save as an error, not as offline", async () => {
    const r = relay(), store = new Store(r.t, false);
    await store.load();
    r.mode = "refuse";
    addEvent(store, "dentist");
    await store.flush();
    expect(store.status).toBe("error");
    expect(store.lastError).toContain("too large");
  });
});

describe("edits made offline survive closing the page", () => {
  beforeEach(() => vi.stubGlobal("indexedDB", fakeIndexedDB()));
  afterEach(() => vi.unstubAllGlobals());
  const settle = () => new Promise((res) => setTimeout(res, 5));
  async function offlineEdit(r: ReturnType<typeof relay>) {
    const store = new Store(r.t);
    await store.load();
    await settle();
    r.mode = "down";
    addEvent(store, "dentist");
    await store.flush();
    await settle();
    r.mode = "ok";
  }
  it("sends them on the next visit", async () => {
    const r = relay();
    await offlineEdit(r);
    const next = new Store(r.t);
    await next.load();
    expect(titles(r.doc)).toEqual(["dentist"]);
    expect(next.offline).toBeNull();
  });
  it("keeps both copies and asks when the relay changed too", async () => {
    const r = relay();
    await offlineEdit(r);
    r.write((s) => { s.buckets[0].target_hours = 9; });
    const next = new Store(r.t);
    await next.load();
    expect(titles(r.doc)).toEqual([]);
    expect(titles(next.offline!)).toEqual(["dentist"]);
    await settle();
    const again = new Store(r.t); // not answered yet: still there
    await again.load();
    expect(titles(again.offline!)).toEqual(["dentist"]);
    again.settleOffline(true);
    await again.flush();
    expect(titles(r.doc)).toEqual(["dentist"]);
    await settle();
    const last = new Store(r.t);
    await last.load();
    expect(last.offline).toBeNull();
  });
});

describe("planner", () => {
  const NOW = parseLocal("2026-11-21T09:00"); // a Saturday
  it("uses the allowed part of a free stretch that starts before it", () => {
    const s = defaultState();
    s.buckets = [{ key: "AIME", name: "AIME", target_hours: 3, logged_minutes: 0, week: "", load: 3 }];
    s.rules.goal_windows = { AIME: ["afternoon"] };
    s.rules.goal_days = { AIME: [6] };
    const got = plan(s, NOW).blocks.filter((b) => b.bucket === "AIME");
    expect(got.some((b) => b.date === fmtDate(NOW))).toBe(true); // free from the morning on
    for (const b of got) { expect(b.start.slice(11) >= "12:00").toBe(true); expect(b.end.slice(11) <= "17:00").toBe(true); }
  });
  it("a skipped routine stays off that day only", () => {
    const store = new Store(null, false);
    store.state.buckets = [];
    store.state.rules.habits = [{ id: "h1", title: "Anki", minutes: 20, days: [] }];
    const engine = new Engine(store, { chatHistory: [] } as never, () => NOW);
    engine.replan();
    const today = fmtDate(NOW);
    const has = (d: string) => store.state.blocks.some((b) => b.habit === "h1" && b.date === d);
    expect(has(today)).toBe(true);
    engine.removeBlock(store.state.blocks.find((b) => b.habit === "h1" && b.date === today)!.id);
    expect(has(today)).toBe(false);
    expect(has(fmtLocal(new Date(NOW.getTime() + 86400000)).slice(0, 10))).toBe(true);
  });
});

it("more than six steps keep their total time", () => {
  const out = fitSteps(Array.from({ length: 8 }, (_, i) => ({ title: `step ${i}`, minutes: 20, load: 3 })), 160);
  expect(out).toHaveLength(6);
  expect(out.reduce((n, s) => n + s.minutes, 0)).toBe(160);
});

it("CfCScheduler timespans and observe stay finite on invalid inputs", () => {
  expect(timespans([1000, Number.NaN, 2000]).every(Number.isFinite)).toBe(true);
  const cfc = new CfCScheduler();
  const loss = cfc.observe(new Date("invalid"), [0.5, 0.5, 0.5, 0.5, 0.5, 0.5], Number.NaN, "k");
  expect(Number.isFinite(loss)).toBe(true);
  expect(cfc.history).toHaveLength(0);
});
