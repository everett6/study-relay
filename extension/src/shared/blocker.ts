import type { DnrRule, ExtensionApi } from "./browserApi";
import {
  classifyDomain,
  DISTRACTION_DOMAINS,
  domainMatches,
  domainMatchesAny,
  extractDomain,
  isIgnoredDomain,
  isRelayHostDomain,
  isYouTubeShorts,
  normalizeDomainList,
  normalizeDomainPattern,
} from "./classifier";
import type {
  ActiveBypass,
  DomainCategory,
  ExtensionSettings,
  RelayStatusSnapshot,
} from "./types";

export interface BlockDecision {
  blocked: boolean;
  domain: string | null;
  category: DomainCategory | null;
  reason: string;
}

export const MAX_DYNAMIC_DNR_RULES = 5000;
/** Warn above this many custom-blocklist entries: built-in + custom rules
 *  approach the 5000 dynamic-rule cap and later entries are truncated. */
export const DNR_CUSTOM_LIST_WARN_THRESHOLD = 4500;

export interface BadgeState {
  text: string;
  color: string;
  title: string;
}

/**
 * Determine whether focus guard enforcement is active at `nowMs`.
 */
export function isFocusActiveNow(
  settings: ExtensionSettings,
  relay: RelayStatusSnapshot | null,
  nowMs = Date.now()
): boolean {
  if (settings.mode === "off") return false;
  if (settings.pauseUntilMs > nowMs) return false;
  if (settings.mode === "always" || settings.mode === "strict_study") return true;
  if (settings.mode === "study_blocks") {
    if (!relay?.should_focus) return false;
    const endMs = relay.active_block?.end ? Date.parse(relay.active_block.end) : NaN;
    if (Number.isFinite(endMs) && endMs <= nowMs) {
      return false;
    }
    if (relay.timer?.state !== "running") {
      if (!relay.active_block || !Number.isFinite(endMs) || endMs <= nowMs) {
        return false;
      }
    }
    return true;
  }
  return false;
}

/**
 * Evaluate whether navigating to `url` should be blocked right now.
 */
export function evaluateBlock(
  url: string | null | undefined,
  settings: ExtensionSettings,
  relay: RelayStatusSnapshot | null,
  bypasses: readonly ActiveBypass[],
  nowMs: number
): BlockDecision {
  const domain = extractDomain(url);
  if (!domain) {
    return { blocked: false, domain: null, category: null, reason: "" };
  }

  const category = classifyDomain(domain, settings);

  if (isIgnoredDomain(domain, settings)) {
    return { blocked: false, domain, category, reason: "" };
  }

  if (isRelayHostDomain(domain, settings)) {
    return { blocked: false, domain, category: "study", reason: "" };
  }

  const activeBypass = bypasses.find(
    (b) => b.expiresAtMs > nowMs && domainMatches(domain, b.domain)
  );
  if (activeBypass) {
    return { blocked: false, domain, category, reason: "" };
  }

  if (!isFocusActiveNow(settings, relay, nowMs)) {
    return { blocked: false, domain, category, reason: "" };
  }

  if (settings.blockYTShorts && isYouTubeShorts(url)) {
    return {
      blocked: true,
      domain,
      category,
      reason: "youtube_shorts",
    };
  }

  const isAllowlisted = domainMatchesAny(domain, settings.customAllowlist);
  if (
    settings.blockYouTubeAll &&
    !isAllowlisted &&
    (domainMatches(domain, "youtube.com") || domainMatches(domain, "youtu.be"))
  ) {
    return {
      blocked: true,
      domain,
      category: "distraction",
      reason: "youtube_all",
    };
  }

  if (category === "distraction") {
    const fromCustom = domainMatchesAny(domain, settings.customBlocklist);
    return {
      blocked: true,
      domain,
      category,
      reason: fromCustom
        ? "custom_blocklist"
        : settings.mode === "always"
        ? "always"
        : "study_blocks",
    };
  }

  if (settings.mode === "strict_study" && category === "neutral") {
    return {
      blocked: true,
      domain,
      category,
      reason: "strict_study",
    };
  }

  return { blocked: false, domain, category, reason: "" };
}

