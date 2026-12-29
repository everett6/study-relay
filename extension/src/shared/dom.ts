import { getExtensionApi, sendMessage } from "./browserApi";
import { sanitizeRelayUrl } from "./relayClient";
import { DEFAULT_RELAY_URL } from "./types";
import type {
  BrowserInsights,
  BrowserName,
  DomainCategory,
  ExtMessage,
  FocusMode,
  PopupStateResponse,
  RelayTimer,
} from "./types";

export type Child = Node | string | number | null | undefined | false | Child[];

export interface ElProps {
  class?: string;
  id?: string;
  title?: string;
  role?: string;
  type?: string;
  name?: string;
  value?: string | number;
  checked?: boolean;
  disabled?: boolean;
  hidden?: boolean;
  readOnly?: boolean;
  required?: boolean;
  minLength?: number;
  maxLength?: number;
  rows?: number;
  placeholder?: string;
  autocomplete?: string;
  spellcheck?: boolean;
  href?: string;
  target?: string;
  rel?: string;
  src?: string;
  alt?: string;
  width?: number | string;
  height?: number | string;
  for?: string;
  tabIndex?: number;
  selected?: boolean;
  style?: Record<string, string>;
  [key: string]: unknown;
}

const DOMAIN_RE =
  /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/i;

/**
 * Create a DOM element safely using createElement, textContent, CSSOM styles, and addEventListener.
 */
export function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  props?: ElProps | null,
  ...kids: Child[]
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (props) {
    for (const [key, val] of Object.entries(props)) {
      if (val === undefined || val === null || val === false) continue;
      if (key === "class") {
        node.className = String(val);
      } else if (key === "style" && typeof val === "object") {
        for (const [prop, cssVal] of Object.entries(val as Record<string, string>)) {
          if (cssVal === undefined || cssVal === null) continue;
          if (prop.startsWith("--") || prop.includes("-")) {
            node.style.setProperty(prop, String(cssVal));
          } else {
            (node.style as unknown as Record<string, string>)[prop] = String(cssVal);
          }
        }
      } else if (key.startsWith("on") && typeof val === "function") {
        node.addEventListener(key.slice(2).toLowerCase(), val as EventListener);
      } else if (key === "value") {
        (node as HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement).value =
          String(val);
      } else if (key === "checked" || key === "disabled" || key === "selected" || key === "hidden" || key === "readOnly" || key === "spellcheck") {
        (node as unknown as Record<string, unknown>)[key] = Boolean(val);
      } else if (key === "tabIndex" || key === "minLength" || key === "maxLength" || key === "rows") {
        (node as unknown as Record<string, unknown>)[key] = Number(val);
      } else if (val === true) {
        node.setAttribute(key, "");
      } else {
        node.setAttribute(key, String(val));
      }
    }
  }
  appendChildren(node, kids);
  return node;
}

function appendChildren(parent: Node, kids: Child[]): void {
  for (const child of kids) {
    if (child === null || child === undefined || child === false) continue;
    if (Array.isArray(child)) {
      appendChildren(parent, child);
    } else if (child instanceof Node) {
      parent.appendChild(child);
    } else {
      parent.appendChild(document.createTextNode(String(child)));
    }
  }
}

/**
 * Clear all child nodes without touching raw markup setters.
 */
export function clear(node: Element): void {
  node.replaceChildren();
}

export type IconName =
  | "sync"
  | "gear"
  | "shield"
  | "shieldOff"
  | "clock"
  | "pause"
  | "play"
  | "ban"
  | "check"
  | "rotate"
  | "arrowRight"
  | "external"
  | "spark"
  | "alert"
  | "trash"
  | "globe"
  | "lock";

interface SvgShape {
  tag: "path" | "circle" | "rect" | "polyline" | "line";
  attrs: Record<string, string>;
}

