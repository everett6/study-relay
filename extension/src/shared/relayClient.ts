import type {
  BrowserBypassLog,
  BrowserFocusConfig,
  BrowserInsights,
  BrowserName,
  CreateExtensionTaskPayload,
  CreateExtensionTaskResponse,
  DomainUsageStat,
  ExtensionSettings,
  ExtensionTimerAction,
  ExtensionTimerControlPayload,
  ExtensionTimerControlResponse,
  RelayStatusSnapshot,
} from "./types";

export interface PushBrowserUsagePayload {
  browser?: BrowserName;
  date?: string;
  deltas?: Record<string, DomainUsageStat>;
  hourly_study_sec?: Record<string, number>;
  hourly_dist_sec?: Record<string, number>;
  blocked_attempts?: number;
  bypasses?: number;
  bypass_logs?: BrowserBypassLog[];
  config?: BrowserFocusConfig;
  /** Per-batch idempotency key (also sent as X-Idempotency-Key header). */
  idempotency_key?: string;
  /** Alias accepted on input; normalized to `idempotency_key` on the wire. */
  idempotencyKey?: string;
}

export interface PushBrowserUsageResponse {
  ok: true;
  insights?: BrowserInsights;
  config?: BrowserFocusConfig;
}

export type RelayResult<T> =
  | { ok: true; data: T; status: number }
  | { ok: false; error: string; status?: number };

export type FetchLike = typeof fetch;

function isPrivateOrTailscaleHttpHost(hostname: string): boolean {
  const host = hostname.toLowerCase();
  if (
    host === "localhost" ||
    host === "127.0.0.1" ||
    host === "::1" ||
    host === "[::1]" ||
    host.endsWith(".local") ||
    host.endsWith(".ts.net") ||
    !host.includes(".")
  ) {
    return true;
  }
  const parts = host.split(".");
  if (parts.length === 4 && parts.every((p) => /^\d+$/.test(p))) {
    const a = Number(parts[0]);
    const b = Number(parts[1]);
    if (a === 10 || a === 127) return true;
    if (a === 192 && b === 168) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
  }
  return false;
}

/**
 * Validate and normalize the Study Flow Relay URL.
 * Allows `https://` everywhere and `http://` for localhost, LAN, and Tailscale hosts.
 */
export function sanitizeRelayUrl(rawUrl: string | null | undefined): string | null {
  if (!rawUrl || typeof rawUrl !== "string") return null;
  const trimmed = rawUrl.trim();
  if (!trimmed) return null;

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }

  if (parsed.username || parsed.password || !parsed.hostname) {
    return null;
  }

  if (parsed.protocol === "https:") {
    // Allowed unconditionally.
  } else if (parsed.protocol === "http:") {
    if (!isPrivateOrTailscaleHttpHost(parsed.hostname)) {
      return null;
    }
  } else {
    return null;
  }

  const cleanPath = parsed.pathname.replace(/\/+$/, "");
  return `${parsed.origin}${cleanPath}`;
}

function buildHeaders(
  token: string,
  hasJsonBody: boolean,
  idempotencyKey?: string
): Record<string, string> {
  const headers: Record<string, string> = {
    Accept: "application/json",
  };
  if (hasJsonBody) {
    headers["Content-Type"] = "application/json";
  }
  const cleanToken = token.trim();
  if (cleanToken) {
    headers["X-Relay-Token"] = cleanToken;
    headers["Authorization"] = `Bearer ${cleanToken}`;
  }
  const cleanKey = idempotencyKey?.trim();
  if (cleanKey) {
    headers["X-Idempotency-Key"] = cleanKey.slice(0, 128);
  }
  return headers;
}

/** Max relay response body accepted for JSON parsing (~2MB). */
export const MAX_RELAY_RESPONSE_BYTES = 2 * 1024 * 1024;

/**
 * Read a response body with a hard size cap before JSON.parse. Prefers a
 * streaming reader (LimitReader equivalent) so an oversized/never-ending
 * body is aborted early; falls back to text()+length check when the
 * response has no readable body stream (e.g. test doubles).
 */
