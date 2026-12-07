// The student's own calendar edits: adding blocks, changing them, and finding the one they mean.
// Pure helpers; the engine applies them and re-plans everything else around the result.

import type { Block, CalEvent, State, Task } from "../core/types";
import { customTitle, fixedSpans, isHiddenHold, isPianoItem } from "../core/schedule";
import { fmtDate, fmtLocal, minutesBetween, parseLocal, startOfDay } from "../core/time";
import { resolveBucket, resolveTarget } from "../ai/heuristics";

export interface RangeCheck {
  /** the range can't be used at all */
  error: string | null;
  /** what it runs into; allowed, but the student is told */
  overlaps: string[];
  /** minutes from the start until the first of those (0 = it already starts inside one) */
  fitMin: number;
}

/** time the app keeps free after a student moved things away from it; not something they scheduled */
export const LATE_START = "Late start";
const HOLD = /^((skipped|removed) block|late start)$/i;

const TIME = /^([01]\d|2[0-3]):[0-5]\d$/;
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const realDate = (d: string) => { const x = parseLocal(`${d}T00:00`); return DATE.test(d) && x.getTime() > 0 && fmtDate(x) === d; };

/** Can this time be used, and what would it overlap? `ignore` = the block/event being edited. */
export function checkRange(st: State, date: string, start: string, end: string, ignore: ReadonlySet<string> = new Set()): RangeCheck {
  const bad = (error: string): RangeCheck => ({ error, overlaps: [], fitMin: 0 });
  if (!realDate(date)) return bad("Pick a date.");
  if (!TIME.test(start) || !TIME.test(end)) return bad("Pick a start and an end time.");
  if (end <= start) return bad("The end has to be after the start, on the same day.");
  const s = parseLocal(`${date}T${start}`), e = parseLocal(`${date}T${end}`);
  if (minutesBetween(s, e) < 5) return bad("A block needs at least 5 minutes.");
  const hits: { title: string; from: Date }[] = [];
  const events = st.events.filter((x) => !ignore.has(x.id) && !x.deleted_at);
  for (const f of fixedSpans(st.rules, startOfDay(s), events)) if (!isHiddenHold(f) && s < f.e && e > f.s) hits.push({ title: f.title.replace(/ \(hard cutoff\)/, ""), from: f.s });
  for (const b of st.blocks) {
    if (ignore.has(b.id) || b.deleted_at || b.date !== date || b.status === "missed" || (!b.locked && b.status !== "done")) continue;
    if (s < parseLocal(b.end) && e > parseLocal(b.start)) hits.push({ title: `${b.title} (${b.status === "done" ? "done" : "kept"})`, from: parseLocal(b.start) });
  }
  hits.sort((a, b) => a.from.getTime() - b.from.getTime());
  const fit = hits.length ? Math.max(0, minutesBetween(s, hits[0].from)) : minutesBetween(s, e);
  return { error: null, overlaps: [...new Set(hits.map((x) => x.title))], fitMin: fit };
}

export const minutesOf = (b: { start: string; end: string }): number => minutesBetween(parseLocal(b.start), parseLocal(b.end));
export const hmAdd = (time: string, min: number): string | null => {
  const m = Number(time.slice(0, 2)) * 60 + Number(time.slice(3)) + min;
  return m < 0 || m >= 24 * 60 ? null : `${String(Math.floor(m / 60)).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`;
};

/** What kind of block some words mean: an open assignment, a goal, or a name of the student's own. */
export function describeWork(st: State, what: string): Pick<Block, "kind" | "bucket" | "title" | "load"> & { task_id?: string } {
  const text = what.trim();
  const { key, task } = resolveTarget(text, st.buckets, st.tasks.filter((t) => t.status === "open" && !isPianoItem(t)));
  if (task && namesTask(text, task)) return taskBlock(task);
  const b = key ? st.buckets.find((x) => x.key === key) : undefined;
  if (b) {
    return { kind: "bucket", bucket: b.key, title: justGoal(text, b) ? b.name : cap(text), load: b.load };
  }
  return { kind: "bucket", bucket: "SCHOOL", title: cap(text) || "Study", load: 3 };
}
/** "AIME" is the goal itself; "AIME mock test 2" is the student's own name for a block. */
export function justGoal(text: string, b: { key: string; name: string }): boolean {
  const rest = text.toLowerCase().replace(/\b(my|the|a|an|some|block|blocks|session|study|studying|practice|work|prep)\b/g, " ").replace(/\s+/g, " ").trim();
  return !rest || rest === b.key.toLowerCase() || rest === b.name.toLowerCase() || (rest.split(" ").length === 1 && !!resolveBucket(rest, [b]));
}
/** Every word that matters must belong to the assignment: "mock test" isn't the Calculus "Unit 6 Test". */
function namesTask(text: string, t: Task): boolean {
  const own = `${t.course} ${t.title} ${t.category} ${t.task_type}`.toLowerCase().match(/[a-z0-9.]+/g) ?? [];
  return words(text).filter((w) => !/^(study|work|do|finish|review|practice|homework|hw|assignment|prep|exam)$/.test(w))
    .every((w) => own.some((o) => o.startsWith(w) || (o.length > 2 && w.startsWith(o))));
}
export const taskBlock = (t: Task): Pick<Block, "kind" | "bucket" | "title" | "load"> & { task_id: string } =>
  ({ kind: "task", bucket: "SCHOOL", title: t.course ? `${t.course}: ${t.title}` : t.title, load: t.cognitive_load, task_id: t.id });
