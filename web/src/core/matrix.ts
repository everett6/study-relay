// Built-in decision matrices. Pure functions: no DOM, no state changes.
//
//  - Priority matrix (urgent x important) and effort/impact matrix for tasks: they order the
//    weekly plan, label tasks in the UI and tell the AI what matters.
//  - A generic weighted decision matrix (`decide`) for anything: options x criteria x weights.
import type { State, Task } from "./types";
import { parseLocal } from "./time";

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
