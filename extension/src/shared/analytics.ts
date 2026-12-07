import { addLocalDays, formatLocalDate } from "./tracker";
import type {
  BrowserInsights,
  BrowserUsageDay,
  DomainCategory,
  DomainInsightItem,
} from "./types";

function isProductive(cat: DomainCategory): boolean {
  return cat === "study" || cat === "research" || cat === "reference";
}

function formatHourRange(h: number): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${pad(h)}:00`;
}

function buildInsightMessages(params: {
  todayStudyMin: number;
  todayDistMin: number;
  todayScore: number | null;
  weekStudyMin: number;
  weekDistMin: number;
  weekScore: number | null;
  blockedToday: number;
  blockedWeek: number;
  bypassesWeek: number;
  topStudy: DomainInsightItem[];
  topDistraction: DomainInsightItem[];
  peakFocusHours: number[];
  peakDistHours: number[];
}): string[] {
  const out: string[] = [];

  if (params.todayScore !== null) {
    if (params.todayDistMin === 0) {
      out.push(
        `Clean focus today: ${params.todayStudyMin}m on study sites with zero distraction time.`
      );
    } else {
      out.push(
        `Today's focus score is ${params.todayScore}% (${params.todayStudyMin}m study vs ${params.todayDistMin}m distraction).`
      );
    }
  } else if (params.weekScore !== null) {
    out.push(
      `7-day focus score is ${params.weekScore}% (${params.weekStudyMin}m study vs ${params.weekDistMin}m distraction).`
    );
  }

  if (params.blockedToday > 0) {
    out.push(
      `Focus Guard blocked ${params.blockedToday} distraction attempt${params.blockedToday === 1 ? "" : "s"} today.`
    );
  } else if (params.blockedWeek > 0) {
    out.push(
      `Focus Guard blocked ${params.blockedWeek} distraction attempt${params.blockedWeek === 1 ? "" : "s"} over the last 7 days.`
    );
  }

  if (params.topDistraction.length > 0) {
    const top = params.topDistraction[0];
    const extra = top.blocked ? `, ${top.blocked} blocked` : "";
    out.push(`Top distraction trigger: ${top.domain} (${top.minutes}m${extra}).`);
  } else if (params.topStudy.length > 0) {
    const top = params.topStudy[0];
    out.push(`Most-used study site this week: ${top.domain} (${top.minutes}m).`);
  }

  if (params.peakDistHours.length > 0) {
    out.push(
      `Distractions peak around ${params.peakDistHours.slice(0, 2).map(formatHourRange).join(", ")} — keep Study Blocks armed then.`
    );
  } else if (params.peakFocusHours.length > 0) {
    out.push(
      `Peak study hours this week: ${params.peakFocusHours.slice(0, 2).map(formatHourRange).join(", ")}.`
    );
  }

  if (params.bypassesWeek >= 3) {
    out.push(
      `${params.bypassesWeek} temporary bypasses used this week — consider shortening bypass time or staying on study tabs.`
    );
  }

  if (out.length === 0) {
    out.push(
      "Keep browsing or start a Study Flow block to build your personal focus insights."
    );
  }

  return out;
}

/**
 * Compute daily & 7-day focus insights from local `BrowserUsageDay` records.
 */
