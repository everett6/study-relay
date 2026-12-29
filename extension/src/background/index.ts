import { computeInsights } from "../shared/analytics";
import {
  detectBrowser,
  type ExtensionApi,
  type ExtensionMessageSender,
  type ExtensionTab,
  getActiveFocusedTab,
  getExtensionApi,
  getSessionStorage,
  sessionStorageGet,
  sessionStorageSet,
  storageGet,
  storageSet,
} from "../shared/browserApi";
import {
  computeBadgeState,
  evaluateBlock,
  isDomainCoveredByDnr,
  isFocusActiveNow,
  syncDnrRules,
} from "../shared/blocker";
import {
  classifyDomain,
  domainMatches,
  extractDomain,
  normalizeDomainList,
  normalizeDomainPattern,
} from "../shared/classifier";
import {
  controlExtensionTimer,
  createExtensionTask,
  fetchRelayStatus,
  pushBrowserUsage,
  errorMessage,
  sanitizeRelayUrl,
  sanitizeSourceUrl,
  toBrowserFocusConfig,
} from "../shared/relayClient";
import {
  flushSessionSeconds,
  isDomainIgnored,
  pruneExpiredBypasses,
  pruneOldDays,
  pruneOldPendingDeltas,
  recordDomainBlocked,
  recordDomainBypass,
  clonePending,
  recordDomainVisit,
} from "../shared/tracker";
import {
  type ActiveBypass,
  type ActiveSession,
  type ActiveTabInfoResponse,
  type BrowserInsights,
  type BrowserUsageDay,
  DEFAULT_RELAY_URL,
  DEFAULT_SETTINGS,
  type ErrorResponse,
  type ExtensionSettings,
  type ExtMessage,
  type FocusMode,
  type PendingDeltas,
  type PopupStateResponse,
  type RelayStatusSnapshot,
  type TestConnectionResponse,
} from "../shared/types";

const ALARM_TICK = "studyflow-tick";
const ALARM_SYNC = "studyflow-sync";
const ALARM_PAUSE = "studyflow-pause";
const ALARM_BYPASS_PREFIX = "studyflow-bypass:";
const BLOCKED_PATH = "blocked/blocked.html";

const STORAGE_KEYS = {
  settings: "sf_settings",
  activeSession: "sf_active_session",
  localDays: "sf_local_days",
  pendingDeltas: "sf_pending_deltas",
  activeBypasses: "sf_active_bypasses",
  relayStatus: "sf_relay_status",
  lastBlockedDomain: "sf_last_blocked_domain",
  lastSyncAtMs: "sf_last_sync_ms",
  lastSyncError: "sf_last_sync_error",
  idleState: "sf_idle_state",
  configDirty: "sf_config_dirty",
  configUpdatedAt: "sf_config_updated_at",
  serverConfigAppliedAt: "sf_server_config_applied_at",
  pendingSyncIdempotencyKey: "sf_pending_sync_idempotency_key",
} as const;

type IdleState = "active" | "idle" | "locked";

interface StoredRuntimeState {
  settings: ExtensionSettings;
  activeSession: ActiveSession | null;
  localDays: Record<string, BrowserUsageDay>;
  pendingDeltas: Record<string, PendingDeltas>;
  activeBypasses: ActiveBypass[];
  relayStatus: RelayStatusSnapshot | null;
  lastBlockedDomain: string | null;
  lastSyncAtMs: number;
  lastSyncError: string;
  idleState: IdleState;
  configDirty: boolean;
  configUpdatedAt: string;
  serverConfigAppliedAt: string;
  /** Per-batch idempotency key for the next pushBrowserUsage batch. Generated
   *  and persisted BEFORE the first push attempt, reused verbatim on retry
   *  after a failure/restart, and cleared only after the batch's deltas have
   *  been subtracted following a successful push. */
  pendingSyncIdempotencyKey: string;
}

// Compile-time drift guard: STORAGE_KEYS fields must exactly match
// StoredRuntimeState fields, so saveRuntimeState's mapped iteration can
// never silently persist `undefined` (or skip a new state field).
type _StorageKeysExact = [keyof typeof STORAGE_KEYS] extends [keyof StoredRuntimeState]
  ? [keyof StoredRuntimeState] extends [keyof typeof STORAGE_KEYS]
    ? true
    : never
  : never;
const _storageKeysExact: _StorageKeysExact = true;
void _storageKeysExact;

const VALID_MODES = new Set<FocusMode>(["study_blocks", "strict_study", "always", "off"]);

let queueTail: Promise<void> = Promise.resolve();
let syncQueueTail: Promise<void> = Promise.resolve();

// Ephemeral incognito tab bypasses are NEVER written to storage.local or
// synced. They are mirrored to storage.session (when available) so an MV3
// service-worker restart doesn't drop a live pass; on browsers without
// storage.session they remain in-memory only (previous behavior).
const incognitoBypasses = new Map<string, number>();
const INCOGNITO_BYPASS_SESSION_KEY = "sf_incognito_bypasses";
const incognitoBypassesLoadedFor = new WeakSet<object>();

function serializeIncognitoBypasses(nowMs: number): Record<string, number> {
  const out: Record<string, number> = {};
  for (const [k, exp] of incognitoBypasses.entries()) {
    if (exp > nowMs) out[k] = exp;
  }
  return out;
}

async function persistIncognitoBypasses(api: ExtensionApi, nowMs: number): Promise<void> {
  if (!getSessionStorage(api)) return;
  await sessionStorageSet(
    { [INCOGNITO_BYPASS_SESSION_KEY]: serializeIncognitoBypasses(nowMs) },
    api
  );
}

async function loadIncognitoBypasses(api: ExtensionApi, nowMs: number): Promise<void> {
  if (incognitoBypassesLoadedFor.has(api)) return;
  incognitoBypassesLoadedFor.add(api);
  const raw = await sessionStorageGet<unknown>(INCOGNITO_BYPASS_SESSION_KEY, api);
  const stored = raw[INCOGNITO_BYPASS_SESSION_KEY];
  if (!stored || typeof stored !== "object" || Array.isArray(stored)) return;
  for (const [k, exp] of Object.entries(stored as Record<string, unknown>)) {
    if (typeof exp === "number" && Number.isFinite(exp) && exp > nowMs && k.includes(":")) {
      if (!incognitoBypasses.has(k)) incognitoBypasses.set(k, exp);
    }
  }
}

function grantEphemeralIncognitoBypass(tabId: number | undefined, domain: string, expiresAtMs: number): void {
  if (typeof tabId !== "number" || tabId < 0) return;
  incognitoBypasses.set(`${tabId}:${domain}`, expiresAtMs);
}

function hasEphemeralIncognitoBypass(
  tabId: number | undefined,
  domain: string | null,
  nowMs: number
): boolean {
  for (const [k, exp] of incognitoBypasses.entries()) {
    if (exp <= nowMs) incognitoBypasses.delete(k);
  }
  if (typeof tabId !== "number" || tabId < 0 || !domain) return false;
  for (const [k, exp] of incognitoBypasses.entries()) {
    const colon = k.indexOf(":");
    if (colon <= 0) continue;
    const keyTabId = Number(k.slice(0, colon));
    const keyDomain = k.slice(colon + 1);
    if (keyTabId === tabId && exp > nowMs && domainMatches(domain, keyDomain)) {
      return true;
    }
  }
  return false;
}

function makeLock(getTail: () => Promise<void>, setTail: (p: Promise<void>) => void) {
  return async function <T>(fn: () => Promise<T>): Promise<T> {
    const prev = getTail();
    let release!: () => void;
    setTail(new Promise<void>((resolve) => { release = resolve; }));
    await prev;
    try {
      return await fn();
    } finally {
      release();
    }
  };
}

