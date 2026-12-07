// Built-in decision matrices. Pure functions: no DOM, no state changes.
//
//  - Priority matrix (urgent x important) and effort/impact matrix for tasks: they order the
//    weekly plan, label tasks in the UI and tell the AI what matters.
//  - A generic weighted decision matrix (`decide`) for anything: options x criteria x weights.
import type { Rules, State, Task, WorkMode } from "./types";
import { hm, isoDow, parseLocal } from "./time";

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
  // urgency: overdue = 1, then it falls off over two weeks (half-way at 3 days; "urgent" = due within ~3.5 days)
  let urgency = 0.05;
  const due = t.due_at ? parseLocal(t.due_at) : null;
  const pre = t.preclear_by ? parseLocal(t.preclear_by) : null;
  const dl = pre && pre > now ? pre : due;
  if (dl) {
    const h = (dl.getTime() - now.getTime()) / 3600000;
    // a malformed date gives NaN, which would poison the sort; treat it as "no deadline"
    if (Number.isFinite(h)) urgency = h <= 0 ? 1 : Math.max(0.1, clamp(1 / (1 + h / 72)));
  }
  // importance: points relative to the course's biggest open item, the student's priority, grade gap
  const peers = state.tasks.filter((x) => x.course === t.course && x.points != null && x.status === "open");
  const maxPts = Math.max(0, ...peers.map((x) => x.points ?? 0));
  const pts = t.points != null && maxPts > 0 ? clamp(t.points / maxPts) : 0.4;
  const cat = t.category === "test" || t.task_type === "Exam" ? 0.35
    : t.category === "project" || t.category === "quiz" ? 0.2 : 0;
  const pri = t.priority === "high" ? 0.3 : t.priority === "low" ? -0.3 : 0;
  const g = (state.grades ?? []).find((x) => x.course === t.course && !x.ignore);
  const gap = g?.score != null ? clamp(((g.target ?? 93) - g.score) / 10) * 0.25 : 0;
  const flagged = t.source === "makeup" || (state.flags ?? []).some((f) => f.task_id === t.id && f.status !== "dismissed") ? 0.25 : 0;
  const importance = clamp(0.25 + pts * 0.35 + cat + pri + gap + flagged);
  // effort: minutes (2 h = 1) blended with how hard it is (load 1-5)
  const effort = clamp(0.65 * clamp(remainingMin(t) / 120) + 0.35 * clamp(((t.cognitive_load ?? 3) - 1) / 4));
  const impact = clamp(importance + gap * 0.5);
  return { urgency, importance, effort, impact };
}

export function quadrant(s: Signals): Quadrant {
  const u = s.urgency >= 0.45, i = s.importance >= 0.5;
  return u && i ? "do" : i ? "schedule" : u ? "quick" : "later";
}

export function effortImpact(s: Signals): EffortImpact {
  const hiE = s.effort >= 0.45, hiI = s.impact >= 0.5;
  return hiI ? (hiE ? "big-bet" : "quick-win") : (hiE ? "time-sink" : "fill-in");
}

/** One number for ordering: urgency and importance dominate, small wins get a nudge. */
export function priorityScore(s: Signals): number {
  return 0.45 * s.urgency + 0.4 * s.importance + 0.15 * (1 - s.effort) * s.impact;
}

export interface TaskRank { task: Task; signals: Signals; score: number; quadrant: Quadrant; kind: EffortImpact; why: string }

/** Open tasks ranked by the priority matrix, best first. */
export function rankTasks(state: Pick<State, "tasks" | "grades" | "flags">, now: Date, tasks?: Task[]): TaskRank[] {
  return (tasks ?? state.tasks.filter((t) => t.status === "open")).map((task) => {
    const signals = taskSignals(task, state, now);
    const q = quadrant(signals), kind = effortImpact(signals);
    return { task, signals, score: priorityScore(signals), quadrant: q, kind, why: whyLine(signals, q, kind) };
  }).sort((a, b) => b.score - a.score);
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
  return (tasks ?? state.tasks.filter((t) => t.status === "open")).map((task) => {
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
