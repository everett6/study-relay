// "Finish the English homework, the physics worksheet and AIME on Friday": each piece of work gets
// its own kept block on the calendar. Times come from when the student usually studies, the work's
// difficulty (hard work first, never hard work late at night), breaks between blocks, and the fixed
// parts of the day (school, meals, events, sleep). A day that is fully blocked moves to the next one.

import type { Block, State, Task } from "../core/types";
import { SCHOOL } from "../core/types";
import { addDays, atMin, fmtDate, fmtLocal, hm12, isoDow, parseLocal, startOfDay } from "../core/time";
import { aimeGapOk, fixedSpans, freeIntervals, isHiddenHold, isPianoItem, isRecommendationSpan, splitChunks } from "../core/schedule";
import { applyEstimate, heuristicEstimate, resolveTarget, TASK_WORDS } from "../ai/heuristics";
import { justGoal } from "./blocks";
import { templateSteps, type WorkStep } from "../ai/breakdown";

export interface WorkItem { what: string; minutes?: number | null; taskId?: string }
export interface WorkPlan {
  tasks: Task[];        // new items the calendar blocks belong to
  steps: Record<string, WorkStep[]>; // task id -> the steps its blocks follow
  blocks: Block[];      // the new kept blocks
  replaces: string[];   // task ids whose old planned blocks give way to these
  lines: string[];      // "Fri 4:15–5:00 PM · Physics worksheet"
  notes: string[];      // what didn't go as asked
}

const WINDOWS: Record<string, [number, number]> = { morning: [360, 720], afternoon: [720, 1020], evening: [1020, 1439] };
const COURSE_WORDS: [RegExp, string][] = [
  [/\b(english|essay|reading|novel|poem|paper menagerie|lit)\b/i, "English"], [/\bphysics\b/i, "Physics"],
  [/\b(chem|chemistry)\b/i, "Chemistry"], [/\b(bio|biology)\b/i, "Biology"], [/\b(calc|calculus|precalc|math|algebra|geometry|stats?)\b/i, "Math"],
  [/\b(history|apush|govt?|government|econ)\b/i, "History"], [/\b(spanish|french|chinese|japanese|latin)\b/i, "Language"],
  [/\b(cs|coding|programming|computer science)\b/i, "Computer Science"],
];
const GENERIC = new Set(["homework", "hw", "worksheet", "assignment", "work", "class", "the", "my", "and", "of", "for", "to", "on", "in", "a", "an",
  "finish", "do", "study", "review", "practice"]);
const words = (s: string) => (s.toLowerCase().replace(/extra[\s-]*credit/g, "ec").match(/[a-z0-9.]+/g) ?? []).filter((w) => !GENERIC.has(w) && w.length > 1);
/** True when the item names something in the assignment's title, not just its course. */
function sharesTitleWord(what: string, t: Task): boolean {
  const course = new Set(words(t.course));
  const title = new Set(words(t.title));
  return words(what).some((w) => !course.has(w) && title.has(w));
}
const minOfDay = (d: Date) => d.getHours() * 60 + d.getMinutes();
const tidyTitle = (s: string) => s.replace(/\s+/g, " ").trim().replace(/^./, (c) => c.toUpperCase()).slice(0, 80);

/** How often the student has started studying at each half hour (last 8 weeks), 0..1. */
export function usualTimes(state: State, now: Date): number[] {
  const slots = Array<number>(48).fill(0);
  const since = addDays(now, -56).getTime();
  for (const s of state.sessions) {
    const end = new Date(s.ended_at).getTime();
    if (!(end > since) || s.actual_min <= 0) continue;
    const start = new Date(end - s.actual_min * 60000);
    slots[Math.floor(minOfDay(start) / 30)] += 1;
  }
  const top = Math.max(...slots);
  return top ? slots.map((x) => x / top) : slots;
}

/** Why a day couldn't take a block of `len` minutes (accuracy matters so a busy day isn't called "blocked"). */
function blockedWhy(state: State, day: Date, len: number, busy: [Date, Date][], now: Date): string {
  const all = state.events.find((e) => !isHiddenHold(e) && parseLocal(e.start) <= day && parseLocal(e.end).getTime() >= atMin(day, 23 * 60).getTime());
  if (all) return all.title;
  if ((state.rules.rest_days ?? []).includes(((day.getDay() + 6) % 7) + 1)) return "a rest day";
  const ivs = freeIntervals(state.rules, day, state.events, busy, now);
  const totalFree = ivs.reduce((sum, iv) => sum + Math.round((iv.e.getTime() - iv.s.getTime()) / 60000), 0);
  if (totalFree >= state.rules.min_block_min) {
    return `no single ${len}-min gap left (${totalFree} min open across shorter/other gaps)`;
  }
  return "no free study time left";
}