const ICONS: Record<IconName, SvgShape[]> = {
  sync: [
    { tag: "path", attrs: { d: "M21 12a9 9 0 0 1-15.5 6.2L3 16" } },
    { tag: "path", attrs: { d: "M3 12a9 9 0 0 1 15.5-6.2L21 8" } },
    { tag: "polyline", attrs: { points: "21 3 21 8 16 8" } },
    { tag: "polyline", attrs: { points: "3 21 3 16 8 16" } },
  ],
  gear: [
    { tag: "circle", attrs: { cx: "12", cy: "12", r: "3" } },
    {
      tag: "path",
      attrs: {
        d: "M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9c.26.6.78 1 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z",
      },
    },
  ],
  shield: [
    { tag: "path", attrs: { d: "M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z" } },
    { tag: "polyline", attrs: { points: "9 12 11 14 15 10" } },
  ],
  shieldOff: [
    { tag: "path", attrs: { d: "M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z" } },
    { tag: "line", attrs: { x1: "9", y1: "9", x2: "15", y2: "15" } },
    { tag: "line", attrs: { x1: "15", y1: "9", x2: "9", y2: "15" } },
  ],
  clock: [
    { tag: "circle", attrs: { cx: "12", cy: "12", r: "9" } },
    { tag: "polyline", attrs: { points: "12 7 12 12 15.5 14" } },
  ],
  pause: [
    { tag: "rect", attrs: { x: "6", y: "4", width: "4", height: "16", rx: "1" } },
    { tag: "rect", attrs: { x: "14", y: "4", width: "4", height: "16", rx: "1" } },
  ],
  play: [{ tag: "path", attrs: { d: "M6 4l14 8-14 8z" } }],
  ban: [
    { tag: "circle", attrs: { cx: "12", cy: "12", r: "9" } },
    { tag: "line", attrs: { x1: "5.6", y1: "5.6", x2: "18.4", y2: "18.4" } },
  ],
  check: [{ tag: "polyline", attrs: { points: "4 12 9 17 20 6" } }],
  rotate: [
    { tag: "path", attrs: { d: "M3 12a9 9 0 1 0 3-6.7L3 8" } },
    { tag: "polyline", attrs: { points: "3 3 3 8 8 8" } },
  ],
  arrowRight: [
    { tag: "line", attrs: { x1: "5", y1: "12", x2: "19", y2: "12" } },
    { tag: "polyline", attrs: { points: "13 6 19 12 13 18" } },
  ],
  external: [
    { tag: "path", attrs: { d: "M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6" } },
    { tag: "polyline", attrs: { points: "15 3 21 3 21 9" } },
    { tag: "line", attrs: { x1: "10", y1: "14", x2: "21", y2: "3" } },
  ],
  spark: [
    { tag: "path", attrs: { d: "M12 3l2.2 6.8L21 12l-6.8 2.2L12 21l-2.2-6.8L3 12l6.8-2.2z" } },
  ],
  alert: [
    {
      tag: "path",
      attrs: { d: "M10.3 3.9L1.8 18a2 2 0 0 0 1.7 3h17a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0z" },
    },
    { tag: "line", attrs: { x1: "12", y1: "9", x2: "12", y2: "13" } },
    { tag: "line", attrs: { x1: "12", y1: "17", x2: "12.01", y2: "17" } },
  ],
  trash: [
    { tag: "polyline", attrs: { points: "3 6 5 6 21 6" } },
    { tag: "path", attrs: { d: "M8 6V4a1 1 0 0 1 1-1h6a1 1 0 0 1 1 1v2" } },
    { tag: "path", attrs: { d: "M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6" } },
  ],
  globe: [
    { tag: "circle", attrs: { cx: "12", cy: "12", r: "9" } },
    { tag: "line", attrs: { x1: "3", y1: "12", x2: "21", y2: "12" } },
    { tag: "path", attrs: { d: "M12 3a14 14 0 0 1 0 18a14 14 0 0 1 0-18z" } },
  ],
  lock: [
    { tag: "rect", attrs: { x: "5", y: "11", width: "14", height: "10", rx: "2" } },
    { tag: "path", attrs: { d: "M8 11V7a4 4 0 0 1 8 0v4" } },
  ],
};

