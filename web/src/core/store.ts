// Local-first store: the state document lives in IndexedDB and syncs with the relay's
// /api/sync using optimistic versions. Local edits are mutation functions, so on a 409
// the client re-applies its pending edits on top of the server's document and retries.

import { fmtLocal } from "./time";
import { defaultState, type BrowserUsage, type BrowserUsageDay, type ClassNoteNode, type State, type Subtimer, type SubtimerStatus } from "./types";

const DB = "study-relay", STORE = "kv";
// IDB is only a best-effort cache: a request that never completes (wedged
// upgrade, hung private-mode IDB) must not wedge load()/sync. Race every
// await against a timeout and fail soft to "no cache".
const IDB_TIMEOUT_MS = 3000;
function withTimeout<T>(p: Promise<T>, fallback: T): Promise<T> {
  return new Promise((res) => {
    const t = setTimeout(() => res(fallback), IDB_TIMEOUT_MS);
    p.then((v) => { clearTimeout(t); res(v); }, () => { clearTimeout(t); res(fallback); });
  });
}

let dbPromise: Promise<IDBDatabase | null> | null = null;

function idb(): Promise<IDBDatabase | null> {
  if (typeof indexedDB === "undefined") return Promise.resolve(null);
  if (!dbPromise) {
    dbPromise = new Promise((res) => {
      let req: IDBOpenDBRequest;
      try { req = indexedDB.open(DB, 1); } catch { dbPromise = null; res(null); return; }
      req.onupgradeneeded = () => {
        if (!req.result.objectStoreNames.contains(STORE)) req.result.createObjectStore(STORE);
      };
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        dbPromise = null; // still pending after the timeout: drop the cache so the next attempt retries
        res(null);
      }, IDB_TIMEOUT_MS);
      const settle = (db: IDBDatabase | null) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (!db) dbPromise = null;
        res(db);
      };
      req.onsuccess = () => {
        const db = req.result;
        // Open landed after the timeout already settled: close the leaked handle
        // immediately so it never blocks DB upgrades in other tabs.
        if (settled) { try { db.close(); } catch { /* best-effort */ } return; }
        // Another connection is upgrading the schema: close ours so the upgrade is not blocked.
        db.onversionchange = () => { db.close(); dbPromise = null; };
        settle(db);
      };
      req.onerror = () => settle(null);
      // Another tab holds an older connection open: don't hang forever waiting for the upgrade.
      req.onblocked = () => settle(null);
    });
  }
  return dbPromise;
}

export async function kvGet<T>(key: string): Promise<T | undefined> {
  // Best-effort cache only: any IDB failure (private browsing, quota, blocked
  // upgrade, ITP) reads as "nothing cached" — load() then pulls from the relay,
  // which is the source of truth. Never throws into sync.
  try {
    const db = await idb();
    if (!db) return undefined;
    return await withTimeout(new Promise<T | undefined>((res) => {
      let r: IDBRequest;
      try { r = db.transaction(STORE).objectStore(STORE).get(key); } catch { res(undefined); return; }
      r.onsuccess = () => res(r.result as T);
      r.onerror = () => res(undefined);
    }), undefined);
  } catch { return undefined; }
}

