import { h } from "./dom";
import { addDays, fmtDate, pad } from "../core/time";
import type {
  BrowserFocusConfig,
  BrowserInsights,
  BrowserUsage,
  DomainInsightItem,
  FocusMode,
  State,
} from "../core/types";

export interface ExtensionSheetDeps {
  sheet: (
    title: string,
    body: Node,
    opts?: { wide?: boolean; className?: string; focusSelector?: string; locked?: boolean; onClose?: () => void }
  ) => () => void;
  toast: (text: string, tone?: "ok" | "warn" | "info", ms?: number, action?: { label: string; run: () => void }) => void;
  api: <T = unknown>(path: string, body?: unknown) => Promise<T>;
  state?: State;
  onSaved?: () => void;
}

interface BrowserUsageGetResponse {
  ok?: boolean;
  usage?: BrowserUsage;
  insights?: BrowserInsights;
}

interface BrowserUsagePostResponse {
  ok?: boolean;
  config?: BrowserFocusConfig;
  insights?: BrowserInsights;
}

const VALID_MODES = new Set<FocusMode>(["study_blocks", "strict_study", "always", "off"]);

const DEFAULT_CONFIG: BrowserFocusConfig = {
  mode: "study_blocks",
  blocklist: [],
  allowlist: [],
  block_yt_shorts: true,
  block_youtube_all: false,
};

