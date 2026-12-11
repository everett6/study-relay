// Local-first store: the state document lives in IndexedDB and syncs with the relay's
// /api/sync using optimistic versions. Local edits are mutation functions, so on a 409
// the client re-applies its pending edits on top of the server's document and retries.

import { fmtLocal } from "./time";
import { defaultState, type BrowserUsage, type BrowserUsageDay, type State, type Subtimer, type SubtimerStatus } from "./types";

const DB = "study-relay", STORE = "kv";

let dbPromise: Promise<IDBDatabase | null> | null = null;

function idb(): Promise<IDBDatabase | null> {
  if (typeof indexedDB === "undefined") return Promise.resolve(null);
  if (!dbPromise) {
    dbPromise = new Promise((res) => {
      const req = indexedDB.open(DB, 1);
      req.onupgradeneeded = () => {
        if (!req.result.objectStoreNames.contains(STORE)) req.result.createObjectStore(STORE);
      };
      req.onsuccess = () => {
        const db = req.result;
        // Another connection is upgrading the schema: close ours so the upgrade is not blocked.
        db.onversionchange = () => { db.close(); dbPromise = null; };
        res(db);
      };
      req.onerror = () => { dbPromise = null; res(null); };
    });
  }
  return dbPromise;
}

export async function kvGet<T>(key: string): Promise<T | undefined> {
  const db = await idb();
  if (!db) return undefined;
  return new Promise((res) => {
    const r = db.transaction(STORE).objectStore(STORE).get(key);
    r.onsuccess = () => res(r.result as T);
    r.onerror = () => res(undefined);
  });
}

export async function kvSet(key: string, value: unknown): Promise<void> {
  const db = await idb();
  if (!db) return;
  await new Promise<void>((res, rej) => {
    let tx: IDBTransaction;
    try { tx = db.transaction(STORE, "readwrite"); } catch (e) { rej(e); return; }
    tx.objectStore(STORE).put(value, key);
    tx.oncomplete = () => res();
    tx.onerror = () => rej(tx.error ?? new Error("IndexedDB write failed"));
    tx.onabort = () => rej(tx.error ?? new Error("IndexedDB write aborted"));
  });
}

/** The relay answered and said no (as opposed to not being reachable). */
export class RelayError extends Error {}
const failed = (status: number, msg: string): Error => (status < 500 ? new RelayError(msg) : new Error(msg));

export type Mutation = (s: State) => void;
export type SyncStatus = "offline" | "syncing" | "synced" | "error";

export interface Transport {
  /** `since` is the version already held: when nothing changed the relay may leave the state out. */
  get(since?: number): Promise<{ version: number; state?: State; server_time?: string }>;
  put(base: number, state: State): Promise<{ ok: true; version: number } | { ok: false; version: number; state: State }>;
}

export function httpTransport(base = ""): Transport {
  const headers = (): Record<string, string> => {
    const h: Record<string, string> = { "Content-Type": "application/json" };
    const t = typeof localStorage !== "undefined" ? localStorage.getItem("relay_token") : null;
    if (t) h["X-Relay-Token"] = t;
    return h;
  };
  return {
    async get(since) {
      const r = await fetch(`${base}/api/sync${since === undefined ? "" : `?since=${since}`}`, { headers: headers() });
      if (!r.ok) throw failed(r.status, `sync ${r.status}`);
      return r.json();
    },
    async put(baseVersion, state) {
      const r = await fetch(`${base}/api/sync`, { method: "POST", headers: headers(), body: JSON.stringify({ base_version: baseVersion, state }) });
      const j = await r.json().catch(() => null);
      if (r.status === 409 && j) return { ok: false, version: j.version, state: j.state };
      if (!r.ok || !j) throw failed(r.status, j?.error ?? `sync ${r.status}`);
      return { ok: true, version: j.version };
    },
  };
}