const withLock = makeLock(() => queueTail, (p) => { queueTail = p; });
const withSyncLock = makeLock(() => syncQueueTail, (p) => { syncQueueTail = p; });

function normalizeSettings(raw: Partial<ExtensionSettings> | undefined): ExtensionSettings {
  const merged: ExtensionSettings = {
    ...DEFAULT_SETTINGS,
    ...(raw ?? {}),
  };
  merged.relayUrl = sanitizeRelayUrl(merged.relayUrl) ?? DEFAULT_RELAY_URL;
  merged.relayToken = typeof merged.relayToken === "string" ? merged.relayToken.trim() : "";
  merged.mode = VALID_MODES.has(merged.mode) ? merged.mode : DEFAULT_SETTINGS.mode;
  merged.blockYTShorts = Boolean(merged.blockYTShorts);
  merged.blockYouTubeAll = Boolean(merged.blockYouTubeAll);
  merged.customBlocklist = normalizeDomainList(merged.customBlocklist);
  merged.customAllowlist = normalizeDomainList(merged.customAllowlist);
  merged.ignoredDomains = normalizeDomainList(merged.ignoredDomains);
  merged.pauseUntilMs =
    typeof merged.pauseUntilMs === "number" && Number.isFinite(merged.pauseUntilMs)
      ? Math.max(0, merged.pauseUntilMs)
      : 0;
  merged.syncEnabled = typeof raw?.syncEnabled === "boolean" ? raw.syncEnabled : true;
  return merged;
}

function strField<T extends string | null>(raw: Record<string, unknown>, key: string, fallback: T): string | T {
  const v = raw[key];
  return typeof v === "string" ? v : fallback;
}

function numField(raw: Record<string, unknown>, key: string): number {
  const v = raw[key];
  return typeof v === "number" ? v : 0;
}

async function loadRuntimeState(
  api: ExtensionApi,
  nowMs: number
): Promise<StoredRuntimeState> {
  await loadIncognitoBypasses(api, nowMs);
  const raw = await storageGet<unknown>(Object.values(STORAGE_KEYS), api);
  const settings = normalizeSettings(
    raw[STORAGE_KEYS.settings] as Partial<ExtensionSettings> | undefined
  );
  if (settings.pauseUntilMs > 0 && settings.pauseUntilMs <= nowMs) {
    settings.pauseUntilMs = 0;
  }
  const bypassesRaw = Array.isArray(raw[STORAGE_KEYS.activeBypasses])
    ? (raw[STORAGE_KEYS.activeBypasses] as ActiveBypass[])
    : [];

  return {
    settings,
    activeSession: (raw[STORAGE_KEYS.activeSession] as ActiveSession | null) ?? null,
    localDays: pruneOldDays(
      (raw[STORAGE_KEYS.localDays] as Record<string, BrowserUsageDay>) ?? {},
      nowMs
    ),
    pendingDeltas: pruneOldPendingDeltas(
      (raw[STORAGE_KEYS.pendingDeltas] as Record<string, PendingDeltas>) ?? {},
      nowMs
    ),
    activeBypasses: pruneExpiredBypasses(bypassesRaw, nowMs),
    relayStatus: (raw[STORAGE_KEYS.relayStatus] as RelayStatusSnapshot | null) ?? null,
    lastBlockedDomain: strField(raw, STORAGE_KEYS.lastBlockedDomain, null),
    lastSyncAtMs: numField(raw, STORAGE_KEYS.lastSyncAtMs),
    lastSyncError: strField(raw, STORAGE_KEYS.lastSyncError, ""),
    idleState:
      raw[STORAGE_KEYS.idleState] === "idle" || raw[STORAGE_KEYS.idleState] === "locked"
        ? (raw[STORAGE_KEYS.idleState] as IdleState)
        : "active",
    configDirty: Boolean(raw[STORAGE_KEYS.configDirty]),
    configUpdatedAt: strField(raw, STORAGE_KEYS.configUpdatedAt, ""),
    serverConfigAppliedAt: strField(raw, STORAGE_KEYS.serverConfigAppliedAt, ""),
    pendingSyncIdempotencyKey: strField(raw, STORAGE_KEYS.pendingSyncIdempotencyKey, ""),
  };
}

async function saveRuntimeState(api: ExtensionApi, state: StoredRuntimeState): Promise<void> {
  const pruneNowMs = Date.now();
  state.localDays = pruneOldDays(state.localDays, pruneNowMs);
  state.pendingDeltas = pruneOldPendingDeltas(state.pendingDeltas, pruneNowMs);
  const items: Record<string, unknown> = {};
  for (const [field, storageKey] of Object.entries(STORAGE_KEYS) as Array<[keyof StoredRuntimeState, string]>) {
    items[storageKey] = state[field];
  }
  await storageSet(items, api);
}

async function ensureAlarms(api: ExtensionApi): Promise<void> {
  if (!api.alarms?.create) return;
  try {
    const existingTick = api.alarms.get ? await api.alarms.get(ALARM_TICK) : undefined;
    if (!existingTick) {
      await api.alarms.create(ALARM_TICK, { delayInMinutes: 1, periodInMinutes: 1 });
    }
    const existingSync = api.alarms.get ? await api.alarms.get(ALARM_SYNC) : undefined;
    if (!existingSync) {
      await api.alarms.create(ALARM_SYNC, { delayInMinutes: 2, periodInMinutes: 2 });
    }
  } catch {
    // Some restricted environments may throttle or omit alarms.get.
  }
}

async function updateBadge(
  api: ExtensionApi,
  state: StoredRuntimeState,
  nowMs: number
): Promise<void> {
  if (!api.action) return;
  const badge = computeBadgeState(state.settings, state.relayStatus, nowMs);
  try {
    if (api.action.setBadgeText) {
      await api.action.setBadgeText({ text: badge.text });
    }
    if (api.action.setBadgeBackgroundColor) {
      await api.action.setBadgeBackgroundColor({ color: badge.color });
    }
    if (api.action.setTitle) {
      await api.action.setTitle({ title: badge.title });
    }
  } catch {
    // Ignore action badge failures on unsupported platforms.
  }
}

async function refreshEnforcement(
  api: ExtensionApi,
  state: StoredRuntimeState,
  nowMs: number
): Promise<void> {
  await syncDnrRules(
    state.settings,
    state.relayStatus,
    state.activeBypasses,
    nowMs,
    `/${BLOCKED_PATH}`,
    api
  );
  await updateBadge(api, state, nowMs);
}

async function inspectRefreshSave(
  api: ExtensionApi,
  state: StoredRuntimeState,
  nowMs: number,
  countVisitIfNew?: boolean
): Promise<void> {
  const activeTab = await getActiveFocusedTab(api, { requireFocused: true });
  await inspectAndTrackTab(api, state, activeTab, nowMs, { countVisitIfNew });
  await refreshEnforcement(api, state, nowMs);
  await saveRuntimeState(api, state);
}

async function refreshSave(
  api: ExtensionApi,
  state: StoredRuntimeState,
  nowMs: number
): Promise<void> {
  await refreshEnforcement(api, state, nowMs);
  await saveRuntimeState(api, state);
}

async function saveAndBadge(
  api: ExtensionApi,
  state: StoredRuntimeState,
  nowMs: number
): Promise<void> {
  await saveRuntimeState(api, state);
  await updateBadge(api, state, nowMs);
}

function clearActiveSessionIfTab(state: StoredRuntimeState, tabId: number, nowMs: number): void {
  if (state.activeSession?.tabId === tabId) {
    flushActiveSessionInState(state, nowMs);
    state.activeSession = null;
  }
}