export async function readBoundedResponseText(res: Response): Promise<string> {
  const body = (res as { body?: unknown }).body as
    | { getReader?: () => { read(): Promise<{ done: boolean; value?: Uint8Array }>; cancel?: () => Promise<void> } }
    | null
    | undefined;
  if (body && typeof body.getReader === "function") {
    const reader = body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value && value.length > 0) {
        total += value.length;
        if (total > MAX_RELAY_RESPONSE_BYTES) {
          try {
            await reader.cancel?.();
          } catch {
            // Ignore cancel failures; the size error below is authoritative.
          }
          throw new Error("Relay response too large");
        }
        chunks.push(value);
      }
    }
    const merged = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      merged.set(chunk, offset);
      offset += chunk.length;
    }
    return new TextDecoder().decode(merged);
  }
  const text = await res.text();
  if (text.length > MAX_RELAY_RESPONSE_BYTES) {
    throw new Error("Relay response too large");
  }
  return text;
}

async function readBoundedJson<T>(res: Response): Promise<T> {
  const text = await readBoundedResponseText(res);
  return JSON.parse(text) as T;
}

export function timeoutSignal(ms: number): AbortSignal | undefined {
  if (typeof AbortSignal !== "undefined" && typeof AbortSignal.timeout === "function") {
    return AbortSignal.timeout(ms);
  }
  if (typeof AbortController === "undefined") return undefined;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), ms);
  // Don't let a pending fallback timer keep a Node process alive.
  (timer as unknown as { unref?: () => void }).unref?.();
  return controller.signal;
}

async function parseErrorMessage(res: Response): Promise<string> {
  try {
    const body = (await readBoundedJson<{ error?: string; message?: string }>(res));
    if (body?.error) return body.error;
    if (body?.message) return body.message;
  } catch {
    // Ignore non-JSON / oversized error responses.
  }
  return `HTTP ${res.status}`;
}

/**
 * Fetch current Study Flow focus status, active/next block, timer, and synced config.
 */
export async function fetchRelayStatus(
  relayUrl: string,
  relayToken: string,
  fetchImpl: FetchLike = globalThis.fetch
): Promise<RelayResult<RelayStatusSnapshot>> {
  const baseUrl = sanitizeRelayUrl(relayUrl);
  if (!baseUrl) {
    return { ok: false, error: "Invalid Relay URL (use https:// or local/Tailscale http://)" };
  }
  if (typeof fetchImpl !== "function") {
    return { ok: false, error: "Fetch API unavailable" };
  }

  try {
    const res = await fetchImpl(`${baseUrl}/api/extension/status`, {
      method: "GET",
      headers: buildHeaders(relayToken, false),
      redirect: "error",
      signal: timeoutSignal(10_000),
    });
    if (!res.ok) {
      const msg = await parseErrorMessage(res);
      return { ok: false, error: msg, status: res.status };
    }
    const data = await readBoundedJson<RelayStatusSnapshot>(res);
    return { ok: true, data, status: res.status };
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : "Network error reaching Study Relay",
    };
  }
}

/**
 * Push domain-only browser usage deltas and/or focus rules to the Study Relay server.
 */
