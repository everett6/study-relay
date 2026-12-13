// Built-in decision matrices. Pure functions: no DOM, no state changes.
//
//  - Priority matrix (urgent x important) and effort/impact matrix for tasks: they order the
//    weekly plan, label tasks in the UI and tell the AI what matters.
//  - A generic weighted decision matrix (`decide`) for anything: options x criteria x weights.
import type { Rules, State, Task, WorkMode } from "./types";
import { hm, isoDow, parseLocal } from "./time";
import { matchCourse } from "./grades";
import { isDoTodayTask, isPianoItem } from "./schedule";

const clamp = (x: number) => Math.max(0, Math.min(1, x));

export interface Signals {
  urgency: number;    // 0 = no deadline pressure, 1 = due now / overdue
  importance: number; // 0 = trivial, 1 = grade-critical
  effort: number;     // 0 = a few minutes, 1 = a big, hard job
  impact: number;     // value of finishing it (importance, plus a bonus for weak courses)
}

export type Quadrant = "do" | "schedule" | "quick" | "later";
export const QUADRANT: Record<Quadrant, { label: string; hint: string }> = {
  do: { label: "Do now", hint: "urgent and important" },
  schedule: { label: "Plan it", hint: "important, not urgent yet" },
  quick: { label: "Quick", hint: "urgent but small or low-stakes" },
  later: { label: "Later", hint: "not urgent, low-stakes" },
};
export type EffortImpact = "quick-win" | "big-bet" | "fill-in" | "time-sink";
export const EFFORT_IMPACT: Record<EffortImpact, string> = {
  "quick-win": "Quick win", "big-bet": "Deep work", "fill-in": "Fill-in", "time-sink": "Time sink",
};

const remainingMin = (t: Task) => Math.max(0, (t.human_minutes ?? t.estimated_minutes ?? 30) - (t.logged_minutes ?? 0));

/** Raw 0..1 signals for one task. */
export function taskSignals(t: Task, state: Pick<State, "tasks" | "grades" | "flags">, now: Date): Signals {
  // urgency: do-today (expiry-aware) or overdue = 1, then it falls off over two weeks
  // (half-way at 3 days; "urgent" = due within ~3.5 days)
  const doToday = isDoTodayTask(t, now);
  let urgency = doToday ? 1 : 0.05;
  const due = t.due_at ? parseLocal(t.due_at) : null;
  const pre = t.preclear_by ? parseLocal(t.preclear_by) : null;
  const dl = pre && pre > now ? pre : due;
  if (!doToday && dl) {
    const h = (dl.getTime() - now.getTime()) / 3600000;
    // a malformed date gives NaN, which would poison the sort; treat it as "no deadline"
    if (Number.isFinite(h)) urgency = h <= 0 ? 1 : Math.max(0.1, clamp(1 / (1 + h / 72)));
  }
  // importance: points relative to the course's biggest open item, the student's priority, grade gap.
  // Peer/grade lookups go through matchCourse so "Precalculus/AP" ~ "precalculus" agree everywhere.
  const peers = state.tasks.filter((x) => !x.deleted_at && x.status === "open" && (x.course === t.course || matchCourse([{ course: x.course }], t.course)?.course === x.course) && x.points != null);
  const maxPts = Math.max(0, ...peers.map((x) => x.points ?? 0));
  const pts = t.points != null && maxPts > 0 ? clamp(t.points / maxPts) : 0.4;
  const cat = t.category === "test" || t.task_type === "Exam" ? 0.35
    : t.category === "project" || t.category === "quiz" ? 0.2 : 0;
  const pri = t.priority === "high" ? 0.3 : t.priority === "low" ? -0.3 : 0;
  const g = matchCourse((state.grades ?? []).filter((x) => !x.ignore), t.course);
  const gap = g?.score != null ? clamp(((g.target ?? 93) - g.score) / 10) * 0.25 : 0;
  const flagged = t.source === "makeup" || (state.flags ?? []).some((f) => (f.task_id === t.id || f.id === t.id) && f.status !== "dismissed") ? 0.25 : 0;
  const importance = clamp(0.25 + pts * 0.35 + cat + pri + gap + flagged);
  // effort: minutes (2 h = 1) blended with how hard it is (load 1-5)
  const effort = clamp(0.65 * clamp(remainingMin(t) / 120) + 0.35 * clamp(((t.cognitive_load ?? 3) - 1) / 4));
  const impact = clamp(importance + gap * 0.5);
  return { urgency, importance, effort, impact };
}