export function computeInsights(
  days: Record<string, BrowserUsageDay> | null | undefined,
  nowMs: number = Date.now()
): BrowserInsights {
  const safeDays = days ?? {};
  const todayKey = formatLocalDate(nowMs);
  const weekKeys: string[] = [];
  for (let i = 6; i >= 0; i--) {
    weekKeys.push(formatLocalDate(addLocalDays(nowMs, -i)));
  }

  let todayStudySec = 0;
  let todayDistSec = 0;
  let todayNeutralSec = 0;
  let blockedToday = 0;
  let bypassesToday = 0;

  const todayDay = safeDays[todayKey];
  if (todayDay) {
    blockedToday = todayDay.blocked_attempts ?? 0;
    bypassesToday = todayDay.bypasses ?? 0;
    for (const stat of Object.values(todayDay.by_domain ?? {})) {
      const sec = Math.max(0, stat.seconds ?? 0);
      if (isProductive(stat.category)) {
        todayStudySec += sec;
      } else if (stat.category === "distraction") {
        todayDistSec += sec;
      } else {
        todayNeutralSec += sec;
      }
    }
  }

  let weekStudySec = 0;
  let weekDistSec = 0;
  let blockedWeek = 0;
  let bypassesWeek = 0;

  const hourlyStudySec = new Array<number>(24).fill(0);
  const hourlyDistSec = new Array<number>(24).fill(0);

  const domainMap = new Map<
    string,
    { seconds: number; blocked: number; category: DomainCategory }
  >();

  for (const key of weekKeys) {
    const day = safeDays[key];
    if (!day) continue;

    blockedWeek += day.blocked_attempts ?? 0;
    bypassesWeek += day.bypasses ?? 0;

    for (const [domain, stat] of Object.entries(day.by_domain ?? {})) {
      const sec = Math.max(0, stat.seconds ?? 0);
      const blk = Math.max(0, stat.blocked ?? 0);
      if (isProductive(stat.category)) {
        weekStudySec += sec;
      } else if (stat.category === "distraction") {
        weekDistSec += sec;
      }
      const prev = domainMap.get(domain);
      domainMap.set(domain, {
        seconds: (prev?.seconds ?? 0) + sec,
        blocked: (prev?.blocked ?? 0) + blk,
        category: stat.category,
      });
    }

    for (const [hKey, sec] of Object.entries(day.hourly_study_sec ?? {})) {
      const h = Number.parseInt(hKey, 10);
      if (Number.isInteger(h) && h >= 0 && h < 24 && sec > 0) {
        hourlyStudySec[h] += sec;
      }
    }

    for (const [hKey, sec] of Object.entries(day.hourly_dist_sec ?? {})) {
      const h = Number.parseInt(hKey, 10);
      if (Number.isInteger(h) && h >= 0 && h < 24 && sec > 0) {
        hourlyDistSec[h] += sec;
      }
    }
  }

  const todayStudyMin = Math.round(todayStudySec / 60);
  const todayDistMin = Math.round(todayDistSec / 60);
  const todayNeutralMin = Math.round(todayNeutralSec / 60);
  const activeTodaySec = todayStudySec + todayDistSec;
  const todayFocusScore =
    activeTodaySec > 0 ? Math.round((todayStudySec * 100) / activeTodaySec) : null;

  const weekStudyMin = Math.round(weekStudySec / 60);
  const weekDistMin = Math.round(weekDistSec / 60);
  const activeWeekSec = weekStudySec + weekDistSec;
  const weekFocusScore =
    activeWeekSec > 0 ? Math.round((weekStudySec * 100) / activeWeekSec) : null;

  const studyItems: Array<DomainInsightItem & { _sec: number }> = [];
  const distItems: Array<DomainInsightItem & { _sec: number }> = [];

  for (const [domain, info] of domainMap.entries()) {
    const minutes = Math.round(info.seconds / 60);
    if (isProductive(info.category)) {
      if (minutes > 0) {
        studyItems.push({
          domain,
          minutes,
          category: info.category,
          _sec: info.seconds,
        });
      }
    } else if (info.category === "distraction") {
      if (minutes > 0 || info.blocked > 0) {
        distItems.push({
          domain,
          minutes,
          category: "distraction",
          blocked: info.blocked,
          _sec: info.seconds,
        });
      }
    }
  }

  studyItems.sort((a, b) => b._sec - a._sec || a.domain.localeCompare(b.domain));
  distItems.sort(
    (a, b) =>
      b._sec - a._sec || (b.blocked ?? 0) - (a.blocked ?? 0) || a.domain.localeCompare(b.domain)
  );

  const topStudyDomains: DomainInsightItem[] = studyItems
    .slice(0, 8)
    .map(({ _sec: _omit, ...item }) => item);
  const topDistractionDomains: DomainInsightItem[] = distItems
    .slice(0, 8)
    .map(({ _sec: _omit, ...item }) => item);

  const hourlyStudyMin = hourlyStudySec.map((s) => Math.round(s / 60));
  const hourlyDistractionMin = hourlyDistSec.map((s) => Math.round(s / 60));

  const peakFocusHours = hourlyStudyMin
    .map((m, h) => ({ m, h, s: hourlyStudySec[h] }))
    .filter((x) => x.m > 0)
    .sort((a, b) => b.s - a.s || a.h - b.h)
    .slice(0, 3)
    .map((x) => x.h);

  const peakDistractionHours = hourlyDistractionMin
    .map((m, h) => ({ m, h, s: hourlyDistSec[h] }))
    .filter((x) => x.m > 0)
    .sort((a, b) => b.s - a.s || a.h - b.h)
    .slice(0, 3)
    .map((x) => x.h);

  const insights = buildInsightMessages({
    todayStudyMin,
    todayDistMin,
    todayScore: todayFocusScore,
    weekStudyMin,
    weekDistMin,
    weekScore: weekFocusScore,
    blockedToday,
    blockedWeek,
    bypassesWeek,
    topStudy: topStudyDomains,
    topDistraction: topDistractionDomains,
    peakFocusHours,
    peakDistHours: peakDistractionHours,
  });

  return {
    today_study_min: todayStudyMin,
    today_distraction_min: todayDistMin,
    today_neutral_min: todayNeutralMin,
    today_focus_score: todayFocusScore,
    week_study_min: weekStudyMin,
    week_distraction_min: weekDistMin,
    week_focus_score: weekFocusScore,
    blocked_today: blockedToday,
    blocked_week: blockedWeek,
    bypasses_today: bypassesToday,
    bypasses_week: bypassesWeek,
    top_study_domains: topStudyDomains,
    top_distraction_domains: topDistractionDomains,
    peak_focus_hours: peakFocusHours,
    peak_distraction_hours: peakDistractionHours,
    hourly_study_min: hourlyStudyMin,
    hourly_distraction_min: hourlyDistractionMin,
    insights,
  };
}