export async function pushBrowserUsage(
  relayUrl: string,
  relayToken: string,
  payload: PushBrowserUsagePayload,
  fetchImpl: FetchLike = globalThis.fetch,
  idempotencyKey?: string
): Promise<RelayResult<PushBrowserUsageResponse>> {
  const baseUrl = sanitizeRelayUrl(relayUrl);
  if (!baseUrl) {
    return { ok: false, error: "Invalid Relay URL (use https:// or local/Tailscale http://)" };
  }
  if (typeof fetchImpl !== "function") {
    return { ok: false, error: "Fetch API unavailable" };
  }
  // Explicit param wins; otherwise fall back to a payload-carried key. The
  // wire field is exactly `idempotency_key` (server dedupe, #541); the
  // X-Idempotency-Key header carries the same value.
  const cleanKey =
    (idempotencyKey ?? payload.idempotency_key ?? payload.idempotencyKey)?.trim().slice(0, 128) ||
    undefined;
  const { idempotencyKey: _alias, ...payloadNoAlias } = payload;
  const bodyPayload: PushBrowserUsagePayload = cleanKey
    ? { ...payloadNoAlias, idempotency_key: cleanKey }
    : payloadNoAlias;

  try {
    const res = await fetchImpl(`${baseUrl}/api/usage/browser`, {
      method: "POST",
      headers: buildHeaders(relayToken, true, cleanKey),
      body: JSON.stringify(bodyPayload),
      redirect: "error",
      signal: timeoutSignal(10_000),
    });
    if (!res.ok) {
      const msg = await parseErrorMessage(res);
      return { ok: false, error: msg, status: res.status };
    }
    const data = await readBoundedJson<PushBrowserUsageResponse>(res);
    return { ok: true, data, status: res.status };
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : "Network error syncing browser usage",
    };
  }
}

export function toBrowserFocusConfig(
  settings: ExtensionSettings,
  updatedAt?: string
): BrowserFocusConfig {
  return {
    mode: settings.mode,
    blocklist: [...settings.customBlocklist],
    allowlist: [...settings.customAllowlist],
    block_yt_shorts: settings.blockYTShorts,
    block_youtube_all: settings.blockYouTubeAll,
    ...(updatedAt ? { updated_at: updatedAt } : {}),
  };
}

/**
 * Sanitize a page URL captured for a quick task note. Only http(s) URLs are
 * kept, credentials and fragment are dropped, and query values that look
 * like secrets (token/key/secret/password/auth/code/session) are redacted so
 * a shared task never leaks signed-in URLs.
 */
export function sanitizeSourceUrl(rawUrl: string | null | undefined): string {
  if (!rawUrl || typeof rawUrl !== "string") return "";
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    return "";
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return "";
  if (!parsed.hostname || parsed.username || parsed.password) return "";
  parsed.hash = "";
  const secretKey = /(token|key|secret|password|passwd|auth|code|session|sig|signature)/i;
  for (const key of Array.from(parsed.searchParams.keys())) {
    if (secretKey.test(key)) parsed.searchParams.set(key, "redacted");
  }
  return parsed.toString();
}

function cleanTaskTitle(raw: unknown): string {
  if (typeof raw !== "string") return "";
  return raw.replace(/\s+/g, " ").trim().slice(0, 200);
}

function cleanTaskCourse(raw: unknown): string {
  if (typeof raw !== "string") return "";
  return raw.replace(/\s+/g, " ").trim().slice(0, 80);
}

function cleanTaskDescription(raw: unknown): string {
  if (typeof raw !== "string") return "";
  return raw.trim().slice(0, 1000);
}

/** Validate/normalize a quick-capture payload; returns null when unusable. */
export function normalizeExtensionTaskPayload(
  payload: CreateExtensionTaskPayload
): CreateExtensionTaskPayload | null {
  if (!payload || typeof payload !== "object") return null;
  const title = cleanTaskTitle(payload.title);
  if (!title) return null;
  const out: CreateExtensionTaskPayload = { title };
  const course = cleanTaskCourse(payload.course);
  if (course) out.course = course;
  const description = cleanTaskDescription(payload.description);
  if (description) out.description = description;
  if (payload.do_today === true) out.do_today = true;
  const mins = Number(payload.estimated_minutes);
  if (Number.isFinite(mins) && mins > 0) {
    out.estimated_minutes = Math.min(24 * 60, Math.max(1, Math.round(mins)));
  }
  return out;
}

const TIMER_ACTIONS = new Set<ExtensionTimerAction>(["start", "pause", "resume", "stop"]);