function buildBlockedPageUrl(
  api: ExtensionApi,
  domain: string,
  reason: string,
  fromBackground = true
): string {
  const base = api.runtime.getURL(BLOCKED_PATH);
  const srcParam = fromBackground ? "&src=bg" : "";
  return `${base}?domain=${encodeURIComponent(domain)}&reason=${encodeURIComponent(reason)}${srcParam}`;
}

function flushActiveSessionInState(state: StoredRuntimeState, nowMs: number): void {
  if (!state.activeSession) return;
  const flushed = flushSessionSeconds(
    state.localDays,
    state.pendingDeltas,
    state.activeSession,
    nowMs,
    state.settings
  );
  state.localDays = flushed.localDays;
  state.pendingDeltas = flushed.pendingDeltas;
  state.activeSession = flushed.session;
}

async function redirectTabToBlocked(
  api: ExtensionApi,
  state: StoredRuntimeState,
  tab: ExtensionTab,
  domain: string,
  reason: string,
  nowMs: number
): Promise<void> {
  if (typeof tab.id !== "number") return;
  if (isDomainIgnored(domain, state.settings)) return;
  if (!tab.incognito) {
    state.lastBlockedDomain = domain;
    const blockedRes = recordDomainBlocked(
      state.localDays,
      state.pendingDeltas,
      domain,
      state.settings,
      nowMs
    );
    state.localDays = blockedRes.localDays;
    state.pendingDeltas = blockedRes.pendingDeltas;
  }
  if (state.activeSession?.tabId === tab.id) {
    state.activeSession = null;
  }
  try {
    await api.tabs.update(tab.id, {
      url: buildBlockedPageUrl(api, domain, reason, true),
    });
  } catch {
    // Tab may have closed concurrently.
  }
}

async function inspectAndTrackTab(
  api: ExtensionApi,
  state: StoredRuntimeState,
  tab: ExtensionTab | null,
  nowMs: number,
  options: { countVisitIfNew?: boolean } = {}
): Promise<void> {
  flushActiveSessionInState(state, nowMs);

  if (!tab || tab.incognito) {
    state.activeSession = null;
    return;
  }

  const url = tab.url;
  const domain = extractDomain(url);
  if (domain && isDomainIgnored(domain, state.settings)) {
    state.activeSession = null;
    return;
  }

  const decision = evaluateBlock(
    url,
    state.settings,
    state.relayStatus,
    state.activeBypasses,
    nowMs
  );

  if (decision.blocked && decision.domain) {
    await redirectTabToBlocked(api, state, tab, decision.domain, decision.reason, nowMs);
    return;
  }

  if (state.idleState !== "active") {
    state.activeSession = null;
    return;
  }

  if (!domain) {
    state.activeSession = null;
    return;
  }

  const category = classifyDomain(domain, state.settings);
  const sameDomain =
    state.activeSession?.tabId === tab.id && state.activeSession?.domain === domain;

  if (!sameDomain) {
    if (options.countVisitIfNew) {
      const visited = recordDomainVisit(
        state.localDays,
        state.pendingDeltas,
        domain,
        state.settings,
        nowMs
      );
      state.localDays = visited.localDays;
      state.pendingDeltas = visited.pendingDeltas;
    }
    state.activeSession = {
      tabId: tab.id ?? -1,
      windowId: tab.windowId,
      domain,
      category,
      startedAtMs: nowMs,
      lastTickMs: nowMs,
    };
  } else if (state.activeSession) {
    state.activeSession = {
      ...state.activeSession,
      category,
      lastTickMs: nowMs,
    };
  }
}

function shouldAdoptServerConfig(
  state: StoredRuntimeState,
  serverUpdatedAt: string | undefined
): boolean {
  if (!serverUpdatedAt || state.configDirty) return false;
  return serverUpdatedAt !== state.serverConfigAppliedAt;
}

function clonePendingDeltasMap(
  src: Record<string, PendingDeltas>
): Record<string, PendingDeltas> {
  const out: Record<string, PendingDeltas> = {};
  for (const [dateKey, p] of Object.entries(src)) {
    const cloned = clonePending(p, p.date);
    cloned.bypass_logs = (p.bypass_logs ?? []).map((log) => ({ ...log }));
    out[dateKey] = cloned;
  }
  return out;
}

function subtractPendingDelta(
  current: PendingDeltas | undefined,
  sent: PendingDeltas
): PendingDeltas | undefined {
  if (!current) return undefined;

  const nextDeltas: PendingDeltas["deltas"] = {};
  for (const [domain, curStat] of Object.entries(current.deltas ?? {})) {
    const sentStat = sent.deltas?.[domain];
    if (!sentStat) {
      nextDeltas[domain] = { ...curStat };
      continue;
    }
    const seconds = Math.max(0, curStat.seconds - sentStat.seconds);
    const visits = Math.max(0, curStat.visits - sentStat.visits);
    const blocked = Math.max(0, curStat.blocked - sentStat.blocked);
    if (seconds > 0 || visits > 0 || blocked > 0) {
      nextDeltas[domain] = {
        category: curStat.category,
        seconds,
        visits,
        blocked,
      };
    }
  }

  const subtractHourly = (
    curMap: Record<string, number> | undefined,
    sentMap: Record<string, number> | undefined
  ): Record<string, number> => {
    const out: Record<string, number> = {};
    for (const [hour, curSec] of Object.entries(curMap ?? {})) {
      const rem = Math.max(0, curSec - (sentMap?.[hour] ?? 0));
      if (rem > 0) out[hour] = rem;
    }
    return out;
  };

  const nextHourlyStudy = subtractHourly(current.hourly_study_sec, sent.hourly_study_sec);
  const nextHourlyDist = subtractHourly(current.hourly_dist_sec, sent.hourly_dist_sec);
  const nextBlockedAttempts = Math.max(
    0,
    (current.blocked_attempts ?? 0) - (sent.blocked_attempts ?? 0)
  );
  const nextBypasses = Math.max(0, (current.bypasses ?? 0) - (sent.bypasses ?? 0));

  const sentLogCounts = new Map<string, number>();
  for (const log of sent.bypass_logs ?? []) {
    const key = `${log.at}|${log.domain}|${log.min}|${log.reason}`;
    sentLogCounts.set(key, (sentLogCounts.get(key) ?? 0) + 1);
  }
  const nextBypassLogs = (current.bypass_logs ?? []).filter((log) => {
    const key = `${log.at}|${log.domain}|${log.min}|${log.reason}`;
    const count = sentLogCounts.get(key) ?? 0;
    if (count > 0) {
      sentLogCounts.set(key, count - 1);
      return false;
    }
    return true;
  });

  const isEmpty =
    Object.keys(nextDeltas).length === 0 &&
    Object.keys(nextHourlyStudy).length === 0 &&
    Object.keys(nextHourlyDist).length === 0 &&
    nextBlockedAttempts === 0 &&
    nextBypasses === 0 &&
    nextBypassLogs.length === 0;

  if (isEmpty) return undefined;

  return {
    date: current.date,
    deltas: nextDeltas,
    hourly_study_sec: nextHourlyStudy,
    hourly_dist_sec: nextHourlyDist,
    blocked_attempts: nextBlockedAttempts,
    bypasses: nextBypasses,
    bypass_logs: nextBypassLogs,
  };
}

function generateSyncIdempotencyKey(nowMs: number): string {
  try {
    const c = (globalThis as { crypto?: { randomUUID?: () => string } }).crypto;
    if (c && typeof c.randomUUID === "function") return c.randomUUID();
  } catch {
    // Fall through to the timestamp+random fallback.
  }
  return `sync-${nowMs}-${Math.random().toString(36).slice(2, 10)}`;
}

