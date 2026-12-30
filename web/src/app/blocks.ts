// The student's own calendar edits: adding blocks, changing them, and finding the one they mean.
// Pure helpers; the engine applies them and re-plans everything else around the result.

import { SCHOOL, type Block, type Bucket, type CalEvent, type State, type Task } from "../core/types";
import { aimeGapOk, customTitle, fixedSpans, freeIntervals, isDoTodayTask, isHiddenHold, isPianoItem } from "../core/schedule";
import { addDays, atMin, fmtDate, fmtLocal, isoDow, isoWeek, minutesBetween, pad, parseLocal, startOfDay } from "../core/time";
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
export const realDate = (d: string): boolean => { const x = parseLocal(`${d}T00:00`); return DATE.test(d) && x.getTime() > 0 && fmtDate(x) === d; };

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
    const bs = parseLocal(b.start);
    if (s < parseLocal(b.end) && e > bs) hits.push({ title: `${b.title} (${b.status === "done" ? "done" : "kept"})`, from: bs });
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
  const { key, task } = resolveTarget(text, st.buckets, st.tasks.filter((t) => !t.deleted_at && t.status === "open" && !isPianoItem(t)));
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

export const GENERIC = /^(it|that|this|the|my|next|current|one|study|block|blocks|session|thing|time|slot|calendar|\s)*$/;
const words = (s: string) => (s.toLowerCase().match(/[a-z0-9]+/g) ?? []).filter((w) => w.length > 1 && !/^(my|the|an?|block|blocks|session|event|on|at|in|for|of|to)$/.test(w));

