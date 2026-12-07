import type {
  BrowserBypassLog,
  BrowserFocusConfig,
  BrowserInsights,
  BrowserName,
  DomainUsageStat,
  ExtensionSettings,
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

function buildHeaders(token: string, hasJsonBody: boolean): Record<string, string> {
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
  return headers;
}

function timeoutSignal(ms: number): AbortSignal | undefined {
  if (typeof AbortSignal !== "undefined" && typeof AbortSignal.timeout === "function") {
    return AbortSignal.timeout(ms);
  }
  return undefined;
}

async function parseErrorMessage(res: Response): Promise<string> {
  try {
    const body = (await res.json()) as { error?: string; message?: string };
    if (body?.error) return body.error;
    if (body?.message) return body.message;
  } catch {
    // Ignore non-JSON error responses.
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
      signal: timeoutSignal(10_000),
    });
    if (!res.ok) {
      const msg = await parseErrorMessage(res);
      return { ok: false, error: msg, status: res.status };
    }
    const data = (await res.json()) as RelayStatusSnapshot;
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
  fetchImpl: FetchLike = globalThis.fetch
): Promise<RelayResult<PushBrowserUsageResponse>> {
  const baseUrl = sanitizeRelayUrl(relayUrl);
  if (!baseUrl) {
    return { ok: false, error: "Invalid Relay URL (use https:// or local/Tailscale http://)" };
  }
  if (typeof fetchImpl !== "function") {
    return { ok: false, error: "Fetch API unavailable" };
  }

  try {
    const res = await fetchImpl(`${baseUrl}/api/usage/browser`, {
      method: "POST",
      headers: buildHeaders(relayToken, true),
      body: JSON.stringify(payload),
      signal: timeoutSignal(10_000),
    });
    if (!res.ok) {
      const msg = await parseErrorMessage(res);
      return { ok: false, error: msg, status: res.status };
    }
    const data = (await res.json()) as PushBrowserUsageResponse;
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