/** One piece of work from the student's list: an assignment, a weekly goal, or new work. */
export interface Piece { title: string; minutes: number; load: number; task?: Task; bucket?: string; steps?: WorkStep[] }

/** What each item is. New work gets a new task (returned in `tasks`). */
export function resolveWork(state: State, items: WorkItem[], newId: () => string): { pieces: Piece[]; tasks: Task[] } {
  const r = state.rules;
  // homework matches homework: saved long-range milestones (college planning) are never the work itself
  const open = state.tasks.filter((t) => !t.deleted_at && t.status === "open" && !isPianoItem(t) && !(t.source === "assistant" && t.course === "College Planning"));
  const used = new Set<string>();
  const pieces: Piece[] = [], tasks: Task[] = [];
  for (const it of items) {
    const what = it.what.trim();
    if (!what) continue;
    const found = resolveTarget(what, state.buckets, open.filter((t) => !used.has(t.id)));
    const key = found.key;
    // the same course isn't enough: the words that name the work must point at that assignment
    const task = it.taskId ? open.find((t) => t.id === it.taskId)
      : found.task && sharesTitleWord(what, found.task) ? found.task : undefined;
    if (task) used.add(task.id);
    const asked = it.minutes && it.minutes >= 5 ? Math.min(240, Math.round(it.minutes)) : null;
    if (task) {
      const left = Math.max(0, (task.human_minutes ?? task.estimated_minutes) - task.logged_minutes);
      const steps = task.steps?.some((x) => !x.done) && !asked ? task.steps.filter((x) => !x.done) : undefined;
      pieces.push({ title: task.title, minutes: asked ?? (left || 30), load: task.cognitive_load, task, steps });
    } else if (key && key !== SCHOOL && !TASK_WORDS.test(what)) {
      const b = state.buckets.find((x) => x.key === key)!;
      // "email Mr. A about Synopsys" counts toward Research but keeps the student's words
      pieces.push({ title: justGoal(what, b) ? key : tidyTitle(what), minutes: asked ?? r.block_min, load: b.load, bucket: key });
    } else {
      const course = COURSE_WORDS.find(([re]) => re.test(what))?.[1] ?? "Personal";
      const category = /\b(test|exam|quiz)\b/i.test(what) ? "quiz" : /\b(project|essay|paper)\b/i.test(what) && !/homework|hw/i.test(what) ? "project" : "homework";
      const est = heuristicEstimate({ category, course, title: what });
      const minutes = asked ?? est.minutes;
      const t: Task = applyEstimate({
        id: newId(), source: "chat", course, title: tidyTitle(what), category, task_type: est.task_type,
        due_at: undefined, cognitive_load: est.cognitive_load, llm_minutes: minutes, estimated_minutes: minutes, human_minutes: asked,
        confidence: est.confidence, recommended_45m_blocks: [], est_source: "heuristic", logged_minutes: 0, status: "open",
      } as Task, { ...est, minutes }, r.block_min, r.min_block_min);
      tasks.push(t);
      pieces.push({ title: t.title, minutes, load: t.cognitive_load, task: t });
    }
  }
  return { pieces, tasks };
}

/** Everything in one go, with template steps (the engine asks the model for steps in between). */
export function placeWork(state: State, items: WorkItem[], opts: { date?: string | null; window?: string | null; override?: boolean }, now: Date, newId: () => string): WorkPlan {
  const { pieces, tasks } = resolveWork(state, items, newId);
  for (const p of pieces) p.steps ??= templateSteps(`${p.task?.course ?? ""} ${p.title}`, p.minutes, p.load, state.rules.min_block_min);
  return schedulePieces(state, pieces, tasks, opts, now, newId);
}

/** Put the pieces on the calendar. Steps of one piece go in order, each after the one before,
 *  and before the work is due when there is room. */