export async function kvSet(key: string, value: unknown): Promise<void> {
  // Fail-soft like kvGet: a failed cache write must never freeze live sync.
  // Callers that care (persistKv) observe the rejection to set cacheUnavailable;
  // load()/clearLocalSession() simply catch-and-ignore.
  const db = await idb();
  if (!db) {
    if (typeof indexedDB !== "undefined") throw new Error("IndexedDB unavailable");
    return; // headless (no IDB at all): clean no-op, as before
  }
  // Sentinel fallback: the write promise resolves `true` on success, so a
  // timeout (false) is unambiguous — never reject a successful write.
  const done = await withTimeout(new Promise<boolean>((res, rej) => {
    let tx: IDBTransaction;
    try { tx = db.transaction(STORE, "readwrite"); } catch (e) { rej(e); return; }
    tx.objectStore(STORE).put(value, key);
    tx.oncomplete = () => res(true);
    tx.onerror = () => rej(tx.error ?? new Error("IndexedDB write failed"));
    tx.onabort = () => rej(tx.error ?? new Error("IndexedDB write aborted"));
  }), false);
  if (!done) throw new Error("IndexedDB write timed out");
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
      const r = await fetch(`${base}/api/sync${since === undefined ? "" : `?since=${since}`}`, { headers: headers(), credentials: "same-origin" });
      if (!r.ok) throw failed(r.status, `sync ${r.status}`);
      return r.json();
    },
    async put(baseVersion, state) {
      const r = await fetch(`${base}/api/sync`, { method: "POST", headers: headers(), credentials: "same-origin", body: JSON.stringify({ base_version: baseVersion, state }) });
      const j = await r.json().catch(() => null);
      if (r.status === 409 && j) return { ok: false, version: j.version, state: j.state };
      if (!r.ok || !j) throw failed(r.status, j?.error ?? `sync ${r.status}`);
      return { ok: true, version: j.version };
    },
  };
}

/** Lightweight mirrors of the relay's teacher-profile / course-context knowledge
 *  (server/state.go). Kept structural here so normalize() can preserve them even
 *  though older documents (and older clients) may not carry them. */
export interface VoiceSignatureLike {
  centroid_hz: number;
  zcr: number;
  energy: number;
  samples: number;
}

export interface TeacherProfileLike {
  class_name: string;
  teacher: string;
  subject: string;
  keywords: Record<string, number>;
  hours: number[];
  weekdays: number[];
  voice?: VoiceSignatureLike;
  note_count: number;
  confirmed_count: number;
  updated_at: string;
}

export interface CourseContextLike {
  course: string;
  course_id: string;
  teacher: string;
  period: string;
  syllabus: string;
  current_unit: string;
  modules: (string | Record<string, string | number | boolean>)[];
  announcements: (string | Record<string, string | number | boolean>)[];
  updated_at: string;
}

function clampStr(v: unknown, max: number): string {
  return typeof v === "string" ? v.trim().slice(0, max) : "";
}

function finiteNumber(v: unknown, fallback = 0): number {
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
}

function sanitizeStringList(v: unknown, cap: number): (string | Record<string, string | number | boolean>)[] {
  if (!Array.isArray(v)) return [];
  const out: (string | Record<string, string | number | boolean>)[] = [];
  for (const item of v.slice(0, cap)) {
    if (typeof item === "string") {
      const s = item.trim().slice(0, 200);
      if (s) out.push(s);
    } else if (item && typeof item === "object" && !Array.isArray(item)) {
      const rec: Record<string, string | number | boolean> = {};
      for (const [k, val] of Object.entries(item as Record<string, unknown>).slice(0, 12)) {
        if (typeof val === "string") rec[k.slice(0, 40)] = val.trim().slice(0, 200);
        else if (typeof val === "boolean") rec[k.slice(0, 40)] = val;
        else if (typeof val === "number" && Number.isFinite(val)) rec[k.slice(0, 40)] = val;
      }
      if (Object.keys(rec).length) out.push(rec);
    }
  }
  return out;
}

