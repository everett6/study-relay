// Interactive Priority Matrix 2x2 Map & 2D Scatter Explorer (pure DOM + SVG, zero innerHTML).

import { h, ICON, svg } from "./dom";
import {
  DEFAULT_MATRIX_WEIGHTS,
  EFFORT_IMPACT,
  nextTaskId,
  QUADRANT,
  quadrantForKey,
  rankTasksWithOptions,
  type EffortImpact,
  type MatrixWeights,
  type Quadrant,
  type TaskRank,
} from "../core/matrix";
import { fmtDate, hm12, parseLocal } from "../core/time";
import type { State, Task } from "../core/types";
import {
  DEFAULT_FREE_MODEL_ID,
  FALLBACK_FREE_MODELS,
  distillMatrixWithFreeModel,
  fetchFreeDistillModels,
  type DistillApiFn,
  type MatrixDistillItem,
  type MatrixDistillResult,
} from "../ai/distill";
import type { RankedOpenRouterModel } from "../ai/openRouterModels";

export interface MatrixViewDeps {
  state: State;
  tasks: Task[];
  now: Date;
  freeTodayMinutes: number;
  courseColor: (course: string) => string;
  fmtMins: (mins: number) => string;
  dueText: (due: Date, now: Date) => string;
  render: () => void;
  toast: (text: string, tone?: "ok" | "warn" | "info", ms?: number) => void;
  onFocusTask: (taskId: string) => void;
  onPlanTask: (taskId: string) => void | Promise<void>;
  onMarkDone: (taskId: string) => void;
  onMoveQuadrant: (taskId: string, q: Quadrant) => void;
  onSetPriority: (taskId: string, priority: "high" | "normal" | "low") => void;
  onSetDoToday: (taskId: string, doToday: boolean) => void;
  onSetLoad: (taskId: string, load: number) => void;
  onSetEstimate: (taskId: string, minutes: number) => void;
  onBatchUpdate: (ids: string[], patch: { priority?: "high" | "normal" | "low"; do_today?: boolean; done?: boolean }) => void;
  onOpenInList: (taskId: string) => void;
  /** Optional relay API fn (`api` from ../core/store) powering the free-model distiller. */
  api?: DistillApiFn;
  /** Optional: apply reviewed distill recommendations (defaults to built-in quadrant/priority/today/estimate/load setters). */
  onApplyDistill?: (items: MatrixDistillItem[]) => void | Promise<void>;
  /** Optional: quick-add flow invoked by the "+ Add" button in each quadrant header. */
  onQuickAddInQuadrant?: (quadrant: Quadrant) => void;
  /** Optional: distill a single homework task (e.g. from the inspector). */
  onDistillHomework?: (taskId: string) => void | Promise<void>;
}

const SVG_NS = "http://www.w3.org/2000/svg";
const SCATTER_W = 640;
const SCATTER_H = 380;
const PAD = 38;

const QUAD_ORDER: Quadrant[] = ["do", "schedule", "quick", "later"];
const KIND_ORDER: EffortImpact[] = ["quick-win", "big-bet", "fill-in", "time-sink"];

const KIND_FILL: Record<EffortImpact, string> = {
  "quick-win": "#10b981",
  "big-bet": "#6366f1",
  "fill-in": "#0ea5e9",
  "time-sink": "#f59e0b",
};

const COLOR_HEX: Record<string, string> = {
  violet: "#7c3aed",
  blue: "#2563eb",
  green: "#16a34a",
  orange: "#ea580c",
  pink: "#db2777",
  teal: "#0d9488",
};

function svgEl<K extends keyof SVGElementTagNameMap>(
  tag: K,
  attrs: Record<string, string | number> = {},
  ...children: SVGElement[]
): SVGElementTagNameMap[K] {
  const el = document.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, String(v));
  for (const ch of children) el.appendChild(ch);
  return el;
}

// Persistent UI view state across renders
let viewMode: "grid" | "scatter" = "grid";
let searchQuery = "";
let courseFilter = "";
let kindFilter: EffortImpact | "" = "";
let colorBy: "course" | "effort" | "schedule" = "course";
let showTuner = false;
let urgencyCutoff = 0.45;
let importanceCutoff = 0.5;
let weights: MatrixWeights = { ...DEFAULT_MATRIX_WEIGHTS };
let selectedTaskId: string | null = null;
let selectMode = false;
const checkedIds = new Set<string>();
let dragTaskId: string | null = null;
// v2: free-model distillation drawer, +24h radar, keyboard nav
let distillOpen = false;
let distillModels: RankedOpenRouterModel[] = FALLBACK_FREE_MODELS;
let distillModelsLoaded = false;
let distillModelId = DEFAULT_FREE_MODEL_ID;
let distillLoading = false;
let distillResult: MatrixDistillResult | null = null;
let distillError = "";
const distillChecked = new Set<string>();
let simulateTomorrow = false;
let keyboardAttached = false;
let latestMatrixDeps: MatrixViewDeps | null = null;
let latestRankedIds: string[] = [];
let latestTasksById = new Map<string, Task>();
let matrixRootEl: HTMLElement | null = null;

/** Detach the document-level keyboard handler (unmount/close). Idempotent. */
export function detachMatrixKeyboard(): void {
  if (keyboardAttached && typeof document !== "undefined") {
    document.removeEventListener("keydown", onMatrixKeydown);
  }
  keyboardAttached = false;
  latestMatrixDeps = null;
  latestRankedIds = [];
  latestTasksById = new Map<string, Task>();
  matrixRootEl = null;
}

function isSheetOrModalOpen(): boolean {
  try {
    return typeof document !== "undefined" && !!document.querySelector?.(".sheet, .focus, .voice, [role='dialog'][aria-modal='true']");
  } catch {
    return false;
  }
}

/** Uniform SVG px->viewBox-unit scale. Prefer the CTM (accounts for
 *  preserveAspectRatio letterboxing + any viewBox pan/zoom); fall back to a
 *  uniform meet scale (max of per-axis scales) so drags never drift. */
export function svgUniformScale(svgEl: SVGSVGElement, viewW: number, viewH: number): number {
  try {
    const ctm = typeof svgEl.getScreenCTM === "function" ? svgEl.getScreenCTM() : null;
    if (ctm && Number.isFinite(ctm.a) && ctm.a > 0) return 1 / ctm.a;
  } catch { /* fall through to rect math */ }
  const rect = svgEl.getBoundingClientRect();
  return Math.max(viewW / Math.max(1, rect.width), viewH / Math.max(1, rect.height));
}