/** Validate/normalize a timer control payload; returns null when unusable. */
export function normalizeExtensionTimerPayload(
  payload: ExtensionTimerControlPayload
): ExtensionTimerControlPayload | null {
  if (!payload || typeof payload !== "object") return null;
  const action = payload.action;
  if (typeof action !== "string" || !TIMER_ACTIONS.has(action as ExtensionTimerAction)) {
    return null;
  }
  const out: ExtensionTimerControlPayload = { action: action as ExtensionTimerAction };
  const cleanId = (v: unknown): string =>
    typeof v === "string" ? v.trim().slice(0, 128) : "";
  const taskId = cleanId(payload.task_id);
  if (taskId) out.task_id = taskId;
  const bucket = cleanId(payload.bucket);
  if (bucket) out.bucket = bucket;
  const blockId = cleanId(payload.block_id);
  if (blockId) out.block_id = blockId;
  const mins = Number(payload.minutes);
  if (Number.isFinite(mins) && mins > 0) {
    out.minutes = Math.min(24 * 60, Math.max(1, Math.round(mins)));
  }
  if (out.action === "start" && !out.task_id && !out.bucket && !out.block_id) {
    return null;
  }
  return out;
}

async function postExtensionJson<T>(
  baseUrl: string,
  relayToken: string,
  path: string,
  payload: unknown,
  fetchImpl: FetchLike
): Promise<RelayResult<T>> {
  try {
    const res = await fetchImpl(`${baseUrl}${path}`, {
      method: "POST",
      headers: buildHeaders(relayToken, true),
      body: JSON.stringify(payload),
      redirect: "error",
      signal: timeoutSignal(10_000),
    });
    if (!res.ok) {
      const msg = await parseErrorMessage(res);
      return { ok: false, error: msg, status: res.status };
    }
    const data = await readBoundedJson<T>(res);
    return { ok: true, data, status: res.status };
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : "Network error reaching Study Relay",
    };
  }
}

/**
 * Create a task from the extension popup via POST /api/extension/task.
 * The payload is validated/normalized before anything is sent.
 */
export async function createExtensionTask(
  relayUrl: string,
  relayToken: string,
  payload: CreateExtensionTaskPayload,
  fetchImpl: FetchLike = globalThis.fetch
): Promise<RelayResult<CreateExtensionTaskResponse>> {
  const baseUrl = sanitizeRelayUrl(relayUrl);
  if (!baseUrl) {
    return { ok: false, error: "Invalid Relay URL (use https:// or local/Tailscale http://)" };
  }
  if (typeof fetchImpl !== "function") {
    return { ok: false, error: "Fetch API unavailable" };
  }
  const clean = normalizeExtensionTaskPayload(payload);
  if (!clean) {
    return { ok: false, error: "Please enter a task title" };
  }
  return postExtensionJson<CreateExtensionTaskResponse>(
    baseUrl,
    relayToken,
    "/api/extension/task",
    clean,
    fetchImpl
  );
}

/**
 * Start/pause/resume/stop the relay focus timer via POST /api/extension/timer.
 * "stop" is sent as action "stop"; servers that only know "complete" treat
 * unknown actions as an error surfaced to the popup, never silently ignored.
 */
export async function controlExtensionTimer(
  relayUrl: string,
  relayToken: string,
  payload: ExtensionTimerControlPayload,
  fetchImpl: FetchLike = globalThis.fetch
): Promise<RelayResult<ExtensionTimerControlResponse>> {
  const baseUrl = sanitizeRelayUrl(relayUrl);
  if (!baseUrl) {
    return { ok: false, error: "Invalid Relay URL (use https:// or local/Tailscale http://)" };
  }
  if (typeof fetchImpl !== "function") {
    return { ok: false, error: "Fetch API unavailable" };
  }
  const clean = normalizeExtensionTimerPayload(payload);
  if (!clean) {
    return { ok: false, error: "Invalid timer action" };
  }
  return postExtensionJson<ExtensionTimerControlResponse>(
    baseUrl,
    relayToken,
    "/api/extension/timer",
    clean,
    fetchImpl
  );
}
