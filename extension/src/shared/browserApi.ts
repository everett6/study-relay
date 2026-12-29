import type { BrowserName, ExtMessage } from "./types";

export interface ExtensionTab {
  id?: number;
  windowId?: number;
  url?: string;
  active?: boolean;
  incognito?: boolean;
}

export interface ExtensionWindow {
  id?: number;
  focused?: boolean;
  incognito?: boolean;
}

export interface DnrRule {
  id: number;
  priority: number;
  action: {
    type: "redirect" | "block" | "allow";
    redirect?: {
      extensionPath?: string;
      url?: string;
    };
  };
  condition: {
    urlFilter?: string;
    regexFilter?: string;
    resourceTypes: string[];
    initiatorDomains?: string[];
    requestDomains?: string[];
  };
}

export interface ExtensionMessageSender {
  id?: string;
  url?: string;
  tab?: ExtensionTab;
}

export interface ExtensionApi {
  runtime: {
    getURL(path: string): string;
    sendMessage<T = unknown>(message: unknown): Promise<T>;
    openOptionsPage?: () => Promise<void> | void;
    lastError?: { message?: string };
    onInstalled?: {
      addListener(cb: (details: { reason?: string }) => void): void;
    };
    onStartup?: {
      addListener(cb: () => void): void;
    };
    onMessage?: {
      addListener(
        cb: (
          message: unknown,
          sender: ExtensionMessageSender,
          sendResponse: (response?: unknown) => void
        ) => boolean | void
      ): void;
    };
  };
  storage: {
    local: {
      get(keys?: string | string[] | Record<string, unknown> | null): Promise<Record<string, unknown>>;
      set(items: Record<string, unknown>): Promise<void>;
      remove(keys: string | string[]): Promise<void>;
      clear?: () => Promise<void>;
    };
    /** Session storage (MV3): survives service-worker restarts but is
     *  cleared when the browser closes. Absent on older Safari/Firefox. */
    session?: {
      get(keys?: string | string[] | Record<string, unknown> | null): Promise<Record<string, unknown>>;
      set(items: Record<string, unknown>): Promise<void>;
      remove(keys: string | string[]): Promise<void>;
    };
  };
  tabs: {
    query(queryInfo: {
      active?: boolean;
      currentWindow?: boolean;
      lastFocusedWindow?: boolean;
    }): Promise<ExtensionTab[]>;
    get?: (tabId: number) => Promise<ExtensionTab>;
    create?: (createProperties: { url?: string; active?: boolean }) => Promise<ExtensionTab>;
    update(tabId: number, updateProperties: { url?: string }): Promise<ExtensionTab | void>;
    onActivated?: {
      addListener(cb: (activeInfo: { tabId: number; windowId?: number }) => void): void;
    };
    onUpdated?: {
      addListener(
        cb: (tabId: number, changeInfo: { url?: string; status?: string }, tab: ExtensionTab) => void
      ): void;
    };
  };
  windows?: {
    WINDOW_ID_NONE?: number;
    getLastFocused?: (queryOptions?: { populate?: boolean }) => Promise<ExtensionWindow>;
    onFocusChanged?: {
      addListener(cb: (windowId: number) => void): void;
    };
  };
  alarms?: {
    create(
      name: string,
      alarmInfo: { delayInMinutes?: number; periodInMinutes?: number; when?: number }
    ): Promise<void> | void;
    clear(name: string): Promise<boolean> | void;
    get?: (name: string) => Promise<{ name: string; scheduledTime: number } | undefined>;
    getAll?: () => Promise<Array<{ name: string; scheduledTime: number }>>;
    onAlarm?: {
      addListener(cb: (alarm: { name: string }) => void): void;
    };
  };
  idle?: {
    queryState?: (detectionIntervalInSeconds: number) => Promise<"active" | "idle" | "locked">;
    setDetectionInterval?: (intervalInSeconds: number) => void;
    onStateChanged?: {
      addListener(cb: (newState: "active" | "idle" | "locked") => void): void;
    };
  };
  action?: {
    setBadgeText?: (details: { text: string; tabId?: number }) => Promise<void> | void;
    setBadgeBackgroundColor?: (details: { color: string; tabId?: number }) => Promise<void> | void;
    setTitle?: (details: { title: string; tabId?: number }) => Promise<void> | void;
  };
  declarativeNetRequest?: {
    getDynamicRules(): Promise<DnrRule[]>;
    updateDynamicRules(options: { removeRuleIds?: number[]; addRules?: DnrRule[] }): Promise<void>;
  };
}

interface GlobalWithExtension {
  browser?: ExtensionApi;
  chrome?: ExtensionApi;
}

/**
 * Return the active WebExtension API namespace (`browser` preferred over `chrome`).
 */
export function getExtensionApi(): ExtensionApi | null {
  const g = globalThis as GlobalWithExtension;
  if (g.browser?.runtime) return g.browser;
  if (g.chrome?.runtime) return g.chrome;
  return null;
}

/**
 * Detect Chrome, Firefox, or Safari from the runtime extension URL scheme.
 */
export function detectBrowser(api: ExtensionApi | null = getExtensionApi()): BrowserName {
  try {
    const base = api?.runtime?.getURL?.("") ?? "";
    if (base.startsWith("moz-extension:")) return "firefox";
    if (base.startsWith("safari-web-extension:") || base.startsWith("safari-extension:")) {
      return "safari";
    }
  } catch {
    // Ignore errors outside extension runtimes.
  }
  return "chrome";
}