export interface MatrixWeights {
  urgency: number;
  importance: number;
  quickWin: number;
}

export interface MatrixRankOptions {
  tasks?: Task[];
  urgencyCutoff?: number;
  importanceCutoff?: number;
  weights?: MatrixWeights;
}

export const DEFAULT_MATRIX_WEIGHTS: MatrixWeights = { urgency: 0.45, importance: 0.4, quickWin: 0.15 };

/** Remaining minutes for a task (estimate minus logged, never negative). */
export function taskRemainingMinutes(t: Task): number {
  return remainingMin(t);
}

// ---------------------------------------------------------------- preset weight profiles

export type MatrixPresetId = "balanced" | "exam-cram" | "deep-work" | "quick-wins";

export interface MatrixPreset {
  id: MatrixPresetId;
  label: string;
  hint: string;
  weights: MatrixWeights;
  urgencyCutoff: number;
  importanceCutoff: number;
}

/** One-click tuner profiles. Weights should sum to ~1; cutoffs move the quadrant lines too. */
export const MATRIX_PRESETS: MatrixPreset[] = [
  {
    id: "balanced",
    label: "Balanced",
    hint: "Default blend of deadlines, grade impact and quick wins",
    weights: { ...DEFAULT_MATRIX_WEIGHTS },
    urgencyCutoff: 0.45,
    importanceCutoff: 0.5,
  },
  {
    id: "exam-cram",
    label: "Exam Cram",
    hint: "Deadlines dominate — surface everything due soon",
    weights: { urgency: 0.65, importance: 0.25, quickWin: 0.1 },
    urgencyCutoff: 0.4,
    importanceCutoff: 0.45,
  },
  {
    id: "deep-work",
    label: "Deep Work",
    hint: "Grade impact dominates — protect long, important work",
    weights: { urgency: 0.25, importance: 0.6, quickWin: 0.15 },
    urgencyCutoff: 0.55,
    importanceCutoff: 0.4,
  },
  {
    id: "quick-wins",
    label: "Quick Wins",
    hint: "Boost short, high-value tasks you can clear fast",
    weights: { urgency: 0.35, importance: 0.25, quickWin: 0.4 },
    urgencyCutoff: 0.45,
    importanceCutoff: 0.5,
  },
];

export function presetById(id: string): MatrixPreset | undefined {
  return MATRIX_PRESETS.find((p) => p.id === id);
}

const weightsClose = (a: MatrixWeights, b: MatrixWeights, eps = 0.001) =>
  Math.abs(a.urgency - b.urgency) <= eps && Math.abs(a.importance - b.importance) <= eps && Math.abs(a.quickWin - b.quickWin) <= eps;

/** The preset matching the current tuner settings, or null when the user has customized ("Custom"). */
export function activePresetId(weights: MatrixWeights, urgencyCutoff: number, importanceCutoff: number): MatrixPresetId | null {
  const hit = MATRIX_PRESETS.find(
    (p) => weightsClose(p.weights, weights) && Math.abs(p.urgencyCutoff - urgencyCutoff) <= 0.001 && Math.abs(p.importanceCutoff - importanceCutoff) <= 0.001,
  );
  return hit?.id ?? null;
}

// ---------------------------------------------------------------- quadrant capacity / stats

export interface QuadrantStat {
  quadrant: Quadrant;
  count: number;
  minutes: number;
}

export interface QuadrantCapacity {
  perQuadrant: Record<Quadrant, QuadrantStat>;
  totalMinutes: number;
  /** Remaining minutes in the "Do now" quadrant. */
  doNowMinutes: number;
  freeTodayMinutes: number;
  /** freeTodayMinutes - doNowMinutes (negative when overloaded). */
  remainingFreeMinutes: number;
  /** How much Do-now work exceeds today's free time (0 when it fits). */
  overByMinutes: number;
  /** doNowMinutes / freeTodayMinutes; Infinity when there is no free time but Do-now work exists. */
  utilization: number;
  feasible: boolean;
  /** Do-now tasks (in ranked order) that cumulatively fit in freeTodayMinutes. */
  fitsCount: number;
  fitsMinutes: number;
}