export function schedulePieces(state: State, pieces: Piece[], tasks: Task[], opts: { date?: string | null; window?: string | null; override?: boolean }, now: Date, newId: () => string): WorkPlan {
  const r = state.rules;
  const out: WorkPlan = { tasks, steps: {}, blocks: [], replaces: [], lines: [], notes: [] };
  const firstDay = opts.date ? parseLocal(`${opts.date}T00:00`) : startOfDay(now);
  const [lo, hi] = opts.window ? WINDOWS[opts.window] ?? [0, 1439] : [0, 1439];
  const usual = usualTimes(state, now);
  // hardest first while fresh; equal difficulty keeps the order the student said it in
  const order = pieces.map((p, i) => [p, i] as const).sort((a, b) => b[0].load - a[0].load || a[1] - b[1]).map(([p]) => p);

  const busyByDay = new Map<string, [Date, Date][]>();
  const busyOn = (day: Date, ignorePinned = false) => {
    const k = `${fmtDate(day)}:${ignorePinned ? "ov" : "std"}`;
    if (!busyByDay.has(k)) {
      busyByDay.set(k, state.blocks.filter((b) => b.date === fmtDate(day)
        && (ignorePinned ? (b.status === "done" || (b.status === "planned" && parseLocal(b.start) < now && parseLocal(b.end) > now)) : (b.locked || b.status === "done"))
        && b.status !== "missed"
        && !order.some((p) => p.task && b.task_id === p.task.id && b.status === "planned"))
        .map((b) => [parseLocal(b.start), new Date(parseLocal(b.end).getTime() + r.break_min * 60000)] as [Date, Date]));
    }
    return busyByDay.get(k)!;
  };
  // the best start for a block of `len` minutes on `day`, not before `notBefore`, or null
  const bestSlot = (day: Date, len: number, load: number, notBefore: number, bucket?: string, anyWindow = false, includeSoftBuffers = false, ignorePinned = false, protectDinner = true): Date | null => {
    let best: { at: Date; score: number } | null = null;
    // "no AIME in the morning" (goal_windows) holds for blocks placed from chat too, including
    // the soft-buffer fallback — only an explicit opts.override drops it.
    const wins = bucket && !(includeSoftBuffers && opts.override) ? r.goal_windows?.[bucket] : undefined;
    const okWin = (m: number) => !wins?.length || wins.some((w) => (w === "morning" ? m < 720 : w === "afternoon" ? m >= 720 && m < 1020 : m >= 1020));
    const wLo = anyWindow ? 0 : lo;
    const wHi = anyWindow ? 1439 : hi;
    // Dinner stays protected even when soft buffers are included (mirrors schedule.ts/blocks.ts):
    // only snack/prep/quiet give way, never the meal itself — unless the student explicitly
    // overrides (protectDinner=false), in which case the note says so.
    const dinnerBusy: [Date, Date][] = includeSoftBuffers && protectDinner
      ? fixedSpans(r, startOfDay(day), state.events).filter((f) => f.kind === "dinner").map((f) => [f.s, f.e] as [Date, Date])
      : [];
    for (const iv of freeIntervals(r, day, state.events, busyOn(day, ignorePinned).concat(dinnerBusy), now, { includeSoftBuffers })) {
      const s0 = Math.max(minOfDay(iv.s), wLo), e0 = Math.min(iv.e.getTime() >= atMin(day, 24 * 60).getTime() ? 1440 : minOfDay(iv.e), wHi);
      for (let m = s0; m + len <= e0; m += 15) {
        if (atMin(day, m).getTime() < notBefore || !okWin(m)) continue;
        const mid = m + len / 2;
        const lateHard = load >= 4 && mid > 21 * 60 ? (mid - 21 * 60) / 30 : 0;
        // earlier is better a little; the student's usual hours are better a lot, more so for hard
        // steps (their best hours go to the hardest work); hard work late at night is worse
        const score = m / 600 - (1 + load / 5) * (usual[Math.floor(m / 30)] ?? 0) + lateHard;
        if (!best || score < best.score) best = { at: atMin(day, m), score };
      }
    }
    return best?.at ?? null;
  };

  let skipped = "";
  for (const p of order) {
    // goal practice (AIME, physics...) is a study session, not an assignment: no step-by-step slivers
    const steps = p.bucket ? [] : p.steps ?? [];
    // short work stays one block under its own name; longer work is one block (or more) per step
    const name = p.task?.course && p.task.course !== "Personal" && !p.title.startsWith(`${p.task.course}:`) ? `${p.task.course}: ${p.title}` : p.title;
    const units = steps.length > 1 && p.minutes > r.block_min + 10
      ? steps.flatMap((st) => splitChunks(st.minutes, r.block_min, r.min_block_min).map((len) => ({ len, load: st.load, title: `${name} — ${st.title}` })))
      // a goal session ("2 hr AIME") gets real sessions of up to an hour, not 30-min slivers
      : splitChunks(p.minutes, p.bucket ? Math.max(r.block_min, 60) : r.block_min, r.min_block_min).map((len) => ({ len, load: p.load, title: name }));
    if (p.task && steps.length) out.steps[p.task.id] = steps;
    const due = p.task?.due_at ? parseLocal(p.task.due_at) : null;
    const lastDay = due && due >= firstDay ? Math.min(6, Math.round((startOfDay(due).getTime() - firstDay.getTime()) / 864e5)) : 6;
    let notBefore = 0, placed = 0, late = false;
    // AIME spacing for chat-placed work: days already holding an AIME block (kept or just placed).
    const aimeDays = new Set<string>(state.blocks.filter((b) => !b.deleted_at && b.status !== "missed" && (b.bucket === "AIME" || /\baime\b/i.test(b.title))).map((b) => b.date));
    const isAimePiece = p.bucket === "AIME" || (p.task ? /\baime\b/i.test(`${p.task.course} ${p.task.title}`) : false);
    let placedDay = "";
    for (const u of units) {
      let at: Date | null = null, day = firstDay, overrodeRec = false;
      const start = notBefore ? Math.max(0, Math.round((startOfDay(new Date(notBefore)).getTime() - firstDay.getTime()) / 864e5)) : 0;
      const dayOk = (d: Date) => {
        const dow = isoDow(d);
        if ((r.rest_days ?? []).includes(dow)) return false;
        const allowed = p.bucket ? r.goal_days?.[p.bucket] : undefined;
        if (allowed?.length && !allowed.includes(dow)) return false;
        // AIME spacing bars a *different* piece's AIME work on a used day; units of this
        // same piece may share its day (they are one sitting, placed back to back).
        if (isAimePiece && fmtDate(d) !== placedDay && !aimeGapOk(fmtDate(d), aimeDays, 1)) return false;
        return true;
      };
      // before the due date first, then anywhere in the week
      for (const [from, to] of [[start, lastDay], [Math.max(start, lastDay + 1), 6]]) {
        for (let i = from; i <= to && !at; i++) {
          day = addDays(firstDay, i);
          if (!dayOk(day)) continue;
          at = bestSlot(day, u.len, u.load, notBefore, p.bucket);
          if (!at && i === 0 && opts.date && opts.window) at = bestSlot(day, u.len, u.load, notBefore, p.bucket, true);
          // Recommendations (dinner, decompress, quiet windows) yield on an explicitly requested day or override,
          // while Spanish, ThinkAcademy + drive, school, and sleep stay strictly protected.
          // Soft buffers (snack/prep/quiet) yield on a requested day, but dinner only yields
          // to an explicit override (protectDinner=false) — and goal windows still apply
          // unless overriding. The placed-during note below names whatever was overridden.
          if (!at && ((i === 0 && opts.date) || opts.override)) {
            at = bestSlot(day, u.len, u.load, notBefore, p.bucket, true, true, false)
              ?? (opts.override ? bestSlot(day, u.len, u.load, notBefore, p.bucket, true, true, false, false) : null)
              ?? (opts.override ? bestSlot(day, u.len, u.load, notBefore, p.bucket, true, true, true, false) : null);
            if (at) overrodeRec = true;
          }
          if (!at && i === 0 && opts.date && !skipped) skipped = blockedWhy(state, day, u.len, busyOn(day), now);
        }
        if (at) break;
      }
      if (!at) break;
      if (isAimePiece) { aimeDays.add(fmtDate(day)); placedDay = fmtDate(day); }
      const end = new Date(at.getTime() + u.len * 60000);
      if (due && end > due) late = true;
      busyOn(day).push([at, new Date(end.getTime() + r.break_min * 60000)]);
      busyOn(day, true).push([at, new Date(end.getTime() + r.break_min * 60000)]);
      notBefore = end.getTime() + r.break_min * 60000;
      out.blocks.push({ id: newId(), date: fmtDate(day), start: fmtLocal(at), end: fmtLocal(end),
        kind: p.bucket ? "bucket" : "task", task_id: p.task?.id, bucket: p.bucket ?? SCHOOL, title: u.title,
        load: u.load, quiet: false, locked: true, status: "planned" });
      if (overrodeRec) {
        const hit = fixedSpans(r, startOfDay(day), state.events).find((f) => isRecommendationSpan(f) && at! < f.e && end > f.s);
        if (hit) out.notes.push(`${u.title}: placed during ${hit.title} (recommendation)`);
      }
      const dayName = day.toLocaleDateString("en-US", { weekday: "short" });
      out.lines.push(`${dayName} ${hm12(fmtLocal(at))}–${hm12(fmtLocal(end))} · ${u.title}`);
      placed += u.len;
    }
    if (p.task && placed) out.replaces.push(p.task.id);
    if (late) out.notes.push(`${p.title}: part of it lands after it's due (no room before)`);
    // compare with what was split into blocks (step minutes need not add up to the estimate)
    const wanted = units.reduce((a, u) => a + u.len, 0);
    if (placed < wanted) out.notes.push(`${p.title}: ${wanted - placed} min didn't fit in the next 7 days`);
  }
  if (skipped && out.blocks.some((b) => b.date !== opts.date)) {
    const wd = parseLocal(`${opts.date}T00:00`).toLocaleDateString("en-US", { weekday: "long" });
    out.notes.unshift(skipped.startsWith("no single")
      ? `${wd} had ${skipped}, so the work went to the next open slot`
      : `${wd} is blocked (${skipped}), so the work went to the next free time`);
  }
  // keep the summary in time order
  const order2 = out.blocks.map((b, i) => [b.start, out.lines[i]] as const).sort((a, b) => a[0].localeCompare(b[0]));
  out.lines = order2.map(([, l]) => l);
  return out;
}
