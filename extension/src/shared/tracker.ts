import { classifyDomain, domainMatchesAny } from "./classifier";
import type {
  ActiveBypass,
  ActiveSession,
  BrowserBypassLog,
  BrowserName,
  BrowserUsageDay,
  DomainCategory,
  DomainUsageStat,
  ExtensionSettings,
  PendingDeltas,
} from "./types";

export const MAX_TICK_FLUSH_SEC = 300;
export const LOCAL_HISTORY_DAYS = 14;
export const MAX_BYPASS_LOGS_PER_DAY = 20;
export const MAX_DOMAINS_PER_DAY = 80;

const pad2 = (n: number): string => String(n).padStart(2, "0");

/**
 * Format epoch ms as local calendar date "YYYY-MM-DD".
 */
export function formatLocalDate(nowMs: number): string {
  const d = new Date(nowMs);
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}

/**
 * Format epoch ms as local timestamp "YYYY-MM-DDTHH:MM".
 */
export function formatLocalDateTime(nowMs: number): string {
  const d = new Date(nowMs);
  return `${formatLocalDate(nowMs)}T${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

export function addLocalDays(nowMs: number, deltaDays: number): number {
  const d = new Date(nowMs);
  return new Date(
    d.getFullYear(),
    d.getMonth(),
    d.getDate() + deltaDays,
    d.getHours(),
    d.getMinutes(),
    d.getSeconds(),
    d.getMilliseconds()
  ).getTime();
}

export function emptyUsageDay(date: string): BrowserUsageDay {
  return {
    date,
    by_domain: {},
    hourly_study_sec: {},
    hourly_dist_sec: {},
    blocked_attempts: 0,
    bypasses: 0,
    bypass_logs: [],
  };
}

export function emptyPendingDeltas(date: string): PendingDeltas {
  return {
    date,
    deltas: {},
    hourly_study_sec: {},
    hourly_dist_sec: {},
    blocked_attempts: 0,
    bypasses: 0,
    bypass_logs: [],
  };
}

export function isDomainIgnored(
  domain: string | null | undefined,
  settings: Pick<ExtensionSettings, "ignoredDomains">
): boolean {
  if (!domain) return true;
  return domainMatchesAny(domain, settings.ignoredDomains);
}

function isProductiveCategory(cat: DomainCategory): boolean {
  return cat === "study" || cat === "research" || cat === "reference";
}

function cloneDay(day: BrowserUsageDay | undefined, date: string): BrowserUsageDay {
  if (!day) return emptyUsageDay(date);
  const byDomain: Record<string, DomainUsageStat> = {};
  for (const [k, v] of Object.entries(day.by_domain ?? {})) {
    byDomain[k] = { ...v };
  }
  return {
    date,
    by_domain: byDomain,
    hourly_study_sec: { ...(day.hourly_study_sec ?? {}) },
    hourly_dist_sec: { ...(day.hourly_dist_sec ?? {}) },
    blocked_attempts: day.blocked_attempts ?? 0,
    bypasses: day.bypasses ?? 0,
    bypass_logs: [...(day.bypass_logs ?? [])],
  };
}

function clonePending(p: PendingDeltas | undefined, date: string): PendingDeltas {
  if (!p) return emptyPendingDeltas(date);
  const deltas: Record<string, DomainUsageStat> = {};
  for (const [k, v] of Object.entries(p.deltas ?? {})) {
    deltas[k] = { ...v };
  }
  return {
    date,
    deltas,
    hourly_study_sec: { ...(p.hourly_study_sec ?? {}) },
    hourly_dist_sec: { ...(p.hourly_dist_sec ?? {}) },
    blocked_attempts: p.blocked_attempts ?? 0,
    bypasses: p.bypasses ?? 0,
    bypass_logs: [...(p.bypass_logs ?? [])],
  };
}

function recentDateKeys(nowMs: number, keepDays: number): Set<string> {
  const validDates = new Set<string>();
  for (let i = 0; i < keepDays; i++) {
    validDates.add(formatLocalDate(addLocalDays(nowMs, -i)));
  }
  return validDates;
}

/**
 * Keep only the most recent `keepDays` calendar days in local history.
 */
export function pruneOldDays(
  days: Record<string, BrowserUsageDay>,
  nowMs: number,
  keepDays = LOCAL_HISTORY_DAYS
): Record<string, BrowserUsageDay> {
  const validDates = recentDateKeys(nowMs, keepDays);
  const out: Record<string, BrowserUsageDay> = {};
  for (const [key, day] of Object.entries(days)) {
    if (validDates.has(key)) {
      out[key] = day;
    }
  }
  return out;
}

/**
 * Keep only the most recent `keepDays` calendar days of pending relay deltas.
 * Mirrors `pruneOldDays` so unsynced deltas older than the local-history
 * window are dropped instead of being stored or pushed forever.
 */
export function pruneOldPendingDeltas(
  pendingDeltas: Record<string, PendingDeltas>,
  nowMs: number,
  keepDays = LOCAL_HISTORY_DAYS
): Record<string, PendingDeltas> {
  const validDates = recentDateKeys(nowMs, keepDays);
  const out: Record<string, PendingDeltas> = {};
  for (const [key, pending] of Object.entries(pendingDeltas)) {
    if (validDates.has(key)) {
      out[key] = pending;
    }
  }
  return out;
}

export function pruneExpiredBypasses(
  bypasses: readonly ActiveBypass[],
  nowMs: number
): ActiveBypass[] {
  return bypasses.filter((b) => b.expiresAtMs > nowMs);
}

/**
 * Cap a per-day domain stats map to at most `limit` (80) domains by seconds descending,
 * always preserving `preserveDomain` if present so active updates aren't dropped on insert.
 */
export function capDomainStats(
  stats: Record<string, DomainUsageStat>,
  limit = MAX_DOMAINS_PER_DAY,
  preserveDomain?: string
): Record<string, DomainUsageStat> {
  const entries = Object.entries(stats);
  if (entries.length <= limit) {
    return stats;
  }

  entries.sort(
    ([da, sa], [db, sb]) =>
      sb.seconds - sa.seconds ||
      sb.blocked - sa.blocked ||
      sb.visits - sa.visits ||
      da.localeCompare(db)
  );

  const kept: Array<[string, DomainUsageStat]> = [];
  const hasPreserved = Boolean(preserveDomain && stats[preserveDomain]);

  if (hasPreserved && preserveDomain) {
    const topWithoutPreserved = entries.filter(([d]) => d !== preserveDomain).slice(0, Math.max(0, limit - 1));
    kept.push(...topWithoutPreserved);
    if (kept.length < limit) {
      kept.push([preserveDomain, stats[preserveDomain]]);
    }
  } else {
    kept.push(...entries.slice(0, limit));
  }

  const out: Record<string, DomainUsageStat> = {};
  for (const [domain, stat] of kept) {
    out[domain] = stat;
  }
  return out;
}

export interface FlushSegment {
  /** Local calendar date (YYYY-MM-DD) the segment belongs to. */
  dateKey: string;
  /** Local hour-of-day ("0".."23") the segment belongs to. */
  hourKey: string;
  /** Whole seconds credited to this segment. */
  seconds: number;
}

/** Next local midnight strictly after `ms` (handles DST via Date fields). */
export function nextLocalMidnightMs(ms: number): number {
  const d = new Date(ms);
  return new Date(d.getFullYear(), d.getMonth(), d.getDate() + 1).getTime();
}

/**
 * Split the interval ending at `endMs` (length `totalSec` whole seconds)
 * across local hour/day boundaries, oldest segment first. Segments are
 * anchored at `endMs` so their lengths sum exactly to `totalSec` and the
 * final segment ends at `endMs`; each earlier segment ends at the local
 * hour boundary before it. A session flushed just after midnight therefore
 * credits its pre-midnight seconds to the previous day/hour instead of
 * crediting everything to `nowMs`.
 */
export function splitFlushSegments(endMs: number, totalSec: number): FlushSegment[] {
  if (!Number.isFinite(totalSec) || totalSec <= 0) return [];
  const segments: FlushSegment[] = [];
  let remainingSec = Math.floor(totalSec);
  let segmentEndMs = endMs;
  while (remainingSec > 0) {
    const endDate = new Date(segmentEndMs);
    const hourStartMs = new Date(
      endDate.getFullYear(),
      endDate.getMonth(),
      endDate.getDate(),
      endDate.getHours()
    ).getTime();
    const capacitySec = Math.floor((segmentEndMs - hourStartMs) / 1000);
    if (capacitySec === 0) {
      // Segment ends exactly on an hour boundary: step into the previous
      // hour (last millisecond) and split there instead.
      segmentEndMs = hourStartMs - 1;
      continue;
    }
    const segSec = Math.min(capacitySec, remainingSec);
    const segStartMs = segmentEndMs - segSec * 1000;
    const segDate = new Date(segStartMs);
    // When segSec < capacitySec the segment starts mid-hour in the same
    // hour as its end; when it fills the hour, segStartMs is the hour
    // start. Either way segStartMs's local date/hour own the segment —
    // except a segment ending exactly at midnight, whose start falls in
    // the previous day's last hour, which is exactly what we want.
    segments.push({
      dateKey: formatLocalDate(segStartMs),
      hourKey: String(segDate.getHours()),
      seconds: segSec,
    });
    remainingSec -= segSec;
    segmentEndMs = segStartMs;
  }
  segments.reverse();
  return segments;
}

export interface FlushResult {
  localDays: Record<string, BrowserUsageDay>;
  pendingDeltas: Record<string, PendingDeltas>;
  session: ActiveSession | null;
  flushedSec: number;
}

/**
 * Flush active foreground dwell seconds into local history and pending relay deltas.
 * Caps any single tick flush at `MAX_TICK_FLUSH_SEC` (300s) and ignores `ignoredDomains`.
 */
export function flushSessionSeconds(
  localDays: Record<string, BrowserUsageDay>,
  pendingDeltas: Record<string, PendingDeltas>,
  session: ActiveSession | null,
  nowMs: number,
  settings: ExtensionSettings
): FlushResult {
  if (!session) {
    return {
      localDays,
      pendingDeltas: pruneOldPendingDeltas(pendingDeltas, nowMs),
      session: null,
      flushedSec: 0,
    };
  }

  if (nowMs < session.lastTickMs) {
    return {
      localDays,
      pendingDeltas: pruneOldPendingDeltas(pendingDeltas, nowMs),
      session: { ...session, lastTickMs: nowMs },
      flushedSec: 0,
    };
  }

  if (isDomainIgnored(session.domain, settings)) {
    return {
      localDays,
      pendingDeltas: pruneOldPendingDeltas(pendingDeltas, nowMs),
      session: { ...session, lastTickMs: nowMs },
      flushedSec: 0,
    };
  }

  const rawSec = Math.floor((nowMs - session.lastTickMs) / 1000);
  if (rawSec <= 0) {
    return {
      localDays,
      pendingDeltas: pruneOldPendingDeltas(pendingDeltas, nowMs),
      session,
      flushedSec: 0,
    };
  }

  const flushedSec = Math.min(MAX_TICK_FLUSH_SEC, rawSec);
  const nextTickMs =
    rawSec >= MAX_TICK_FLUSH_SEC ? nowMs : session.lastTickMs + flushedSec * 1000;

  const category = classifyDomain(session.domain, settings);

  // Split at local hour/midnight boundaries so seconds elapsed before
  // midnight are credited to the start day/hour, not all to nowMs.
  const segments = splitFlushSegments(nowMs, flushedSec);
  const nextDays: Record<string, BrowserUsageDay> = { ...localDays };
  const nextPending: Record<string, PendingDeltas> = { ...pendingDeltas };

  for (const segment of segments) {
    const day = cloneDay(nextDays[segment.dateKey], segment.dateKey);
    const existingStat = day.by_domain[session.domain] ?? {
      category,
      seconds: 0,
      visits: 0,
      blocked: 0,
    };
    day.by_domain[session.domain] = {
      category,
      seconds: existingStat.seconds + segment.seconds,
      visits: existingStat.visits,
      blocked: existingStat.blocked,
    };

    if (isProductiveCategory(category)) {
      day.hourly_study_sec = day.hourly_study_sec ?? {};
      day.hourly_study_sec[segment.hourKey] =
        (day.hourly_study_sec[segment.hourKey] ?? 0) + segment.seconds;
    } else if (category === "distraction") {
      day.hourly_dist_sec = day.hourly_dist_sec ?? {};
      day.hourly_dist_sec[segment.hourKey] =
        (day.hourly_dist_sec[segment.hourKey] ?? 0) + segment.seconds;
    }
    day.by_domain = capDomainStats(day.by_domain, MAX_DOMAINS_PER_DAY, session.domain);
    nextDays[segment.dateKey] = day;

    const pending = clonePending(nextPending[segment.dateKey], segment.dateKey);
    const pStat = pending.deltas[session.domain] ?? {
      category,
      seconds: 0,
      visits: 0,
      blocked: 0,
    };
    pending.deltas[session.domain] = {
      category,
      seconds: pStat.seconds + segment.seconds,
      visits: pStat.visits,
      blocked: pStat.blocked,
    };

    if (isProductiveCategory(category)) {
      pending.hourly_study_sec[segment.hourKey] =
        (pending.hourly_study_sec[segment.hourKey] ?? 0) + segment.seconds;
    } else if (category === "distraction") {
      pending.hourly_dist_sec[segment.hourKey] =
        (pending.hourly_dist_sec[segment.hourKey] ?? 0) + segment.seconds;
    }
    pending.deltas = capDomainStats(pending.deltas, MAX_DOMAINS_PER_DAY, session.domain);
    nextPending[segment.dateKey] = pending;
  }

  return {
    localDays: pruneOldDays(nextDays, nowMs),
    pendingDeltas: pruneOldPendingDeltas(nextPending, nowMs),
    session: { ...session, category, lastTickMs: nextTickMs },
    flushedSec,
  };
}

export function recordDomainVisit(
  localDays: Record<string, BrowserUsageDay>,
  pendingDeltas: Record<string, PendingDeltas>,
  domain: string,
  settings: ExtensionSettings,
  nowMs: number
): { localDays: Record<string, BrowserUsageDay>; pendingDeltas: Record<string, PendingDeltas> } {
  if (!domain || isDomainIgnored(domain, settings)) {
    return { localDays, pendingDeltas: pruneOldPendingDeltas(pendingDeltas, nowMs) };
  }
  const dateKey = formatLocalDate(nowMs);
  const category = classifyDomain(domain, settings);

  const day = cloneDay(localDays[dateKey], dateKey);
  const stat = day.by_domain[domain] ?? { category, seconds: 0, visits: 0, blocked: 0 };
  day.by_domain[domain] = { ...stat, category, visits: stat.visits + 1 };
  day.by_domain = capDomainStats(day.by_domain, MAX_DOMAINS_PER_DAY, domain);

  const pending = clonePending(pendingDeltas[dateKey], dateKey);
  const pStat = pending.deltas[domain] ?? { category, seconds: 0, visits: 0, blocked: 0 };
  pending.deltas[domain] = { ...pStat, category, visits: pStat.visits + 1 };
  pending.deltas = capDomainStats(pending.deltas, MAX_DOMAINS_PER_DAY, domain);

  return {
    localDays: pruneOldDays({ ...localDays, [dateKey]: day }, nowMs),
    pendingDeltas: pruneOldPendingDeltas({ ...pendingDeltas, [dateKey]: pending }, nowMs),
  };
}

export function recordDomainBlocked(
  localDays: Record<string, BrowserUsageDay>,
  pendingDeltas: Record<string, PendingDeltas>,
  domain: string,
  settings: ExtensionSettings,
  nowMs: number
): { localDays: Record<string, BrowserUsageDay>; pendingDeltas: Record<string, PendingDeltas> } {
  if (!domain || isDomainIgnored(domain, settings)) {
    return { localDays, pendingDeltas: pruneOldPendingDeltas(pendingDeltas, nowMs) };
  }
  const dateKey = formatLocalDate(nowMs);
  const category = classifyDomain(domain, settings);

  const day = cloneDay(localDays[dateKey], dateKey);
  const stat = day.by_domain[domain] ?? { category, seconds: 0, visits: 0, blocked: 0 };
  day.by_domain[domain] = { ...stat, category, blocked: stat.blocked + 1 };
  day.by_domain = capDomainStats(day.by_domain, MAX_DOMAINS_PER_DAY, domain);
  day.blocked_attempts += 1;

  const pending = clonePending(pendingDeltas[dateKey], dateKey);
  const pStat = pending.deltas[domain] ?? { category, seconds: 0, visits: 0, blocked: 0 };
  pending.deltas[domain] = { ...pStat, category, blocked: pStat.blocked + 1 };
  pending.deltas = capDomainStats(pending.deltas, MAX_DOMAINS_PER_DAY, domain);
  pending.blocked_attempts += 1;

  return {
    localDays: pruneOldDays({ ...localDays, [dateKey]: day }, nowMs),
    pendingDeltas: pruneOldPendingDeltas({ ...pendingDeltas, [dateKey]: pending }, nowMs),
  };
}

export function recordDomainBypass(
  localDays: Record<string, BrowserUsageDay>,
  pendingDeltas: Record<string, PendingDeltas>,
  domain: string,
  reason: string,
  minutes: number,
  browser: BrowserName,
  nowMs: number,
  settings: Pick<ExtensionSettings, "ignoredDomains"> = { ignoredDomains: [] }
): { localDays: Record<string, BrowserUsageDay>; pendingDeltas: Record<string, PendingDeltas> } {
  if (!domain || isDomainIgnored(domain, settings)) {
    return { localDays, pendingDeltas: pruneOldPendingDeltas(pendingDeltas, nowMs) };
  }
  const dateKey = formatLocalDate(nowMs);
  const entry: BrowserBypassLog = {
    at: formatLocalDateTime(nowMs),
    domain,
    reason: reason.trim().slice(0, 120),
    min: minutes,
    browser,
  };

  const day = cloneDay(localDays[dateKey], dateKey);
  day.bypasses += 1;
  day.bypass_logs = [...(day.bypass_logs ?? []), entry].slice(-MAX_BYPASS_LOGS_PER_DAY);

  const pending = clonePending(pendingDeltas[dateKey], dateKey);
  pending.bypasses += 1;
  pending.bypass_logs = [...pending.bypass_logs, entry].slice(-MAX_BYPASS_LOGS_PER_DAY);

  return {
    localDays: pruneOldDays({ ...localDays, [dateKey]: day }, nowMs),
    pendingDeltas: pruneOldPendingDeltas({ ...pendingDeltas, [dateKey]: pending }, nowMs),
  };
}