/** Count + remaining minutes per quadrant for an already-ranked list. */
export function quadrantStats(ranked: TaskRank[]): Record<Quadrant, QuadrantStat> {
  const out = {} as Record<Quadrant, QuadrantStat>;
  for (const q of ["do", "schedule", "quick", "later"] as Quadrant[]) out[q] = { quadrant: q, count: 0, minutes: 0 };
  for (const r of ranked) {
    const s = out[r.quadrant];
    s.count += 1;
    s.minutes += taskRemainingMinutes(r.task);
  }
  return out;
}

/** Compare total "Do now" remaining minutes against today's free minutes. */
export function quadrantCapacity(ranked: TaskRank[], freeTodayMinutes: number): QuadrantCapacity {
  const perQuadrant = quadrantStats(ranked);
  const doNowMinutes = perQuadrant.do.minutes;
  const free = Math.max(0, Number.isFinite(freeTodayMinutes) ? freeTodayMinutes : 0);
  let fitsCount = 0;
  let fitsMinutes = 0;
  for (const r of ranked) {
    if (r.quadrant !== "do") continue;
    const m = taskRemainingMinutes(r.task);
    if (fitsMinutes + m > free) break;
    fitsMinutes += m;
    fitsCount += 1;
  }
  return {
    perQuadrant,
    totalMinutes: ranked.reduce((a, r) => a + taskRemainingMinutes(r.task), 0),
    doNowMinutes,
    freeTodayMinutes: free,
    remainingFreeMinutes: free - doNowMinutes,
    overByMinutes: Math.max(0, doNowMinutes - free),
    utilization: free > 0 ? doNowMinutes / free : doNowMinutes > 0 ? Number.POSITIVE_INFINITY : 0,
    feasible: doNowMinutes <= free,
    fitsCount,
    fitsMinutes,
  };
}

// ---------------------------------------------------------------- keyboard navigation helpers

const QUAD_KEYS: Quadrant[] = ["do", "schedule", "quick", "later"];

/** Map a "1".."4" shortcut key to a quadrant (same order as QUAD_KEYS), else null. */
export function quadrantForKey(key: string): Quadrant | null {
  const n = Number(key);
  return Number.isInteger(n) && n >= 1 && n <= QUAD_KEYS.length ? QUAD_KEYS[n - 1] : null;
}

/**
 * Next/previous task id in an ordered list, wrapping around.
 * Unknown current id: forward delta lands on the first item, backward on the last.
 */
export function nextTaskId(ids: string[], currentId: string | null, delta: number): string | null {
  if (!ids.length) return null;
  const step = Math.trunc(delta) || 1;
  const idx = currentId ? ids.indexOf(currentId) : -1;
  if (idx < 0) return step >= 0 ? ids[0] : ids[ids.length - 1];
  const next = ((idx + step) % ids.length + ids.length) % ids.length;
  return ids[next];
}

/** Scatter bubble radius (px) for a remaining-minutes value, clamped so tiny/huge tasks stay clickable. */
export function scatterRadiusForMinutes(minutes: number): number {
  if (!Number.isFinite(minutes) || minutes <= 0) return 8;
  return Math.max(8, Math.min(18, 7 + Math.sqrt(minutes) * 0.8));
}

export function quadrant(s: Signals, urgencyCutoff = 0.45, importanceCutoff = 0.5): Quadrant {
  const u = s.urgency >= urgencyCutoff, i = s.importance >= importanceCutoff;
  return u && i ? "do" : i ? "schedule" : u ? "quick" : "later";
}

export function effortImpact(s: Signals): EffortImpact {
  const hiE = s.effort >= 0.45, hiI = s.impact >= 0.5;
  return hiI ? (hiE ? "big-bet" : "quick-win") : (hiE ? "time-sink" : "fill-in");
}