function buildRedirectTarget(
  blockedPagePath: string,
  domain: string,
  reasonCode: string
): {
  extensionPath?: string;
  url?: string;
} {
  const isAbsoluteUrl = blockedPagePath.includes("://");
  const normalized =
    isAbsoluteUrl || blockedPagePath.startsWith("/")
      ? blockedPagePath
      : `/${blockedPagePath}`;
  const sep = normalized.includes("?") ? "&" : "?";
  const target = `${normalized}${sep}domain=${encodeURIComponent(domain)}&reason=${encodeURIComponent(reasonCode)}`;
  return isAbsoluteUrl ? { url: target } : { extensionPath: target };
}

/**
 * Build deterministic MV3 declarativeNetRequest rules accepted by Chrome, Firefox, and Safari.
 */
export function buildDnrRules(
  settings: ExtensionSettings,
  relay: RelayStatusSnapshot | null,
  bypasses: readonly ActiveBypass[],
  nowMs: number,
  blockedPagePath = "/blocked/blocked.html"
): DnrRule[] {
  if (!isFocusActiveNow(settings, relay, nowMs)) {
    return [];
  }

  const customBlocklist = normalizeDomainList(settings.customBlocklist);
  const customBlockedSet = new Set(customBlocklist);

  // Custom domains are added FIRST so that, when the candidate list must be
  // truncated to MAX_DYNAMIC_DNR_RULES, user-specified domains survive ahead
  // of built-in distraction domains. Built-ins are only appended afterwards.
  const candidateBlocks = new Set<string>();
  for (const d of customBlocklist) {
    candidateBlocks.add(d);
  }
  for (const d of DISTRACTION_DOMAINS) {
    const clean = normalizeDomainPattern(d);
    if (clean) candidateBlocks.add(clean);
  }
  if (settings.blockYouTubeAll) {
    candidateBlocks.add("youtube.com");
    candidateBlocks.add("youtu.be");
  }

  const exemptDomains = new Set<string>();
  const relayHost = extractDomain(settings.relayUrl);
  const normalizedRelay = relayHost ? normalizeDomainPattern(relayHost) : null;
  if (normalizedRelay) exemptDomains.add(normalizedRelay);

  for (const d of normalizeDomainList(settings.customAllowlist)) {
    exemptDomains.add(d);
  }
  for (const d of normalizeDomainList(settings.ignoredDomains)) {
    exemptDomains.add(d);
  }
  // NOTE (finding #2): bypasses deliberately do NOT contribute DNR `allow`
  // rules. DNR dynamic rules are profile-global — an allow rule for a
  // bypassed domain would exempt that domain for every window/tab,
  // including non-incognito tabs that never granted a pass. Bypass
  // enforcement therefore relies on the navigation handler
  // (evaluateBlock + handleNavigationUrl), which is tab-scoped. Bypassed
  // domains are still excluded from redirect rules below so a live pass is
  // not fought by a redirect on the initial navigation.
  const bypassDomains = new Set<string>();
  for (const b of bypasses) {
    if (b.expiresAtMs > nowMs) {
      const clean = normalizeDomainPattern(b.domain);
      if (clean) bypassDomains.add(clean);
    }
  }

  const exemptList = Array.from(exemptDomains);
  const redirectDomains: string[] = [];
  for (const d of candidateBlocks) {
    // Skip blocked domain if an exempt/allowlisted domain covers it.
    if (exemptList.some((exempt) => domainMatches(d, exempt))) {
      continue;
    }
    // Skip (but do not allow-rule) bypassed domains: nav handler decides.
    if (Array.from(bypassDomains).some((bypass) => domainMatches(d, bypass))) {
      continue;
    }
    redirectDomains.push(d);
  }
  // Custom domains first (priority on truncation), then the rest sorted for
  // deterministic rule ids. Within each group the order is stable.
  const customRedirects = redirectDomains.filter((d) => customBlockedSet.has(d)).sort();
  const builtinRedirects = redirectDomains.filter((d) => !customBlockedSet.has(d)).sort();
  const orderedRedirects = [...customRedirects, ...builtinRedirects];

  // Only genuine exemptions (relay/allowlist/ignored) that narrow a blocked
  // domain get priority-2 allow rules. Bypass domains intentionally do not.
  const allowSubdomains: string[] = [];
  for (const exempt of exemptList) {
    if (orderedRedirects.some((blocked) => blocked !== exempt && domainMatches(exempt, blocked))) {
      allowSubdomains.push(exempt);
    }
  }
  allowSubdomains.sort();

  const shortsRuleCount = settings.blockYTShorts && !settings.blockYouTubeAll ? 1 : 0;
  const maxRedirects = Math.max(0, MAX_DYNAMIC_DNR_RULES - allowSubdomains.length - shortsRuleCount);
  orderedRedirects.length = Math.min(orderedRedirects.length, maxRedirects);

  const rules: DnrRule[] = [];
  let nextId = 1;

  // YouTube Shorts gets its own regexFilter redirect rule (priority 3, above
  // the domain redirects) so only /shorts/ paths are blocked when
  // blockYouTubeAll is off. When blockYouTubeAll is on, the youtube.com
  // domain redirect already covers Shorts.
  if (settings.blockYTShorts && !settings.blockYouTubeAll) {
    const ytExempt =
      exemptList.some((exempt) => domainMatches("youtube.com", exempt)) ||
      Array.from(bypassDomains).some((bypass) => domainMatches("youtube.com", bypass));
    if (!ytExempt) {
      rules.push({
        id: nextId++,
        priority: 3,
        action: {
          type: "redirect",
          redirect: buildRedirectTarget(blockedPagePath, "youtube.com", "youtube_shorts"),
        },
        condition: {
          regexFilter: "^https?://([^/]+\\.)?youtube\\.com/shorts(/.*)?$",
          resourceTypes: ["main_frame", "sub_frame"],
        },
      });
    }
  }

  for (const domain of orderedRedirects) {
    const reasonCode =
      domain === "youtube.com" || domain === "youtu.be"
        ? "youtube_all"
        : customBlockedSet.has(domain)
        ? "custom_blocklist"
        : settings.mode === "always"
        ? "always"
        : "study_blocks";
    rules.push({
      id: nextId++,
      priority: 1,
      action: {
        type: "redirect",
        redirect: buildRedirectTarget(blockedPagePath, domain, reasonCode),
      },
      condition: {
        urlFilter: `||${domain}^`,
        resourceTypes: ["main_frame", "sub_frame"],
      },
    });
  }

  for (const domain of allowSubdomains) {
    rules.push({
      id: nextId++,
      priority: 2,
      action: {
        type: "allow",
      },
      condition: {
        urlFilter: `||${domain}^`,
        resourceTypes: ["main_frame", "sub_frame"],
      },
    });
  }

  return rules;
}