const cap = (s: string) => s.replace(/^\w/, (c) => c.toUpperCase());

export type Found = { type: "block"; run: Block[] } | { type: "event"; event: CalEvent };

const GENERIC = /^(it|that|this|the|my|next|current|one|study|block|blocks|session|thing|time|slot|calendar|\s)*$/;
const words = (s: string) => (s.toLowerCase().match(/[a-z0-9]+/g) ?? []).filter((w) => w.length > 1 && !/^(my|the|an?|block|blocks|session|event|on|at|in|for|of|to)$/.test(w));

/** Blocks back to back on the same subject (only breaks between) starting at `first`. */
export function runFrom(st: State, first: Block): Block[] {
  const same = (b: Block) => b.status === "planned" && b.date === first.date && b.start > first.start
    && (first.task_id ? b.task_id === first.task_id : !b.task_id && b.bucket === first.bucket && b.title === first.title);
  const run = [first];
  for (const b of st.blocks.filter(same).sort((x, y) => x.start.localeCompare(y.start))) {
    const gap = minutesBetween(parseLocal(run[run.length - 1].end), parseLocal(b.start));
    if (gap < 0 || gap > Math.max(st.rules.break_min, 15) + 10) break;
    run.push(b);
  }
  return run;
}

/** Every upcoming calendar item the words (and date / clock time) could mean, earliest first. */
export function findOnCalendar(st: State, target: string, date: string | null, at: string | null, now: Date): Found[] {
  const q = target.toLowerCase().trim();
  const generic = GENERIC.test(q);
  const blocks = st.blocks.filter((b) => b.status === "planned" && !b.deleted_at && parseLocal(b.end) > now && (!date || b.date === date))
    .sort((a, b) => a.start.localeCompare(b.start));
  const events = st.events.filter((e) => !e.deleted_at && !isPianoItem(e) && parseLocal(e.end) > now && (!date || e.start.startsWith(date))
    && !HOLD.test(e.title)).sort((a, b) => a.start.localeCompare(b.start));
  const atHit = (x: { start: string; end: string }) => !at || (x.start.slice(11) <= at && x.end.slice(11) > at);
  const pick = (bs: Block[], es: CalEvent[]): Found[] => {
    const out: Found[] = [];
    const used = new Set<string>();
    for (const b of bs.filter(atHit)) {
      if (used.has(b.id)) continue;
      const run = at ? [b] : runFrom(st, b);
      run.forEach((x) => used.add(x.id));
      out.push({ type: "block", run });
    }
    for (const e of es.filter(atHit)) out.push({ type: "event", event: e });
    const key = (f: Found) => (f.type === "block" ? f.run[0].start : f.event.start);
    return out.sort((a, b) => key(a).localeCompare(key(b)));
  };
  if (generic) return at || date ? pick(blocks, at ? events : []) : pick(blocks.slice(0, 1), []);
  const ws = words(q);
  const named = (title: string) => { const t = title.toLowerCase(); return ws.length > 0 && ws.every((w) => new RegExp(`\\b${w}`).test(t)); };
  // a name of the student's own, or an event, wins over the goal it mentions
  const own = blocks.filter((b) => customTitle(b, st.buckets) !== null && named(b.title));
  const evs = events.filter((e) => named(e.title));
  if (own.length || evs.length) { const hit = pick(own, evs); if (hit.length) return hit; }
  const { key, task } = resolveTarget(q, st.buckets, st.tasks.filter((t) => t.status === "open" && !isPianoItem(t)));
  if (key || task) return pick(blocks.filter((b) => (task ? b.task_id === task.id : b.kind === "bucket" && b.bucket === key)), []);
  return pick(blocks.filter((b) => named(b.title)), []);
}