/**
 * Return true when running inside a Safari Web Extension runtime.
 */
export function isSafari(api: ExtensionApi | null = getExtensionApi()): boolean {
  return detectBrowser(api) === "safari";
}

/**
 * Send a typed message to the background worker using async/await.
 */
export async function sendMessage<T = unknown>(msg: ExtMessage): Promise<T> {
  const api = getExtensionApi();
  if (!api?.runtime?.sendMessage) {
    throw new Error("Extension runtime messaging API is unavailable");
  }
  const response = await api.runtime.sendMessage<T>(msg);
  if (api.runtime.lastError?.message) {
    throw new Error(api.runtime.lastError.message);
  }
  return response;
}

export async function storageGet<T = unknown>(
  keys: string | string[],
  api: ExtensionApi | null = getExtensionApi()
): Promise<Record<string, T>> {
  if (!api?.storage?.local?.get) return {};
  const result = await api.storage.local.get(keys);
  return (result ?? {}) as Record<string, T>;
}

export async function storageSet(
  items: Record<string, unknown>,
  api: ExtensionApi | null = getExtensionApi()
): Promise<void> {
  if (!api?.storage?.local?.set) return;
  const toSet: Record<string, unknown> = {};
  const toRemove: string[] = [];
  for (const [k, v] of Object.entries(items)) {
    if (v === null || v === undefined) {
      toRemove.push(k);
    } else if (typeof v === "object") {
      // Strip nested undefined fields / non-plain wrappers for Safari WebExtensions.
      toSet[k] = JSON.parse(JSON.stringify(v));
    } else {
      toSet[k] = v;
    }
  }
  if (toRemove.length && api.storage.local.remove) {
    await api.storage.local.remove(toRemove);
  }
  if (Object.keys(toSet).length) {
    await api.storage.local.set(toSet);
  }
}

export async function storageRemove(
  keys: string | string[],
  api: ExtensionApi | null = getExtensionApi()
): Promise<void> {
  if (!api?.storage?.local?.remove) return;
  await api.storage.local.remove(keys);
}

type SessionStorageArea = NonNullable<ExtensionApi["storage"]["session"]>;

/** Return `storage.session` when available, else null (older Safari/Firefox). */
export function getSessionStorage(
  api: ExtensionApi | null = getExtensionApi()
): SessionStorageArea | null {
  const area = api?.storage?.session;
  if (!area || typeof area.get !== "function" || typeof area.set !== "function") return null;
  return area;
}

export async function sessionStorageGet<T = unknown>(
  keys: string | string[],
  api: ExtensionApi | null = getExtensionApi()
): Promise<Record<string, T>> {
  const area = getSessionStorage(api);
  if (!area) return {};
  try {
    const result = await area.get(keys);
    return (result ?? {}) as Record<string, T>;
  } catch {
    return {};
  }
}

export async function sessionStorageSet(
  items: Record<string, unknown>,
  api: ExtensionApi | null = getExtensionApi()
): Promise<boolean> {
  const area = getSessionStorage(api);
  if (!area) return false;
  try {
    await area.set(items);
    return true;
  } catch {
    return false;
  }
}

export async function getActiveFocusedTab(
  api: ExtensionApi | null = getExtensionApi(),
  options: { requireFocused?: boolean } = {}
): Promise<ExtensionTab | null> {
  if (!api?.tabs?.query) return null;
  const requireFocused = options.requireFocused ?? true;
  const safari = isSafari(api);
  let focusConfirmed = false;
  let focusedWindowId: number | undefined;
  if (api.windows?.getLastFocused) {
    try {
      const win = await api.windows.getLastFocused();
      if (win?.incognito) {
        return { incognito: true };
      }
      if (win && win.focused === true) {
        focusConfirmed = true;
        focusedWindowId = win.id;
      } else if (requireFocused && !safari) {
        // Focus unconfirmed (focused===false or unknown shape): do NOT fall
        // through to a currentWindow query, which could return a tab from an
        // unfocused window and be mistaken for the user's active tab.
        // Safari popovers/iOS can report focused!==true while still active.
        return null;
      }
    } catch {
      if (requireFocused && !safari) return null;
      // Non-focused callers (and Safari) may still fall back to tabs.query below.
    }
  } else if (requireFocused && !safari) {
    // No way to confirm focus at all.
    return null;
  }
  try {
    const tabs = await api.tabs.query({ active: true, lastFocusedWindow: true });
    if (Array.isArray(tabs) && tabs.length > 0) {
      const tab = tabs[0] ?? null;
      if (!requireFocused || (safari && !focusConfirmed)) return tab;
      // requireFocused: only accept when focus was confirmed above and the
      // tab belongs to that window (when window ids are known).
      if (!focusConfirmed) return null;
      if (
        tab &&
        typeof focusedWindowId === "number" &&
        typeof tab.windowId === "number" &&
        tab.windowId !== focusedWindowId
      ) {
        return null;
      }
      return tab;
    }
  } catch {
    // Fall through to currentWindow query below if lastFocusedWindow is unsupported.
  }
  if (requireFocused && !safari) return null;
  try {
    const fallback = await api.tabs.query({ active: true, currentWindow: true });
    return Array.isArray(fallback) && fallback.length > 0 ? (fallback[0] ?? null) : null;
  } catch {
    return null;
  }
}