function extractRuleDomain(urlFilter: string | undefined): string | null {
  if (!urlFilter || !urlFilter.startsWith("||") || !urlFilter.endsWith("^")) return null;
  return urlFilter.slice(2, -1) || null;
}

/**
 * Return true if MV3 declarativeNetRequest rules actively redirect `domain` at `nowMs`.
 */
export function isDomainCoveredByDnr(
  domain: string | null | undefined,
  settings: ExtensionSettings,
  relay: RelayStatusSnapshot | null,
  bypasses: readonly ActiveBypass[],
  nowMs = Date.now()
): boolean {
  const clean = domain ? normalizeDomainPattern(domain) : null;
  if (!clean) return false;
  // Reuse evaluateBlock semantics so DNR coverage cannot diverge from the
  // tab-blocking decision: ignored domains and the relay host are never
  // blocked, and neither are domains with an active bypass or when focus
  // guard is inactive. (evaluateBlock needs a URL; a synthetic https URL
  // for the bare domain carries no YouTube-Shorts path.)
  const decision = evaluateBlock(`https://${clean}/`, settings, relay, bypasses, nowMs);
  if (!decision.blocked) return false;
  const rules = buildDnrRules(settings, relay, bypasses, nowMs);
  if (rules.length === 0) return false;
  for (const rule of rules) {
    if (rule.action.type !== "allow") continue;
    const allowDomain = extractRuleDomain(rule.condition.urlFilter);
    if (allowDomain && domainMatches(clean, allowDomain)) {
      return false;
    }
  }
  for (const rule of rules) {
    if (rule.action.type !== "redirect") continue;
    if (rule.condition.regexFilter) {
      // Shorts regex rule covers youtube.com/shorts only; the synthetic
      // bare-domain URL used here has no /shorts path, so it never matches.
      continue;
    }
    const blockedDomain = extractRuleDomain(rule.condition.urlFilter);
    if (blockedDomain && domainMatches(clean, blockedDomain)) {
      return true;
    }
  }
  return false;
}

function sortedStrings(values: readonly string[] | undefined): string[] {
  return values ? [...values].sort() : [];
}

interface NormalizedRule {
  id: number;
  priority: number;
  actionType: string;
  extensionPath: string;
  redirectUrl: string;
  urlFilter: string;
  regexFilter: string;
  resourceTypes: string[];
  initiatorDomains: string[];
  requestDomains: string[];
}