async function syncWithRelay(
  api: ExtensionApi,
  force = false,
  options: { inspectActiveTab?: boolean; countVisitIfNew?: boolean } = {}
): Promise<{ state: StoredRuntimeState; nowMs: number }> {
  return await withSyncLock(async () => {
    // Lock #1: snapshot pending deltas and settings quickly without holding lock across network I/O.
    const pre = await withLock(async () => {
      const nowMs = Date.now();
      const state = await loadRuntimeState(api, nowMs);
      if (!force && !state.settings.syncEnabled) {
        if (options.inspectActiveTab) {
          await inspectRefreshSave(api, state, nowMs, options.countVisitIfNew);
        }
        return { skip: true as const, state, nowMs };
      }

      flushActiveSessionInState(state, nowMs);
      // Generate/persist the per-batch idempotency key BEFORE any push so a
      // retry after failure/restart reuses the exact same key (server dedupes
      // on `idempotency_key`). Cleared in Lock #2 only after success.
      if (!state.pendingSyncIdempotencyKey) {
        state.pendingSyncIdempotencyKey = generateSyncIdempotencyKey(nowMs);
      }
      await saveRuntimeState(api, state);

      return {
        skip: false as const,
        nowMs,
        relayUrl: state.settings.relayUrl,
        relayToken: state.settings.relayToken,
        browser: detectBrowser(api),
        idempotencyKey: state.pendingSyncIdempotencyKey,
        pendingSnapshot: clonePendingDeltasMap(state.pendingDeltas),
        configUpdatedAt: state.configUpdatedAt,
        configPayload: state.configDirty
          ? toBrowserFocusConfig(
              state.settings,
              state.configUpdatedAt || new Date(nowMs).toISOString()
            )
          : undefined,
      };
    });

    if (pre.skip) {
      return { state: pre.state, nowMs: pre.nowMs };
    }

    // Unlocked network I/O: push pending usage snapshots and fetch relay status.
    const pendingDates = Object.keys(pre.pendingSnapshot).sort();
    const succeededDates: string[] = [];
    let configSent = false;
    let configServerUpdatedAt = "";
    let pushFailed = false;
    let pushError = "";

    for (const dateKey of pendingDates) {
      const delta = pre.pendingSnapshot[dateKey];
      if (!delta) continue;
      const includeConfig = Boolean(pre.configPayload && !configSent);
      const pushRes = await pushBrowserUsage(
        pre.relayUrl,
        pre.relayToken,
        {
          browser: pre.browser,
          date: delta.date,
          deltas: delta.deltas,
          hourly_study_sec: delta.hourly_study_sec,
          hourly_dist_sec: delta.hourly_dist_sec,
          blocked_attempts: delta.blocked_attempts,
          bypasses: delta.bypasses,
          bypass_logs: delta.bypass_logs,
          ...(includeConfig ? { config: pre.configPayload } : {}),
        },
        undefined,
        // Per-date key: server dedupes per key, so reusing one batch key for
        // every date would silently drop dates 2..N as "duplicates".
        `${pre.idempotencyKey}:${dateKey}`
      );
      if (!pushRes.ok) {
        pushError = pushRes.error;
        pushFailed = true;
        break;
      }
      succeededDates.push(dateKey);
      if (includeConfig) {
        configSent = true;
        configServerUpdatedAt =
          pushRes.data.config?.updated_at ?? pre.configUpdatedAt ?? "";
      }
    }

    if (!pushFailed && pre.configPayload && !configSent) {
      const pushRes = await pushBrowserUsage(
        pre.relayUrl,
        pre.relayToken,
        {
          browser: pre.browser,
          config: pre.configPayload,
        },
        undefined,
        // Config-only POST gets its own suffix so it is not deduped against
        // the first date POST (which may already carry the config).
        `${pre.idempotencyKey}:config`
      );
      if (!pushRes.ok) {
        pushError = pushRes.error;
      } else {
        configSent = true;
        configServerUpdatedAt =
          pushRes.data.config?.updated_at ?? pre.configUpdatedAt ?? "";
      }
    }

    const statusRes = await fetchRelayStatus(pre.relayUrl, pre.relayToken);

    // Lock #2: subtract only the exact synced deltas and apply fresh relay state.
    return await withLock(async () => {
      const finishNowMs = Date.now();
      const freshState = await loadRuntimeState(api, finishNowMs);

      for (const dateKey of succeededDates) {
        const sent = pre.pendingSnapshot[dateKey];
        if (!sent) continue;
        const remaining = subtractPendingDelta(freshState.pendingDeltas[dateKey], sent);
        if (remaining) {
          freshState.pendingDeltas[dateKey] = remaining;
        } else {
          delete freshState.pendingDeltas[dateKey];
        }
      }

      // Batch fully pushed: clear the persisted idempotency key so the next
      // batch mints a fresh one. On any push failure the key is retained and
      // reused verbatim on the next sync attempt.
      const batchFullyPushed =
        !pushFailed &&
        succeededDates.length === pendingDates.length &&
        (!pre.configPayload || configSent);
      if (batchFullyPushed && freshState.pendingSyncIdempotencyKey === pre.idempotencyKey) {
        freshState.pendingSyncIdempotencyKey = "";
      }

      if (
        configSent &&
        freshState.configDirty &&
        freshState.configUpdatedAt === pre.configUpdatedAt
      ) {
        freshState.configDirty = false;
        freshState.serverConfigAppliedAt = configServerUpdatedAt;
      }

      if (!statusRes.ok) {
        freshState.lastSyncError = pushError || statusRes.error;
      } else {
        freshState.relayStatus = statusRes.data;
        freshState.lastSyncAtMs = finishNowMs;
        freshState.lastSyncError = pushError || "";

        const fc = statusRes.data.focus_config;
        if (fc && shouldAdoptServerConfig(freshState, fc.updated_at)) {
          if (VALID_MODES.has(fc.mode)) {
            freshState.settings.mode = fc.mode;
          }
          freshState.settings.customBlocklist = normalizeDomainList(fc.blocklist);
          freshState.settings.customAllowlist = normalizeDomainList(fc.allowlist);
          freshState.settings.blockYTShorts = Boolean(fc.block_yt_shorts);
          freshState.settings.blockYouTubeAll = Boolean(fc.block_youtube_all);
          freshState.serverConfigAppliedAt = fc.updated_at ?? "";
        }
      }

      if (options.inspectActiveTab) {
        const activeTab = await getActiveFocusedTab(api, { requireFocused: true });
        await inspectAndTrackTab(api, freshState, activeTab, finishNowMs, {
          countVisitIfNew: options.countVisitIfNew,
        });
      }
      await refreshSave(api, freshState, finishNowMs);
      return { state: freshState, nowMs: finishNowMs };
    });
  });
}

async function resolveTabForState(
  api: ExtensionApi,
  tabId?: number
): Promise<ExtensionTab | null> {
  if (typeof tabId === "number" && api.tabs.get) {
    try {
      return await api.tabs.get(tabId);
    } catch {
      // Fall back to active tab lookup if tabId no longer exists.
    }
  }
  return await getActiveFocusedTab(api, { requireFocused: false });
}