/** Fill fields an older document may lack. */
export function normalize(s: Partial<State> | null | undefined): State {
  const d = defaultState();
  const st = { ...d, ...(s ?? {}) } as State;
  st.rules = { ...d.rules, ...(s?.rules ?? {}) };
  for (const k of ["buckets", "tasks", "events", "blocks", "sessions", "feedback", "inbox", "drafts"] as const)
    if (!Array.isArray(st[k])) (st as unknown as Record<string, unknown>)[k] = k === "buckets" ? d.buckets : [];
  // older browsers saved session ends in UTC ("...Z"), which put evening sessions on the next day
  st.sessions = st.sessions.map((x) => typeof x?.ended_at === "string" && x.ended_at.endsWith("Z") ? { ...x, ended_at: fmtLocal(new Date(x.ended_at)) } : x);
  if (s?.ai_memory != null) {
    st.ai_memory = (Array.isArray(s.ai_memory) ? s.ai_memory : [])
      .filter((m): m is NonNullable<typeof m> => !!m && (m.role === "user" || m.role === "assistant") && typeof m.content === "string")
      .slice(-16)
      .map((m) => ({ role: m.role, content: m.content.slice(0, 3000) }));
  } else delete st.ai_memory;
  if (s?.ai_notes != null) {
    st.ai_notes = (Array.isArray(s.ai_notes) ? s.ai_notes : [])
      .filter((n): n is NonNullable<typeof n> => !!n && ["profile", "lesson", "slang"].includes(n.kind) && typeof n.text === "string")
      .slice(-80);
  } else delete st.ai_notes;
  st.buckets = st.buckets.filter((b) => !(b.key === "SELF" && !b.logged_minutes));
  st.timer = st.timer && typeof st.timer === "object"
    ? { ...st.timer, elapsed_sec: typeof st.timer.elapsed_sec === "number" && Number.isFinite(st.timer.elapsed_sec) && st.timer.elapsed_sec >= 0 ? st.timer.elapsed_sec : 0 }
    : { state: "idle", elapsed_sec: 0 };
  if (st.timer.subtimers != null) {
    if (Array.isArray(st.timer.subtimers)) {
      const validStates = new Set<Subtimer["state"]>(["idle", "running", "paused", "done"]);
      const validStatus = new Set<SubtimerStatus>(["open", "solved", "review"]);
      st.timer.subtimers = st.timer.subtimers
        .filter((x): x is Subtimer => !!x && typeof x === "object" && typeof x.id === "string" && x.id.trim().length > 0)
        .map((x) => ({
          id: x.id,
          label: typeof x.label === "string" ? x.label : String(x.label ?? ""),
          state: validStates.has(x.state) ? x.state : "idle",
          elapsed_sec: typeof x.elapsed_sec === "number" && Number.isFinite(x.elapsed_sec) && x.elapsed_sec >= 0 ? x.elapsed_sec : 0,
          ...(typeof x.started_at === "string" && x.started_at ? { started_at: x.started_at } : {}),
          ...(x.status && validStatus.has(x.status) ? { status: x.status } : {}),
        }));
      if (st.timer.active_subtimer_id && !st.timer.subtimers.some((x) => x.id === st.timer.active_subtimer_id)) {
        delete st.timer.active_subtimer_id;
      }
    } else {
      delete st.timer.subtimers;
      delete st.timer.active_subtimer_id;
    }
  } else if (st.timer.active_subtimer_id != null) {
    delete st.timer.active_subtimer_id;
  }
  st.meta = { ...d.meta, ...(s?.meta ?? {}), at_risk: s?.meta?.at_risk ?? [] };
  return st;
}

function browserDayScore(d: BrowserUsageDay | undefined): number {
  if (!d) return -1;
  let total = (d.blocked_attempts ?? 0) + (d.bypasses ?? 0) + (d.bypass_logs?.length ?? 0);
  for (const stat of Object.values(d.by_domain ?? {})) {
    total += (stat?.seconds ?? 0) + (stat?.visits ?? 0) + (stat?.blocked ?? 0);
  }
  for (const stat of Object.values(d.hourly_study_sec ?? {})) total += stat;
  for (const stat of Object.values(d.hourly_dist_sec ?? {})) total += stat;
  return total;
}