function onMatrixKeydown(ev: KeyboardEvent): void {
  const deps = latestMatrixDeps;
  if (!deps || ev.defaultPrevented || ev.metaKey || ev.ctrlKey || ev.altKey) return;
  // Unmounted (view replaced/closed): detach instead of firing app-wide.
  if (matrixRootEl && typeof matrixRootEl.isConnected === "boolean" && !matrixRootEl.isConnected) {
    detachMatrixKeyboard();
    return;
  }
  // A sheet/modal owns the keyboard while open.
  if (isSheetOrModalOpen()) return;
  if (isEditableTarget(ev.target)) return;
  const key = ev.key;
  const ids = latestRankedIds;
  if (key === "j" || key === "ArrowDown") {
    const next = nextTaskId(ids, selectedTaskId, 1);
    if (next) { selectedTaskId = next; ev.preventDefault(); deps.render(); }
    return;
  }
  if (key === "k" || key === "ArrowUp") {
    const prev = nextTaskId(ids, selectedTaskId, -1);
    if (prev) { selectedTaskId = prev; ev.preventDefault(); deps.render(); }
    return;
  }
  if (!selectedTaskId) return;
  const task = latestTasksById.get(selectedTaskId);
  const quad = quadrantForKey(key);
  if (quad) { deps.onMoveQuadrant(selectedTaskId, quad); return; }
  if (key === "t" && task) { deps.onSetDoToday(selectedTaskId, !task.do_today); return; }
  if (key === "d") { deps.onMarkDone(selectedTaskId); return; }
  if (key === "f") { deps.onFocusTask(selectedTaskId); return; }
}

function remMinutes(t: Task): number {
  return Math.max(0, (t.human_minutes ?? t.estimated_minutes ?? 30) - (t.logged_minutes ?? 0));
}
const round5Min = (m: number): number => Math.round(m / 5) * 5;

/** True when typing in a form control — keyboard shortcuts must not fire then. */
export function isEditableTarget(target: EventTarget | null): boolean {
  const el = target as { tagName?: string; isContentEditable?: boolean } | null;
  if (!el || typeof el.tagName !== "string") return false;
  return el.isContentEditable === true || ["INPUT", "TEXTAREA", "SELECT"].includes(el.tagName);
}

/** Tasks that are not "Do now" today but will be within the next 24h (Tomorrow Radar). */
export function tomorrowRadarIds(
  state: State,
  ranked: TaskRank[],
  now: Date,
  opts: { urgencyCutoff?: number; importanceCutoff?: number; weights?: MatrixWeights } = {},
): Set<string> {
  const future = new Date(now.getTime() + 24 * 3600 * 1000);
  const ahead = rankTasksWithOptions(state, future, {
    tasks: ranked.map((r) => r.task),
    urgencyCutoff: opts.urgencyCutoff,
    importanceCutoff: opts.importanceCutoff,
    weights: opts.weights,
  });
  const aheadDo = new Set(ahead.filter((r) => r.quadrant === "do").map((r) => r.task.id));
  return new Set(ranked.filter((r) => r.quadrant !== "do" && aheadDo.has(r.task.id)).map((r) => r.task.id));
}

export interface CourseLoadRow { course: string; minutes: number; count: number; byQuadrant: Record<Quadrant, number> }

/** Open minutes grouped by course, split across quadrants (Course/Goal Load Breakdown Bar). */
export function courseLoadBreakdown(ranked: TaskRank[]): CourseLoadRow[] {
  const byCourse = new Map<string, CourseLoadRow>();
  for (const r of ranked) {
    const course = r.task.course || "Personal";
    let row = byCourse.get(course);
    if (!row) {
      row = { course, minutes: 0, count: 0, byQuadrant: { do: 0, schedule: 0, quick: 0, later: 0 } };
      byCourse.set(course, row);
    }
    const m = remMinutes(r.task);
    row.minutes += m;
    row.count += 1;
    row.byQuadrant[r.quadrant] += m;
  }
  return [...byCourse.values()].sort((a, b) => b.minutes - a.minutes || a.course.localeCompare(b.course));
}

function scheduleBadgeFor(
  st: State,
  taskId: string,
  todayKey: string,
  now: Date,
): { label: string; tone: "planned" | "risk" | "unscheduled" } {
  const blocks = st.blocks
    .filter((b) => b.task_id === taskId && b.status === "planned" && parseLocal(b.end) > now)
    .sort((a, b) => a.start.localeCompare(b.start));
  if (blocks.length) {
    const first = blocks[0];
    const dayLbl =
      first.date === todayKey
        ? "Today"
        : parseLocal(`${first.date}T12:00`).toLocaleDateString("en-US", { weekday: "short" });
    return { label: `${dayLbl} ${hm12(first.start)}`, tone: "planned" };
  }
  if (st.meta.at_risk?.some((r) => r.task_id === taskId)) {
    return { label: "At risk", tone: "risk" };
  }
  return { label: "Unscheduled", tone: "unscheduled" };
}

export const COURSE_LOAD_TONES = ["violet", "blue", "teal", "orange", "pink", "green"] as const;

/** Per-render course -> tone map with no duplicates while <=6 courses:
 *  prefer the caller's hash color when unused, else first unused tone. */
export function distinctCourseTones(courses: string[], colorFor: (c: string) => string): Map<string, string> {
  const used = new Set<string>();
  const out = new Map<string, string>();
  for (const c of courses) {
    const preferred = colorFor(c);
    const tone = !used.has(preferred) ? preferred : (COURSE_LOAD_TONES.find((x) => !used.has(x)) ?? preferred);
    used.add(tone);
    out.set(c, tone);
  }
  return out;
}

export function buildMatrixMarkdownSummary(ranked: TaskRank[]): string {
  const lines = ["# Priority Matrix Action Plan", ""];
  for (const q of QUAD_ORDER) {
    const list = ranked.filter((r) => r.quadrant === q);
    if (!list.length) continue;
    lines.push(`## ${QUADRANT[q].label} (${list.length})`);
    for (const r of list.slice(0, 10)) {
      const m = remMinutes(r.task);
      lines.push(
        `- [${r.task.course || "Personal"}] **${r.task.title}** · ${EFFORT_IMPACT[r.kind]} · ${m}m · urgency ${Math.round(r.signals.urgency * 100)}%, importance ${Math.round(r.signals.importance * 100)}%`,
      );
    }
    lines.push("");
  }
  return lines.join("\n").trim();
}