/**
 * Build a crisp inline SVG element via createElementNS without markup strings.
 */
export function svgIcon(name: IconName, size = 16, className = "ico-svg"): SVGSVGElement {
  const ns = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(ns, "svg");
  for (const [k, v] of Object.entries({
    viewBox: "0 0 24 24", width: String(size), height: String(size), fill: "none",
    stroke: "currentColor", "stroke-width": "2", "stroke-linecap": "round",
    "stroke-linejoin": "round", "aria-hidden": "true",
  })) svg.setAttribute(k, v);
  if (className) svg.setAttribute("class", className);

  for (const shape of ICONS[name]) {
    const node = document.createElementNS(ns, shape.tag);
    for (const [k, v] of Object.entries(shape.attrs)) {
      node.setAttribute(k, v);
    }
    svg.appendChild(node);
  }
  return svg;
}

/**
 * Validate an external URL strictly to http: or https: without embedded credentials.
 */
export function parseSafeHttpUrl(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return null;
    }
    if (!parsed.hostname || parsed.username || parsed.password) {
      return null;
    }
    return parsed.toString();
  } catch {
    return null;
  }
}

/**
 * Like parseSafeHttpUrl but applies the relay restriction (https anywhere,
 * http only for localhost/LAN/Tailscale) so a public http:// relay URL —
 * which would leak the relay token in cleartext — is rejected. Returns the
 * normalized relay URL (no trailing slash, no credentials).
 */
export function parseSafeRelayUrl(raw: string | null | undefined): string | null {
  return sanitizeRelayUrl(raw);
}

export function sanitizeHttpUrl(
  raw: string | null | undefined,
  fallback = DEFAULT_RELAY_URL
): string {
  return parseSafeHttpUrl(raw) ?? fallback;
}

/**
 * Validate a relay URL with the relay restriction, falling back to a known
 * safe relay URL (the localhost default) when the stored value is missing or
 * would be rejected (e.g. a public http:// URL that must never be opened).
 */
export function sanitizeRelayUrlOrFallback(
  raw: string | null | undefined,
  fallback = DEFAULT_RELAY_URL
): string {
  return (
    parseSafeRelayUrl(raw) ??
    parseSafeRelayUrl(fallback) ??
    DEFAULT_RELAY_URL
  );
}

function hostnameFromUrlOrHost(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const trimmed = raw.trim().toLowerCase();
  if (!trimmed) return null;
  try {
    const parsed = new URL(
      /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed) || trimmed.startsWith("//")
        ? trimmed.startsWith("//")
          ? `https:${trimmed}`
          : trimmed
        : `https://${trimmed}`
    );
    if (parsed.hostname) return parsed.hostname;
  } catch {
    // Fall through to manual bare-host parsing below.
  }
  // Bare host[:port][/path] or bracketed IPv6 that URL parsing rejected.
  let host = trimmed.replace(/^[a-z][a-z0-9+.-]*:\/\//i, "").split(/[/?#]/, 1)[0] ?? "";
  if (host.startsWith("[")) {
    const end = host.indexOf("]");
    host = end >= 0 ? host.slice(1, end) : host.slice(1);
  } else {
    host = host.replace(/:\d+$/, "");
  }
  return host || null;
}

function normalizeHostnameForCompare(hostname: string): string {
  let host = hostname.toLowerCase().trim();
  if (host.startsWith("[") && host.endsWith("]")) host = host.slice(1, -1);
  host = host.replace(/\.$/, "");
  if (host.startsWith("www.")) host = host.slice(4);
  return host;
}

/**
 * True when `urlStr`'s hostname is the relay host (or a subdomain of it).
 * Compares URL hostnames directly so localhost and IP-literal relay hosts
 * (which normalizeDomainToken rejects) work correctly.
 */