function mergeBrowserUsage(live?: BrowserUsage, incoming?: BrowserUsage): BrowserUsage | undefined {
  if (!live) return incoming ? structuredClone(incoming) : undefined;
  if (!incoming) return structuredClone(live);
  const liveCfgAt = live.config?.updated_at ?? "";
  const inCfgAt = incoming.config?.updated_at ?? "";
  const config = liveCfgAt >= inCfgAt ? structuredClone(live.config) : structuredClone(incoming.config);
  const days: Record<string, BrowserUsageDay> = {};
  const keys = new Set([...Object.keys(incoming.days ?? {}), ...Object.keys(live.days ?? {})]);
  for (const k of keys) {
    const ld = live.days?.[k];
    const ind = incoming.days?.[k];
    if (!ind) days[k] = structuredClone(ld!);
    else if (!ld) days[k] = structuredClone(ind);
    else {
      const lScore = browserDayScore(ld);
      const iScore = browserDayScore(ind);
      const baseDay = structuredClone(lScore >= iScore ? ld! : ind!);
      const allHourKeys = new Set([
        ...Object.keys(ld?.hourly_study_sec ?? {}),
        ...Object.keys(ld?.hourly_dist_sec ?? {}),
        ...Object.keys(ind?.hourly_study_sec ?? {}),
        ...Object.keys(ind?.hourly_dist_sec ?? {}),
      ]);
      if (allHourKeys.size > 0) {
        const mergedHourlyStudy: Record<string, number> = {};
        const mergedHourlyDist: Record<string, number> = {};
        for (const hourKey of allHourKeys) {
          const hs = Math.max(ld?.hourly_study_sec?.[hourKey] ?? 0, ind?.hourly_study_sec?.[hourKey] ?? 0);
          const hd = Math.max(ld?.hourly_dist_sec?.[hourKey] ?? 0, ind?.hourly_dist_sec?.[hourKey] ?? 0);
          if (hs > 0) mergedHourlyStudy[hourKey] = hs;
          if (hd > 0) mergedHourlyDist[hourKey] = hd;
        }
        if (Object.keys(mergedHourlyStudy).length > 0) baseDay.hourly_study_sec = mergedHourlyStudy;
        if (Object.keys(mergedHourlyDist).length > 0) baseDay.hourly_dist_sec = mergedHourlyDist;
      }
      days[k] = baseDay;
    }
  }
  return { config, days };
}

export class Store {
  state: State = defaultState();
  version = 0;
  /** Incremented whenever `state` is loaded, mutated, or updated from the relay. */
  revision = 0;
  status: SyncStatus = "offline";
  lastError = "";
  /** Edits from an earlier visit that the relay never got, while it changed elsewhere: the student picks. */
  offline: State | null = null;
  private pending: Mutation[] = [];
  /** Saves with no reply: put_id -> how many pending edits it held. The relay may have stored it. */
  private tried = new Map<string, number>();
  /** `state` holds edits from an earlier visit that are no longer in `pending`. */
  private unsent = false;
  private listeners = new Set<(s: State) => void>();
  private flushing: Promise<void> | null = null;
  private timer: ReturnType<typeof setInterval> | null = null;
  private onVisibility = () => { if (typeof document !== "undefined" && !document.hidden) void this.pull(); };
  private persistError = "";

  constructor(private transport: Transport | null, private persist = true) {}