/** Interactive Priority Matrix 2x2 Map (Quadrants + 2D Scatter Plot + What-If Tuner + Inspector + Batch Tools). */
export function MatrixMapView(deps: MatrixViewDeps): HTMLElement {
  const { state, tasks, now } = deps;
  const todayKey = fmtDate(now);

  // v2: one-time keyboard navigation (j/k/arrows, 1-4, t, d, f) — ignored inside form controls.
  // The handler reads the latest deps via a module-level ref refreshed on every render.
  latestMatrixDeps = deps;
  if (!keyboardAttached && typeof document !== "undefined") {
    keyboardAttached = true;
    document.addEventListener("keydown", onMatrixKeydown);
  }

  // Rank all open tasks with customizable weights and quadrant thresholds
  const allRanked = rankTasksWithOptions(state, now, {
    tasks,
    urgencyCutoff,
    importanceCutoff,
    weights,
  });

  // Prune stale checked IDs
  const openIdSet = new Set(tasks.map((t) => t.id));
  for (const id of [...checkedIds]) {
    if (!openIdSet.has(id)) checkedIds.delete(id);
  }
  if (selectedTaskId && !openIdSet.has(selectedTaskId)) {
    selectedTaskId = allRanked[0]?.task.id ?? null;
  } else if (!selectedTaskId && allRanked.length) {
    selectedTaskId = allRanked[0].task.id;
  }

  // Filter pipeline (mutable so the search box can re-filter in place
  // without a full deps.render() that would destroy the focused input).
  let filtered: TaskRank[] = [];
  const refilter = () => {
    const qLower = searchQuery.trim().toLowerCase();
    filtered = allRanked.filter((r) => {
      if (courseFilter && (r.task.course || "Personal") !== courseFilter) return false;
      if (kindFilter && r.kind !== kindFilter) return false;
      if (qLower) {
        const hay = `${r.task.title} ${r.task.course} ${EFFORT_IMPACT[r.kind]}`.toLowerCase();
        if (!hay.includes(qLower)) return false;
      }
      return true;
    });
    // Keyboard j/k must walk what is on screen: the filtered (visible) tasks,
    // never the hidden ones the filter removed.
    latestRankedIds = filtered.map((r) => r.task.id);
  };
  refilter();

  const courses = [...new Set(allRanked.map((r) => r.task.course || "Personal"))].sort();

  // v2: keep keyboard-nav state fresh for the document-level handler
  latestTasksById = new Map(tasks.map((t) => [t.id, t]));
  const radarIds = simulateTomorrow ? tomorrowRadarIds(state, allRanked, now, { urgencyCutoff, importanceCutoff, weights }) : new Set<string>();
  const courseLoad = courseLoadBreakdown(allRanked);
  const courseLoadTotal = courseLoad.reduce((a, r) => a + r.minutes, 0);

  // Feature 9: Overload & Deadline Bottleneck check for "Do now"
  const doNowList = allRanked.filter((r) => r.quadrant === "do");
  const doNowMin = doNowList.reduce((acc, r) => acc + remMinutes(r.task), 0);
  const atRiskCount = allRanked.filter((r) => state.meta.at_risk?.some((a) => a.task_id === r.task.id)).length;
  const overloadedMin = doNowMin - deps.freeTodayMinutes;

  const overloadBanner =
    doNowList.length > 0
      ? h(
          "div",
          { class: `mx-capacity-bar ${overloadedMin > 15 || atRiskCount > 0 ? "is-warn" : "is-ok"}` },
          h(
            "span",
            { class: "small" },
            h("strong", null, overloadedMin > 15 ? `Overloaded by ${deps.fmtMins(round5Min(overloadedMin))}` : "Feasible today"),
            ` · Do now needs ${deps.fmtMins(round5Min(doNowMin))} vs ${deps.fmtMins(round5Min(deps.freeTodayMinutes))} free today`,
            atRiskCount > 0 ? ` · ${atRiskCount} at risk` : "",
          ),
          doNowList[0]
            ? h(
                "button",
                {
                  type: "button",
                  class: "btn primary sm",
                  onclick: () => deps.onFocusTask(doNowList[0].task.id),
                },
                svg(ICON.play),
                `Focus #1: ${doNowList[0].task.title.slice(0, 28)}`,
              )
            : null,
        )
      : null;

  // Feature 1 & 3 & 4 & 8 & 10: Interactive Top Toolbar
  const searchInput = h("input", {
    type: "search",
    class: "mx-search-input",
    value: searchQuery,
    placeholder: "Filter matrix by task or course…",
    "aria-label": "Filter priority matrix",
  }) as HTMLInputElement;
  // Forward-declared so the search handler (defined before the grid/scatter
  // renderers below) can re-render just the results area in place. main.ts's
  // render() aborts while an input inside #view is focused, so a full render
  // would freeze typing; swapping only the host keeps focus/cursor intact.
  let resultsHost: HTMLElement | null = null;
  let inspectorHost: HTMLElement | null = null;
  let top3Host: HTMLElement | null = null;
  let renderGridFn: (() => HTMLElement) | null = null;
  let renderScatterFn: (() => HTMLElement) | null = null;
  let renderInspectorFn: (() => void) | null = null;
  let renderTop3Fn: (() => void) | null = null;
  const rerenderResultsInPlace = () => {
    refilter();
    const filteredIds = new Set(filtered.map((r) => r.task.id));
    if (selectedTaskId && !filteredIds.has(selectedTaskId)) {
      selectedTaskId = filtered[0]?.task.id ?? null;
    } else if (!selectedTaskId && filtered.length) {
      selectedTaskId = filtered[0].task.id;
    }
    renderInspectorFn?.();
    renderTop3Fn?.();
    if (!resultsHost) { deps.render(); return; }
    const fresh = viewMode === "scatter" ? renderScatterFn?.() : renderGridFn?.();
    if (fresh) resultsHost.replaceChildren(fresh);
    else deps.render();
  };

  searchInput.addEventListener("input", () => {
    searchQuery = searchInput.value;
    rerenderResultsInPlace();
  });

  const segBtn = (val: typeof viewMode, label: string) =>
    h("button", { type: "button", class: viewMode === val ? "on" : "", "aria-pressed": String(viewMode === val),
      onclick: () => { viewMode = val; deps.render(); } }, label);
  const modeSeg = h("div", { class: "seg", role: "group", "aria-label": "Matrix map layout" },
    segBtn("grid", "4 Quadrants"), segBtn("scatter", "2D Scatter Map"));

  const toolbar = h(
    "div",
    { class: "mx-toolbar stack", style: "gap:8px" },
    h(
      "div",
      { class: "mx-toolbar-top" },
      searchInput,
      h(
        "div",
        { class: "row wrap", style: "gap:6px;align-items:center" },
        modeSeg,
        h(
          "button",
          {
            type: "button",
            class: `btn ghost sm ${showTuner ? "is-active" : ""}`,
            onclick: () => { showTuner = !showTuner; deps.render(); },
          },
          showTuner ? "Hide Tuner" : "Tune Axes",
        ),
        h(
          "button",
          {
            type: "button",
            class: `btn ghost sm ${selectMode ? "is-active" : ""}`,
            onclick: () => {
              selectMode = !selectMode;
              if (!selectMode) checkedIds.clear();
              deps.render();
            },
          },
          selectMode ? `Done Selecting (${checkedIds.size})` : "Multi-Select",
        ),
        h(
          "button",
          {
            type: "button",
            class: `btn ghost sm ${simulateTomorrow ? "is-active" : ""}`,
            "aria-pressed": String(simulateTomorrow),
            title: "Simulate now + 24h: badge tasks that enter Do now tomorrow",
            onclick: () => { simulateTomorrow = !simulateTomorrow; deps.render(); },
          },
          simulateTomorrow ? "Radar: +24h On" : "+24h Tomorrow Radar",
        ),
        h(
          "button",
          {
            type: "button",
            class: `btn ghost sm ${distillOpen ? "is-active" : ""}`,
            "aria-pressed": String(distillOpen),
            title: "Grade open tasks with a free OpenRouter model",
            onclick: () => {
              distillOpen = !distillOpen;
              deps.render();
              if (distillOpen && !distillModelsLoaded) {
                void fetchFreeDistillModels(deps.api).then((models) => {
                  distillModels = models;
                  distillModelsLoaded = true;
                  if (!models.some((m) => m.id === distillModelId)) distillModelId = models[0]?.id ?? DEFAULT_FREE_MODEL_ID;
                  deps.render();
                });
              }
            },
          },
          "Distill with Free AI",
        ),
        h(
          "button",
          {
            type: "button",
            class: "btn ghost sm",
            onclick: async () => {
              const md = buildMatrixMarkdownSummary(filtered);
              try {
                await navigator.clipboard?.writeText(md);
                deps.toast("Copied Priority Matrix plan (Markdown).", "ok");
              } catch {
                deps.toast("Priority summary ready.", "info");
              }
            },
          },
          "Copy Plan",
        ),
      ),
    ),
    h(
      "div",
      { class: "mx-filter-row" },
      h(
        "div",
        { class: "chips", role: "group", "aria-label": "Course filter" },
        h(
          "button",
          {
            type: "button",
            class: `chip ${courseFilter === "" ? "on" : "off"}`,
            onclick: () => { courseFilter = ""; deps.render(); },
          },
          `All Courses (${allRanked.length})`,
        ),
        ...courses.map((c) =>
          h(
            "button",
            {
              type: "button",
              class: `chip ${courseFilter === c ? "on" : "off"}`,
              onclick: () => { courseFilter = courseFilter === c ? "" : c; deps.render(); },
            },
            c,
          ),
        ),
      ),
      h(
        "div",
        { class: "chips", role: "group", "aria-label": "Effort impact lens" },
        h(
          "button",
          {
            type: "button",
            class: `chip ${kindFilter === "" ? "on" : "off"}`,
            onclick: () => { kindFilter = ""; deps.render(); },
          },
          "All Effort",
        ),
        ...KIND_ORDER.map((k) =>
          h(
            "button",
            {
              type: "button",
              class: `chip ${kindFilter === k ? "on" : "off"}`,
              onclick: () => { kindFilter = kindFilter === k ? "" : k; deps.render(); },
            },
            EFFORT_IMPACT[k],
          ),
        ),
      ),
      h(
        "div",
        { class: "seg", role: "group", "aria-label": "Color badges by" },
        ...([
          ["course", "Course"],
          ["effort", "Impact"],
          ["schedule", "Schedule"],
        ] as const).map(([val, lbl]) =>
          h(
            "button",
            {
              type: "button",
              class: colorBy === val ? "on" : "",
              onclick: () => { colorBy = val; deps.render(); },
            },
            lbl,
          ),
        ),
      ),
    ),
  );

  // v2: +24h Tomorrow Radar banner
  const radarBanner = simulateTomorrow
    ? h(
        "div",
        { class: "mx-radar-banner", role: "status" },
        h("strong", null, "+24h Tomorrow Radar on — simulating tomorrow. "),
        h("span", null, radarIds.size ? `${radarIds.size} task${radarIds.size === 1 ? "" : "s"} will enter Do now within 24h (badged Soon).` : "No new tasks enter Do now in the next 24h."),
        h("button", { type: "button", class: "btn ghost sm", onclick: () => { simulateTomorrow = false; deps.render(); } }, "Back to today"),
      )
    : null;

  // v2: Course / Goal Load Breakdown Bar (open minutes by course across quadrants)
  const courseTones = distinctCourseTones(courseLoad.map((r) => r.course), deps.courseColor);
  const courseLoadBar = courseLoad.length
    ? h(
        "div",
        { class: "mx-course-load", "aria-label": "Open minutes by course across quadrants" },
        h("div", { class: "mx-course-load-head" },
          h("b", { class: "small" }, "Course load"),
          h("span", { class: "muted small" }, `${deps.fmtMins(round5Min(courseLoadTotal)) || "0m"} open across ${courseLoad.length} course${courseLoad.length === 1 ? "" : "s"}`),
        ),
        h("div", { class: "mx-course-load-track" },
          ...courseLoad.map((row) => {
            const pct = courseLoadTotal > 0 ? Math.max(2, Math.round((row.minutes / courseLoadTotal) * 100)) : 0;
            const parts = QUAD_ORDER.filter((q) => row.byQuadrant[q] > 0)
              .map((q) => `${QUADRANT[q].label} ${deps.fmtMins(round5Min(row.byQuadrant[q])) || "0m"}`).join(" · ");
            return h("div", {
              class: `mx-course-load-seg tone-${courseTones.get(row.course)}`,
              style: `width:${pct}%`,
              title: `${row.course}: ${deps.fmtMins(round5Min(row.minutes)) || "0m"} (${row.count}) — ${parts}`,
            }, h("span", { class: "mx-course-load-label sr-only" }, `${row.course} ${deps.fmtMins(round5Min(row.minutes)) || "0m"}`));
          }),
        ),
        h("div", { class: "mx-course-load-legend" },
          ...courseLoad.map((row) => h("span", { class: "mx-course-load-item" },
            h("span", { class: `mx-course-load-dot tone-${courseTones.get(row.course)}`, "aria-hidden": "true" }),
            `${row.course} · ${deps.fmtMins(round5Min(row.minutes)) || "0m"}`,
          )),
        ),
      )
    : null;

  // v2: Free-Model Manual AI Distillation Drawer
  const applyDistillDefault = (items: MatrixDistillItem[]) => {
    for (const item of items) {
      deps.onMoveQuadrant(item.task_id, item.quadrant);
      deps.onSetPriority(item.task_id, item.priority);
      deps.onSetDoToday(item.task_id, item.do_today);
      deps.onSetLoad(item.task_id, item.cognitive_load);
      deps.onSetEstimate(item.task_id, item.est_minutes);
    }
  };
  const renderDistillDrawer = () => {
    if (!distillOpen) return null;
    const modelSelect = h("select", {
      class: "mx-distill-model-select",
      "aria-label": "Free OpenRouter model",
      onchange: (ev: Event) => { distillModelId = (ev.target as HTMLSelectElement).value; },
    });
    for (const m of distillModels) {
      const opt = document.createElement("option");
      opt.value = m.id;
      opt.textContent = `${m.name || m.id} — ${m.id}${m.planner_compatible ? " · planner-ready" : ""}`;
      if (m.id === distillModelId) opt.selected = true;
      modelSelect.appendChild(opt);
    }
    const runBtn = h("button", {
      type: "button",
      class: "btn primary sm",
      disabled: distillLoading ? "" : undefined,
      onclick: async () => {
        distillLoading = true;
        distillError = "";
        deps.render();
        try {
          const result = await distillMatrixWithFreeModel(state, tasks, now, distillModelId, deps.api, deps.freeTodayMinutes);
          distillResult = result;
          distillChecked.clear();
          for (const item of result.items) distillChecked.add(item.task_id);
          deps.toast(`Free AI distilled ${result.items.length} task${result.items.length === 1 ? "" : "s"}. Review, then Apply Selected.`, "ok");
        } catch (e) {
          distillError = e instanceof Error ? e.message : String(e);
          deps.toast("Free-model distillation failed — try another :free model.", "warn");
        } finally {
          distillLoading = false;
          deps.render();
        }
      },
    }, distillLoading ? "Distilling…" : "Run Distillation");

    const resultBlock = distillResult
      ? h("div", { class: "mx-distill-results" },
          h("p", { class: "small" }, distillResult.summary),
          distillResult.top_pick_id ? h("p", { class: "muted small" }, `Top pick: ${tasks.find((t) => t.id === distillResult!.top_pick_id)?.title ?? distillResult.top_pick_id}`) : null,
          h("ul", { class: "mx-distill-list" },
            ...distillResult.items.map((item) => {
              const task = tasks.find((t) => t.id === item.task_id);
              const currentQ = allRanked.find((r) => r.task.id === item.task_id)?.quadrant;
              const diffs: string[] = [];
              if (currentQ && currentQ !== item.quadrant) diffs.push(`${QUADRANT[currentQ].label} → ${QUADRANT[item.quadrant].label}`);
              if (task && (task.priority ?? "normal") !== item.priority) diffs.push(`priority ${task.priority ?? "normal"} → ${item.priority}`);
              if (task && !!task.do_today !== item.do_today) diffs.push(item.do_today ? "pin Today" : "unpin Today");
              if (task && remMinutes(task) !== item.est_minutes) diffs.push(`${remMinutes(task)}m → ${item.est_minutes}m`);
              if (task && task.cognitive_load !== item.cognitive_load) diffs.push(`load ${task.cognitive_load} → ${item.cognitive_load}`);
              return h("li", { class: "mx-distill-item" },
                h("input", {
                  type: "checkbox",
                  class: "mx-distill-check",
                  checked: distillChecked.has(item.task_id),
                  "aria-label": `Apply recommendation for ${task?.title ?? item.task_id}`,
                  onchange: (ev: Event) => {
                    const checked = (ev.target as HTMLInputElement).checked;
                    if (checked) distillChecked.add(item.task_id); else distillChecked.delete(item.task_id);
                  },
                }),
                h("div", { class: "mx-distill-item-body" },
                  h("b", { class: "small" }, task?.title ?? item.task_id),
                  h("small", { class: "muted" }, diffs.length ? diffs.join(" · ") : "No change"),
                  item.first_step ? h("small", null, `First step: ${item.first_step}`) : null,
                  item.reason ? h("small", { class: "muted" }, item.reason) : null,
                ),
              );
            }),
          ),
          h("div", { class: "row wrap", style: "gap:6px" },
            h("button", {
              type: "button",
              class: "btn primary sm",
              onclick: async () => {
                const selected = distillResult!.items.filter((i) => distillChecked.has(i.task_id));
                if (!selected.length) { deps.toast("Select at least one recommendation to apply.", "warn"); return; }
                if (deps.onApplyDistill) await deps.onApplyDistill(selected);
                else applyDistillDefault(selected);
                distillResult = null;
                distillChecked.clear();
                deps.toast(`Applied ${selected.length} distillation recommendation${selected.length === 1 ? "" : "s"}.`, "ok");
                deps.render();
              },
            }, "Apply Selected"),
            h("button", {
              type: "button",
              class: "btn ghost sm",
              onclick: () => { distillResult = null; distillChecked.clear(); deps.render(); },
            }, "Discard"),
          ),
        )
      : h("p", { class: "muted small" }, "Pick a :free model and run — recommendations appear here for review before anything changes.");

    return h("div", { class: "mx-distill-drawer", "aria-label": "Free-model AI distillation" },
      h("div", { class: "mx-distill-head" },
        h("b", { class: "small" }, "Distill with Free AI"),
        h("span", { class: "muted small" }, "OpenRouter :free models via the relay — nothing applies until you review it."),
      ),
      h("div", { class: "mx-distill-controls" },
        h("label", { class: "small muted" }, "Model"),
        modelSelect,
        runBtn,
      ),
      distillError ? h("p", { class: "mx-distill-error small", role: "alert" }, distillError) : null,
      resultBlock,
    );
  };

  // Feature 4: Interactive What-If Cutoff & Weight Tuner
  const makeSlider = (label: string, val: number, min: number, max: number, step: number, unit: string, onChange: (v: number) => void) => {
    const lbl = h("small", { class: "muted" }, `${label}: ${val}${unit}`);
    const inp = h("input", { type: "range", min: String(min), max: String(max), step: String(step), value: String(val) }) as HTMLInputElement;
    inp.addEventListener("input", () => {
      const n = Number(inp.value);
      lbl.textContent = `${label}: ${n}${unit}`;
      onChange(n);
    });
    inp.addEventListener("change", () => deps.render());
    return h("div", { class: "mx-tuner-ctrl" }, lbl, inp);
  };

  const tunerPanel = showTuner
    ? h(
        "div",
        { class: "mx-tuner" },
        makeSlider("Urgency line", Math.round(urgencyCutoff * 100), 20, 80, 5, "%", (v) => { urgencyCutoff = v / 100; }),
        makeSlider("Importance line", Math.round(importanceCutoff * 100), 20, 80, 5, "%", (v) => { importanceCutoff = v / 100; }),
        makeSlider("Urgency weight", Math.round(weights.urgency * 100), 10, 80, 5, "%", (v) => { weights = { ...weights, urgency: v / 100 }; }),
        makeSlider("Importance weight", Math.round(weights.importance * 100), 10, 80, 5, "%", (v) => { weights = { ...weights, importance: v / 100 }; }),
        makeSlider("Quick-win nudge", Math.round(weights.quickWin * 100), 0, 50, 5, "%", (v) => { weights = { ...weights, quickWin: v / 100 }; }),
        h(
          "button",
          {
            type: "button",
            class: "btn ghost sm",
            onclick: () => {
              urgencyCutoff = 0.45;
              importanceCutoff = 0.5;
              weights = { ...DEFAULT_MATRIX_WEIGHTS };
              deps.render();
            },
          },
          "Reset Defaults",
        ),
      )
    : null;

  // Feature 8: Batch Action Bar when items are checked
  const batchBar =
    selectMode && checkedIds.size > 0
      ? h(
          "div",
          { class: "mx-batch-bar" },
          h("b", { class: "small" }, `${checkedIds.size} selected`),
          h("div", { class: "row wrap", style: "gap:6px" },
            h("button", {
              type: "button",
              class: "btn primary sm",
              onclick: () => {
                deps.onBatchUpdate([...checkedIds], { do_today: true });
                checkedIds.clear();
              },
            }, "Pin Do Today"),
            h("button", {
              type: "button",
              class: "btn ghost sm",
              onclick: () => {
                deps.onBatchUpdate([...checkedIds], { priority: "high" });
                checkedIds.clear();
              },
            }, "Priority High"),
            h("button", {
              type: "button",
              class: "btn ghost sm",
              onclick: () => {
                deps.onBatchUpdate([...checkedIds], { priority: "low", do_today: false });
                checkedIds.clear();
              },
            }, "Priority Low"),
            h("button", {
              type: "button",
              class: "btn ghost sm",
              onclick: async () => {
                for (const id of [...checkedIds]) await deps.onPlanTask(id);
                checkedIds.clear();
              },
            }, "Auto-Schedule"),
            h("button", {
              type: "button",
              class: "btn ghost sm",
              onclick: () => {
                deps.onBatchUpdate([...checkedIds], { done: true });
                checkedIds.clear();
              },
            }, svg(ICON.check), "Mark Done"),
          ),
        )
      : null;

  // Map Visualization A: 4-Quadrant Drag-and-Drop Grid
  const renderGrid = () =>
    h(
      "div",
      { class: "matrix-axes" },
      h("span", { class: "axis-y" }, "Important ↑"),
      h(
        "div",
        { class: "matrix-grid" },
        ...QUAD_ORDER.map((q) => {
          const list = filtered.filter((r) => r.quadrant === q);
          const mins = list.reduce((a, r) => a + remMinutes(r.task), 0);
          const quadBox = h(
            "div",
            { class: `quad q-${q}` },
            h("header", null,
              h("b", null, QUADRANT[q].label),
              h("small", null, `${list.length} · ${deps.fmtMins(round5Min(mins)) || "0m"}`),
              deps.onQuickAddInQuadrant
                ? h("button", {
                    type: "button",
                    class: "btn ghost sm mx-quick-add",
                    title: `Add a task to ${QUADRANT[q].label}`,
                    onclick: () => deps.onQuickAddInQuadrant?.(q),
                  }, "+ Add")
                : null,
            ),
            h("p", { class: "muted small quad-hint" }, QUADRANT[q].hint),
            list.length
              ? h(
                  "ul",
                  null,
                  ...list.slice(0, 12).map((r) => {
                    const sched = scheduleBadgeFor(state, r.task.id, todayKey, now);
                    const isSel = selectedTaskId === r.task.id;
                    const isChecked = checkedIds.has(r.task.id);
                    const cCls =
                      colorBy === "effort"
                        ? r.kind === "quick-win"
                          ? "green"
                          : r.kind === "big-bet"
                            ? "violet"
                            : r.kind === "fill-in"
                              ? "blue"
                              : "orange"
                        : colorBy === "schedule"
                          ? sched.tone === "planned"
                            ? "green"
                            : sched.tone === "risk"
                              ? "pink"
                              : "orange"
                          : deps.courseColor(r.task.course || "x");

                    const card = h(
                      "li",
                      { class: "mx-qitem" },
                      h(
                        "div",
                        {
                          class: `qchip ${cCls}${isSel ? " is-selected" : ""}`,
                          draggable: "true",
                          tabindex: "0",
                          title: `${r.why}. Drag between quadrants or click to inspect.`,
                          onclick: () => {
                            if (selectMode) {
                              if (!checkedIds.delete(r.task.id)) checkedIds.add(r.task.id);
                            } else {
                              selectedTaskId = r.task.id;
                            }
                            deps.render();
                          },
                          onkeydown: (e: KeyboardEvent) => {
                            // Ignore Enter bubbling from a child button/input:
                            // only the qchip itself (or a non-interactive child) selects.
                            const t = e.target as HTMLElement | null;
                            if (t && t !== e.currentTarget && t.closest?.("button, input, select, textarea, a[href], [role='button']")) return;
                            if (e.key === "Enter") { e.preventDefault(); selectedTaskId = r.task.id; deps.render(); }
                          },
                        },
                        h(
                          "div",
                          { class: "mx-card-top" },
                          selectMode
                            ? h("input", {
                                type: "checkbox",
                                checked: isChecked,
                                "aria-label": `Select ${r.task.title}`,
                                onclick: (ev: Event) => {
                                  ev.stopPropagation();
                                  if ((ev.target as HTMLInputElement).checked) checkedIds.add(r.task.id);
                                  else checkedIds.delete(r.task.id);
                                  deps.render();
                                },
                              })
                            : null,
                          h("span", null, r.task.title),
                          h(
                            "div",
                            { class: "mx-card-actions" },
                            h(
                              "button",
                              {
                                type: "button",
                                class: "icon-btn sm",
                                title: "Focus now",
                                "aria-label": `Focus on ${r.task.title}`,
                                onclick: (ev: Event) => { ev.stopPropagation(); deps.onFocusTask(r.task.id); },
                              },
                              svg(ICON.play),
                            ),
                            h(
                              "button",
                              {
                                type: "button",
                                class: "icon-btn sm",
                                title: "Mark done",
                                "aria-label": `Mark ${r.task.title} done`,
                                onclick: (ev: Event) => { ev.stopPropagation(); deps.onMarkDone(r.task.id); },
                              },
                              svg(ICON.check),
                            ),
                          ),
                        ),
                        h(
                          "small",
                          { class: "mx-card-sub" },
                          `${EFFORT_IMPACT[r.kind]} · ${remMinutes(r.task)}m${r.task.due_at ? ` · ${deps.dueText(parseLocal(r.task.due_at), now)}` : ""}`,
                        ),
                        h(
                          "div",
                          { class: "mx-card-badges" },
                          h("span", { class: `mx-sched-tag tone-${sched.tone}` }, sched.label),
                          r.task.do_today ? h("span", { class: "mx-today-tag" }, "Today") : null,
                          radarIds.has(r.task.id) ? h("span", { class: "mx-radar-tag" }, "Soon") : null,
                          r.task.priority === "high" ? h("span", { class: "mx-pri-tag high" }, "High") : null,
                        ),
                      ),
                    );
                    card.querySelector(".qchip")?.addEventListener("dragstart", (ev) => {
                      dragTaskId = r.task.id;
                      const dt = (ev as DragEvent).dataTransfer;
                      if (dt) {
                        dt.effectAllowed = "move";
                        dt.setData("text/plain", r.task.id);
                      }
                    });
                    card.querySelector(".qchip")?.addEventListener("dragend", () => {
                      dragTaskId = null;
                    });
                    return card;
                  }),
                  list.length > 12 ? h("li", { class: "muted small" }, `+${list.length - 12} more matching filters`) : null,
                )
              : h("p", { class: "muted small" }, "Drop tasks here"),
          );

          quadBox.addEventListener("dragover", (ev) => {
            ev.preventDefault();
            quadBox.classList.add("is-drop-target");
          });
          quadBox.addEventListener("dragleave", (ev) => {
            // dragleave fires when entering a child; only clear when truly leaving.
            const rt = (ev as DragEvent).relatedTarget as Node | null;
            if (rt && quadBox.contains(rt)) return;
            quadBox.classList.remove("is-drop-target");
          });
          quadBox.addEventListener("drop", (ev) => {
            ev.preventDefault();
            quadBox.classList.remove("is-drop-target");
            const droppedId = (ev as DragEvent).dataTransfer?.getData("text/plain") || dragTaskId;
            dragTaskId = null;
            if (droppedId) deps.onMoveQuadrant(droppedId, q);
          });
          return quadBox;
        }),
      ),
      h("span", { class: "axis-x" }, "Urgent →"),
    );

  // Map Visualization B: Interactive 2D Continuous Scatter Bubble Map
  const renderScatterMap = () => {
    const plotW = SCATTER_W - PAD * 2;
    const plotH = SCATTER_H - PAD * 2;
    const xOf = (u: number) => PAD + Math.max(0.03, Math.min(0.97, u)) * plotW;
    const yOf = (imp: number) => PAD + (1 - Math.max(0.03, Math.min(0.97, imp))) * plotH;
    const cutX = xOf(urgencyCutoff);
    const cutY = yOf(importanceCutoff);

    const scatterSvg = svgEl("svg", {
      viewBox: `0 0 ${SCATTER_W} ${SCATTER_H}`,
      class: "mx-scatter-svg",
      role: "img",
      "aria-label": "2D Urgency vs Importance task map",
    });

    // Quadrant tint backgrounds
    scatterSvg.appendChild(svgEl("rect", { x: PAD, y: PAD, width: cutX - PAD, height: cutY - PAD, fill: "#6366f1", "fill-opacity": "0.06" }));
    scatterSvg.appendChild(svgEl("rect", { x: cutX, y: PAD, width: PAD + plotW - cutX, height: cutY - PAD, fill: "#ef4444", "fill-opacity": "0.08" }));
    scatterSvg.appendChild(svgEl("rect", { x: PAD, y: cutY, width: cutX - PAD, height: PAD + plotH - cutY, fill: "#94a3b8", "fill-opacity": "0.05" }));
    scatterSvg.appendChild(svgEl("rect", { x: cutX, y: cutY, width: PAD + plotW - cutX, height: PAD + plotH - cutY, fill: "#10b981", "fill-opacity": "0.06" }));

    // Border & threshold crosshairs
    scatterSvg.appendChild(svgEl("rect", { x: PAD, y: PAD, width: plotW, height: plotH, fill: "none", stroke: "currentColor", "stroke-opacity": "0.18", rx: "10" }));
    scatterSvg.appendChild(svgEl("line", { x1: cutX, y1: PAD, x2: cutX, y2: PAD + plotH, stroke: "#6366f1", "stroke-dasharray": "5 4", "stroke-opacity": "0.55" }));
    scatterSvg.appendChild(svgEl("line", { x1: PAD, y1: cutY, x2: PAD + plotW, y2: cutY, stroke: "#6366f1", "stroke-dasharray": "5 4", "stroke-opacity": "0.55" }));

    const quadText = (tx: number, ty: number, txt: string) => {
      const el = svgEl("text", { x: tx, y: ty, class: "mx-scatter-qlabel" });
      el.textContent = txt;
      scatterSvg.appendChild(el);
    };
    quadText(PAD + 8, PAD + 16, "Plan it");
    quadText(cutX + 8, PAD + 16, "Do now");
    quadText(PAD + 8, cutY + 16, "Later");
    quadText(cutX + 8, cutY + 16, "Quick");

    const axisX = svgEl("text", { x: SCATTER_W / 2, y: SCATTER_H - 8, "text-anchor": "middle", class: "mx-scatter-axis" });
    axisX.textContent = "Urgency (Deadline / Today) →";
    const axisY = svgEl("text", { x: 14, y: SCATTER_H / 2, "text-anchor": "middle", transform: `rotate(-90 14 ${SCATTER_H / 2})`, class: "mx-scatter-axis" });
    axisY.textContent = "Importance ↑";
    scatterSvg.appendChild(axisX);
    scatterSvg.appendChild(axisY);

    const dropPreviewLabel = svgEl("text", { x: SCATTER_W - PAD - 6, y: PAD - 10, "text-anchor": "end", class: "mx-scatter-drop" });
    scatterSvg.appendChild(dropPreviewLabel);

    filtered.forEach((r, idx) => {
      // Tiny deterministic jitter so overlapping points stay clickable
      const jx = ((idx % 5) - 2) * 3.5;
      const jy = ((Math.floor(idx / 5) % 3) - 1) * 3.5;
      let cx = xOf(r.signals.urgency) + jx;
      let cy = yOf(r.signals.importance) + jy;
      const mins = remMinutes(r.task);
      const rad = Math.max(8, Math.min(18, 7 + Math.sqrt(mins) * 0.8));
      const isSel = selectedTaskId === r.task.id;
      const sched = scheduleBadgeFor(state, r.task.id, todayKey, now);
      const fill =
        colorBy === "effort"
          ? KIND_FILL[r.kind]
          : colorBy === "schedule"
            ? sched.tone === "planned"
              ? "#16a34a"
              : sched.tone === "risk"
                ? "#ef4444"
                : "#f59e0b"
            : COLOR_HEX[deps.courseColor(r.task.course || "x")] ?? "#6366f1";

      const grp = svgEl("g", {
        transform: `translate(${cx.toFixed(1)}, ${cy.toFixed(1)})`,
        style: "cursor:grab",
        tabindex: "0",
        role: "button",
        "aria-label": `${r.task.title} (${r.task.course || "Personal"}) — activate to inspect`,
      });
      if (isSel) {
        grp.appendChild(svgEl("circle", { r: rad + 5, fill: "none", stroke: "#4f46e5", "stroke-width": "2.4" }));
      }
      grp.appendChild(svgEl("circle", { r: rad, fill, "fill-opacity": "0.86", stroke: "#ffffff", "stroke-width": "1.8" }));
      const txt = svgEl("text", { x: 0, y: rad + 12, "text-anchor": "middle", class: "mx-scatter-title" });
      txt.textContent = r.task.title.length > 16 ? `${r.task.title.slice(0, 15)}…` : r.task.title;
      const ttl = svgEl("title");
      ttl.textContent = `${r.task.title} (${r.task.course || "Personal"}) · ${mins}m · ${r.why}. Drag across crosshairs to re-prioritize!`;
      grp.appendChild(ttl);
      grp.appendChild(txt);

      grp.addEventListener("pointerdown", (ev: PointerEvent) => {
        // macOS Safari: ignore non-primary/right-button presses and stop the
        // compat mouse/drag sequence so a plain click still selects on pointerup.
        // Window-level move/up listeners (not setPointerCapture on the SVG node,
        // which is flaky in Safari) keep the drag tracking the pointer.
        if (ev.isPrimary === false || (ev.button !== undefined && ev.button !== 0)) return;
        ev.preventDefault();
        ev.stopPropagation();
        const scale = svgUniformScale(scatterSvg, SCATTER_W, SCATTER_H);
        const sx = scale;
        const sy = scale;
        const origX = cx;
        const origY = cy;
        const startPX = ev.clientX;
        const startPY = ev.clientY;
        let moved = false;

        const targetQuadAt = (px: number, py: number): Quadrant => {
          const highU = px >= cutX;
          const highI = py <= cutY;
          return highU && highI ? "do" : highI ? "schedule" : highU ? "quick" : "later";
        };

        const onMove = (mv: PointerEvent) => {
          if (Math.hypot(mv.clientX - startPX, mv.clientY - startPY) > 5) moved = true;
          cx = Math.max(PAD, Math.min(PAD + plotW, origX + (mv.clientX - startPX) * sx));
          cy = Math.max(PAD, Math.min(PAD + plotH, origY + (mv.clientY - startPY) * sy));
          grp.setAttribute("transform", `translate(${cx.toFixed(1)}, ${cy.toFixed(1)})`);
          const dstQ = targetQuadAt(cx, cy);
          dropPreviewLabel.textContent = `Drop into: ${QUADRANT[dstQ].label}`;
        };
        const onUp = () => {
          cleanup();
          dropPreviewLabel.textContent = "";
          if (!moved) {
            selectedTaskId = r.task.id;
            deps.render();
          } else {
            const dstQ = targetQuadAt(cx, cy);
            selectedTaskId = r.task.id;
            deps.onMoveQuadrant(r.task.id, dstQ);
          }
        };
        const onCancel = () => {
          cleanup();
          dropPreviewLabel.textContent = "";
        };
        const cleanup = () => {
          window.removeEventListener("pointermove", onMove);
          window.removeEventListener("pointerup", onUp);
          window.removeEventListener("pointercancel", onCancel);
        };
        window.addEventListener("pointermove", onMove);
        window.addEventListener("pointerup", onUp);
        window.addEventListener("pointercancel", onCancel);
      });

      grp.addEventListener("keydown", (ev: KeyboardEvent) => {
        if (ev.key === "Enter" || ev.key === " ") {
          ev.preventDefault();
          selectedTaskId = r.task.id;
          deps.render();
        }
      });
      scatterSvg.appendChild(grp);
    });

    return h("div", { class: "mx-scatter-wrap" }, scatterSvg,
      h("p", { class: "muted small" }, "Click any bubble to edit inline · Drag across the dashed lines to move between quadrants."));
  };

  // Feature 5 & 6 & 7: Inline Task Inspector Drawer
  const renderInspector = () => {
    const selRank = selectedTaskId
      ? (filtered.find((r) => r.task.id === selectedTaskId) ?? allRanked.find((r) => r.task.id === selectedTaskId))
      : undefined;
    if (!selRank) {
      return h("aside", { class: "mx-inspector" }, h("p", { class: "muted small" }, "Click any task card or scatter bubble to edit priority, estimate, Today status, or start focus."));
    }
    const tk = selRank.task;
    const est = tk.human_minutes ?? tk.estimated_minutes;
    const sched = scheduleBadgeFor(state, tk.id, todayKey, now);

    return h(
      "aside",
      { class: "mx-inspector", "aria-label": "Matrix task inspector" },
      h("div", { class: "mx-insp-head" },
        h("div", { class: "row wrap", style: "gap:6px;align-items:center" },
          h("span", { class: `qpill q-${selRank.quadrant}` }, QUADRANT[selRank.quadrant].label),
          h("span", { class: `mx-sched-tag tone-${sched.tone}` }, sched.label),
          h("small", { class: "muted" }, tk.course || "Personal"),
        ),
        h("h4", { class: "mx-insp-title" }, tk.title),
        h("small", { class: "muted" }, selRank.why),
      ),
      h("div", { class: "mx-insp-controls" },
        h("div", null,
          h("small", { class: "lbl" }, "Quadrant"),
          h("div", { class: "seg mx-quadrant-move", role: "group", "aria-label": "Move task to quadrant" },
            ...QUAD_ORDER.map((q) =>
              h("button", {
                type: "button",
                class: `mx-quadrant-move-btn q-${q}${selRank.quadrant === q ? " on" : ""}`,
                "aria-pressed": String(selRank.quadrant === q),
                "aria-label": `Move ${tk.title} to ${QUADRANT[q].label}`,
                title: `Move to ${QUADRANT[q].label}`,
                onclick: () => { if (selRank.quadrant !== q) deps.onMoveQuadrant(tk.id, q); },
              }, QUADRANT[q].label),
            ),
          ),
        ),
        h("div", null,
          h("small", { class: "lbl" }, "Priority"),
          h("div", { class: "seg", role: "group", "aria-label": "Priority" },
            ...([
              ["high", "High"],
              ["normal", "Normal"],
              ["low", "Low"],
            ] as const).map(([p, lbl]) =>
              h("button", {
                type: "button",
                class: (tk.priority ?? "normal") === p ? "on" : "",
                onclick: () => deps.onSetPriority(tk.id, p),
              }, lbl),
            ),
          ),
        ),
        h("div", null,
          h("small", { class: "lbl" }, "Difficulty (load)"),
          h("div", { class: "seg", role: "group", "aria-label": "Difficulty" },
            ...[1, 2, 3, 4, 5].map((n) =>
              h("button", {
                type: "button",
                class: n === tk.cognitive_load ? "on" : "",
                onclick: () => deps.onSetLoad(tk.id, n),
              }, String(n)),
            ),
          ),
        ),
        h("div", null,
          h("small", { class: "lbl" }, "Estimate"),
          h("div", { class: "stepper" },
            h("button", { type: "button", class: "icon-btn sm", onclick: () => deps.onSetEstimate(tk.id, Math.max(5, est - 5)) }, "−"),
            h("b", null, `${est}m`),
            h("button", { type: "button", class: "icon-btn sm", onclick: () => deps.onSetEstimate(tk.id, est + 5) }, "+"),
          ),
        ),
      ),
      h("div", { class: "row wrap", style: "gap:6px;align-items:center" },
        h("button", { type: "button", class: "btn primary sm", onclick: () => deps.onFocusTask(tk.id) }, svg(ICON.play), "Focus Now"),
        h("button", {
          type: "button",
          class: `btn sm ${tk.do_today ? "primary" : "ghost"}`,
          onclick: () => deps.onSetDoToday(tk.id, !tk.do_today),
        }, tk.do_today ? "Pinned Today ✓" : "Need to Do Today"),
        h("button", { type: "button", class: "btn ghost sm", onclick: () => void deps.onPlanTask(tk.id) }, "Auto-Schedule"),
        h("button", { type: "button", class: "btn ghost sm", onclick: () => deps.onMarkDone(tk.id) }, svg(ICON.check), "Done"),
        deps.onDistillHomework
          ? h("button", { type: "button", class: "btn ghost sm mx-distill-homework-btn", title: "Distill this homework with a free model", onclick: () => void deps.onDistillHomework?.(tk.id) }, "Distill HW")
          : null,
        h("button", { type: "button", class: "link small", onclick: () => deps.onOpenInList(tk.id) }, "Open in List →"),
      ),
    );
  };

  // Feature 10: Top-3 "Do This Next" Ranked Queue
  const buildTop3Strip = () => {
    const top3 = filtered.slice(0, 3);
    return top3.length
      ? h(
          "div",
          { class: "mx-top3" },
          h("div", { class: "mx-top3-head" }, h("b", { class: "small" }, "Recommended Next Queue"), h("span", { class: "muted small" }, "Score blends urgency, grade impact & quick-win bonus")),
          h(
            "div",
            { class: "mx-top3-cards" },
            top3.map((r, idx) =>
              h(
                "div",
                { class: "mx-top3-card" },
                h("span", { class: "rank-n" }, String(idx + 1)),
                h("div", { class: "mx-top3-info", onclick: () => { selectedTaskId = r.task.id; deps.render(); } },
                  h("b", null, r.task.title),
                  h("small", { class: "muted" }, `${r.task.course || "Personal"} · ${remMinutes(r.task)}m · ${QUADRANT[r.quadrant].label}`),
                ),
                h("button", { type: "button", class: "btn primary sm", onclick: () => deps.onFocusTask(r.task.id) }, svg(ICON.play), "Start"),
              ),
            ),
          ),
        )
      : null;
  };
  const top3Strip = buildTop3Strip();

  renderGridFn = renderGrid;
  renderScatterFn = renderScatterMap;
  renderInspectorFn = () => { inspectorHost?.replaceChildren(renderInspector()); };
  renderTop3Fn = () => { top3Host?.replaceChildren(...(buildTop3Strip() ? [buildTop3Strip()!] : [])); };

  const rootEl = h(
    "section",
    { class: "card matrix-card", style: "--i:1" },
    overloadBanner,
    radarBanner,
    toolbar,
    courseLoadBar,
    renderDistillDrawer(),
    tunerPanel,
    batchBar,
    h("div", { class: "mx-main-layout" },
      (resultsHost = h("div", { class: "mx-results-host" }, viewMode === "scatter" ? renderScatterMap() : renderGrid())),
      (inspectorHost = h("div", { class: "mx-inspector-host" }, renderInspector())),
    ),
    (top3Host = h("div", { class: "mx-top3-host" }, ...(top3Strip ? [top3Strip] : []))),
    h("p", { class: "muted small" }, "Drag tasks across quadrants (or bubbles across the 2D scatter map) to reprioritize and automatically re-plan. Keys: j/k or ↑/↓ cycle · 1-4 move quadrant · t Today · d Done · f Focus."),
  );
  matrixRootEl = rootEl;
  return rootEl;
}