export function isRelayHost(
  urlStr: string | null | undefined,
  relayUrlStr: string | null | undefined
): boolean {
  const candidateRaw = hostnameFromUrlOrHost(urlStr);
  const relayRaw = hostnameFromUrlOrHost(relayUrlStr);
  if (!candidateRaw || !relayRaw) return false;
  const candidate = normalizeHostnameForCompare(candidateRaw);
  const relay = normalizeHostnameForCompare(relayRaw);
  if (!candidate || !relay) return false;
  return candidate === relay || candidate.endsWith("." + relay);
}

/**
 * Strictly validate a hostname to alphanumeric characters, dots, and hyphens.
 */
export function isValidDomain(raw: string | null | undefined): boolean {
  if (!raw) return false;
  const trimmed = raw.trim().toLowerCase();
  if (trimmed.length < 3 || trimmed.length > 253) return false;
  if (!DOMAIN_RE.test(trimmed)) return false;
  // Reject bare IPv4 dotted quads so redirects target real hostnames.
  if (/^\d+(?:\.\d+){3}$/.test(trimmed)) return false;
  return true;
}

/**
 * Normalize a domain or pasted URL token into a clean lowercase hostname without www.
 */
export function normalizeDomainToken(raw: string | null | undefined): string | null {
  if (!raw) return null;
  let value = raw.trim();
  if (!value) return null;

  const schemeMatch = /^([a-z][a-z0-9+.-]*):\/\//i.exec(value);
  if (schemeMatch) {
    const scheme = schemeMatch[1].toLowerCase();
    if (scheme !== "http" && scheme !== "https") return null;
    value = value.slice(schemeMatch[0].length);
  } else if (/^[a-z][a-z0-9+.-]*:/i.test(value)) {
    return null;
  }

  value = value.split(/[/?#]/, 1)[0] ?? "";
  if (value.includes("@")) return null;
  value = value.replace(/:\d+$/, "").toLowerCase();
  if (value.startsWith("www.")) {
    value = value.slice(4);
  }
  return isValidDomain(value) ? value : null;
}

/**
 * Parse newline- or comma-separated domain entries into deduplicated normalized hostnames.
 */
export function parseDomainList(raw: string): { domains: string[]; invalid: string[] } {
  const seen = new Set<string>();
  const domains: string[] = [];
  const invalid: string[] = [];

  for (const part of raw.split(/[\r\n,]+/)) {
    const token = part.trim();
    if (!token) continue;
    const normalized = normalizeDomainToken(token);
    if (normalized) {
      if (!seen.has(normalized)) {
        seen.add(normalized);
        domains.push(normalized);
      }
    } else {
      invalid.push(token);
    }
  }
  return { domains, invalid };
}

/**
 * Send a typed message to the extension background worker cleanly.
 */
export async function sendExtMessage<T = unknown>(msg: ExtMessage): Promise<T> {
  const res = await sendMessage<T>(msg);
  if (res === undefined || res === null) {
    throw new Error("Extension background did not respond");
  }
  return res;
}

/**
 * Fetch and validate the extension state snapshot from the background worker.
 */
export async function fetchPopupState(
  includeActiveTab = false,
  includeToken = false
): Promise<PopupStateResponse> {
  const tabId = includeActiveTab ? await getActiveTabId() : undefined;
  const res = await sendExtMessage<unknown>({
    type: "GET_STATE",
    tabId,
    ...(includeToken ? { includeToken: true } : {}),
  });
  if (
    !res ||
    typeof res !== "object" ||
    (res as { ok?: unknown }).ok !== true ||
    !("settings" in res) ||
    !("todayInsights" in res)
  ) {
    const errMsg =
      res &&
      typeof res === "object" &&
      "error" in res &&
      typeof (res as { error?: unknown }).error === "string"
        ? (res as { error: string }).error
        : "Unexpected state payload from extension background";
    throw new Error(errMsg);
  }
  return res as PopupStateResponse;
}

export async function getActiveTabId(): Promise<number | undefined> {
  const api = getExtensionApi();
  if (!api?.tabs?.query) return undefined;
  for (const query of [
    { active: true, currentWindow: true },
    { active: true, lastFocusedWindow: true },
  ]) {
    try {
      const tabs = await api.tabs.query(query);
      const first = Array.isArray(tabs) ? tabs[0] : undefined;
      if (typeof first?.id === "number") return first.id;
    } catch {
      // Try next query shape (e.g., Safari popover window mismatch).
    }
  }
  return undefined;
}

async function openResolvedUrl(
  safe: string,
  options?: { currentTab?: boolean }
): Promise<void> {
  if (options?.currentTab) {
    window.location.assign(safe);
    return;
  }
  try {
    const api = getExtensionApi();
    if (api?.tabs?.create) {
      await api.tabs.create({ url: safe });
      return;
    }
  } catch {
    // Fall back to window.open below if tabs.create fails.
  }
  window.open(safe, "_blank", "noopener,noreferrer");
}

export async function openSafeUrl(
  rawUrl: string | null | undefined,
  options?: { currentTab?: boolean; fallback?: string }
): Promise<void> {
  return openResolvedUrl(sanitizeHttpUrl(rawUrl, options?.fallback ?? DEFAULT_RELAY_URL), options);
}

/**
 * Open a relay URL only after relay validation (parseSafeRelayUrl), so a
 * public http:// relay URL is never opened and cannot leak the relay token
 * in cleartext. Falls back to the localhost default when invalid.
 */
export async function openSafeRelayUrl(
  rawUrl: string | null | undefined,
  options?: { currentTab?: boolean; fallback?: string }
): Promise<void> {
  return openResolvedUrl(
    sanitizeRelayUrlOrFallback(rawUrl, options?.fallback ?? DEFAULT_RELAY_URL),
    options
  );
}

export async function openOptionsPage(): Promise<void> {
  const api = getExtensionApi();
  if (api?.runtime?.openOptionsPage) {
    try {
      await api.runtime.openOptionsPage();
      return;
    } catch {
      // Fall through to tabs.create below (e.g., Safari restrictions).
    }
  }
  if (api?.runtime?.getURL && api?.tabs?.create) {
    try {
      await api.tabs.create({ url: api.runtime.getURL("options/options.html") });
      return;
    } catch {
      // Fall back to relative navigation when called in standalone preview.
    }
  }
  window.open("../options/options.html", "_blank", "noopener,noreferrer");
}

export function formatMinutes(minutes: number): string {
  const rounded = Math.max(0, Math.round(minutes));
  if (rounded >= 60) {
    const hrs = Math.floor(rounded / 60);
    const rem = rounded % 60;
    return rem > 0 ? `${hrs}h ${rem}m` : `${hrs}h`;
  }
  return `${rounded}m`;
}

export function formatTimerElapsed(seconds: number): string {
  const safeSec = Math.max(0, Math.floor(seconds));
  const hrs = Math.floor(safeSec / 3600);
  const mins = Math.floor((safeSec % 3600) / 60);
  const secs = safeSec % 60;
  const pad = (n: number) => String(n).padStart(2, "0");
  return hrs > 0 ? `${hrs}:${pad(mins)}:${pad(secs)}` : `${pad(mins)}:${pad(secs)}`;
}

/**
 * Compute live elapsed seconds for a timer or subtimer, adding active run time since `started_at`.
 */
export function getLiveTimerSeconds(
  timer: Pick<RelayTimer, "state" | "elapsed_sec" | "started_at"> | undefined,
  nowMs = Date.now()
): number {
  if (!timer) return 0;
  const baseSec = Number.isFinite(timer.elapsed_sec) ? Math.max(0, timer.elapsed_sec) : 0;
  if (timer.state === "running" && timer.started_at) {
    const startedMs = Date.parse(timer.started_at);
    if (Number.isFinite(startedMs)) {
      return baseSec + Math.max(0, (nowMs - startedMs) / 1000);
    }
  }
  return baseSec;
}

/**
 * Format the running/paused focus timer badge text, including active subtimer when present.
 */
export function formatRelayTimerText(
  timer: RelayTimer | undefined,
  nowMs = Date.now()
): string {
  const mainText = `Timer ${formatTimerElapsed(getLiveTimerSeconds(timer, nowMs))}`;
  if (timer?.active_subtimer_id && Array.isArray(timer.subtimers)) {
    const sub = timer.subtimers.find((s) => s.id === timer.active_subtimer_id);
    if (sub) {
      const subElapsed = formatTimerElapsed(getLiveTimerSeconds(sub, nowMs));
      return `${mainText} · ${sub.label} (${subElapsed})`;
    }
  }
  return mainText;
}

export function formatSyncAgo(lastSyncAtMs: number): string {
  if (!lastSyncAtMs || lastSyncAtMs <= 0) return "Not synced yet";
  const diffSec = Math.max(0, Math.floor((Date.now() - lastSyncAtMs) / 1000));
  if (diffSec < 45) return "Synced just now";
  if (diffSec < 3600) return `Synced ${Math.floor(diffSec / 60)}m ago`;
  if (diffSec < 86400) return `Synced ${Math.floor(diffSec / 3600)}h ago`;
  return `Synced ${Math.floor(diffSec / 86400)}d ago`;
}

export function browserDisplayName(browser: BrowserName | string | undefined): string {
  if (browser === "firefox") return "Firefox";
  if (browser === "safari") return "Safari";
  return "Chrome";
}

const CATEGORY_LABELS: Record<string, string> = {
  study: "Study", research: "Research", reference: "Reference",
  distraction: "Distraction", neutral: "Neutral",
};

export function categoryLabel(category: DomainCategory | null | undefined): string {
  return (category && CATEGORY_LABELS[category]) || "Internal";
}

const MODE_LABELS: Record<FocusMode, string> = {
  study_blocks: "Study Blocks", strict_study: "Strict Only", always: "Always On", off: "Off",
};

export function modeLabel(mode: FocusMode): string {
  return MODE_LABELS[mode];
}

export function emptyInsights(): BrowserInsights {
  return {
    today_study_min: 0,
    today_distraction_min: 0,
    today_neutral_min: 0,
    today_focus_score: null,
    week_study_min: 0,
    week_distraction_min: 0,
    week_focus_score: null,
    blocked_today: 0,
    blocked_week: 0,
    bypasses_today: 0,
    bypasses_week: 0,
    top_study_domains: [],
    top_distraction_domains: [],
    peak_focus_hours: [],
    peak_distraction_hours: [],
    hourly_study_min: new Array(24).fill(0),
    hourly_distraction_min: new Array(24).fill(0),
    insights: [],
  };
}


/** Small button builder shared by popup/options (no raw markup). */
export function btn(
  label: string,
  opts: {
    class?: string;
    disabled?: boolean;
    title?: string;
    icon?: IconName;
    iconSize?: number;
    onClick: () => void;
  }
): HTMLButtonElement {
  return el(
    "button",
    {
      type: "button",
      class: opts.class ?? "btn btn-sm",
      disabled: opts.disabled,
      title: opts.title,
      onClick: opts.onClick,
    },
    ...(opts.icon ? [svgIcon(opts.icon, opts.iconSize ?? 13)] : []),
    label
  ) as HTMLButtonElement;
}

/** Live 1s ticker for a running relay timer element; returns a stop function. */
export function startLiveTimerTicker(
  getTimer: () => RelayTimer | undefined,
  getEl: () => HTMLElement | null
): () => void {
  const id = window.setInterval(() => {
    const timer = getTimer();
    const target = getEl();
    if (timer?.state === "running" && target) {
      target.textContent = formatRelayTimerText(timer, Date.now());
    } else {
      window.clearInterval(id);
    }
  }, 1000);
  return () => window.clearInterval(id);
}