  subscribe(fn: (s: State) => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  private emit() { for (const fn of this.listeners) fn(this.state); }

  async load(): Promise<void> {
    if (this.persist) {
      const saved = await kvGet<{ version: number; state: State; unsent?: boolean; pendingCount?: number }>("doc");
      if (saved) { this.state = normalize(saved.state); this.version = saved.version; this.revision++; }
      const kept = await kvGet<State | null>("unsent");
      if (kept) this.offline = normalize(kept);
      if (saved?.unsent) {
        this.unsent = true;
        // The whole document is already in `state`; the placeholder mutation only makes flush send it.
        // Record how many pending edits that document already holds so a later rebase onto a copy
        // carrying our put_id does not replay them (lost-response retry must not duplicate pushes).
        const held = Math.max(1, saved.pendingCount ?? 1);
        for (let i = 0; i < held; i++) this.pending.push(() => {});
        if (this.state.meta.put_id) this.tried.set(this.state.meta.put_id, held);
      }
    }
    this.emit();
    await this.pull();
  }

  /** Runs after every local edit (and again when the edit is replayed on a newer relay copy).
   *  The engine uses it to re-plan whenever a planner input changed. */
  afterMutate: Mutation | null = null;

  /** Apply a local edit now; it is pushed to the relay in the background. */
  update(fn: Mutation): void {
    const m: Mutation = (st) => { fn(st); this.afterMutate?.(st); };
    m(this.state);
    this.revision++;
    this.pending.push(m);
    this.save();
    this.emit();
    void this.flush();
  }

  /** Replace the whole document (used by undo / offline settlement). Pushed to the relay like any other edit. */
  replace(next: State): void {
    const m: Mutation = (st) => {
      const liveBrowserUsage = st.browser_usage;
      for (const key of Object.keys(st) as (keyof State)[]) delete (st as unknown as Record<string, unknown>)[key];
      Object.assign(st, structuredClone(next));
      const merged = mergeBrowserUsage(liveBrowserUsage, st.browser_usage);
      if (merged) st.browser_usage = merged;
      else delete st.browser_usage;
      this.afterMutate?.(st);
    };
    m(this.state);
    this.revision++;
    this.pending.push(m);
    this.save();
    this.emit();
    void this.flush();
  }

  private persistKv(key: string, value: unknown): void {
    if (!this.persist) return;
    void kvSet(key, value).catch((e) => {
      // Surface persistence failures instead of swallowing them: the local copy may be stale.
      const msg = `Local save failed: ${String(e)}`;
      if (this.persistError !== msg) {
        this.persistError = msg;
        this.lastError = msg;
        if (this.status === "synced") this.status = "error";
        this.emit();
      }
    });
  }

  private save() {
    this.persistKv("doc", { version: this.version, state: this.state, unsent: this.pending.length > 0, pendingCount: this.pending.length });
  }

  /** The student chose what to do with the edits made offline. */
  settleOffline(use: boolean): void {
    const kept = this.offline;
    this.offline = null;
    if (this.persist) this.persistKv("unsent", null);
    if (use && kept) this.replace(kept);
  }

  /** Move to a newer relay copy and put the edits it doesn't have back on top. */
  private rebase(r: { version: number; state: State }): void {
    const putId = r.state.meta?.put_id ?? "";
    const held = putId ? this.tried.get(putId) : undefined;
    if (held !== undefined) {
      // This copy already contains the first `held` pending edits (our own save whose
      // response was lost, or a 409 echoing it): never replay them, or non-idempotent
      // pushes (events.push, logged_minutes += ...) would land twice.
      this.tried.delete(putId);
      this.pending = this.pending.slice(Math.min(held, this.pending.length));
    }
    if (held === undefined || r.version !== this.version + 1) { // else: our own save, nothing newer on top of it
      if (this.unsent) {
        this.offline = structuredClone(this.state);
        this.persistKv("unsent", this.offline);
        this.unsent = false;
      }
      const next = normalize(r.state);
      for (const fn of this.pending) fn(next);
      this.state = next;
      this.revision++;
      if (held !== undefined) this.unsent = false;
    } else {
      // Our own save landed at exactly version+1: keep local state as-is (it already
      // includes the replayed edits) and just adopt the version.
      this.unsent = false;
    }
    this.version = r.version;
    this.save();
  }

  /** Fetch the relay's document. Pending local edits are replayed on top of it. */
  async pull(): Promise<boolean> {
    if (!this.transport) return false;
    const prevStatus = this.status;
    const prevError = this.lastError;
    try {
      await this.flushing; // never judge the relay's copy while our own save is on its way
      this.status = "syncing";
      const before = this.version;
      const r = await this.transport.get(this.version);
      if (this.flushing || this.version !== before) return false; // it went out meanwhile; this copy is old
      if (r.version === this.version && !this.pending.length) {
        this.status = "synced";
        if (prevStatus !== "synced") this.emit();
        return false;
      }
      if (r.state && r.version !== this.version) this.rebase({ version: r.version, state: r.state });
      this.status = "synced";
      this.emit();
      if (this.pending.length) await this.flush();
      return true;
    } catch (e) {
      this.status = e instanceof RelayError ? "error" : "offline";
      this.lastError = String(e);
      if (prevStatus !== this.status || prevError !== this.lastError) this.emit();
      return false;
    }
  }

  flush(): Promise<void> {
    if (!this.transport || !this.pending.length) return Promise.resolve();
    if (this.flushing) return this.flushing.then(() => this.flush());
    this.flushing = (async () => {
      let lastErr: unknown = null;
      for (let attempt = 0; attempt < 4 && this.pending.length; attempt++) {
        const sent = this.pending.length;
        const id = Math.random().toString(36).slice(2, 12);
        try {
          this.status = "syncing";
          this.state.meta.put_id = id;
          this.tried.set(id, sent);
          this.save();
          const r = await this.transport!.put(this.version, this.state);
          if (r.ok) {
            this.version = r.version;
            this.pending = this.pending.slice(sent);
            this.tried.delete(id);
            this.unsent = false;
            this.status = "synced";
            this.save();
          } else this.rebase(r); // someone else (MCP, another tab) wrote first
          if (!this.pending.length) this.status = "synced";
        } catch (e) {
          lastErr = e;
          if (e instanceof RelayError) this.tried.delete(id); // refused, so it is not stored
          this.status = e instanceof RelayError ? "error" : "offline";
          this.lastError = String(e);
          break;
        }
      }
      // Retry cap hit (e.g. repeated 409s): never leave the status stuck on "syncing".
      if (this.status === "syncing") {
        this.status = this.pending.length ? "error" : "synced";
        if (this.pending.length && !this.lastError) this.lastError = lastErr ? String(lastErr) : "Sync did not finish; changes are saved locally and will retry.";
      }
      this.emit();
    })().finally(() => { this.flushing = null; });
    return this.flushing;
  }

  /** Poll so MCP edits from Claude show up within a few seconds. */
  startPolling(ms = 5000): void {
    this.stopPolling();
    this.timer = setInterval(() => void this.pull(), ms);
    if (typeof document !== "undefined")
      document.addEventListener("visibilitychange", this.onVisibility);
  }

  stopPolling(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    if (typeof document !== "undefined")
      document.removeEventListener("visibilitychange", this.onVisibility);
  }
}

/** Small API helper for the relay's non-sync endpoints. */
export async function api<T = unknown>(path: string, body?: unknown): Promise<T> {
  const h: Record<string, string> = { "Content-Type": "application/json" };
  const t = localStorage.getItem("relay_token");
  if (t) h["X-Relay-Token"] = t;
  const r = await fetch(path, body === undefined ? { headers: h } : { method: "POST", headers: h, body: JSON.stringify(body) });
  const text = await r.text();
  let j: unknown = null;
  try { j = JSON.parse(text); } catch { /* not JSON */ }
  if (!r.ok) throw new Error((j as { error?: string })?.error ?? `${path} ${r.status}`);
  return j as T;
}