export interface TimeEdit { date?: string | null; start?: string | null; end?: string | null; minutes?: number | null; addMinutes?: number | null; shiftMinutes?: number | null }

/** The new date/start/end after an edit, or the reason it can't be done. */
export function applyTimeEdit(cur: { start: string; end: string; study?: number }, e: TimeEdit): { date: string; start: string; end: string } | { error: string } {
  const date = e.date ?? cur.start.slice(0, 10);
  let start = e.start ?? cur.start.slice(11);
  if (e.shiftMinutes) { const s = hmAdd(start, e.shiftMinutes); if (!s) return { error: "That would push it past midnight." }; start = s; }
  const span = minutesBetween(parseLocal(cur.start), parseLocal(cur.end));
  let len = span;
  if (e.minutes) len = e.minutes;
  else if (e.addMinutes) len = (cur.study ?? span) + e.addMinutes;
  else if (e.end) {
    if (e.end <= start) return { error: "The end has to be after the start." };
    return { date, start, end: e.end };
  }
  if (len < 5) return { error: "That would leave less than 5 minutes. Remove the block instead?" };
  const end = hmAdd(start, len);
  return end ? { date, start, end } : { error: "That would run past midnight." };
}

export interface DayShift { moves: { id: string; start: string; end: string }[]; blocked: string | null }

/** Every remaining study block of one day moved together: same order, lengths and gaps, flowing around
 *  fixed time (meals, school, events) unless the student said to override it. Nothing runs past the
 *  sleep cutoff without that word, and never past midnight. */
export function shiftPlan(st: State, date: string, how: { start?: string | null; shift?: number | null; override?: boolean }, now: Date): DayShift {
  const day = parseLocal(`${date}T00:00`);
  const todo = st.blocks.filter((b) => b.date === date && b.status === "planned" && !b.deleted_at && parseLocal(b.start) > now).sort((a, b) => a.start.localeCompare(b.start));
  if (!todo.length) return { moves: [], blocked: null };
  const first = parseLocal(todo[0].start).getTime();
  const delta = how.start ? parseLocal(`${date}T${how.start}`).getTime() - first : (how.shift ?? 0) * 60000;
  const spans = fixedSpans(st.rules, day, st.events.filter((e) => !e.deleted_at && !HOLD.test(e.title)));
  const stays = st.blocks.filter((b) => b.date === date && !b.deleted_at && b.status !== "missed" && !todo.includes(b));
  const walls = [...(how.override ? [] : spans.filter((f) => f.kind !== "sleep").map((f) => [f.s.getTime(), f.e.getTime()])),
    ...stays.map((b) => [parseLocal(b.start).getTime(), parseLocal(b.end).getTime()])].sort((a, b) => a[0] - b[0]);
  const sleep = spans.find((f) => f.kind === "sleep")?.s.getTime() ?? Infinity;
  const limit = how.override ? day.getTime() + (24 * 60 - 1) * 60000 : sleep;
  const out: DayShift = { moves: [], blocked: null };
  let free = Math.max(now.getTime(), day.getTime()), prevEnd = 0;
  for (const b of todo) {
    const s0 = parseLocal(b.start).getTime(), len = parseLocal(b.end).getTime() - s0;
    let s = Math.max(s0 + delta, free);
    // blocks that didn't overlap before don't start touching now: keep (part of) the break between them
    if (prevEnd) s = Math.max(s, prevEnd + Math.min(Math.max(0, gapBefore(todo, b)), st.rules.break_min) * 60000);
    for (const [ws, we] of walls) if (s < we && s + len > ws) s = we;
    s = Math.ceil(s / 300000) * 300000;
    if (s + len > limit) { out.blocked = b.title; return out; }
    out.moves.push({ id: b.id, start: fmtLocal(new Date(s)), end: fmtLocal(new Date(s + len)) });
    free = prevEnd = s + len;
  }
  return out;
}
const gapBefore = (list: Block[], b: Block): number => {
  const i = list.indexOf(b);
  return i < 1 ? 0 : minutesBetween(parseLocal(list[i - 1].end), parseLocal(b.start));
};

export const spanOf = (date: string, start: string, end: string) =>
  ({ date, start: fmtLocal(parseLocal(`${date}T${start}`)), end: fmtLocal(parseLocal(`${date}T${end}`)) });