async function buildPopupState(
  api: ExtensionApi,
  state: StoredRuntimeState,
  nowMs: number,
  tabId?: number,
  fromIncognito = false,
  includeToken = false
): Promise<PopupStateResponse> {
  const tab = fromIncognito ? null : await resolveTabForState(api, tabId);
  const activeTabDomain = tab && !tab.incognito ? extractDomain(tab.url) : null;
  const activeTabCategory = activeTabDomain
    ? classifyDomain(activeTabDomain, state.settings)
    : null;
  const focusActiveNow = isFocusActiveNow(state.settings, state.relayStatus, nowMs);
  // Token is only ever exposed to a verified own-extension page (callers pass
  // includeToken only after that check) and never to incognito senders.
  const safeSettings: ExtensionSettings =
    includeToken && !fromIncognito
      ? state.settings
      : { ...state.settings, relayToken: "" };

  if (fromIncognito) {
    // Private-window privacy: never leak persisted browsing history, live
    // bypasses, or relay/task snapshots to an incognito-context caller.
    const emptyInsights: BrowserInsights = computeInsights({}, nowMs);
    return {
      ok: true,
      browser: detectBrowser(api),
      settings: safeSettings,
      relay: null,
      focusActiveNow,
      activeTabDomain: null,
      activeTabCategory: null,
      todayInsights: emptyInsights,
      activeBypasses: [],
      lastBlockedDomain: null,
      lastSyncAtMs: state.lastSyncAtMs,
      lastSyncError: state.lastSyncError,
      incognitoTab: true,
    };
  }

  return {
    ok: true,
    browser: detectBrowser(api),
    settings: safeSettings,
    relay: state.relayStatus,
    focusActiveNow,
    activeTabDomain,
    activeTabCategory,
    todayInsights: computeInsights(state.localDays, nowMs),
    activeBypasses: state.activeBypasses,
    lastBlockedDomain: fromIncognito ? null : state.lastBlockedDomain,
    lastSyncAtMs: state.lastSyncAtMs,
    lastSyncError: state.lastSyncError,
    incognitoTab: fromIncognito,
  };
}

function markConfigDirty(state: StoredRuntimeState, nowMs: number): void {
  state.configDirty = true;
  state.configUpdatedAt = new Date(nowMs).toISOString();
}

function fireBackgroundSync(api: ExtensionApi): void {
  void syncWithRelay(api, false, { inspectActiveTab: false });
}


const MUTATING_MESSAGE_TYPES = new Set<ExtMessage["type"]>([
  "ADD_TASK",
  "CONTROL_TIMER",
  "GRANT_BYPASS",
  "SET_MODE",
  "UPDATE_SETTINGS",
  "PAUSE_GUARD",
  "QUICK_DOMAIN_ACTION",
  "SYNC_NOW",
  "CLEAR_LOCAL_DATA",
]);

/**
 * This extension's own ID. `runtime.id` is not in the typed API surface, so
 * fall back to the host of `runtime.getURL("")` (e.g. `chrome-extension://<id>/`).
 *
 * Firefox caveat: `runtime.id`/`sender.id` is the manifest
 * `browser_specific_settings.gecko.id` (e.g. `study-flow-focus@studyflow.local`),
 * while `runtime.getURL("")` / `sender.url` use a per-install UUID host
 * (`moz-extension://<uuid>/`). The two are NOT interchangeable: `sender.id`
 * must be compared against `runtime.id`, and `sender.url` host against the
 * `getURL("")` host. See `ownExtensionBase` below.
 */
function ownExtensionId(api: ExtensionApi): string | null {
  const runtimeId = (api.runtime as { id?: unknown }).id;
  if (typeof runtimeId === "string" && runtimeId.length > 0) return runtimeId;
  try {
    const base = api.runtime.getURL("");
    const match = /^[a-z][a-z0-9+.-]*:\/\/([^/]+)\/?/i.exec(base);
    return match?.[1] ?? null;
  } catch {
    return null;
  }
}

const EXTENSION_URL_SCHEMES = new Set([
  "chrome-extension:",
  "moz-extension:",
  "safari-web-extension:",
  "safari-extension:",
]);

/**
 * Scheme + host of this extension's own pages, resolved from
 * `runtime.getURL("")` — e.g. `moz-extension://<uuid>/` in Firefox or
 * `chrome-extension://<id>/` in Chrome. This is the ONLY value a
 * `sender.url` host may be compared against; never compare it to
 * `sender.id`/`runtime.id` (they differ in Firefox, see `ownExtensionId`).
 * Returns null when `getURL("")` is unavailable/unparseable (fail closed).
 */
function ownExtensionBase(api: ExtensionApi): { protocol: string; host: string } | null {
  try {
    const base = api.runtime.getURL("");
    if (!base) return null;
    const parsed = new URL(base);
    if (!parsed.host || !EXTENSION_URL_SCHEMES.has(parsed.protocol)) return null;
    return { protocol: parsed.protocol, host: parsed.host };
  } catch {
    return null;
  }
}

/** True when `url` is one of this extension's own pages (popup/options/blocked). */
export function isOwnExtensionUrl(api: ExtensionApi, url: string | undefined): boolean {
  if (!url) return false;
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  if (!EXTENSION_URL_SCHEMES.has(parsed.protocol)) return false;
  const ownBase = ownExtensionBase(api);
  // Fail closed: if our own base URL cannot be resolved, accept no sender.
  // Compare against the getURL("") host (Firefox per-install UUID), NOT
  // runtime.id (Firefox gecko id) — and require the same scheme as getURL("").
  return !!ownBase && parsed.protocol === ownBase.protocol && parsed.host === ownBase.host;
}

/**
 * True only for a verified own-extension page sender: `sender.url` starts
 * with `runtime.getURL("")` (this extension's base URL). Content-script
 * senders (sender.tab present, url = the web page) fail this check, as do
 * senders with no url at all.
 */
export function isOwnExtensionPage(
  api: ExtensionApi,
  sender: ExtensionMessageSender | undefined
): boolean {
  const url = sender?.url;
  if (!url) return false;
  let base: string;
  try {
    base = api.runtime.getURL("");
  } catch {
    return false;
  }
  if (base && url.startsWith(base)) return true;
  // Fallback for runtimes whose getURL("") lacks a trailing slash etc.:
  // scheme + host must still be exactly this extension.
  return isOwnExtensionUrl(api, url);
}

/**
 * Incognito detection for a message sender. Content-script/blocked-page
 * senders carry `sender.tab`; extension-page senders (popup/options) do not,
 * so for those fall back to the active focused tab/window via
 * `getActiveFocusedTab`. Unknown (no focused tab found) counts as incognito
 * so mutating popup operations deny by default.
 */
async function senderIsIncognito(
  api: ExtensionApi,
  sender: ExtensionMessageSender | undefined,
  tabId?: number
): Promise<boolean> {
  if (sender?.tab?.incognito) return true;
  if (!sender?.tab && isOwnExtensionUrl(api, sender?.url)) {
    if (typeof tabId === "number" && api.tabs.get) {
      try {
        const targetTab = await api.tabs.get(tabId);
        if (targetTab) return Boolean(targetTab.incognito);
      } catch {
        // Fall through to active focused tab lookup.
      }
    }
    try {
      const tab = await getActiveFocusedTab(api, { requireFocused: true });
      if (tab) return Boolean(tab.incognito);
      // On Safari, opening the toolbar popover can cause windows.getLastFocused()
      // to report focused=false (or omit focused), making requireFocused return null.
      // Fall back to requireFocused=false so normal Safari windows are not
      // misclassified as private windows; real private windows/tabs still report
      // incognito=true.
      if (detectBrowser(api) === "safari") {
        const fallbackTab = await getActiveFocusedTab(api, { requireFocused: false });
        if (fallbackTab) return Boolean(fallbackTab.incognito);
      }
      return true;
    } catch {
      return true;
    }
  }
  return false;
}

export type MutatingSenderVerdict =
  | { ok: true; fromIncognito: boolean }
  | { ok: false; error: string };