function normalizeClassNoteNodesForStore(raw: unknown): ClassNoteNode[] {
  if (!Array.isArray(raw)) return [];
  const kinds = new Set(["concept", "term", "procedure", "example"]);
  const sources = new Set(["graph", "transcript", "distill", "manual", "server"]);
  const seen = new Set<string>();
  const out: ClassNoteNode[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const r = item as Record<string, unknown>;
    const label = clampStr(r.label, 80);
    if (!label) continue;
    const className = clampStr(r.class_name, 60);
    const key = `${className.toLowerCase()}|${label.toLowerCase()}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const slug = label.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 48);
    const node: ClassNoteNode = {
      id: clampStr(r.id, 80) || slug || `node-${out.length + 1}`,
      class_name: className,
      label,
    };
    const detail = clampStr(r.detail, 240);
    if (detail) node.detail = detail;
    if (kinds.has(String(r.kind))) node.kind = r.kind as ClassNoteNode["kind"];
    const subject = clampStr(r.subject, 60);
    if (subject) node.subject = subject;
    if (sources.has(String(r.source))) node.source = r.source as ClassNoteNode["source"];
    if (r.seen_count != null && Number.isFinite(Number(r.seen_count))) node.seen_count = Math.max(0, Math.min(99999, Math.round(Number(r.seen_count))));
    const lastSeen = clampStr(r.last_seen_at, 40);
    if (lastSeen) node.last_seen_at = lastSeen;
    if (typeof r.updated_at === "number" && Number.isFinite(r.updated_at)) node.updated_at = r.updated_at;
    out.push(node);
    if (out.length >= 500) break;
  }
  return out;
}

function normalizeTeacherProfiles(raw: unknown): TeacherProfileLike[] {
  if (!Array.isArray(raw)) return [];
  const out: TeacherProfileLike[] = [];
  for (const item of raw.slice(0, 40)) {
    if (!item || typeof item !== "object") continue;
    const r = item as Record<string, unknown>;
    const className = clampStr(r.class_name, 60);
    const teacher = clampStr(r.teacher, 60);
    if (!className && !teacher) continue;
    const keywords: Record<string, number> = {};
    if (r.keywords && typeof r.keywords === "object" && !Array.isArray(r.keywords)) {
      for (const [k, v] of Object.entries(r.keywords as Record<string, unknown>).slice(0, 80)) {
        const key = k.trim().slice(0, 40);
        const val = Number(v);
        if (key && Number.isFinite(val)) keywords[key] = Math.max(0, Math.min(10, val));
      }
    }
    const numList = (v: unknown, cap: number, maxVal?: number): number[] =>
      Array.isArray(v) ? v.slice(0, cap).map((x) => Number(x)).filter((n) => Number.isFinite(n)).map((n) => (maxVal === undefined ? n : Math.max(0, Math.min(maxVal, n)))) : [];
    const profile: TeacherProfileLike = {
      class_name: className,
      teacher,
      subject: clampStr(r.subject, 60),
      keywords,
      hours: numList(r.hours, 24),
      weekdays: numList(r.weekdays, 7, 7),
      note_count: Math.max(0, Math.min(100000, Math.round(finiteNumber(r.note_count)))),
      confirmed_count: Math.max(0, Math.min(100000, Math.round(finiteNumber(r.confirmed_count)))),
      updated_at: clampStr(r.updated_at, 40),
    };
    if (r.voice && typeof r.voice === "object" && !Array.isArray(r.voice)) {
      const voice = r.voice as Record<string, unknown>;
      profile.voice = {
        centroid_hz: Math.max(0, Math.min(20000, finiteNumber(voice.centroid_hz))),
        zcr: Math.max(0, Math.min(1, finiteNumber(voice.zcr))),
        energy: Math.max(0, Math.min(1, finiteNumber(voice.energy))),
        samples: Math.max(0, Math.min(100000, Math.round(finiteNumber(voice.samples)))),
      };
    }
    out.push(profile);
  }
  return out;
}

function normalizeCourseContexts(raw: unknown): CourseContextLike[] {
  if (!Array.isArray(raw)) return [];
  const out: CourseContextLike[] = [];
  for (const item of raw.slice(0, 40)) {
    if (!item || typeof item !== "object") continue;
    const r = item as Record<string, unknown>;
    const course = clampStr(r.course, 80);
    const courseId = clampStr(r.course_id, 80);
    if (!course && !courseId) continue;
    out.push({
      course,
      course_id: courseId,
      teacher: clampStr(r.teacher, 60),
      period: clampStr(r.period, 40),
      syllabus: clampStr(r.syllabus, 3000),
      current_unit: clampStr(r.current_unit, 120),
      modules: sanitizeStringList(r.modules, 50),
      announcements: sanitizeStringList(r.announcements, 50),
      updated_at: clampStr(r.updated_at, 40),
    });
  }
  return out;
}

/** Key-sorted JSON so two documents can be compared regardless of key order. */
function stableStringify(v: unknown): string {
  if (v === null || typeof v !== "object") return JSON.stringify(v) ?? "null";
  if (Array.isArray(v)) return `[${v.map(stableStringify).join(",")}]`;
  const rec = v as Record<string, unknown>;
  return `{${Object.keys(rec).sort().map((k) => `${JSON.stringify(k)}:${stableStringify(rec[k])}`).join(",")}}`;
}

/** Fill fields an older document may lack. */
export function normalize(s: Partial<State> | null | undefined): State {
  const d = defaultState();
  const st = { ...d, ...(s ?? {}) } as State;
  st.rules = { ...d.rules, ...(s?.rules ?? {}) };
  for (const k of ["buckets", "tasks", "events", "blocks", "sessions", "feedback", "inbox", "drafts"] as const)
    if (!Array.isArray(st[k])) (st as unknown as Record<string, unknown>)[k] = k === "buckets" ? d.buckets : [];
  // older browsers saved session ends in UTC ("...Z"), which put evening sessions on the next day.
  // Offset timestamps ("...+02:00") are absolute instants too: normalize both to local wall-clock.
  const asLocal = (v: unknown): string | undefined =>
    typeof v === "string" && /(?:Z|[+-]\d{2}:?\d{2})$/i.test(v.trim()) && Number.isFinite(new Date(v).getTime())
      ? fmtLocal(new Date(v)) : undefined;
  st.sessions = st.sessions.map((x) => { const v = asLocal(x?.ended_at); return v ? { ...x, ended_at: v } : x; });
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
  // Class-note knowledge graph nodes (absent on older documents: keep absent).
  if (s?.class_note_nodes != null) {
    st.class_note_nodes = normalizeClassNoteNodesForStore(s.class_note_nodes);
  } else delete st.class_note_nodes;
  // Teacher profiles / course contexts mirror server knowledge that older
  // clients may not type yet; preserve + sanitize them verbatim when present.
  const extra = st as unknown as Record<string, unknown>;
  const rawExtra = (s ?? {}) as unknown as Record<string, unknown>;
  if (rawExtra.teacher_profiles != null) extra.teacher_profiles = normalizeTeacherProfiles(rawExtra.teacher_profiles);
  else delete extra.teacher_profiles;
  if (rawExtra.course_contexts != null) extra.course_contexts = normalizeCourseContexts(rawExtra.course_contexts);
  else delete extra.course_contexts;
  if (Array.isArray(st.linked_accounts)) {
    st.linked_accounts = st.linked_accounts.map((a) => {
      if (!a || typeof a !== "object" || !("token_hash" in a)) return a;
      const { token_hash: _drop, ...rest } = a as typeof a & { token_hash?: unknown };
      return rest;
    });
  }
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
  /** How many of `pending` are edits restored from IDB (already baked into `state`, not replayable
   *  functions). Tracked separately from `put_sent` so a lost-response rebase slices only what the
   *  relay actually stored — an edit made while a put() was in flight is never dropped. */
  private restoredCount = 0;
  /** How many pending edits the in-flight/last put() actually sent (persisted as `put_sent`). */
  private putSent = 0;
  /** `state` holds edits from an earlier visit that are no longer in `pending`. */
  private unsent = false;
  private listeners = new Set<(s: State) => void>();
  private flushing: Promise<void> | null = null;
  private timer: ReturnType<typeof setInterval> | null = null;
  private onVisibility = () => { if (typeof document !== "undefined" && !document.hidden) void this.pull(); };
  /** IDB cache read/write failed at some point (private browsing, quota, blocked
   *  upgrade): the relay remains the source of truth and sync keeps running.
   *  Warning flag only — never blocks pull/update/flush. Cleared when a later
   *  cache write succeeds again. */
  cacheUnavailable = false;
  /** Best-effort cross-tab guard: other tabs announce IDB writes so this tab pulls instead of
   *  blindly overwriting newer IDB state. Unsupported environments simply skip it. */
  private channel: BroadcastChannel | null = null;
  private onChannelMessage = () => {
    // Another tab saved: pull its version — but never while this tab has edits in flight
    // or queued (a pull then could replay stale pending edits over the newer copy).
    if (!this.pending.length && !this.flushing) void this.pull();
  };
  /** True once a server document has been pulled or pushed successfully (or the
   *  caller vouches for the loaded state via markSystemSynced). Until then the
   *  local state may just be the blank defaultState() of a fresh/unauthenticated
   *  browser, which must never be treated as conflicting offline edits. */
  private syncedOnce = false;
  /** Bumped by load() and clearLocalSession(): async continuations (pull/flush)
   *  capture the generation at entry and abandon their results when it has moved
   *  on, so a flush/pull that was in flight across a sign-out (or a fresh load)
   *  can never resurrect the previous user's document. */
  private generation = 0;
  /** True after clearLocalSession() until the next load(): pull/flush/save are
   *  inert, so nothing re-persists the cleared document locally or remotely. */
  private detached = false;
  get hasSynced(): boolean {
    return this.syncedOnce;
  }

  /** Vouch that the current state came from a trusted source (e.g. restored
   *  with a server version) so the next rebase treats pending edits as real. */
  markSystemSynced(): void {
    this.syncedOnce = true;
  }

  private isCleanDefaultState(): boolean {
    const probe = structuredClone(this.state) as State;
    if (probe.meta) {
      delete probe.meta.put_id;
      probe.meta.updated_at = "";
    }
    return stableStringify(normalize(probe)) === stableStringify(normalize(defaultState()));
  }

  constructor(private transport: Transport | null, private persist = true) {}

  subscribe(fn: (s: State) => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  private emit() { for (const fn of this.listeners) fn(this.state); }

  async load(): Promise<void> {
    // A fresh load invalidates any pull/flush still in flight from a previous
    // session and re-arms the store after clearLocalSession() (sign-in calls
    // load() before pull()): reopen the channel and read IDB again below.
    this.generation++;
    this.detached = false;
    this.cacheUnavailable = false;
    // Reset session bookkeeping so a second load() (boot + sign-in, retry after
    // a failed sign-in) cannot append duplicate restored placeholders or replay
    // stale mutations from the previous session.
    this.pending = [];
    this.tried.clear();
    this.restoredCount = 0;
    this.putSent = 0;
    this.unsent = false;
    this.offline = null;
    this.status = "offline";
    if (this.persist) {
      let saved: { version: number; state: State; unsent?: boolean; pendingCount?: number; put_sent?: number; put_id?: string } | undefined;
      let kept: State | null = null;
      try {
        saved = await kvGet<{ version: number; state: State; unsent?: boolean; pendingCount?: number; put_sent?: number; put_id?: string }>("doc");
        kept = (await kvGet<State | null>("unsent")) ?? null;
      } catch (e) {
        // IDB read failed (kvGet is fail-soft, so this is belt-and-braces):
        // keep going with no cached doc — pull() below fetches the relay copy.
        this.cacheUnavailable = true;
        console.warn("store: local cache unavailable, syncing from relay", e);
      }
      if (saved) { this.state = normalize(saved.state); this.version = saved.version; this.revision++; if (saved.version > 0) this.syncedOnce = true; }
      if (kept) this.offline = normalize(kept);
      if (saved?.unsent) {
        this.unsent = true;
        // The whole document is already in `state`; the placeholder mutation only makes flush send it.
        // Record how many pending edits that document already holds so a later rebase onto a copy
        // carrying our put_id does not replay them (lost-response retry must not duplicate pushes).
        // `put_sent` (what the in-flight put actually carried) is tracked separately from
        // `pendingCount` (all edits in the doc): an edit made while that put was in flight is
        // NOT in the relay's copy, so a rebase must slice only `put_sent` of them.
        const held = Math.max(1, saved.pendingCount ?? 1);
        for (let i = 0; i < held; i++) this.pending.push(() => {});
        this.restoredCount = held;
        const sent = Math.max(0, Math.min(held, saved.put_sent ?? held));
        this.putSent = sent;
        const putId = saved.put_id ?? this.state.meta.put_id;
        if (putId) this.tried.set(putId, sent);
      }
    }
    this.openChannel();
    this.emit();
    await this.pull();
  }

  private openChannel(): void {
    if (this.channel || typeof BroadcastChannel === "undefined") return;
    try {
      this.channel = new BroadcastChannel("study-relay-sync");
      this.channel.onmessage = this.onChannelMessage;
    } catch { this.channel = null; }
  }

  private notifyTabs(): void {
    try { this.channel?.postMessage({ type: "doc-saved", version: this.version, at: Date.now() }); } catch { /* best-effort */ }
  }

  /** Runs after every local edit (and again when the edit is replayed on a newer relay copy).
   *  The engine uses it to re-plan whenever a planner input changed. */
  afterMutate: Mutation | null = null;

  /** Apply a local edit now; it is pushed to the relay in the background. */
  update(fn: Mutation): void {
    // Signed out (detached): edits must not mutate the blank/next session's
    // state, queue pending, or broadcast — they would leak into the next
    // session's flush. load() re-arms. (A broken IDB cache never blocks edits.)
    if (this.detached) return;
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
    if (this.detached) return; // see update()
    const m: Mutation = (st) => {
      const liveBrowserUsage = st.browser_usage;
      for (const key of Object.keys(st) as (keyof State)[]) delete (st as unknown as Record<string, unknown>)[key];
      Object.assign(st, structuredClone(next));
      const merged = mergeBrowserUsage(liveBrowserUsage, st.browser_usage);
      if (merged) st.browser_usage = merged;
      else delete st.browser_usage;
      this.afterMutate?.(st);
    };
    // Tag whole-document replacements: a replace() authored against the blank
    // pre-auth default must never replay over a real server document (see rebase).
    (m as Mutation & { __storeReplace?: boolean }).__storeReplace = true;
    m(this.state);
    this.revision++;
    this.pending.push(m);
    this.save();
    this.emit();
    void this.flush();
  }

  private persistKv(key: string, value: unknown): void {
    if (!this.persist || this.detached) return;
    void kvSet(key, value).then(() => {
      if (this.cacheUnavailable && !this.detached) { this.cacheUnavailable = false; this.emit(); }
    }).catch((e) => {
      if (this.detached) return; // signed out meanwhile: nothing to surface into the blank session
      // Fail soft: IDB is only a best-effort offline cache. Flag it and warn,
      // but never freeze live sync — the relay is the source of truth.
      if (!this.cacheUnavailable) console.warn("store: local cache write failed, continuing without it", e);
      this.cacheUnavailable = true;
    });
  }

  private save() {
    if (this.detached) return;
    this.persistKv("doc", { version: this.version, state: this.state, unsent: this.pending.length > 0, pendingCount: this.pending.length, put_sent: this.putSent, put_id: this.state.meta.put_id });
    this.notifyTabs();
  }

  /** Clear every trace of the signed-in user locally: back to the blank default document,
   *  IDB "doc"/"unsent" wiped, pending edits dropped, listeners notified. Sign-out calls this
   *  (optionally: `(store as any).clearLocalSession?.()`) so the next user on this browser
   *  never inherits the previous user's schedule. Does not touch the relay token itself. */
  async clearLocalSession(): Promise<void> {
    // Invalidate every in-flight pull/flush continuation first: when they
    // resolve they must not bump version/syncedOnce or re-save the old doc.
    this.generation++;
    this.detached = true;
    this.stopPolling();
    if (this.channel) {
      try { this.channel.close(); } catch { /* best-effort */ }
      this.channel = null;
    }
    this.cacheUnavailable = false;
    this.pending = [];
    this.tried.clear();
    this.restoredCount = 0;
    this.putSent = 0;
    this.unsent = false;
    this.offline = null;
    this.version = 0;
    this.syncedOnce = false;
    this.status = "offline";
    this.lastError = "";
    this.state = defaultState();
    this.revision++;
    if (this.persist) {
      await kvSet("doc", null).catch(() => {});
      await kvSet("unsent", null).catch(() => {});
    }
    this.notifyTabs();
    this.emit();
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
    if (this.detached) return; // never overwrite a cleared local copy
    const putId = r.state.meta?.put_id ?? "";
    const held = putId ? this.tried.get(putId) : undefined;
    if (held !== undefined) {
      // This copy already contains the first `held` pending edits (our own save whose
      // response was lost, or a 409 echoing it): never replay them, or non-idempotent
      // pushes (events.push, logged_minutes += ...) would land twice. `held` is the count
      // the put actually sent (`put_sent`), so edits queued while it was in flight survive.
      this.tried.delete(putId);
      const drop = Math.min(held, this.pending.length);
      this.pending = this.pending.slice(drop);
      this.restoredCount = Math.max(0, this.restoredCount - drop);
      if (!this.pending.length) this.unsent = false;
    }
    const preAuth = !this.syncedOnce && this.version === 0;
    if (preAuth) {
      // Never synced yet: local state may be the blank defaultState() of a fresh
      // or unauthenticated (401/403) browser. Do not snapshot it as a conflicting
      // offline edit, and drop whole-document replace()s authored against it.
      // Plain field edits still replay onto the server document below.
      this.pending = this.pending.filter((m) => !(m as Mutation & { __storeReplace?: boolean }).__storeReplace);
      // A restored unsent document that is just the blank default carries no real edits:
      // drop its placeholders so they can't trigger a spurious push of the default.
      if (this.unsent && this.restoredCount > 0 && this.isCleanDefaultState()) {
        this.pending = this.pending.slice(this.restoredCount);
        this.restoredCount = 0;
      }
      this.unsent = false;
    }
    if (held === undefined || r.version !== this.version + 1) { // else: our own save, nothing newer on top of it
      if (this.unsent && this.pending.length) {
        // Edits restored from IDB are already baked into `state` but have no replayable
        // function: snapshot them as the offline conflict (unless pre-auth, handled above).
        // Live pending edits replay below and need no snapshot. Restored placeholders are
        // no-ops, so replaying them onto the server copy would lose the restored edits —
        // keep the local document (with its edits) as the base instead, and let flush()
        // push it: the offline snapshot above is how the student settles the conflict.
        if (this.restoredCount > 0) {
          // Snapshot the restored offline document (including any live edits made
          // since load) for the student's choice, and persist it so a reload still
          // offers "Use offline changes" vs "Keep the relay's".
          this.offline = structuredClone(this.state);
          this.persistKv("unsent", this.offline);
          // Adopt the relay's document as the live state: settleOffline(false)
          // (or closing the sheet) then leaves this.state cleanly at r.state, so
          // a later edit can never silently overwrite the server's newer doc
          // with the stale restored one. settleOffline(true) replaces it via
          // replace(kept), which merges live browser_usage back in.
          // Live mutations queued after the restored placeholders replay on top
          // of the server doc (NOT the stale restored doc); the restored
          // placeholders themselves are dropped (they have no replayable fn).
          const live = this.pending.slice(this.restoredCount);
          const next = normalize(r.state);
          for (const fn of live) fn(next);
          this.pending = live;
          this.state = next;
          this.revision++;
          this.restoredCount = 0;
          this.putSent = 0; // stale PUT bookkeeping must never leak onto the relay's put_id
          this.unsent = false;
          this.version = r.version;
          this.syncedOnce = true;
          this.save();
          this.emit();
          return;
        }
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
    this.syncedOnce = true;
    this.save();
  }

  /** Fetch the relay's document. Pending local edits are replayed on top of it. */
  async pull(): Promise<boolean> {
    if (!this.transport || this.detached) return false;
    const gen = this.generation;
    const prevStatus = this.status;
    const prevError = this.lastError;
    try {
      await this.flushing; // never judge the relay's copy while our own save is on its way
      if (gen !== this.generation || this.detached) return false; // signed out / reloaded meanwhile
      this.status = "syncing";
      const before = this.version;
      const r = await this.transport.get(this.version);
      if (gen !== this.generation || this.detached) return false;
      if (this.flushing || this.version !== before) return false; // it went out meanwhile; this copy is old
      if (r.version === this.version && !this.pending.length) {
        // Up to date. Clear any stale error (e.g. the boot-time 401 from before
        // sign-in) so finishSignIn's auth check can't reject a valid login.
        this.status = "synced";
        this.syncedOnce = true;
        this.lastError = "";
        if (prevStatus !== "synced" || prevError !== "") this.emit();
        return false;
      }
      if (r.state && r.version !== this.version) this.rebase({ version: r.version, state: r.state });
      if (this.pending.length) await this.flush();
      if (!this.pending.length) { this.status = "synced"; this.lastError = ""; } // a failed flush leaves pending edits, so this only fires on success
      this.emit();
      return true;
    } catch (e) {
      if (gen !== this.generation || this.detached) return false;
      this.status = e instanceof RelayError ? "error" : "offline";
      this.lastError = String(e);
      if (prevStatus !== this.status || prevError !== this.lastError) this.emit();
      return false;
    }
  }

  flush(): Promise<void> {
    if (!this.transport || !this.pending.length || this.detached) return Promise.resolve();
    if (this.flushing) return this.flushing.then(() => this.flush());
    const gen = this.generation;
    const stale = () => gen !== this.generation || this.detached;
    const run = (async () => {
      let lastErr: unknown = null;
      for (let attempt = 0; attempt < 4 && this.pending.length; attempt++) {
        if (stale()) return; // session cleared/reloaded mid-flight: abandon silently
        const sent = this.pending.length;
        this.putSent = sent;
        const id = Math.random().toString(36).slice(2, 12);
        try {
          this.status = "syncing";
          this.state.meta.put_id = id;
          this.tried.set(id, sent);
          this.save();
          const r = await this.transport!.put(this.version, this.state);
          if (stale()) return; // cleared while the put was in flight: do not adopt its version or re-save
          if (r.ok) {
            this.version = r.version;
            this.syncedOnce = true;
            this.pending = this.pending.slice(sent);
            this.restoredCount = Math.max(0, this.restoredCount - sent);
            this.tried.delete(id);
            this.putSent = 0;
            this.unsent = false;
            this.status = "synced";
            this.lastError = "";
            this.save();
          } else this.rebase(r); // someone else (MCP, another tab) wrote first
          if (!this.pending.length) { this.status = "synced"; this.lastError = ""; } // a failed flush leaves pending edits, so this only fires on success
        } catch (e) {
          if (stale()) return;
          lastErr = e;
          if (e instanceof RelayError) { this.tried.delete(id); this.putSent = 0; } // refused, so it is not stored
          this.status = e instanceof RelayError ? "error" : "offline";
          this.lastError = String(e);
          break;
        }
      }
      if (stale()) return;
      // Retry cap hit (e.g. repeated 409s): never leave the status stuck on "syncing".
      if (this.status === "syncing") {
        this.status = this.pending.length ? "error" : "synced";
        if (!this.pending.length) this.lastError = "";
        else if (!this.lastError) this.lastError = lastErr ? String(lastErr) : "Sync did not finish; changes are saved locally and will retry.";
      }
      this.emit();
    })();
    this.flushing = run;
    return run.finally(() => { if (this.flushing === run) this.flushing = null; });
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
  const r = await fetch(path, body === undefined ? { headers: h, credentials: "same-origin" } : { method: "POST", headers: h, credentials: "same-origin", body: JSON.stringify(body) });
  const text = await r.text();
  let j: unknown = null;
  try { j = JSON.parse(text); } catch { /* not JSON */ }
  if (!r.ok) throw new Error((j as { error?: string })?.error ?? `${path} ${r.status}`);
  return j as T;
}