/** One number for ordering: urgency and importance dominate, small wins get a nudge. */
export function priorityScore(s: Signals, w: MatrixWeights = DEFAULT_MATRIX_WEIGHTS): number {
  const total = w.urgency + w.importance + w.quickWin;
  const norm = total > 0 ? total : 1;
  return (w.urgency / norm) * s.urgency + (w.importance / norm) * s.importance + (w.quickWin / norm) * (1 - s.effort) * s.impact;
}

export interface TaskRank { task: Task; signals: Signals; score: number; quadrant: Quadrant; kind: EffortImpact; why: string }

/** Open tasks ranked by the priority matrix with optional custom cutoffs and weights. */
export function rankTasksWithOptions(
  state: Pick<State, "tasks" | "grades" | "flags">,
  now: Date,
  opts: MatrixRankOptions = {},
): TaskRank[] {
  const uCut = opts.urgencyCutoff ?? 0.45;
  const iCut = opts.importanceCutoff ?? 0.5;
  const weights = opts.weights ?? DEFAULT_MATRIX_WEIGHTS;
  const pool = (opts.tasks ?? state.tasks.filter((t) => t.status === "open")).filter((t) => !t.deleted_at && !isPianoItem(t));
  return pool.map((task) => {
    const signals = taskSignals(task, state, now);
    const q = quadrant(signals, uCut, iCut), kind = effortImpact(signals);
    return { task, signals, score: priorityScore(signals, weights), quadrant: q, kind, why: whyLine(signals, q, kind) };
  }).sort((a, b) => b.score - a.score);
}

/** Open tasks ranked by the priority matrix, best first. */
export function rankTasks(state: Pick<State, "tasks" | "grades" | "flags">, now: Date, tasks?: Task[]): TaskRank[] {
  return rankTasksWithOptions(state, now, { tasks });
}

function whyLine(s: Signals, q: Quadrant, k: EffortImpact): string {
  const pct = (x: number) => Math.round(x * 100);
  return `${QUADRANT[q].label} · ${EFFORT_IMPACT[k]} (urgency ${pct(s.urgency)}, importance ${pct(s.importance)}, effort ${pct(s.effort)})`;
}

/** Compact matrix lines for the AI's context: "[Do now · Quick win] Bio: lab (due Mon, 40m)". */
export function matrixLine(r: TaskRank): string {
  return `[${QUADRANT[r.quadrant].label} · ${EFFORT_IMPACT[r.kind]}]`;
}

// ---------------------------------------------------------------- generic decision matrix

export interface DecisionCriterion { name: string; weight: number; /** true = lower score is better (cost, time) */ lower_better?: boolean }
export interface DecisionResult {
  ranking: { option: string; total: number; parts: number[] }[];
  weights: number[];          // normalized, sum 1
  winner: string;
  margin: number;             // winner minus runner-up, 0..10 scale
  robust: boolean;            // does the winner survive a +-30% swing in any single weight?
  deciding: string;           // the criterion that most separates the top two
}

/**
 * Weighted decision matrix for any choice. `scores[o][c]` is option o on criterion c, 0..10.
 * Weights are normalized; `lower_better` criteria are flipped (10 - x).
 */