/**
 * Validate the sender of a mutating message. Requires a verified
 * own-extension page sender (`sender.url` under `runtime.getURL("")`):
 * content-script senders (sender.tab but a non-extension url) FAIL, as do
 * senders from any other extension. In production a sender with no `id` is
 * denied outright — real browser senders always carry one. (Unit harnesses
 * dispatching with mock senders are expected to supply an own-extension
 * url/id; see report to lead if tests need updating.)
 * Incognito senders are denied for every mutating type except GRANT_BYPASS,
 * whose existing branch handles ephemeral (non-persisted) incognito passes.
 */
export async function validateMutatingSender(
  api: ExtensionApi,
  msgType: ExtMessage["type"],
  sender: ExtensionMessageSender | undefined
): Promise<MutatingSenderVerdict> {
  const ownId = ownExtensionId(api);
  const senderId =
    typeof sender?.id === "string" && sender.id.length > 0 ? sender.id : null;

  // Production guard: no sender identity at all -> deny.
  if (!senderId) {
    return { ok: false, error: "Rejected message from unknown sender" };
  }
  // On Safari Web Extensions, sender.id and runtime.id can differ in format
  // (e.g. bundle identifier vs UUID). On Firefox/Chrome, always require an
  // exact sender.id match. On Safari, still require the sender URL to be
  // strictly under this extension's own safari-web-extension:// origin.
  const ownPage = isOwnExtensionPage(api, sender);
  const isSafariOwnPage =
    ownPage && typeof sender?.url === "string" && sender.url.startsWith("safari-web-extension:");
  if (senderId && ownId && senderId !== ownId && !isSafariOwnPage) {
    return { ok: false, error: "Rejected message from unknown extension" };
  }
  // sender.id present but url not an own-extension page -> deny. This also
  // rejects content-script senders (tab present, web-page url). This single
  // check covers the host comparison too: it compares sender.url's host
  // against getURL("")'s host, NOT sender.id — in Firefox sender.id is the
  // gecko id while sender.url's host is the per-install UUID. Fail closed.
  if (!ownPage) {
    return { ok: false, error: "Rejected message from unknown sender" };
  }

  const fromIncognito = await senderIsIncognito(api, sender);
  if (fromIncognito && msgType !== "GRANT_BYPASS") {
    return {
      ok: false,
      error:
        msgType === "ADD_TASK" || msgType === "CONTROL_TIMER"
          ? "Task capture and timer controls are disabled in private windows"
          : "This action is disabled in private windows",
    };
  }
  return { ok: true, fromIncognito };
}

async function handleMessage(
  api: ExtensionApi,
  msg: ExtMessage,
  sender?: ExtensionMessageSender
): Promise<
  | PopupStateResponse
  | TestConnectionResponse
  | ActiveTabInfoResponse
  | ErrorResponse