/** Blocks back to back on the same subject (only breaks between) starting at `first`. */
export function runFrom(st: State, first: Block): Block[] {
  const same = (b: Block) => !b.deleted_at && b.status === "planned" && b.date === first.date && b.start > first.start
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
  const { key, task } = resolveTarget(q, st.buckets, st.tasks.filter((t) => !t.deleted_at && t.status === "open" && !isPianoItem(t)));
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
  const limit = how.override ? parseLocal(`${date}T23:59`).getTime() : sleep;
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

const GOAL_WINDOW_RANGES: Record<string, readonly [number, number]> = {
  morning: [0, 12 * 60],
  afternoon: [12 * 60, 17 * 60],
  evening: [17 * 60, 24 * 60],
};

const hhmm = (d: Date): string => `${pad(d.getHours())}:${pad(d.getMinutes())}`;
const toBusySpans = (list: Block[]): [Date, Date][] => list.map((b) => [parseLocal(b.start), parseLocal(b.end)]);

export type AutoSlotResult =
  | { start: string; end: string; quiet: boolean; note: string }
  | { error: string };

/**
 * Find the best automatic slot on `date` for `durationMin` without requiring custom start/end times.
 * Prefers completely free gaps first (honoring goal windows & quiet study hours), then gaps that
 * only displace flexible un-locked planned blocks (which replan shifts automatically), and finally
 * soft buffer windows (snack/dinner/prep) while always protecting school, real events, and sleep.
 */
export function findAutoSlot(
  st: State,
  date: string,
  durationMin: number,
  opts: { goal?: string; taskId?: string; kind?: "study" | "busy" | "event"; now?: Date; minStartHHMM?: string } = {},
): AutoSlotResult {
  if (!realDate(date)) return { error: "Pick a date." };
  const dur = Math.round(durationMin);
  if (!Number.isFinite(dur) || dur < 5) return { error: "Duration must be at least 5 minutes." };
  const day = parseLocal(`${date}T00:00`);
  const now = opts.now ?? new Date();
  const events = st.events.filter((x) => !x.deleted_at);
  const rules = { ...st.rules, rest_days: [] };
  const brkMs = Math.max(0, st.rules.break_min) * 60000;
  const minBlock = st.rules.min_block_min;
  const probeRules = dur < minBlock ? { ...rules, min_block_min: dur } : rules;
  // Earliest allowed start (e.g. "move this block later today"): slots starting before it don't qualify.
  const minStart = opts.minStartHHMM && TIME.test(opts.minStartHHMM) ? parseLocal(`${date}T${opts.minStartHHMM}`) : null;

  const taskLoad = opts.taskId ? st.tasks.find((t) => t.id === opts.taskId)?.cognitive_load : undefined;
  const bucketLoad = opts.goal ? st.buckets.find((b) => b.key === opts.goal)?.load : undefined;
  const preferQuiet = (taskLoad ?? bucketLoad ?? 3) >= 4 && opts.kind !== "busy" && opts.kind !== "event";
  const winNames = opts.goal ? st.rules.goal_windows?.[opts.goal] : undefined;
  const winBounds = winNames?.map((w) => GOAL_WINDOW_RANGES[w]).filter((x): x is readonly [number, number] => !!x) ?? [];
  // goal_days: a goal restricted to certain weekdays gets no slot at all on other days
  // (returning null/error, never a silent out-of-window fallback).
  if (opts.goal) {
    const allowedDays = st.rules.goal_days?.[opts.goal];
    if (allowedDays?.length) {
      const dow = Number(date.slice(8, 10)) >= 1 ? isoDow(day) : 0;
      if (!allowedDays.includes(dow)) {
        return { error: `${opts.goal} is only planned on ${allowedDays.join(", ")} (ISO weekdays); ${date} is not one of those days.` };
      }
    }
  }

  const activeDay = st.blocks.filter((b) => !b.deleted_at && b.date === date && b.status !== "missed");
  const hardBlocks = activeDay.filter((b) => b.locked || b.status === "done");
  const toBusy = (list: Block[], pad: number): [Date, Date][] =>
    list.map((b) => {
      const s = parseLocal(b.start), e = parseLocal(b.end);
      return [new Date(s.getTime() - pad), new Date(e.getTime() + pad)] as [Date, Date];
    });

  const pickIn = (
    ivs: ReturnType<typeof freeIntervals>,
    requireQuiet: boolean,
    bounds: readonly (readonly [number, number])[],
  ): { s: Date; e: Date; quiet: boolean } | null => {
    for (const iv of ivs) {
      const subRanges: [Date, Date][] = bounds.length
        ? bounds.map(([a, b]) => [
            new Date(Math.max(iv.s.getTime(), atMin(day, a).getTime())),
            new Date(Math.min(iv.e.getTime(), atMin(day, b).getTime())),
          ] as [Date, Date]).filter(([a, b]) => b > a)
        : [[iv.s, iv.e]];

      for (const [rs, re] of subRanges) {
        const candidates: [Date, Date][] = requireQuiet
          ? iv.quiet.map(([qs, qe]) => [
              new Date(Math.max(rs.getTime(), qs.getTime())),
              new Date(Math.min(re.getTime(), qe.getTime())),
            ] as [Date, Date]).filter(([a, b]) => b > a)
          : [[rs, re]];

        for (const [cs, ce] of candidates) {
          const startAt = minStart && cs < minStart ? minStart : cs;
          if (minutesBetween(startAt, ce) >= dur) {
            const s = startAt;
            const e = new Date(s.getTime() + dur * 60000);
            const mid = s.getTime() + (e.getTime() - s.getTime()) / 2;
            const quiet = iv.quiet.some(([qs, qe]) => qs.getTime() <= mid && mid < qe.getTime());
            return { s, e, quiet };
          }
        }
      }
    }
    return null;
  };

  const freeStrictPad = freeIntervals(probeRules, day, events, toBusy(activeDay, brkMs), now);
  const freeStrictNoPad = freeIntervals(probeRules, day, events, toBusy(activeDay, 0), now);
  const freeFlexPad = freeIntervals(probeRules, day, events, toBusy(hardBlocks, brkMs), now);
  // Dinner stays protected even on the soft-buffer fallback (mirrors schedule.ts must-today squeeze).
  const dinnerBusy: [Date, Date][] = fixedSpans(st.rules, day, events)
    .filter((f) => f.kind === "dinner").map((f) => [f.s, f.e] as [Date, Date]);
  const freeSoft = freeIntervals(probeRules, day, events, toBusy(hardBlocks, 0).concat(dinnerBusy), now, { includeSoftBuffers: true });

  const tryAllModes = (
    ivs: ReturnType<typeof freeIntervals>,
    note: string,
  ): AutoSlotResult | null => {
    // When a goal window is set, ONLY in-window slots qualify — never silently fall
    // back to a slot outside goal_windows (that was the bug: morning AIME blocks).
    const attempt = winBounds.length
      ? ((preferQuiet ? pickIn(ivs, true, winBounds) : null) ?? pickIn(ivs, false, winBounds))
      : ((preferQuiet ? pickIn(ivs, true, []) : null) ?? pickIn(ivs, false, []));
    if (!attempt) return null;
    return { start: hhmm(attempt.s), end: hhmm(attempt.e), quiet: attempt.quiet, note };
  };

  const hit =
    tryAllModes(freeStrictPad, "best free slot") ??
    tryAllModes(freeStrictNoPad, "fits cleanly between blocks") ??
    tryAllModes(freeFlexPad, "uses flexible planned time (other blocks auto-shift)") ??
    // Dinner stays protected even on the soft-buffer fallback (mirrors schedule.ts must-today squeeze).
    tryAllModes(freeSoft, "uses soft buffer time (snack/prep)");

  if (hit) return hit;

  let maxAvail = 0;
  for (const iv of freeSoft) maxAvail = Math.max(maxAvail, minutesBetween(iv.s, iv.e));
  if (winBounds.length) {
    return { error: `No ${dur}m slot fits inside the ${winNames!.join("/")} window on ${date} before sleep cutoff.` };
  }
  return {
    error: maxAvail >= 5
      ? `No ${dur}m slot fits on ${date} before sleep cutoff (longest gap is ${maxAvail}m).`
      : `No free time left on ${date} before sleep cutoff.`,
  };
}

export interface FreeWindow {
  start: string;
  end: string;
  minutes: number;
}

/** Return open study windows on `date` for quick time-picker suggestions. */
export function freeWindows(st: State, date: string, now: Date = new Date()): FreeWindow[] {
  if (!realDate(date)) return [];
  const day = parseLocal(`${date}T00:00`);
  const events = st.events.filter((x) => !x.deleted_at);
  const rules = { ...st.rules, rest_days: [] };
  const active = st.blocks.filter((b) => !b.deleted_at && b.date === date && b.status !== "missed");
  const hard = active.filter((b) => b.locked || b.status === "done");
  let ivs = freeIntervals(rules, day, events, toBusySpans(active), now);
  if (!ivs.length) ivs = freeIntervals(rules, day, events, toBusySpans(hard), now);
  return ivs
    .map((iv) => ({ start: hhmm(iv.s), end: hhmm(iv.e), minutes: minutesBetween(iv.s, iv.e) }))
    .filter((w) => w.minutes >= 15);
}

/** One-click duration presets for manual planning (never type start/end unless you want exact clock time). */
export const DURATION_PRESETS = [25, 30, 45, 60, 90, 120] as const;
export const durationPresetLabel = (m: number): string => (m === 120 ? "2h" : `${m}m`);

/** Pull a relay token out of a pasted pairing link (`https://…/#pair=TOKEN`) or accept a raw token. */
export function parsePairingToken(raw: string): string | null {
  const text = raw.trim();
  if (!text) return null;
  // Pasted links may be percent-encoded (e.g. `%2F` inside the fragment) and
  // often pick up trailing sentence punctuation. Decode leniently — a malformed
  // escape must not throw — and trim `[.,!?;:]+$` before matching so the token
  // itself never ends with punctuation.
  let decoded = text;
  try { decoded = decodeURIComponent(text); } catch { /* keep raw text */ }
  const candidate = decoded.replace(/[.,!?;:]+$/, "").trim();
  const fromHash = candidate.match(/#pair=([A-Za-z0-9._~+/=-]{8,256})/)?.[1] ?? candidate.match(/[?&]pair=([A-Za-z0-9._~+/=-]{8,256})/)?.[1];
  if (fromHash) return fromHash;
  return /^[A-Za-z0-9._~+/=-]{8,256}$/.test(candidate) ? candidate : null;
}

/** 401/403/unauthenticated relay failures — the schedule must never be replanned from empty local state then. */
export const isAuthErrorText = (text: string): boolean =>
  /\b401\b|\b403\b|bad relay token|unauthori[sz]ed|forbidden|not signed in|sign in/i.test(text);

/**
 * macOS trackpads emit sub-6px jitter on pointerdown; a click-to-open must survive it.
 * Only a deliberate drag (>=6px on either axis, or >=threshold on the drag axis) counts as a drag.
 */
export function isClickJitter(dx: number, dy: number, threshold = 6): boolean {
  return Math.abs(dx) < threshold && Math.abs(dy) < threshold;
}

/** Minutes of one day's study window that are protected (school, dinner, events, sleep, buffers). */
export function protectedMinutes(st: State, date: string): number {
  if (!realDate(date)) return 0;
  const day = parseLocal(`${date}T00:00`);
  const [ws, we] = [startOfDay(day), addDaysLocal(day, 1)];
  let total = 0;
  for (const f of fixedSpans(st.rules, day, st.events.filter((x) => !x.deleted_at))) {
    if (isHiddenHold(f)) continue;
    const s = Math.max(f.s.getTime(), ws.getTime()), e = Math.min(f.e.getTime(), we.getTime());
    if (e > s) total += Math.round((e - s) / 60000);
  }
  return total;
}

const addDaysLocal = (d: Date, n: number): Date => { const x = new Date(d); x.setDate(x.getDate() + n); return x; };

export interface DayCapacity {
  date: string;
  /** planned + done study minutes already on the calendar that day */
  scheduledMin: number;
  /** protected minutes (school/dinner/events/sleep/buffers) inside the day */
  protectedMin: number;
  /** open study minutes left (free windows, floored at 0) */
  openMin: number;
  /** the planner's soft daily study cap for the day */
  capMin: number;
}

/** Institutional capacity breakdown for one day: scheduled vs protected vs open study time. */
export function dayCapacity(st: State, date: string, now: Date = new Date()): DayCapacity {
  const scheduledMin = st.blocks
    .filter((b) => !b.deleted_at && b.date === date && b.status !== "missed")
    .reduce((sum, b) => sum + minutesOf(b), 0);
  const openMin = freeWindows(st, date, now).reduce((sum, w) => sum + w.minutes, 0);
  return {
    date,
    scheduledMin,
    protectedMin: protectedMinutes(st, date),
    openMin,
    capMin: st.rules.day_caps?.[date] ?? st.rules.daily_study_min ?? 150,
  };
}

/** Human one-liner for a DayCapacity, e.g. "2h scheduled · 9h protected · 3h30m open". */
export function describeDayCapacity(c: DayCapacity): string {
  const fmt = (m: number) => (m < 60 ? `${m}m` : `${Math.floor(m / 60)}h${m % 60 ? `${m % 60}m` : ""}`);
  return `${fmt(c.scheduledMin)} scheduled · ${fmt(c.protectedMin)} protected · ${fmt(c.openMin)} open`;
}

export interface BestSlotPick {
  date: string;
  start: string;
  end: string;
  quiet: boolean;
  note: string;
  /** conflict warnings for the picked slot (empty = clean) */
  warnings: string[];
  /** balance impact vs the lightest day in the searched range */
  balanceNote: string;
}

/**
 * Institutional Free-Slot Picker: one click picks the best open window on `date`
 * (preferring quiet hours for high-load work), with conflict warnings and a
 * balance note comparing the day's load to the lightest day nearby.
 */
export function pickBestSlot(
  st: State,
  date: string,
  durationMin: number,
  opts: { goal?: string; taskId?: string; kind?: "study" | "busy" | "event"; now?: Date; ignoreBlockIds?: string[]; minStartHHMM?: string } = {},
): BestSlotPick | { error: string } {
  const now = opts.now ?? new Date();
  const work: State = opts.ignoreBlockIds?.length
    ? { ...st, blocks: st.blocks.filter((b) => !opts.ignoreBlockIds!.includes(b.id)) }
    : st;
  const slot = findAutoSlot(work, date, durationMin, { goal: opts.goal, taskId: opts.taskId, kind: opts.kind, now, minStartHHMM: opts.minStartHHMM });
  if ("error" in slot) return slot;
  const warnings: string[] = [];
  const range = checkRange(work, date, slot.start, slot.end);
  if (range.error) warnings.push(range.error);
  warnings.push(...range.overlaps.map((t) => `Overlaps ${t}`));
  if (/soft buffer/.test(slot.note)) warnings.push("Uses soft buffer time (snack/prep) — dinner, school, events and sleep stay protected.");
  if (/flexible planned/.test(slot.note)) warnings.push("Displaces flexible planned time; other blocks auto-shift around it.");
  // balance: compare this day's scheduled load with the lightest of the next 7 days
  const dayLoad = (d: string) => work.blocks.filter((b) => !b.deleted_at && b.date === d && b.status !== "missed")
    .reduce((sum, b) => sum + minutesOf(b), 0);
  const day0 = parseLocal(`${date}T00:00`);
  const loads = Array.from({ length: 7 }, (_, i) => dayLoad(fmtDate(addDaysLocal(day0, i))));
  const lightest = Math.min(...loads);
  const mine = loads[0];
  const balanceNote = mine <= lightest + 30
    ? "Keeps the week balanced — this is one of the lighter days."
    : `Heavier day: ${mine - lightest}m more than the lightest day this week.`;
  return { date, start: slot.start, end: slot.end, quiet: slot.quiet, note: slot.note, warnings, balanceNote };
}

/** Shift one planned block to the next free slot of the same length on its day (or the next day with room).
 *  Honors rest days and AIME spacing, and on the block's own day only offers slots starting
 *  strictly after the block's current start (later same-day slots are not skipped). */
export function nextFreeSlotForBlock(
  st: State,
  blockId: string,
  now: Date = new Date(),
): { date: string; start: string; end: string; note: string } | { error: string } {
  const b = st.blocks.find((x) => x.id === blockId);
  if (!b) return { error: "Block not found." };
  const dur = minutesOf(b);
  const isAime = b.bucket === "AIME" || /\baime\b/i.test(`${b.title} ${b.task_id ? st.tasks.find((t) => t.id === b.task_id)?.title ?? "" : ""}`);
  const aimeDays = new Set(st.blocks.filter((x) => x.id !== b.id && !x.deleted_at && x.status !== "missed"
    && (x.bucket === "AIME" || /\baime\b/i.test(x.title))).map((x) => x.date));
  const todayKey = fmtDate(now);
  const nowHHMM = hhmm(now);
  // Start at max(b.date, today): an overdue still-"planned" block must never be
  // offered a slot earlier today or on a past date.
  const startOffset = b.date >= todayKey ? 0 : Math.round((parseLocal(`${todayKey}T00:00`).getTime() - parseLocal(`${b.date}T00:00`).getTime()) / 86400000);
  for (let i = startOffset; i < startOffset + 7; i++) {
    const dayDate = addDaysLocal(parseLocal(`${b.date}T00:00`), i);
    const d = fmtDate(dayDate);
    if ((st.rules.rest_days ?? []).includes(isoDow(dayDate))) continue;
    if (isAime && !aimeGapOk(d, aimeDays, 1)) continue;
    // On the block's own day only later slots qualify; on today, slots at/before
    // now never qualify (the later of the two bounds wins).
    const ownDayMin = i === 0 ? b.start.slice(11) : undefined;
    const todayMin = d === todayKey ? nowHHMM : undefined;
    const minStartHHMM = ownDayMin && todayMin ? (ownDayMin > todayMin ? ownDayMin : todayMin) : ownDayMin ?? todayMin;
    const pick = pickBestSlot(st, d, dur, { goal: b.bucket !== SCHOOL ? b.bucket : undefined, taskId: b.task_id, now, ignoreBlockIds: [b.id], minStartHHMM });
    if ("error" in pick) continue;
    if (i === 0 && pick.start <= b.start.slice(11)) continue; // must actually move later/somewhere else
    if (d === todayKey && pick.start <= nowHHMM) continue; // never a slot at/before now
    return { date: d, start: pick.start, end: pick.end, note: pick.note };
  }
  return { error: "No later free slot this week for that block." };
}

/** Remove any blackout event titled "Day cleared" starting at ${date}T00:00. */
export function clearLegacyDayClearedEvents(events: CalEvent[], date: string): CalEvent[] {
  const startOfDayStr = `${date}T00:00`;
  return events.filter((ev) => !(ev.kind === "blackout" && ev.title === "Day cleared" && ev.start.startsWith(startOfDayStr)));
}

export interface ManualSuggestion {
  id: string;
  kind: "task" | "goal";
  title: string;
  subtitle: string;
  goal?: string;
  taskId?: string;
  minutes: number;
  urgent?: boolean;
}

const SHORT_DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"] as const;
const fmtShortDur = (m: number): string => {
  const rounded = Math.max(1, Math.round(m));
  if (rounded < 60) return `${rounded}m`;
  const h = Math.floor(rounded / 60);
  const rem = rounded % 60;
  return rem ? `${h}h ${rem}m` : `${h}h`;
};

/**
 * Minutes still needed for goal bucket `b` in `date`'s ISO week.
 * Subtracts week-matched `b.logged_minutes` and planned (non-deleted, non-missed, non-done)
 * unlinked blocks for `b.key` in that ISO week so completed blocks are not double-counted.
 */
export function goalRemainingMin(st: State, b: Bucket, date: string): number {
  const targetDay = realDate(date) ? parseLocal(`${date}T12:00`) : new Date();
  const targetWeek = isoWeek(targetDay);
  const targetMin = Math.round(b.target_hours * 60);
  const loggedMin = b.week === targetWeek ? b.logged_minutes : 0;
  let schedMin = 0;
  for (const blk of st.blocks) {
    if (blk.deleted_at || blk.task_id || blk.bucket !== b.key || blk.status === "missed" || blk.status === "done") continue;
    const s = parseLocal(blk.start);
    if (!Number.isFinite(s.getTime()) || isoWeek(s) !== targetWeek) continue;
    const dur = Math.max(0, minutesOf(blk));
    if (dur > 0) schedMin += dur;
  }
  return Math.max(0, targetMin - loggedMin - schedMin);
}

/**
 * Pure, deterministic suggestions (no AI/LLM calls) for manually filling a day:
 * open non-piano homework tasks (do_today first, then soonest due) and weekly
 * goals still behind target for `date`'s ISO week.
 */
export function manualSuggestions(st: State, date: string, now: Date = new Date()): ManualSuggestion[] {
  const todayStart = startOfDay(now);
  const todayStr = fmtDate(todayStart);
  const tomorrowStr = fmtDate(addDays(todayStart, 1));
  const targetDay = realDate(date) ? parseLocal(`${date}T12:00`) : now;
  const targetDow = isoDow(targetDay);
  const taskCap = Math.min(90, st.rules.block_min ? Math.max(st.rules.block_min, 60) : 60);
  const goalCap = Math.max(15, st.rules.block_min || 45);

  const rankedTasks = st.tasks
    .filter((t) => !t.deleted_at && t.status === "open" && t.work_mode !== "classwork" && !isPianoItem(t))
    .map((t) => {
      const rem = Math.max(0, (t.human_minutes ?? t.estimated_minutes) - t.logged_minutes);
      if (rem <= 0) return null;
      const dueDate = t.due_at ? parseLocal(t.due_at) : null;
      const validDue = dueDate && Number.isFinite(dueDate.getTime()) ? dueDate : null;
      const dueStr = validDue ? fmtDate(validDue) : null;
      const overdue = !!dueStr && dueStr < todayStr;
      const dueSoon = !!validDue && !overdue && validDue.getTime() - now.getTime() <= 48 * 3600000;
      const doToday = isDoTodayTask(t, now) || (!!t.do_today && t.do_today_date === date);
      const dueLabel = !validDue
        ? "No due date"
        : overdue
          ? "Overdue"
          : dueStr === todayStr
            ? "Due today"
            : dueStr === tomorrowStr
              ? "Due tomorrow"
              : `Due ${SHORT_DAYS[validDue.getDay()]}`;
      const suggestion: ManualSuggestion = {
        id: `task:${t.id}`,
        kind: "task",
        title: t.title,
        subtitle: [t.course?.trim(), dueLabel, `${fmtShortDur(rem)} left`].filter(Boolean).join(" · "),
        taskId: t.id,
        minutes: Math.max(15, Math.min(taskCap, Math.round(rem / 5) * 5)),
        ...(doToday || overdue || dueSoon ? { urgent: true } : {}),
      };
      return { doToday, dueMs: validDue ? validDue.getTime() : Infinity, title: t.title, suggestion };
    })
    .filter((x): x is NonNullable<typeof x> => x !== null)
    .sort((a, b) => (a.doToday !== b.doToday ? (a.doToday ? -1 : 1) : a.dueMs !== b.dueMs ? a.dueMs - b.dueMs : a.title.localeCompare(b.title)))
    .map((x) => x.suggestion);

  const dateKey = realDate(date) ? date : fmtDate(now);
  const rankedGoals = st.buckets
    .filter((b) => b.key !== SCHOOL && b.target_hours > 0)
    .map((b) => {
      const allowedDays = st.rules.goal_days?.[b.key];
      if (realDate(date) && allowedDays?.length && !allowedDays.includes(targetDow)) return null;
      const rem = goalRemainingMin(st, b, dateKey);
      if (rem <= 0) return null;
      const suggestion: ManualSuggestion = {
        id: `goal:${b.key}`,
        kind: "goal",
        goal: b.key,
        title: b.name,
        subtitle: `${fmtShortDur(rem)} left this week`,
        minutes: Math.max(15, Math.min(goalCap, Math.round(rem / 5) * 5)),
      };
      return { rem, key: b.key, suggestion };
    })
    .filter((x): x is NonNullable<typeof x> => x !== null)
    .sort((a, b) => (b.rem !== a.rem ? b.rem - a.rem : a.key.localeCompare(b.key)))
    .map((x) => x.suggestion);

  const seen = new Set<string>();
  const out: ManualSuggestion[] = [];
  const push = (item: ManualSuggestion) => {
    if (seen.has(item.id) || out.length >= 10) return;
    seen.add(item.id);
    out.push(item);
  };
  for (const item of rankedTasks.slice(0, 6)) push(item);
  for (const item of rankedGoals.slice(0, 4)) push(item);
  for (const item of rankedTasks.slice(6)) push(item);
  for (const item of rankedGoals.slice(4)) push(item);
  return out;
}