/** Normalize user-entered domain list (comma or newline separated) into clean hostnames only. */
export function parseDomainList(raw: string): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const part of raw.split(/[\n,\s]+/)) {
    let s = part.trim().toLowerCase();
    if (!s) continue;
    s = s.replace(/^[a-z][a-z0-9+.-]*:\/\//, "");
    s = s.split(/[/?#]/)[0] ?? "";
    s = s.split(":")[0] ?? "";
    s = s.replace(/^www\./, "").replace(/^\.+|\.+$/g, "");
    if (!s || s.length > 253 || !s.includes(".") || s.includes("..")) continue;
    if (!/^[a-z0-9.-]+$/.test(s)) continue;
    if (s === "localhost" || s.endsWith(".local")) continue;
    if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(s)) continue;
    if (!seen.has(s)) {
      seen.add(s);
      out.push(s);
    }
  }
  return out;
}

function normalizeConfig(raw?: Partial<BrowserFocusConfig> | null): BrowserFocusConfig {
  const hasMode = !!raw?.mode && VALID_MODES.has(raw.mode);
  const configured = hasMode || !!raw?.updated_at;
  return {
    mode: hasMode ? raw!.mode! : "study_blocks",
    blocklist: Array.isArray(raw?.blocklist) ? raw!.blocklist.filter((x): x is string => typeof x === "string") : [],
    allowlist: Array.isArray(raw?.allowlist) ? raw!.allowlist.filter((x): x is string => typeof x === "string") : [],
    block_yt_shorts: configured ? Boolean(raw?.block_yt_shorts) : DEFAULT_CONFIG.block_yt_shorts,
    block_youtube_all: Boolean(raw?.block_youtube_all),
    updated_at: raw?.updated_at,
  };
}

function normalizeHoursArray(arr?: number[] | null): number[] {
  const out = Array<number>(24).fill(0);
  if (!Array.isArray(arr)) return out;
  for (let i = 0; i < 24; i++) {
    out[i] = Math.max(0, Math.round(Number(arr[i]) || 0));
  }
  return out;
}

function normalizeInsights(raw?: Partial<BrowserInsights> | null): BrowserInsights {
  return {
    today_study_min: Math.max(0, Number(raw?.today_study_min) || 0),
    today_distraction_min: Math.max(0, Number(raw?.today_distraction_min) || 0),
    today_neutral_min: Math.max(0, Number(raw?.today_neutral_min) || 0),
    today_focus_score: typeof raw?.today_focus_score === "number" ? raw.today_focus_score : null,
    week_study_min: Math.max(0, Number(raw?.week_study_min) || 0),
    week_distraction_min: Math.max(0, Number(raw?.week_distraction_min) || 0),
    week_focus_score: typeof raw?.week_focus_score === "number" ? raw.week_focus_score : null,
    blocked_today: Math.max(0, Number(raw?.blocked_today) || 0),
    blocked_week: Math.max(0, Number(raw?.blocked_week) || 0),
    bypasses_today: Math.max(0, Number(raw?.bypasses_today) || 0),
    bypasses_week: Math.max(0, Number(raw?.bypasses_week) || 0),
    top_study_domains: Array.isArray(raw?.top_study_domains) ? raw.top_study_domains : [],
    top_distraction_domains: Array.isArray(raw?.top_distraction_domains) ? raw.top_distraction_domains : [],
    peak_focus_hours: Array.isArray(raw?.peak_focus_hours) ? raw.peak_focus_hours : [],
    peak_distraction_hours: Array.isArray(raw?.peak_distraction_hours) ? raw.peak_distraction_hours : [],
    hourly_study_min: normalizeHoursArray(raw?.hourly_study_min),
    hourly_distraction_min: normalizeHoursArray(raw?.hourly_distraction_min),
    insights: Array.isArray(raw?.insights) ? raw.insights.filter((x): x is string => typeof x === "string") : [],
  };
}

/** Local fallback computation of BrowserInsights when offline or when server only provides raw usage. */
export function computeLocalBrowserInsights(usage?: BrowserUsage | null, now = new Date()): BrowserInsights {
  const days = usage?.days ?? {};
  const todayKey = fmtDate(now);
  const today = days[todayKey];

  let todayStudySec = 0;
  let todayDistSec = 0;
  let todayNeutralSec = 0;
  for (const stat of Object.values(today?.by_domain ?? {})) {
    if (!stat) continue;
    const sec = Math.max(0, Number(stat.seconds) || 0);
    if (stat.category === "study" || stat.category === "research" || stat.category === "reference") todayStudySec += sec;
    else if (stat.category === "distraction") todayDistSec += sec;
    else todayNeutralSec += sec;
  }

  let weekStudySec = 0;
  let weekDistSec = 0;
  let blockedWeek = 0;
  let bypassesWeek = 0;
  const studyMap = new Map<string, { sec: number; cat: DomainInsightItem["category"] }>();
  const distMap = new Map<string, { sec: number; blocked: number }>();
  const hourlyStudySec = Array<number>(24).fill(0);
  const hourlyDistSec = Array<number>(24).fill(0);

  for (let i = 0; i < 7; i++) {
    const day = days[fmtDate(addDays(now, -i))];
    if (!day) continue;
    blockedWeek += Math.max(0, Number(day.blocked_attempts) || 0);
    bypassesWeek += Math.max(0, Number(day.bypasses) || 0);

    for (const [domain, stat] of Object.entries(day.by_domain ?? {})) {
      if (!stat) continue;
      const sec = Math.max(0, Number(stat.seconds) || 0);
      const blk = Math.max(0, Number(stat.blocked) || 0);
      if (stat.category === "study" || stat.category === "research" || stat.category === "reference") {
        weekStudySec += sec;
        const prev = studyMap.get(domain);
        studyMap.set(domain, { sec: (prev?.sec ?? 0) + sec, cat: stat.category });
      } else if (stat.category === "distraction") {
        weekDistSec += sec;
        const prev = distMap.get(domain);
        distMap.set(domain, { sec: (prev?.sec ?? 0) + sec, blocked: (prev?.blocked ?? 0) + blk });
      }
    }

    for (const [src, dst] of [[day.hourly_study_sec, hourlyStudySec], [day.hourly_dist_sec, hourlyDistSec]] as const) {
      for (const [hrKey, rawSec] of Object.entries(src ?? {})) {
        const hr = Number(hrKey);
        if (Number.isInteger(hr) && hr >= 0 && hr < 24) dst[hr] += Math.max(0, Number(rawSec) || 0);
      }
    }
  }

  const pickPeak = (arr: number[]): number[] => {
    const maxSec = Math.max(...arr);
    if (maxSec <= 0) return [];
    const minKeep = maxSec >= 60 ? Math.max(60, maxSec * 0.35) : 1;
    return arr
      .map((sec, hr) => ({ hr, sec }))
      .filter((x) => x.sec >= minKeep)
      .sort((a, b) => b.sec - a.sec || a.hr - b.hr)
      .slice(0, 3)
      .map((x) => x.hr)
      .sort((a, b) => a - b);
  };

  const topStudy: DomainInsightItem[] = [...studyMap.entries()]
    .filter(([, v]) => v.sec > 0)
    .sort((a, b) => b[1].sec - a[1].sec || a[0].localeCompare(b[0]))
    .slice(0, 5)
    .map(([domain, v]) => ({ domain, minutes: Math.round(v.sec / 60), category: v.cat }));

  const topDist: DomainInsightItem[] = [...distMap.entries()]
    .filter(([, v]) => v.sec > 0 || v.blocked > 0)
    .sort((a, b) => b[1].sec - a[1].sec || b[1].blocked - a[1].blocked || a[0].localeCompare(b[0]))
    .slice(0, 5)
    .map(([domain, v]) => ({ domain, minutes: Math.round(v.sec / 60), category: "distraction", blocked: v.blocked || undefined }));

  const score = (s: number, d: number) => (s + d > 0 ? Math.round((s / (s + d)) * 100) : null);
  const peakFocusHours = pickPeak(hourlyStudySec);
  const peakDistHours = pickPeak(hourlyDistSec);
  const weekScore = score(weekStudySec, weekDistSec);

  const insights: string[] = [];
  if (weekScore !== null) {
    insights.push(
      weekScore >= 80
        ? `Strong 7-day focus ratio (${weekScore}%) across your tracked browsing.`
        : `7-day focus score is ${weekScore}% — tightening Focus Guard rules can reclaim distraction time.`,
    );
  }
  if (topDist.length > 0 && topDist[0].minutes > 0) {
    insights.push(`Top distraction source this week: ${topDist[0].domain} (${topDist[0].minutes} min).`);
  }
  if (peakDistHours.length > 0) {
    insights.push(`Distractions peak around ${peakDistHours.map((hr) => `${pad(hr)}:00`).join(", ")}.`);
  }
  if (blockedWeek > 0) {
    insights.push(`Focus Guard blocked ${blockedWeek} distracting visit${blockedWeek === 1 ? "" : "s"} this week (${bypassesWeek} bypass${bypassesWeek === 1 ? "" : "es"}).`);
  }

  return {
    today_study_min: Math.round(todayStudySec / 60),
    today_distraction_min: Math.round(todayDistSec / 60),
    today_neutral_min: Math.round(todayNeutralSec / 60),
    today_focus_score: score(todayStudySec, todayDistSec),
    week_study_min: Math.round(weekStudySec / 60),
    week_distraction_min: Math.round(weekDistSec / 60),
    week_focus_score: weekScore,
    blocked_today: Math.max(0, Number(today?.blocked_attempts) || 0),
    blocked_week: blockedWeek,
    bypasses_today: Math.max(0, Number(today?.bypasses) || 0),
    bypasses_week: bypassesWeek,
    top_study_domains: topStudy,
    top_distraction_domains: topDist,
    peak_focus_hours: peakFocusHours,
    peak_distraction_hours: peakDistHours,
    hourly_study_min: hourlyStudySec.map((s) => Math.round(s / 60)),
    hourly_distraction_min: hourlyDistSec.map((s) => Math.round(s / 60)),
    insights,
  };
}

const fmtHours = (minutes: number): string => `${(minutes / 60).toFixed(1)} h`;
const fmtMinCompact = (minutes: number): string => (minutes >= 60 ? fmtHours(minutes) : `${minutes} m`);

function statCard(label: string, value: string, sub: string, extra?: HTMLElement): HTMLElement {
  return h("div", { class: "ext-stat-card" },
    h("span", { class: "ext-stat-label" }, label),
    h("strong", { class: "ext-stat-value" }, value),
    ...(extra ? [extra] : []),
    h("small", { class: "muted" }, sub));
}

function fmtHourList(hours: number[]): string {
  if (!hours.length) return "—";
  return hours.map((hr) => `${pad(hr)}:00`).join(", ");
}

function buildDomainBars(
  items: DomainInsightItem[],
  tone: "study" | "dist",
  emptyText: string,
): HTMLElement {
  if (!items.length) {
    return h("p", { class: "muted small" }, emptyText);
  }
  const maxMin = Math.max(1, ...items.map((x) => x.minutes));
  return h("ul", { class: "ext-domain-list" },
    items.map((item) => {
      const pct = item.minutes > 0 ? Math.max(6, Math.round((item.minutes / maxMin) * 100)) : 4;
      const meta = tone === "dist" && item.blocked
        ? `${fmtMinCompact(item.minutes)} · ${item.blocked} blocked`
        : `${fmtMinCompact(item.minutes)}${item.category && item.category !== "distraction" ? ` · ${item.category}` : ""}`;
      return h("li", { class: "ext-domain-row" },
        h("div", { class: "ext-domain-head" },
          h("span", { class: "ext-domain-name" }, item.domain),
          h("span", { class: "ext-domain-val" }, meta)),
        h("div", { class: `ext-bar ${tone}` },
          h("i", { style: `width:${pct}%` })));
    }));
}

function buildHourlyStrip(insights: BrowserInsights): HTMLElement {
  const study = insights.hourly_study_min;
  const dist = insights.hourly_distraction_min;
  const maxVal = Math.max(0, ...study, ...dist);
  const peakFocus = new Set(insights.peak_focus_hours);
  const peakDist = new Set(insights.peak_distraction_hours);

  const cols = Array.from({ length: 24 }, (_, hr) => {
    const sMin = study[hr] ?? 0;
    const dMin = dist[hr] ?? 0;
    const sPct = maxVal > 0 && sMin > 0 ? Math.max(8, Math.round((sMin / maxVal) * 100)) : 0;
    const dPct = maxVal > 0 && dMin > 0 ? Math.max(8, Math.round((dMin / maxVal) * 100)) : 0;
    const cls = [
      "ext-hour-col",
      peakFocus.has(hr) ? "peak-focus" : "",
      peakDist.has(hr) ? "peak-dist" : "",
    ].filter(Boolean).join(" ");
    const label = `${pad(hr)}:00 — ${sMin}m study, ${dMin}m distraction`;
    return h("div", { class: cls, title: label, "aria-label": label },
      h("div", { class: "ext-hour-bars" },
        h("span", { class: "ext-hour-bar study", style: `height:${sPct}%` }),
        h("span", { class: "ext-hour-bar dist", style: `height:${dPct}%` })),
      h("span", { class: "ext-hour-lbl" }, hr % 6 === 0 || hr === 23 ? pad(hr) : ""));
  });

  return h("div", { class: "ext-card ext-hourly-card" },
    h("div", { class: "ext-section-head" },
      h("h4", null, "24-hour focus vs. distraction"),
      h("div", { class: "ext-peak-tags" },
        h("span", { class: "ext-tag ok" }, `Peak focus: ${fmtHourList(insights.peak_focus_hours)}`),
        h("span", { class: "ext-tag warn" }, `Peak distraction: ${fmtHourList(insights.peak_distraction_hours)}`))),
    maxVal === 0
      ? h("p", { class: "muted small" }, "No hourly browsing activity recorded yet for the last 7 days.")
      : null,
    h("div", { class: "ext-hourly-grid", role: "img", "aria-label": "24 hour focus and distraction chart" }, cols),
    h("div", { class: "ext-legend small muted" },
      h("span", { class: "ext-legend-item" }, h("i", { class: "ext-dot study" }), "Study / Research"),
      h("span", { class: "ext-legend-item" }, h("i", { class: "ext-dot dist" }), "Distraction")));
}

/** Open the Focus Extension, Website Usage Insights, Synced Rules, and Installer sheet. */
export function openExtensionSheet(deps: ExtensionSheetDeps): void {
  const statusBanner = h("div", { class: "ext-status muted small", role: "status" }, "Loading browser focus insights…");
  const dashboardHost = h("div", { class: "ext-dashboard stack" });

  // Synced Focus Guard Rules form controls
  const initialConfig = normalizeConfig(deps.state?.browser_usage?.config);
  const modeSelect = h("select", { "aria-label": "Focus Guard mode" },
    h("option", { value: "study_blocks" }, "Study Blocks — block during planned blocks & timer"),
    h("option", { value: "strict_study" }, "Strict Study — allow only study & allowlisted sites during focus"),
    h("option", { value: "always" }, "Always On — block distractions all day"),
    h("option", { value: "off" }, "Off — insights tracking only, no blocking")) as HTMLSelectElement;
  modeSelect.value = initialConfig.mode;

  const shortsCheck = h("input", {
    type: "checkbox",
    checked: initialConfig.block_yt_shorts,
  }) as HTMLInputElement;

  const ytAllCheck = h("input", {
    type: "checkbox",
    checked: initialConfig.block_youtube_all,
  }) as HTMLInputElement;

  const blocklistInput = h("textarea", {
    rows: "3",
    placeholder: "reddit.com, tiktok.com, instagram.com",
    value: initialConfig.blocklist.join(", "),
  }) as HTMLTextAreaElement;

  const allowlistInput = h("textarea", {
    rows: "3",
    placeholder: "arxiv.org, docs.google.com, khanacademy.org",
    value: initialConfig.allowlist.join(", "),
  }) as HTMLTextAreaElement;

  const rulesMeta = h("span", { class: "muted small" },
    initialConfig.updated_at ? `Last synced: ${initialConfig.updated_at}` : "Synced automatically with your extensions");

  const saveBtn = h("button", { type: "submit", class: "btn primary" }, "Save Focus Rules") as HTMLButtonElement;
  const refreshBtn = h("button", { type: "button", class: "btn ghost sm ext-refresh-btn" }, "Refresh") as HTMLButtonElement;
  let formDirty = false;
  let loadSeq = 0;
  const markDirty = () => { formDirty = true; };
  for (const el of [modeSelect, shortsCheck, ytAllCheck, blocklistInput, allowlistInput]) {
    el.addEventListener("input", markDirty);
    el.addEventListener("change", markDirty);
  }

  const applyConfigToForm = (cfg: BrowserFocusConfig) => {
    const norm = normalizeConfig(cfg);
    modeSelect.value = norm.mode;
    shortsCheck.checked = norm.block_yt_shorts;
    ytAllCheck.checked = norm.block_youtube_all;
    blocklistInput.value = norm.blocklist.join(", ");
    allowlistInput.value = norm.allowlist.join(", ");
    rulesMeta.textContent = norm.updated_at
      ? `Last synced: ${norm.updated_at}`
      : "Synced automatically with your extensions";
  };

  const renderDashboard = (insights: BrowserInsights) => {
    const totalWeekMin = insights.week_study_min + insights.week_distraction_min;
    const studySplitPct = totalWeekMin > 0 ? Math.round((insights.week_study_min / totalWeekMin) * 100) : 0;

    const scoreVal = (s: number | null) => (s !== null ? `${s}%` : "—");
    const kpiGrid = h("div", { class: "ext-stats-grid" },
      statCard("Today Focus Score", scoreVal(insights.today_focus_score),
        `${fmtMinCompact(insights.today_study_min)} study · ${fmtMinCompact(insights.today_distraction_min)} distraction`),
      statCard("7-Day Focus Score", scoreVal(insights.week_focus_score),
        `${fmtHours(insights.week_study_min)} study · ${fmtHours(insights.week_distraction_min)} dist`),
      h("div", { class: "ext-stat-card" },
        h("span", { class: "ext-stat-label" }, "Study vs. Distraction (7d)"),
        h("strong", { class: "ext-stat-value ext-stat-pair" }, `${fmtHours(insights.week_study_min)} / ${fmtHours(insights.week_distraction_min)}`),
        h("div", { class: "ext-split-bar", "aria-hidden": "true" },
          h("i", { class: "ext-split-study", style: `width:${totalWeekMin > 0 ? studySplitPct : 0}%` })),
        h("small", { class: "muted" }, totalWeekMin > 0 ? `${studySplitPct}% study share` : "No browsing tracked yet")),
      statCard("Blocked & Bypasses", `${insights.blocked_week} blocked`,
        `${insights.blocked_today} today · ${insights.bypasses_week} bypass${insights.bypasses_week === 1 ? "" : "es"} (${insights.bypasses_today} today)`));

    const domainsGrid = h("div", { class: "ext-domains-grid" },
      h("div", { class: "ext-card" },
        h("h4", null, "Top study domains (7d)"),
        buildDomainBars(insights.top_study_domains, "study", "No study domain time recorded yet.")),
      h("div", { class: "ext-card" },
        h("h4", null, "Top distraction domains (7d)"),
        buildDomainBars(insights.top_distraction_domains, "dist", "No distraction time recorded yet.")));

    const insightsCard = h("div", { class: "ext-card" },
      h("h4", null, "Habit & focus insights"),
      insights.insights.length
        ? h("ul", { class: "ext-insight-list" }, insights.insights.map((line) => h("li", null, line)))
        : h("p", { class: "muted small" }, "Install the Study Flow browser extension below to track domain-only focus score, peak distraction hours, and automatic focus blocks."));

    dashboardHost.replaceChildren(
      kpiGrid,
      domainsGrid,
      buildHourlyStrip(insights),
      insightsCard,
    );
  };

  const loadBrowserUsage = async () => {
    const seq = ++loadSeq;
    refreshBtn.disabled = true;
    statusBanner.className = "ext-status muted small";
    statusBanner.textContent = "Loading browser focus insights…";
    try {
      const res = await deps.api<BrowserUsageGetResponse>("/api/usage/browser");
      if (seq !== loadSeq) return;
      const usage = res?.usage ?? deps.state?.browser_usage;
      const insights = res?.insights
        ? normalizeInsights(res.insights)
        : computeLocalBrowserInsights(usage);
      if (usage?.config && !formDirty) applyConfigToForm(usage.config);
      renderDashboard(insights);
      statusBanner.className = "ext-status ok small";
      statusBanner.textContent = "Domain-only privacy: only hostnames & daily seconds are stored — never full URLs or page content.";
    } catch {
      if (seq !== loadSeq) return;
      const fallback = computeLocalBrowserInsights(deps.state?.browser_usage);
      renderDashboard(fallback);
      statusBanner.className = "ext-status warn small";
      statusBanner.textContent = "Relay offline or unreachable — showing cached insights. Connect to sync rules across browsers.";
    } finally {
      if (seq === loadSeq) refreshBtn.disabled = false;
    }
  };

  const rulesForm = h("form", {
    class: "ext-card ext-rules-form stack",
    onsubmit: async (e: Event) => {
      e.preventDefault();
      // Invalidate any in-flight GET so it can never overwrite just-saved rules.
      loadSeq++;
      const config: BrowserFocusConfig = {
        mode: VALID_MODES.has(modeSelect.value as FocusMode) ? (modeSelect.value as FocusMode) : "study_blocks",
        block_yt_shorts: shortsCheck.checked,
        block_youtube_all: ytAllCheck.checked,
        blocklist: parseDomainList(blocklistInput.value),
        allowlist: parseDomainList(allowlistInput.value),
      };
      saveBtn.disabled = true;
      saveBtn.textContent = "Saving…";
      try {
        const res = await deps.api<BrowserUsagePostResponse>("/api/usage/browser", { config });
        if (res?.config) applyConfigToForm(res.config);
        else applyConfigToForm(config);
        formDirty = false;
        if (res?.insights) renderDashboard(normalizeInsights(res.insights));
        statusBanner.className = "ext-status ok small";
        statusBanner.textContent = "Domain-only privacy: only hostnames & daily seconds are stored — never full URLs or page content.";
        deps.toast("Focus rules saved and synced to your extensions.", "ok");
        deps.onSaved?.();
      } catch (err) {
        deps.toast(`Could not save focus rules: ${(err as Error).message}`, "warn");
      } finally {
        saveBtn.disabled = false;
        saveBtn.textContent = "Save Focus Rules";
        // Save bumped loadSeq to invalidate any in-flight GET, but that GET's
        // `finally` (seq !== loadSeq) then skips re-enabling Refresh and leaves
        // the "Loading…" banner stuck. Save owns the UI now: restore both here.
        refreshBtn.disabled = false;
        if (statusBanner.textContent === "Loading browser focus insights…") {
          statusBanner.className = "ext-status ok small";
          statusBanner.textContent = "Domain-only privacy: only hostnames & daily seconds are stored — never full URLs or page content.";
        }
      }
    },
  },
    h("div", { class: "ext-section-head" },
      h("div", null,
        h("h3", null, "Synced Focus Guard rules"),
        h("p", { class: "muted small" }, "Shared across Chrome, Firefox, and Safari extensions.")),
      rulesMeta),
    h("label", null, "Blocking mode", modeSelect),
    h("div", { class: "ext-checks" },
      h("label", { class: "toggle" }, shortsCheck, h("span", null, "Block YouTube Shorts")),
      h("label", { class: "toggle" }, ytAllCheck, h("span", null, "Block all YouTube during focus"))),
    h("div", { class: "ext-lists-grid" },
      h("label", null, "Custom Blocklist (domains, comma or line separated)", blocklistInput),
      h("label", null, "Custom Allowlist (always allowed during focus)", allowlistInput)),
    h("div", { class: "row end" }, saveBtn));

  // Section 3: Install Browser Extension (Chrome · Firefox · Safari)
  const relayUrl = typeof window !== "undefined" && window.location?.origin
    ? window.location.origin
    : "http://localhost:8000";

  const relayUrlInput = h("input", {
    type: "text",
    value: relayUrl,
    readonly: true,
    "aria-label": "Study Flow Relay URL",
  }) as HTMLInputElement;

  const copyRelayUrlBtn = h("button", {
    type: "button",
    class: "btn sm",
    onclick: async () => {
      try {
        if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
          await navigator.clipboard.writeText(relayUrl);
          deps.toast("Copied Relay URL.", "ok");
          return;
        }
      } catch {
        /* fallback to select */
      }
      relayUrlInput.focus();
      relayUrlInput.select();
      deps.toast("Relay URL selected — copy with Ctrl/Cmd+C.", "info");
    },
  }, "Copy Relay URL");

  const browserCard = (name: string, badge: string, href: string, filename: string, steps: string[]) =>
    h("div", { class: "ext-browser-card" },
      h("div", { class: "ext-browser-head" },
        h("strong", null, name),
        h("span", { class: "pill" }, badge)),
      h("ol", { class: "ext-steps" }, steps.map((s) => h("li", null, s))),
      h("div", { class: "ext-browser-foot" },
        h("a", { class: "btn sm primary", href, download: filename }, `Download ${name} (.zip)`)));

  const installSection = h("section", { class: "ext-card stack" },
    h("div", null,
      h("h3", null, "Install Browser Extension (Chrome · Firefox · Safari)"),
      h("p", { class: "muted small" }, "Connect your browser extension to this Study Flow relay. Your Relay Token stays private — enter it inside the extension's Options page.")),
    h("div", { class: "ext-relay-copy" },
      h("label", { style: "flex:1" }, "Relay URL for Extension Options", relayUrlInput),
      copyRelayUrlBtn),
    h("div", { class: "ext-install-grid" },
      browserCard(
        "Chrome",
        "MV3 · Edge / Brave",
        "/extensions/study-flow-chrome.zip",
        "study-flow-chrome.zip",
        [
          "Download & unzip study-flow-chrome.zip.",
          "Open chrome://extensions and enable Developer mode.",
          "Click Load unpacked, pick the folder, and paste your Relay URL & token in Extension Options.",
        ],
      ),
      browserCard(
        "Firefox",
        "MV3 Event Page",
        "/extensions/study-flow-firefox.zip",
        "study-flow-firefox.zip",
        [
          "Download study-flow-firefox.zip.",
          "Open about:debugging#/runtime/this-firefox in Firefox.",
          "Click Load Temporary Add-on…, pick the zip (or unzipped manifest.json), and set Relay URL & token in Preferences.",
        ],
      ),
      browserCard(
        "Safari",
        "macOS / iOS",
        "/extensions/study-flow-safari.zip",
        "study-flow-safari.zip",
        [
          "Download & unzip study-flow-safari.zip.",
          "Run extension/safari/build-safari-xcode.sh (or xcrun safari-web-extension-converter) and build in Xcode.",
          "Enable Study Flow Focus in Safari → Settings → Extensions and enter your Relay URL & token.",
          "Enable Allow on Every Website in Safari → Settings → Extensions → Study Flow Focus so content blocking & tracking activate.",
        ],
      )));

  // Render initial fallback immediately, then fetch live relay data.
  renderDashboard(computeLocalBrowserInsights(deps.state?.browser_usage));

  const body = h("div", { class: "ext-sheet stack" },
    h("div", { class: "ext-top-row" },
      statusBanner,
      refreshBtn),
    dashboardHost,
    rulesForm,
    installSection);

  refreshBtn.onclick = () => void loadBrowserUsage();
  deps.sheet("Focus Extension & Website Insights", body, { wide: true, className: "ext-modal" });
  void loadBrowserUsage();
}
