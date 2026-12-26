import { describe, expect, it } from "vitest";
import { normalize, Store, type Transport } from "../src/core/store";
import { defaultState, type State } from "../src/core/types";

function fakeRelay() {
  let version = 1;
  let doc: State = defaultState();
  const t: Transport = {
    async get() { return { version, state: structuredClone(doc) }; },
    async put(base, state) {
      if (base !== version) return { ok: false, version, state: structuredClone(doc) };
      doc = structuredClone(state); version++;
      return { ok: true, version };
    },
  };
  return { t, write(fn: (s: State) => void) { fn(doc); version++; }, get doc() { return doc; } };
}

describe("store sync", () => {
  it("removes unlogged phantom SELF bucket when normalizing older saved state", () => {
    const old = defaultState();
    old.buckets.push({ key: "SELF", name: "Self-improvement", target_hours: 2, logged_minutes: 0, week: "", load: 3 });
    old.buckets[0].target_hours = 7;

    const migrated = normalize(old);
    expect(migrated.buckets.find((b) => b.key === "SELF")).toBeUndefined();
    expect(migrated.buckets[0].target_hours).toBe(7);
  });

  it("rebases local edits on a 409 instead of dropping either side", async () => {
    const relay = fakeRelay();
    const store = new Store(relay.t, false);
    await store.load();
    relay.write((s) => s.events.push({ id: "mcp", title: "Banquet (from Claude)", kind: "event", start: "2026-11-19T19:00", end: "2026-11-19T21:00" }));
    store.update((s) => { s.buckets[0].target_hours = 9; });
    await store.flush();
    expect(relay.doc.events.map((e) => e.id)).toEqual(["mcp"]);
    expect(relay.doc.buckets[0].target_hours).toBe(9);
    expect(store.state.events).toHaveLength(1);
    expect(store.status).toBe("synced");
  });
  it("keeps working offline and queues edits", async () => {
    const store = new Store({ get: () => Promise.reject(new Error("down")), put: () => Promise.reject(new Error("down")) }, false);
    await store.load();
    store.update((s) => { s.buckets[1].target_hours = 2; });
    await store.flush();
    expect(store.status).toBe("offline");
    expect(store.state.buckets[1].target_hours).toBe(2);
  });

  it("skips redundant emits on no-op polls but emits and bumps revision on remote changes", async () => {
    const relay = fakeRelay();
    const store = new Store(relay.t, false);
    await store.load();
    let emits = 0;
    store.subscribe(() => { emits++; });
    const revBefore = store.revision;

    // No-op poll when already synced: no emit, no revision bump
    const changed1 = await store.pull();
    expect(changed1).toBe(false);
    expect(emits).toBe(0);
    expect(store.revision).toBe(revBefore);

    // Remote MCP/relay write: emits and bumps revision
    relay.write((s) => s.blocks.push({ id: "b1", date: "2026-11-19", start: "2026-11-19T16:00", end: "2026-11-19T16:45", kind: "task", title: "HW", bucket: "SCHOOL", load: 2, quiet: false, locked: false, status: "planned" }));
    const changed2 = await store.pull();
    expect(changed2).toBe(true);
    expect(emits).toBe(1);
    expect(store.revision).toBe(revBefore + 1);
    expect(store.state.blocks).toHaveLength(1);
  });

  // Simulate IDB-restored unsent edits (placeholders in pending, doc baked into state)
  // then a newer relay copy arriving via pull()/rebase().
  function restoredStore(relay: ReturnType<typeof fakeRelay>) {
    const store = new Store(relay.t, false);
    return store;
  }
  async function setupRestoredConflict() {
    const relay = fakeRelay();
    const store = restoredStore(relay);
    await store.load(); // synced at v1
    store.state.buckets[0].target_hours = 42; // offline edit
    store.state.events.push({ id: "dentist", title: "Dentist", kind: "event", start: "2026-11-19T19:00", end: "2026-11-19T21:00" });
    const priv = store as unknown as { pending: unknown[]; restoredCount: number; unsent: boolean };
    priv.unsent = true;
    priv.restoredCount = 1;
    priv.pending = [() => {}];
    relay.write((s) => { s.buckets[0].target_hours = 9; s.events.push({ id: "server-ev", title: "Server event", kind: "event", start: "2026-11-20T19:00", end: "2026-11-20T21:00" }); });
    await store.pull();
    return { relay, store };
  }

  it("settleOffline(false) adopts the relay doc: a later edit never overwrites server data with the offline doc", async () => {
    const { relay, store } = await setupRestoredConflict();
    // Choice is offered, and live state is already the relay's (not the stale offline doc).
    expect(store.offline?.buckets[0].target_hours).toBe(42);
    expect(store.offline?.events.map((e) => e.id)).toEqual(["dentist"]);
    expect(store.state.buckets[0].target_hours).toBe(9);
    expect(store.state.events.map((e) => e.id)).toEqual(["server-ev"]);
    expect(store.version).toBe(2);
    store.settleOffline(false);
    await store.flush();
    expect(store.offline).toBeNull();
    store.update((s) => { s.buckets[1].target_hours = 5; });
    await store.flush();
    expect(relay.doc.buckets[0].target_hours).toBe(9); // server value preserved
    expect(relay.doc.buckets[1].target_hours).toBe(5); // new edit landed on top
    expect(relay.doc.events.map((e) => e.id)).toEqual(["server-ev"]); // offline event never sent
    expect(store.state.buckets[0].target_hours).toBe(9);
  });

  it("rebase() resets stale putSent so it never leaks onto the relay's put_id", async () => {
    const relay = fakeRelay();
    const store = new Store(relay.t, false);
    await store.load(); // synced at v1
    store.state.buckets[0].target_hours = 42; // offline edit baked into state
    const priv = store as unknown as { pending: unknown[]; restoredCount: number; unsent: boolean; putSent: number };
    priv.unsent = true;
    priv.restoredCount = 1;
    priv.pending = [() => {}];
    priv.putSent = 3; // stale count from a PUT that died mid-flight before the reload
    relay.write((s) => { s.buckets[0].target_hours = 9; });
    await store.pull(); // triggers the restoredCount > 0 rebase branch
    expect(priv.restoredCount).toBe(0);
    expect(priv.putSent).toBe(0); // regression: was left at 3 and would poison the next PUT
    expect(store.state.buckets[0].target_hours).toBe(9);
  });

  it("settleOffline(true) pushes the kept offline doc over the relay copy", async () => {
    const { relay, store } = await setupRestoredConflict();
    expect(store.state.buckets[0].target_hours).toBe(9); // relay adopted until settlement
    store.settleOffline(true);
    await store.flush();
    expect(relay.doc.buckets[0].target_hours).toBe(42);
    expect(relay.doc.events.map((e) => e.id)).toEqual(["dentist"]);
  });
});