> {
  if (!msg || typeof msg !== "object" || !("type" in msg)) {
    return { ok: false, error: "Invalid message" };
  }

  if (msg.type === "TEST_CONNECTION") {
    if (!isOwnExtensionPage(api, sender)) {
      return { ok: false, error: "Rejected message from unknown sender" };
    }
    const start = Date.now();
    const res = await fetchRelayStatus(msg.relayUrl, msg.relayToken);
    if (!res.ok) {
      return { ok: false, error: res.error };
    }
    return {
      ok: true,
      relay: res.data,
      latencyMs: Math.max(0, Date.now() - start),
    };
  }

  let fromIncognito = Boolean(sender?.tab?.incognito);

  if (MUTATING_MESSAGE_TYPES.has(msg.type)) {
    const verdict = await validateMutatingSender(api, msg.type, sender);
    if (!verdict.ok) {
      return { ok: false, error: verdict.error };
    }
    fromIncognito = verdict.fromIncognito;
  } else if (msg.type === "GET_STATE" || msg.type === "GET_ACTIVE_TAB") {
    // Non-mutating but sensitive: GET_STATE can carry the relay token and
    // GET_ACTIVE_TAB leaks the active tab title/url. Require a verified
    // own-extension page sender, then apply incognito privacy blanking.
    if (!isOwnExtensionPage(api, sender)) {
      return { ok: false, error: "Rejected message from unknown sender" };
    }
    const tabId = msg.type === "GET_STATE" ? msg.tabId : undefined;
    fromIncognito = await senderIsIncognito(api, sender, tabId);
  }

  if (msg.type === "GET_ACTIVE_TAB") {
    if (fromIncognito) {
      return { ok: true, title: "", url: "" };
    }
    const tab = await getActiveFocusedTab(api, { requireFocused: false });
    if (!tab || tab.incognito) {
      return { ok: true, title: "", url: "" };
    }
    const url = sanitizeSourceUrl(tab.url);
    const title =
      typeof (tab as { title?: unknown }).title === "string"
        ? ((tab as { title: string }).title.replace(/\s+/g, " ").trim().slice(0, 200))
        : "";
    return { ok: true, title, url };
  }

  if (msg.type === "ADD_TASK" || msg.type === "CONTROL_TIMER") {
    if (fromIncognito) {
      return {
        ok: false,
        error: "Task capture and timer controls are disabled in private windows",
      };
    }
    // Snapshot relay credentials under lock, then do network I/O unlocked so a
    // slow relay never stalls tab tracking (same pattern as syncWithRelay).
    const creds = await withLock(async () => {
      const nowMs = Date.now();
      const state = await loadRuntimeState(api, nowMs);
      return { relayUrl: state.settings.relayUrl, relayToken: state.settings.relayToken };
    });
    const res =
      msg.type === "ADD_TASK"
        ? await createExtensionTask(creds.relayUrl, creds.relayToken, msg.payload)
        : await controlExtensionTimer(creds.relayUrl, creds.relayToken, msg.payload);
    if (!res.ok) {
      return { ok: false, error: res.error };
    }
    // Refresh cached relay status (timer/top_tasks) best-effort, then rebuild state.
    const { state, nowMs } = await syncWithRelay(api, false, { inspectActiveTab: false });
    return await buildPopupState(api, state, nowMs, undefined, fromIncognito);
  }

  if (msg.type === "SYNC_NOW") {
    const { state, nowMs } = await syncWithRelay(api, true, { inspectActiveTab: true });
    const popupState = await buildPopupState(api, state, nowMs, undefined, fromIncognito);
    return state.lastSyncError
      ? { ...popupState, error: state.lastSyncError }
      : popupState;
  }

  if (msg.type === "UPDATE_SETTINGS") {
    const pre = await withLock(async () => {
      const nowMs = Date.now();
      const state = await loadRuntimeState(api, nowMs);
      const nextSettings = normalizeSettings({
        ...state.settings,
        ...msg.patch,
      });
      const rulesChanged =
        nextSettings.mode !== state.settings.mode ||
        nextSettings.blockYTShorts !== state.settings.blockYTShorts ||
        nextSettings.blockYouTubeAll !== state.settings.blockYouTubeAll ||
        JSON.stringify(nextSettings.customBlocklist) !==
          JSON.stringify(state.settings.customBlocklist) ||
        JSON.stringify(nextSettings.customAllowlist) !==
          JSON.stringify(state.settings.customAllowlist);

      state.settings = nextSettings;
      if (rulesChanged) {
        markConfigDirty(state, nowMs);
      }
      await inspectRefreshSave(api, state, nowMs);
      return {
        shouldSync: state.settings.syncEnabled,
        popupState: state.settings.syncEnabled
          ? null
          : await buildPopupState(api, state, nowMs, undefined, fromIncognito),
      };
    });

    if (!pre.shouldSync && pre.popupState) {
      return pre.popupState;
    }
    const { state, nowMs } = await syncWithRelay(api, false, { inspectActiveTab: true });
    return await buildPopupState(api, state, nowMs, undefined, fromIncognito);
  }

  return await withLock(async () => {
    const nowMs = Date.now();
    const state = await loadRuntimeState(api, nowMs);

    switch (msg.type) {
      case "GET_STATE": {
        flushActiveSessionInState(state, nowMs);
        await saveRuntimeState(api, state);
        // Only a verified own-extension page may ever receive the real relay
        // token — never the caller's includeToken flag alone, and never in
        // an incognito context. (Non-own senders were already rejected
        // above; this is defense in depth at the token boundary.)
        const verifiedOwnPage = !fromIncognito && isOwnExtensionPage(api, sender);
        return await buildPopupState(
          api,
          state,
          nowMs,
          msg.tabId,
          fromIncognito,
          Boolean(msg.includeToken) && verifiedOwnPage
        );
      }

      case "SET_MODE": {
        if (!VALID_MODES.has(msg.mode)) {
          return { ok: false, error: "Invalid focus mode" };
        }
        state.settings.mode = msg.mode;
        state.settings.pauseUntilMs = 0;
        if (api.alarms?.clear) {
          await api.alarms.clear(ALARM_PAUSE);
        }
        markConfigDirty(state, nowMs);
        await inspectRefreshSave(api, state, nowMs);
        if (state.settings.syncEnabled) fireBackgroundSync(api);
        return await buildPopupState(api, state, nowMs);
      }

      case "PAUSE_GUARD": {
        const mins = Number(msg.minutes);
        if (Number.isFinite(mins) && mins > 0) {
          const clamped = Math.min(240, Math.max(1, Math.round(mins)));
          const untilMs = nowMs + clamped * 60_000;
          state.settings.pauseUntilMs = untilMs;
          if (api.alarms?.create) {
            await api.alarms.create(ALARM_PAUSE, { when: untilMs });
          }
        } else {
          state.settings.pauseUntilMs = 0;
          if (api.alarms?.clear) {
            await api.alarms.clear(ALARM_PAUSE);
          }
          const activeTab = await getActiveFocusedTab(api, { requireFocused: true });
          await inspectAndTrackTab(api, state, activeTab, nowMs);
        }
        await refreshSave(api, state, nowMs);
        return await buildPopupState(api, state, nowMs);
      }

      case "QUICK_DOMAIN_ACTION": {
        const domain = normalizeDomainPattern(msg.domain);
        if (!domain) {
          return { ok: false, error: "Invalid domain" };
        }
        if (msg.action === "block") {
          state.settings.customAllowlist = state.settings.customAllowlist.filter(
            (d) => d !== domain
          );
          if (!state.settings.customBlocklist.includes(domain)) {
            state.settings.customBlocklist = [...state.settings.customBlocklist, domain];
          }
        } else if (msg.action === "allow") {
          state.settings.customBlocklist = state.settings.customBlocklist.filter(
            (d) => d !== domain
          );
          if (!state.settings.customAllowlist.includes(domain)) {
            state.settings.customAllowlist = [...state.settings.customAllowlist, domain];
          }
        } else if (msg.action === "reset") {
          state.settings.customBlocklist = state.settings.customBlocklist.filter(
            (d) => d !== domain
          );
          state.settings.customAllowlist = state.settings.customAllowlist.filter(
            (d) => d !== domain
          );
        }
        markConfigDirty(state, nowMs);
        await inspectRefreshSave(api, state, nowMs);
        if (state.settings.syncEnabled) fireBackgroundSync(api);
        return await buildPopupState(api, state, nowMs);
      }

      case "GRANT_BYPASS": {
        const domain = normalizeDomainPattern(msg.domain);
        if (!domain) {
          return { ok: false, error: "Invalid domain for bypass" };
        }
        const reason = typeof msg.reason === "string" ? msg.reason.trim() : "";
        if (reason.length < 3) {
          return {
            ok: false,
            error: "Please enter a brief study reason (at least 3 characters)",
          };
        }
        const minutes = Math.min(60, Math.max(1, Math.round(Number(msg.minutes) || 5)));
        const expiresAtMs = nowMs + minutes * 60_000;

        // A bypass only makes sense while focus guard is actually blocking
        // something. Minting one while inactive would silently pre-authorize
        // access the next time guard turns on, so require live enforcement.
        if (!isFocusActiveNow(state.settings, state.relayStatus, nowMs)) {
          return {
            ok: false,
            error: "Focus Guard is not active right now, so no temporary pass is needed",
          };
        }

        if (fromIncognito) {
          // Popup/options senders carry no tab to key an ephemeral pass to:
          // deny by default rather than granting a pass that cannot be scoped.
          if (!sender?.tab) {
            return {
              ok: false,
              error: "Temporary passes are disabled in private windows to keep browsing private",
            };
          }
          const hasDnr = Boolean(
            api.declarativeNetRequest?.getDynamicRules &&
              api.declarativeNetRequest?.updateDynamicRules
          );
          if (
            hasDnr &&
            isDomainCoveredByDnr(
              domain,
              state.settings,
              state.relayStatus,
              state.activeBypasses,
              nowMs
            )
          ) {
            return {
              ok: false,
              error: "Temporary passes are disabled in private windows to keep browsing private",
            };
          }
          grantEphemeralIncognitoBypass(sender?.tab?.id, domain, expiresAtMs);
          await persistIncognitoBypasses(api, nowMs);
          return await buildPopupState(api, state, nowMs, undefined, true);
        }

        state.activeBypasses = [
          ...state.activeBypasses.filter((b) => b.domain !== domain),
          { domain, expiresAtMs, reason: reason.slice(0, 120) },
        ];
        if (api.alarms?.create) {
          await api.alarms.create(`${ALARM_BYPASS_PREFIX}${domain}`, { when: expiresAtMs });
        }
        const bypassLogRes = recordDomainBypass(
          state.localDays,
          state.pendingDeltas,
          domain,
          reason,
          minutes,
          detectBrowser(api),
          nowMs,
          state.settings
        );
        state.localDays = bypassLogRes.localDays;
        state.pendingDeltas = bypassLogRes.pendingDeltas;
        await refreshSave(api, state, nowMs);
        if (state.settings.syncEnabled) fireBackgroundSync(api);
        return await buildPopupState(api, state, nowMs);
      }

      case "CLEAR_LOCAL_DATA": {
        state.localDays = {};
        state.pendingDeltas = {};
        state.activeBypasses = [];
        state.lastBlockedDomain = null;
        state.activeSession = null;
        state.pendingSyncIdempotencyKey = "";
        // Ephemeral incognito passes must not survive a local-data wipe:
        // clear the in-memory map, its session-storage mirror, and any
        // per-domain bypass alarms.
        incognitoBypasses.clear();
        const sessionArea = getSessionStorage(api);
        if (sessionArea?.remove) {
          try {
            await sessionArea.remove(INCOGNITO_BYPASS_SESSION_KEY);
          } catch {
            // Session storage is best-effort; in-memory map already cleared.
          }
        } else if (sessionArea) {
          try {
            await sessionStorageSet({ [INCOGNITO_BYPASS_SESSION_KEY]: {} }, api);
          } catch {
            // Ignore session-storage failures on clear.
          }
        }
        if (api.alarms?.clear) {
          try {
            const allAlarms = await api.alarms.getAll?.();
            const names = Array.isArray(allAlarms)
              ? allAlarms
                  .map((a) => a?.name)
                  .filter((n): n is string => typeof n === "string" && n.startsWith(ALARM_BYPASS_PREFIX))
              : [];
            for (const name of names) {
              await api.alarms.clear(name);
            }
          } catch {
            // Fall back to clearing the well-known tick/pause alarms below.
          }
          await api.alarms.clear(ALARM_PAUSE);
        }
        await refreshSave(api, state, nowMs);
        return await buildPopupState(api, state, nowMs);
      }

      default:
        return { ok: false, error: "Unknown message type" };
    }
  });
}