function normalizeRuleForCompare(rule: DnrRule): NormalizedRule {
  const condition = (rule.condition ?? {}) as DnrRule["condition"] & Record<string, unknown>;
  const action = (rule.action ?? {}) as DnrRule["action"] & Record<string, unknown>;
  const redirect = (action.redirect ?? {}) as { extensionPath?: string; url?: string };
  const strList = (v: unknown): string[] =>
    Array.isArray(v) ? v.filter((x): x is string => typeof x === "string").sort() : [];
  return {
    id: rule.id,
    priority: typeof rule.priority === "number" ? rule.priority : 1,
    actionType: typeof action.type === "string" ? action.type : "",
    extensionPath: typeof redirect.extensionPath === "string" ? redirect.extensionPath : "",
    redirectUrl: typeof redirect.url === "string" ? redirect.url : "",
    urlFilter: typeof condition.urlFilter === "string" ? condition.urlFilter : "",
    regexFilter: typeof condition.regexFilter === "string" ? condition.regexFilter : "",
    resourceTypes: sortedStrings(condition.resourceTypes),
    initiatorDomains: strList(condition.initiatorDomains),
    requestDomains: strList(condition.requestDomains),
  };
}

/**
 * Semantic rule comparison: browsers may return dynamic rules with fields
 * in a different order, extra defaults, or resourceTypes in a different
 * order than we sent them. Compare normalized semantic fields instead of
 * raw JSON so an unchanged rule set is not rewritten on every sync.
 */
function rulesEqual(a: readonly DnrRule[], b: readonly DnrRule[]): boolean {
  if (a.length !== b.length) return false;
  const normA = a.map(normalizeRuleForCompare).sort((x, y) => x.id - y.id);
  const normB = b.map(normalizeRuleForCompare).sort((x, y) => x.id - y.id);
  return JSON.stringify(normA) === JSON.stringify(normB);
}

/**
 * Synchronize MV3 dynamic declarativeNetRequest rules when supported by the browser.
 */
export async function syncDnrRules(
  settings: ExtensionSettings,
  relay: RelayStatusSnapshot | null,
  bypasses: readonly ActiveBypass[],
  nowMs: number,
  blockedPagePath: string,
  api: ExtensionApi | null
): Promise<void> {
  if (
    !api?.declarativeNetRequest?.getDynamicRules ||
    !api.declarativeNetRequest.updateDynamicRules
  ) {
    return;
  }

  const customList = normalizeDomainList(settings.customBlocklist);
  if (customList.length > DNR_CUSTOM_LIST_WARN_THRESHOLD) {
    console.warn(
      `[study-flow] custom blocklist has ${customList.length} entries (>${DNR_CUSTOM_LIST_WARN_THRESHOLD}); ` +
        `DNR rules are capped at ${MAX_DYNAMIC_DNR_RULES} and excess domains may not be enforced by declarativeNetRequest.`
    );
  }

  const nextRules = buildDnrRules(settings, relay, bypasses, nowMs, blockedPagePath);
  try {
    const existing = await api.declarativeNetRequest.getDynamicRules();
    if (rulesEqual(existing, nextRules)) {
      return;
    }
    await api.declarativeNetRequest.updateDynamicRules({
      removeRuleIds: existing.map((r) => r.id),
      addRules: nextRules,
    });
  } catch (err) {
    // tabs.onUpdated fallback still enforces blocking on browsers with stricter DNR rules.
    console.warn("[study-flow] syncDnrRules failed; falling back to tabs.onUpdated enforcement:", err);
  }
}

export function computeBadgeState(
  settings: ExtensionSettings,
  relay: RelayStatusSnapshot | null,
  nowMs: number
): BadgeState {
  if (settings.mode === "off") {
    return { text: "", color: "#64748b", title: "Study Flow Focus: Off" };
  }
  if (settings.pauseUntilMs > nowMs) {
    return { text: "PAU", color: "#a65312", title: "Study Flow Focus: Paused" };
  }
  if (settings.mode === "strict_study") {
    return { text: "STR", color: "#b13d4b", title: "Study Flow Focus: Strict Mode" };
  }
  if (isFocusActiveNow(settings, relay, nowMs)) {
    return { text: "ON", color: "#18764b", title: "Study Flow Focus: Active" };
  }
  return { text: "", color: "#435db4", title: "Study Flow Focus: Standby" };
}
