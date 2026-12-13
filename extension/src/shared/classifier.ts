import type { DomainCategory, ExtensionSettings } from "./types";

export const STUDY_DOMAINS: readonly string[] = [
  "esuhsd.instructure.com",
  "canvas.instructure.com",
  "instructure.com",
  "artofproblemsolving.com",
  "khanacademy.org",
  "desmos.com",
  "wolframalpha.com",
  "overleaf.com",
  "collegeboard.org",
  "docs.google.com",
  "drive.google.com",
  "slides.google.com",
  "sheets.google.com",
  "classroom.google.com",
  "usaco.org",
  "usaco.guide",
  "brilliant.org",
  "spanishdict.com",
  "quizlet.com",
  "mit.edu",
  "stanford.edu",
  "edgenuity.com",
];

export const RESEARCH_DOMAINS: readonly string[] = [
  "github.com",
  "arxiv.org",
  "scholar.google.com",
  "colab.research.google.com",
  "kaggle.com",
  "huggingface.co",
  "pytorch.org",
  "developer.mozilla.org",
  "stackoverflow.com",
  "math.stackexchange.com",
  "wikipedia.org",
  "python.org",
  "go.dev",
];

export const REFERENCE_DOMAINS: readonly string[] = [
  "chatgpt.com",
  "claude.ai",
  "gemini.google.com",
  "notion.so",
  "calendar.google.com",
  "mail.google.com",
];

export const DISTRACTION_DOMAINS: readonly string[] = [
  "tiktok.com",
  "instagram.com",
  "reddit.com",
  "x.com",
  "twitter.com",
  "facebook.com",
  "snapchat.com",
  "twitch.tv",
  "netflix.com",
  "hulu.com",
  "disneyplus.com",
  "primevideo.com",
  "roblox.com",
  "store.steampowered.com",
  "poki.com",
  "crazygames.com",
  "discord.com",
  "9gag.com",
  "buzzfeed.com",
  "crunchyroll.com",
];

const HOST_PATTERN = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;

function stripHostDecorations(host: string): string {
  let clean = host.trim().toLowerCase().replace(/\.+$/, "");
  if (clean.startsWith("www.")) {
    clean = clean.slice(4);
  }
  return clean;
}

/**
 * Extract normalized hostname (without scheme, path, query, fragment, port, or `www.`).
 * Returns `null` for internal browser pages, file URLs, empty hosts, and malformed URLs.
 */
export function extractDomain(rawUrl: string | null | undefined): string | null {
  if (!rawUrl || typeof rawUrl !== "string") return null;
  const trimmed = rawUrl.trim();
  if (!trimmed) return null;

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }

  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return null;
  }

  const host = stripHostDecorations(parsed.hostname);
  if (!host || host.length > 253) {
    return null;
  }
  return host;
}

/**
 * Normalize a user-supplied domain or URL string into a clean hostname pattern for lists.
 */
export function normalizeDomainPattern(raw: string | null | undefined): string | null {
  if (!raw || typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;

  let candidate: string | null = null;
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed)) {
    candidate = extractDomain(trimmed);
  } else if (/^[a-z][a-z0-9+.-]*:/i.test(trimmed)) {
    return null;
  } else {
    candidate = extractDomain(`https://${trimmed}`);
  }

  if (!candidate || !HOST_PATTERN.test(candidate)) {
    return null;
  }
  return candidate;
}

/** Hard cap for a normalized domain list. Keeps settings/storage and DNR
 *  rule generation bounded even if a huge list is pasted or synced. */
export const MAX_DOMAIN_LIST_LENGTH = 4500;

/**
 * Deduplicate and normalize a list of domain patterns, capped at
 * `MAX_DOMAIN_LIST_LENGTH` entries (first occurrences win, preserving the
 * caller's priority order — callers that care about custom-first priority
 * should pass custom domains first).
 */
export function normalizeDomainList(list: readonly string[] | undefined): string[] {
  if (!Array.isArray(list)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of list) {
    if (out.length >= MAX_DOMAIN_LIST_LENGTH) break;
    const clean = normalizeDomainPattern(item);
    if (clean && !seen.has(clean)) {
      seen.add(clean);
      out.push(clean);
    }
  }
  return out;
}

/**
 * Domain suffix matcher: exact match or subdomain match (`host === d || host.endsWith("." + d)`).
 */
export function domainMatches(host: string | null | undefined, pattern: string | null | undefined): boolean {
  if (!host || !pattern) return false;
  const h = stripHostDecorations(host);
  const p = stripHostDecorations(pattern);
  if (!h || !p) return false;
  return h === p || h.endsWith(`.${p}`);
}

export function domainMatchesAny(
  host: string | null | undefined,
  patterns: readonly string[] | undefined
): boolean {
  if (!host || !Array.isArray(patterns)) return false;
  for (const p of patterns) {
    if (domainMatches(host, p)) return true;
  }
  return false;
}

/**
 * Detect YouTube Shorts URLs (`youtube.com/shorts` or `m.youtube.com/shorts`).
 */
export function isYouTubeShorts(rawUrl: string | null | undefined): boolean {
  if (!rawUrl || typeof rawUrl !== "string") return false;
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    return false;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return false;
  }
  const host = stripHostDecorations(parsed.hostname);
  if (host !== "youtube.com" && host !== "m.youtube.com" && !host.endsWith(".youtube.com")) {
    return false;
  }
  const path = parsed.pathname.toLowerCase();
  return path === "/shorts" || path.startsWith("/shorts/");
}

/** True when `domain` is on the user's ignored-domains list. Shared by
 *  evaluateBlock, DNR coverage, and classifyDomain so they cannot diverge. */
export function isIgnoredDomain(
  domain: string | null | undefined,
  settings: Pick<ExtensionSettings, "ignoredDomains">
): boolean {
  if (!domain) return false;
  return domainMatchesAny(domain, settings.ignoredDomains);
}

/** True when `domain` is the relay host (or a subdomain of it). */
export function isRelayHostDomain(
  domain: string | null | undefined,
  settings: Pick<ExtensionSettings, "relayUrl">
): boolean {
  if (!domain) return false;
  const relayHost = extractDomain(settings.relayUrl);
  return Boolean(relayHost && domainMatches(domain, relayHost));
}

/**
 * Classify a domain against relay host, user lists, and curated educational/distraction sets.
 * Mirrors evaluateBlock's exemptions: ignored domains are neutral (never
 * counted/blocked) and the relay host is always "study".
 */
export function classifyDomain(
  domain: string | null | undefined,
  settings: Pick<
    ExtensionSettings,
    "relayUrl" | "customAllowlist" | "customBlocklist" | "ignoredDomains"
  >
): DomainCategory {
  const clean = domain ? stripHostDecorations(domain) : "";
  if (!clean) return "neutral";

  if (isIgnoredDomain(clean, settings)) {
    return "neutral";
  }

  if (isRelayHostDomain(clean, settings)) {
    return "study";
  }

  if (domainMatchesAny(clean, settings.customAllowlist)) {
    return "study";
  }

  if (domainMatchesAny(clean, settings.customBlocklist)) {
    return "distraction";
  }

  if (domainMatchesAny(clean, STUDY_DOMAINS)) {
    return "study";
  }
  if (domainMatchesAny(clean, RESEARCH_DOMAINS)) {
    return "research";
  }
  if (domainMatchesAny(clean, REFERENCE_DOMAINS)) {
    return "reference";
  }
  if (domainMatchesAny(clean, DISTRACTION_DOMAINS)) {
    return "distraction";
  }

  return "neutral";
}