async function handleNavigationUrl(
  api: ExtensionApi,
  tabId: number,
  url: string | undefined,
  tab: ExtensionTab,
  isUrlChange: boolean
): Promise<void> {
  if (!url) return;
  const blockedBase = api.runtime.getURL(BLOCKED_PATH);
  await withLock(async () => {
    const nowMs = Date.now();
    const state = await loadRuntimeState(api, nowMs);

    if (url.startsWith(blockedBase)) {
      if (isUrlChange && !tab.incognito) {
        try {
          const parsed = new URL(url);
          if (parsed.searchParams.get("src") !== "bg") {
            const domain = normalizeDomainPattern(parsed.searchParams.get("domain"));
            if (domain && !isDomainIgnored(domain, state.settings)) {
              state.lastBlockedDomain = domain;
              const blockedRes = recordDomainBlocked(
                state.localDays,
                state.pendingDeltas,
                domain,
                state.settings,
                nowMs
              );
              state.localDays = blockedRes.localDays;
              state.pendingDeltas = blockedRes.pendingDeltas;
            }
          }
        } catch {
          // Ignore malformed blocked URL params.
        }
      }
      clearActiveSessionIfTab(state, tabId, nowMs);
      await saveAndBadge(api, state, nowMs);
      return;
    }

    const navDomain = extractDomain(url);
    if (navDomain && isDomainIgnored(navDomain, state.settings)) {
      clearActiveSessionIfTab(state, tabId, nowMs);
      await saveAndBadge(api, state, nowMs);
      return;
    }

    if (tab.active && !tab.incognito) {
      await inspectAndTrackTab(api, state, { ...tab, id: tabId, url }, nowMs, {
        countVisitIfNew: true,
      });
    } else {
      // Incognito navigation: ONLY the ephemeral per-tab pass may exempt a
      // tab. Persisted state.activeBypasses (granted from a normal window)
      // must never leak into private browsing — evaluate with no bypasses.
      const hasIncognitoBypass =
        tab.incognito && hasEphemeralIncognitoBypass(tabId, navDomain, nowMs);
      if (!hasIncognitoBypass) {
        const decision = evaluateBlock(
          url,
          state.settings,
          state.relayStatus,
          tab.incognito ? [] : state.activeBypasses,
          nowMs
        );
        if (decision.blocked && decision.domain) {
          await redirectTabToBlocked(
            api,
            state,
            { ...tab, id: tabId, url },
            decision.domain,
            decision.reason,
            nowMs
          );
        }
      }
    }

    await saveAndBadge(api, state, nowMs);
  });
}

export function registerBackgroundListeners(api: ExtensionApi): void {
  api.runtime.onInstalled?.addListener(() => {
    void (async () => {
      await withLock(async () => {
        await ensureAlarms(api);
      });
      await syncWithRelay(api, false, { inspectActiveTab: true, countVisitIfNew: true });
    })();
  });

  api.runtime.onStartup?.addListener(() => {
    void (async () => {
      await withLock(async () => {
        const nowMs = Date.now();
        const state = await loadRuntimeState(api, nowMs);
        // Flush (not discard) the pre-restart session seconds into
        // localDays/pendingDeltas before nulling the session, so browsing
        // time accrued before shutdown is not lost.
        flushActiveSessionInState(state, nowMs);
        state.activeSession = null;
        await ensureAlarms(api);
        await saveRuntimeState(api, state);
      });
      await syncWithRelay(api, false, { inspectActiveTab: true, countVisitIfNew: true });
    })();
  });

  api.alarms?.onAlarm?.addListener((alarm) => {
    if (alarm.name === ALARM_SYNC) {
      void (async () => {
        await withLock(async () => {
          await ensureAlarms(api);
        });
        await syncWithRelay(api, false, { inspectActiveTab: true });
      })();
      return;
    }

    void withLock(async () => {
      const nowMs = Date.now();
      const state = await loadRuntimeState(api, nowMs);
      await ensureAlarms(api);

      if (alarm.name === ALARM_TICK) {
        if (api.idle?.queryState) {
          try {
            state.idleState = await api.idle.queryState(60);
          } catch {
            // Keep existing idleState on failure.
          }
        }
        await inspectRefreshSave(api, state, nowMs);
        return;
      }
      if (alarm.name === ALARM_PAUSE || alarm.name.startsWith(ALARM_BYPASS_PREFIX)) {
        await inspectRefreshSave(api, state, nowMs);
        return;
      }

      await saveRuntimeState(api, state);
    });
  });

  api.tabs.onActivated?.addListener((activeInfo) => {
    void withLock(async () => {
      const nowMs = Date.now();
      const state = await loadRuntimeState(api, nowMs);
      let tab: ExtensionTab | null = null;
      if (api.tabs.get) {
        try {
          tab = await api.tabs.get(activeInfo.tabId);
        } catch {
          tab = null;
        }
      }
      if (!tab) {
        tab = await getActiveFocusedTab(api, { requireFocused: false });
      }
      await inspectAndTrackTab(api, state, tab, nowMs, { countVisitIfNew: true });
      await saveRuntimeState(api, state);
      await updateBadge(api, state, nowMs);
    });
  });

  api.tabs.onUpdated?.addListener((tabId, changeInfo, tab) => {
    const isUrlChange = Boolean(changeInfo.url);
    const targetUrl = changeInfo.url ?? (changeInfo.status === "complete" ? tab.url : undefined);
    if (!targetUrl) return;
    void handleNavigationUrl(api, tabId, targetUrl, tab, isUrlChange);
  });

  api.windows?.onFocusChanged?.addListener((windowId) => {
    void withLock(async () => {
      const nowMs = Date.now();
      const state = await loadRuntimeState(api, nowMs);
      const noneId = api.windows?.WINDOW_ID_NONE ?? -1;
      if (windowId === noneId) {
        flushActiveSessionInState(state, nowMs);
        state.activeSession = null;
      } else {
        const activeTab = await getActiveFocusedTab(api, { requireFocused: true });
        await inspectAndTrackTab(api, state, activeTab, nowMs, { countVisitIfNew: true });
      }
      await saveRuntimeState(api, state);
    });
  });

  if (api.idle?.onStateChanged) {
    // Guarded: Safari builds without the "idle" permission simply skip
    // idle detection (queryState/onStateChanged may also be absent).
    api.idle.setDetectionInterval?.(60);
    api.idle.onStateChanged.addListener((newState) => {
      void withLock(async () => {
        const nowMs = Date.now();
        const state = await loadRuntimeState(api, nowMs);
        state.idleState = newState;
        if (newState === "idle" || newState === "locked") {
          flushActiveSessionInState(state, nowMs);
          state.activeSession = null;
        } else {
          const activeTab = await getActiveFocusedTab(api, { requireFocused: true });
          await inspectAndTrackTab(api, state, activeTab, nowMs);
        }
        await saveRuntimeState(api, state);
      });
    });
  }

  api.runtime.onMessage?.addListener((rawMsg, sender, sendResponse) => {
    void (async () => {
      try {
        const response = await handleMessage(api, rawMsg as ExtMessage, sender);
        sendResponse(response);
      } catch (err) {
        sendResponse({
          ok: false,
          error: errorMessage(err, "Background handler failed"),
        });
      }
    })();
    return true;
  });
}

const extensionApi = getExtensionApi();
if (extensionApi) {
  registerBackgroundListeners(extensionApi);
}