export function decide(options: string[], criteria: DecisionCriterion[], scores: number[][]): DecisionResult | null {
  if (options.length < 2 || !criteria.length || scores.length !== options.length) return null;
  // weights may arrive as strings or junk from the AI: anything not a positive number counts as 0,
  // and if nothing is positive every criterion counts equally
  const raw = criteria.map((c) => { const w = Number(c.weight); return Number.isFinite(w) && w > 0 ? w : 0; });
  const rsum = raw.reduce((a, b) => a + b, 0);
  const weights = rsum > 0 ? raw.map((w) => w / rsum) : raw.map(() => 1 / criteria.length);
  const val = (o: number, c: number) => {
    const x = Math.max(0, Math.min(10, Number(scores[o]?.[c]) || 0));
    return criteria[c].lower_better ? 10 - x : x;
  };
  const total = (w: number[]) => options.map((_, o) => criteria.reduce((a, _c, c) => a + w[c] * val(o, c), 0));
  const base = total(weights);
  // sort on the unrounded totals (rounding first could crown the wrong option on a near-tie),
  // and track indexes, not names, so duplicate option names still work
  const order = options.map((_, o) => o).sort((x, y) => base[y] - base[x]);
  const ranking = order.map((o) => ({ option: options[o], total: Math.round(base[o] * 10) / 10, parts: criteria.map((_c, c) => val(o, c)) }));
  const top = order[0], second = order[1];
  // sensitivity: nudge each weight up/down 30% (renormalized) and see if the winner changes
  let robust = true;
  for (let c = 0; c < criteria.length && robust; c++) {
    for (const f of [0.7, 1.3]) {
      const w = weights.map((x, i) => (i === c ? x * f : x));
      const s = w.reduce((a, b) => a + b, 0) || 1;
      const t = total(w.map((x) => x / s));
      if (t.some((x, i) => i !== top && x > t[top] + 1e-9)) { robust = false; break; }
    }
  }
  let deciding = criteria[0].name, best = -Infinity;
  criteria.forEach((cr, c) => { const d = weights[c] * (val(top, c) - val(second, c)); if (d > best) { best = d; deciding = cr.name; } });
  return { ranking, weights, winner: ranking[0].option, margin: Math.round((base[top] - base[second]) * 10) / 10, robust, deciding };
}

/** Plain-language summary of a decision. */
export function decisionText(r: DecisionResult): string {
  const rows = r.ranking.map((x, i) => `${i + 1}. ${x.option}: ${x.total}/10`).join("\n");
  const close = r.margin < 0.5 ? "It's very close" : r.robust ? "Clear winner" : "Winner, but it depends on your weights";
  return `${rows}\n${close}: ${r.winner} (by ${r.margin}). Deciding factor: ${r.deciding}.`;
}

// ---------------------------------------------------------------- classwork vs. homework probability matrix

export type ClassworkBand = "likely-classwork" | "mixed" | "likely-homework";
export type ClassworkQuad = "skip-home" | "check-class" | "do-home" | "home-queue";

export const CLASSWORK_QUAD: Record<ClassworkQuad, { label: string; hint: string }> = {
  "skip-home": { label: "In-class (skip at home)", hint: "high classwork probability, low home pressure" },
  "check-class": { label: "Verify class time", hint: "likely classwork, high stakes or due soon" },
  "do-home": { label: "Do at home", hint: "likely homework, urgent or high effort" },
  "home-queue": { label: "Home queue", hint: "likely homework, lower immediate pressure" },
};

export interface ClassworkEval {
  task: Task;
  prob: number;          // 0..1 inferred probability of being classwork
  mode: WorkMode;        // effective mode: task.work_mode ?? (prob >= 0.55 ? "classwork" : "homework")
  confirmed: boolean;    // true iff task.work_mode is explicitly set
  band: ClassworkBand;   // >= 0.65 likely-classwork, >= 0.35 mixed, < 0.35 likely-homework
  quad: ClassworkQuad;   // 2x2 probability x urgency/effort quadrant
  reasons: string[];     // up to 3 concise evidence strings
}

const CW_PHRASES = /\b(classwork|in[- ]?class|warm[- ]?up|bell[- ]?ringer|do[- ]?now|exit ticket|participation|activity|station|socratic|fishbowl|seminar|gallery walk|during class|rehearse|recite|poem|spoken word|guided notes|notebook check|partner work|group activity)\b/i;
const HW_PHRASES = /\b(homework|\bhw\b|problem set|at home|take[- ]?home|final exam|midterm|unit test|study guide|review sheet|practice exam|essay revision|aime|usaaio|jshs|milestone|ap macro)\b/i;
const EXTERNAL_COURSE = /\b(aime|usaaio|research|act|macroeconomics|college planning)\b/i;
const HUMANITIES_COURSE = /\b(english|lit|history|spanish|chinese|mandarin|french|art|drama)\b/i;

/** Log-odds classifier estimating probability that an assignment is done in class rather than at home. */
export function classworkProb(
  t: Task,
  rules?: Pick<Rules, "school_days" | "school_start" | "school_end" | "school_end_by_day">,
): { prob: number; reasons: string[] } {
  let z = -0.35; // slight prior toward homework when no classwork signals appear
  const ev: { weight: number; label: string }[] = [];
  const bump = (dw: number, label?: string) => {
    z += dw;
    if (label) ev.push({ weight: Math.abs(dw), label });
  };
  const body = `${t.title} ${t.description ?? ""}`;
  if (CW_PHRASES.test(body)) bump(2.2, "in-class wording");
  if (HW_PHRASES.test(body)) bump(-2.3, "homework/exam wording");
  if (t.source === "makeup" || EXTERNAL_COURSE.test(t.course || "")) bump(-2.4, "out-of-school track");

  if (t.due_at) {
    const due = parseLocal(t.due_at);
    if (Number.isFinite(due.getTime())) {
      const dm = due.getHours() * 60 + due.getMinutes();
      const dow = isoDow(due);
      const schoolDays = rules?.school_days ?? [1, 2, 3, 4, 5];
      const sStart = hm(rules?.school_start ?? "08:30");
      const sEnd = hm(rules?.school_end_by_day?.[String(dow)] ?? rules?.school_end ?? "14:45");
      if (schoolDays.includes(dow) && dm >= sStart && dm <= sEnd + 15) bump(1.35, "due during school");
      else if (dm >= 21 * 60 || !schoolDays.includes(dow)) bump(-0.75, "evening/weekend due");
    }
  }

  const desc = t.description ?? "";
  if (/submit:\s*(on paper|none|in person)/i.test(desc)) bump(1.1, "in-person/paper");
  else if (/submit:\s*.*(upload|external tool|text entry|quiz)/i.test(desc)) bump(-0.35, "online submit");

  if (HUMANITIES_COURSE.test(t.course || "") && t.category !== "test") bump(0.35, "humanities/art");
  if (remainingMin(t) <= 30 || (t.points != null && t.points > 0 && t.points <= 15)) bump(0.35, "short/low-points");
  if (t.category === "test" || t.task_type === "Exam" || (t.points != null && t.points >= 50)) bump(-0.75, "major exam/weight");

  const raw = 1 / (1 + Math.exp(-z));
  const prob = Math.round(Math.max(0.02, Math.min(0.98, raw)) * 100) / 100;
  ev.sort((a, b) => b.weight - a.weight);
  const reasons = [...new Set(ev.map((x) => x.label))].slice(0, 3);
  return { prob, reasons };
}

/** Probability above which an unconfirmed task is treated as classwork (UI grid, pills, planner). */
export const CW_CUTOFF = 0.55;

export function rankClasswork(
  state: Pick<State, "tasks" | "grades" | "flags" | "rules">,
  now: Date,
  tasks?: Task[],
): ClassworkEval[] {
  return (tasks ?? state.tasks.filter((t) => t.status === "open")).filter((t) => !t.deleted_at && !isPianoItem(t)).map((task) => {
    const { prob, reasons } = classworkProb(task, state.rules);
    const sig = taskSignals(task, state, now);
    const confirmed = task.work_mode === "classwork" || task.work_mode === "homework";
    const mode: WorkMode = task.work_mode ?? (prob >= CW_CUTOFF ? "classwork" : "homework");
    const band: ClassworkBand = prob >= 0.65 ? "likely-classwork" : prob >= 0.35 ? "mixed" : "likely-homework";
    const hiCW = task.work_mode ? task.work_mode === "classwork" : prob >= CW_CUTOFF;
    const hiUrg = sig.urgency >= 0.45 || sig.effort >= 0.55;
    const quad: ClassworkQuad = hiCW ? (hiUrg ? "check-class" : "skip-home") : (hiUrg ? "do-home" : "home-queue");
    return { task, prob, mode, confirmed, band, quad, reasons };
  }).sort((a, b) => Number(b.task.work_mode === "classwork") - Number(a.task.work_mode === "classwork")
    || Number(a.task.work_mode === "homework") - Number(b.task.work_mode === "homework")
    || b.prob - a.prob);
}
