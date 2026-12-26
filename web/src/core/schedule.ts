// Browser-side planner: protected buffers -> free intervals -> block allocation.
// Guarantees (tested): never inside school, the after-school break, dinner, events or
// blackouts, never past the sleep cutoff. What does not fit is reported, not squeezed in.

import { priorityScore, taskSignals } from "./matrix";
import { SCHOOL, type AtRisk, type Block, type CalEvent, type Rules, type State, type Task } from "./types";
import { focusFor, subjectFocus } from "./grades";
import { addDays, atMin, fmtDate, fmtLocal, hm, isoDow, isoWeek, minutesBetween, mondayOf, parseLocal, startOfDay } from "./time";

export const REVIEW = "Review: ";
/** Planner key for a course's weekly review time (kept apart from the student's own goal buckets). */
const reviewKey = (title: string) => (title.startsWith(REVIEW) ? `REVIEW:${title.slice(REVIEW.length)}` : null);
const spanOfBlock = (b: { start: string; end: string }): [Date, Date] => [parseLocal(b.start), parseLocal(b.end)];

/** The student took this goal (SCHOOL = course reviews) off that day. */
const skipped = (r: Rules, day: string, key: string) => !!r.skip_goal_dates?.[day]?.includes(key.startsWith("REVIEW:") ? SCHOOL : key);

export interface Fixed { kind: string; title: string; s: Date; e: Date }
interface Interval { s: Date; e: Date; quiet: [Date, Date][]; pace: number }

const MULTI_DAY = new Set(["test", "project"]);
const DAILY_CAP = 150; // soft daily study cap; due tasks and course reviews may exceed it
/** A day's study budget: the student's one-off value, then their usual one, then the planner's. */
export const studyCap = (r: Rules, day: string, fallback = DAILY_CAP): number => r.day_caps?.[day] ?? r.daily_study_min ?? fallback;
export const PREP_PREFIX = "Get ready: ";

/** US federal + public/private school holiday name if no school is held on d. */
export function schoolHolidayName(day: Date): string {
  const m = day.getMonth() + 1;
  const d = day.getDate();
  const wd = day.getDay(); // 0=Sun..6=Sat
  const isObserved = (month: number, target: number) => {
    if (m === month && d === target) return true;
    if (wd === 5) {
      const nxt = new Date(day.getFullYear(), day.getMonth(), d + 1);
      if (nxt.getMonth() + 1 === month && nxt.getDate() === target) return true;
    }
    if (wd === 1) {
      const prv = new Date(day.getFullYear(), day.getMonth(), d - 1);
      if (prv.getMonth() + 1 === month && prv.getDate() === target) return true;
    }
    return false;
  };
  if ((m === 12 && d >= 24) || (m === 1 && d === 1) || isObserved(1, 1)) return "Winter Break / New Year's";
  if (m === 1 && wd === 1 && d >= 15 && d <= 21) return "MLK Jr. Day";
  if (m === 2 && wd === 1 && d >= 15 && d <= 21) return "Presidents' Day";
  if (m === 5 && wd === 1 && d >= 25) return "Memorial Day";
  if (isObserved(6, 19)) return "Juneteenth";
  if (isObserved(7, 4)) return "Independence Day";
  if (m === 9 && wd === 1 && d <= 7) return "Labor Day";
  if (m === 10 && wd === 1 && d >= 8 && d <= 14) return "Indigenous Peoples' / Columbus Day";
  if (isObserved(11, 11)) return "Veterans Day";
  if (m === 11 && ((wd === 4 && d >= 22 && d <= 28) || (wd === 5 && d >= 23 && d <= 29))) return "Thanksgiving Break";
  return "";
}

export const isSchoolDay = (r: Rules, d: Date): boolean =>
  !schoolHolidayName(d) && !(r.no_school_dates ?? []).includes(fmtDate(d)) && r.school_days.includes(isoDow(d));

/** The day's dismissal time, honouring per-weekday overrides (block days). */
export const schoolEnd = (r: Rules, d: Date): string => r.school_end_by_day?.[String(isoDow(d))] || r.school_end;

export function isPianoItem(item: { title: string; course?: string }): boolean {
  return /\bpiano\b/i.test(`${item.course ?? ""} ${item.title}`);
}

const DO_TODAY_RE = /\b(need\s+to\s+do|must\s+do|have\s+to\s+do|do\s+(?:this|it)|finish)\s+(?:this\s+|it\s+)?(?:today|tonight)\b/i;

export function isDoTodayTask(t: Pick<Task, "do_today" | "do_today_date" | "due_at" | "title" | "description" | "priority">, now: Date): boolean {
  const todayStr = fmtDate(now);
  // Explicit "need to do today" phrasing always counts (even for a future-due task the
  // student just phrased that way); low priority only suppresses the due-today shortcut below.
  const phrased = DO_TODAY_RE.test(`${t.title} ${t.description ?? ""}`);
  if (phrased) return true;
  if (t.due_at) {
    const dueDay = fmtDate(parseLocal(t.due_at));
    if (dueDay < todayStr) return true; // overdue
    if (dueDay === todayStr) return t.priority !== "low";
    // Future due date: a stale DATED pin (do_today_date in the past) must NOT force the task
    // onto today. An undated legacy do_today flag still counts (it is how older documents
    // record an explicit pin), as does a pin dated today.
    if (t.do_today && t.do_today_date && t.do_today_date < todayStr) return false;
    if (t.do_today && t.do_today_date === todayStr) return true;
    if (t.do_today && !t.do_today_date) return true;
    return false;
  }
  // Undated pin: expires once its pin date is in the past, so yesterday's "do today"
  // doesn't keep forcing the task onto every later day. A pin dated today (or a future
  // pin date, or an undated legacy pin) still counts.
  if (t.do_today_date && t.do_today_date < todayStr) return false;
  return !!t.do_today;
}

export function isThinkAcademyOrAIME(item: { bucket?: string; course?: string; title?: string }): boolean {
  if (item.bucket === "AIME" || item.course === "AIME") return true;
  return /\bthink\s*academy\b|\baime\b/i.test(`${item.course ?? ""} ${item.title ?? ""}`);
}

function dayNumber(day: string): number {
  const [y, m, d] = day.split("-").map(Number);
  return Math.floor(Date.UTC(y, m - 1, d) / 86400000);
}

/** True when `day` is distinct from `usedDays` and spaced at least `minGapDays` calendar days apart. */
export function aimeGapOk(day: string, usedDays: Set<string>, minGapDays: number): boolean {
  if (usedDays.has(day)) return false;
  if (minGapDays <= 1) return true;
  const target = dayNumber(day);
  for (const used of usedDays) {
    if (Math.abs(target - dayNumber(used)) < minGapDays) return false;
  }
  return true;
}

function splitAimeSessions(minutes: number, blockMin: number, minBlockMin: number): number[] {
  const mins = Math.round(minutes);
  if (mins <= 120) {
    const first = Math.ceil(mins / 2 / 5) * 5;
    const second = mins - first;
    if (first >= minBlockMin && second >= minBlockMin && first <= 60 && second <= 60) {
      return [first, second];
    }
  }
  return splitChunks(mins, Math.max(blockMin, 45), minBlockMin);
}

/** Piano time the planner must leave free: live piano events plus existing piano
 *  blocks (the engine strips piano blocks out of plan() and re-adds them afterwards,
 *  so without reserving them here new blocks would be planned on top of piano). */
export function pianoBusySpans(r: Rules, events: CalEvent[], blocks: Block[], pianoTaskIds: ReadonlySet<string>, day: Date): [Date, Date][] {
  const d0 = startOfDay(day), d1 = addDays(d0, 1), pad = Math.max(0, r.break_min) * 60000;
  const out: [Date, Date][] = [];
  for (const ev of events) {
    if (ev.deleted_at || !isPianoItem(ev)) continue;
    const s = parseLocal(ev.start), e = parseLocal(ev.end);
    if (e <= d0 || s >= d1) continue;
    out.push([new Date(s.getTime() - pad), new Date(e.getTime() + pad)]);
  }
  for (const b of blocks) {
    if (b.deleted_at || b.status === "missed") continue;
    if (!isPianoItem(b) && !(b.task_id && pianoTaskIds.has(b.task_id))) continue;
    const [s, e] = spanOfBlock(b);
    if (e <= d0 || s >= d1) continue;
    out.push([new Date(s.getTime() - pad), new Date(e.getTime() + pad)]);
  }
  return out;
}

export const isManualDay = (r: Rules, date: string): boolean => (r.manual_days ?? []).includes(date);

/** Holds created only by older remove/skip block actions — never allowed to swallow free time. */
export const HIDDEN_HOLD_RE = /^((skipped|removed) block|late start)$/i;
export function isHiddenHold(f: { kind: string; title: string }): boolean {
  return f.kind === "blackout" && HIDDEN_HOLD_RE.test(f.title.trim());
}

/** Holds created only by older remove/skip block actions — never allowed to swallow free time. */
export const SLOT_HOLD_RE = /^(skipped|removed) block$/i;
export function isSlotHold(f: { kind: string; title: string }): boolean {
  return f.kind === "blackout" && SLOT_HOLD_RE.test(f.title.trim());
}

/** Non-hard buffers (dinner, after-school decompress, event prep) that act as overridable recommendations. */
export function isRecommendationSpan(f: { kind: string }): boolean {
  return f.kind === "dinner" || f.kind === "buffer" || f.kind === "prep";
}

/** Sleep cutoff in minutes. A cutoff after midnight ("00:30") would empty the whole day, so the
 *  planner caps it at midnight (it plans one calendar day at a time). */
export const sleepMin = (r: Rules): number => { const m = hm(r.sleep_cutoff || "22:30"); return m < 12 * 60 ? 24 * 60 : m; };

/** Dinner start (minutes) for a day. When an event run covers dinner (an evening class with its
 *  drives), dinner moves to just before the run (not before 16:00), else just after it if that ends
 *  by the sleep cutoff; otherwise it stays put. It also stays when an "event" (banquet, party) or a
 *  dinner block overlaps it: that may be the meal itself. The Go planner (dinnerStart) mirrors this. */
export function dinnerStart(r: Rules, d0: Date, events: CalEvent[]): number {
  const len = r.dinner_min, want = hm(r.dinner_start);
  const span = (ev: CalEvent) => [(parseLocal(ev.start).getTime() - d0.getTime()) / 60000, (parseLocal(ev.end).getTime() - d0.getTime()) / 60000];
  const live = events.filter((ev) => !ev.deleted_at && !isPianoItem(ev) && !isHiddenHold(ev));
  // Only an event whose title says it IS a meal (dinner/lunch/meal/banquet/supper) overlapping
  // the usual slot may be the meal itself: keep dinner put. Any other evening event (game,
  // concert...) overlapping dinner pushes dinner around it via the busy run below.
  if (live.some((ev) => { const [a, b] = span(ev); return a < want + len && b > want && /\b(dinner|lunch|meal|banquet|supper)\b/i.test(ev.title); })) return want;
  // Busy run = blackouts plus evening events (their prep span counts too: dinner must not
  // land inside the get-ready window either). Events explicitly about a meal are excluded
  // above; a meal-titled event elsewhere is still real busy time.
  const busy = live.filter((ev) => ev.kind === "blackout" || ev.kind === "event").flatMap((ev) => {
    const [a, b] = span(ev);
    const spans: [number, number][] = [[a, b]];
    if (ev.kind === "event" && r.event_prep_min > 0) spans.push([a - r.event_prep_min, a]);
    return spans;
  }).filter(([a, b]) => b > 0 && a < 24 * 60);
  const hits = (s: number, e: number) => busy.some(([a, b]) => a < e && b > s);
  const first = busy.filter(([a, b]) => a < want + len && b > want);
  if (len <= 0 || !first.length) return want;
  let rs = Math.min(...first.map(([a]) => a)), re = Math.max(...first.map(([, b]) => b)), grew = true;
  while (grew) { // widen to every event that touches the run
    grew = false;
    for (const [a, b] of busy) if (a <= re && b >= rs && (a < rs || b > re)) { rs = Math.min(rs, a); re = Math.max(re, b); grew = true; }
  }
  if (rs - len >= 16 * 60 && !hits(rs - len, rs)) return rs - len;
  if (re + len <= sleepMin(r) && !hits(re, re + len)) return re;
  return want;
}

export function fixedSpans(r: Rules, day: Date, events: CalEvent[], opts?: { includePiano?: boolean }): Fixed[] {
  const out: Fixed[] = [];
  const add = (kind: string, title: string, s: Date, e: Date) => { if (e > s) out.push({ kind, title, s, e }); };
  if (isSchoolDay(r, day)) {
    const end = hm(schoolEnd(r, day));
    const comm = Math.max(0, r.commute_min ?? 0);
    add("school", "School", atMin(day, hm(r.school_start)), atMin(day, end));
    if (comm > 0) add("buffer", "Commute", atMin(day, end), atMin(day, end + comm));
    add("buffer", "Snack & decompress", atMin(day, end + comm), atMin(day, end + comm + r.after_school_min));
  }
  const d0 = startOfDay(day), d1 = addDays(d0, 1);
  const dn = dinnerStart(r, d0, events);
  add("dinner", "Dinner & family", atMin(day, dn), atMin(day, dn + r.dinner_min));
  add("sleep", "Sleep (hard cutoff)", atMin(day, sleepMin(r)), atMin(day, 24 * 60));
  for (const ev of events) {
    if (ev.deleted_at) continue; // tombstone: a deleted event protects no time
    if (!opts?.includePiano && isPianoItem(ev)) continue;
    const s = parseLocal(ev.start), e = parseLocal(ev.end);
    if (e <= d0 || s >= d1) continue;
    if (ev.kind === "event" && r.event_prep_min > 0 && s >= d0)
      add("prep", PREP_PREFIX + ev.title, new Date(s.getTime() - r.event_prep_min * 60000), s);
    add(ev.kind, ev.title, s < d0 ? d0 : s, e > d1 ? d1 : e);
  }
  return out.sort((a, b) => a.s.getTime() - b.s.getTime());
}

/** The student's own name for a goal block ("Mock AIME #2"), or null when it carries the goal's name. */
export function customTitle(b: Pick<Block, "kind" | "title" | "bucket">, buckets: { key: string; name: string }[]): string | null {
  const t = b.title.trim();
  if (b.kind !== "bucket" || !t || t.startsWith(REVIEW)) return null;
  const bk = buckets.find((x) => x.key === b.bucket);
  return t === b.bucket || t === bk?.name ? null : t;
}

export function studyWindow(r: Rules, day: Date): [Date, Date] {
  const start = isSchoolDay(r, day) ? hm(schoolEnd(r, day)) : hm(r.weekend_start);
  return [atMin(day, start), atMin(day, sleepMin(r))];
}

function quietRanges(r: Rules, day: Date): [Date, Date][] {
  const list = r.quiet_by_day?.[String(isoDow(day))] ?? (isSchoolDay(r, day) ? r.quiet_weekday : r.quiet_weekend);
  const out: [Date, Date][] = [];
  for (const x of list ?? []) {
    if (typeof x !== "string" || !x.trim()) continue; // empty/malformed entries must not become NaN ranges
    const [a, b] = x.split("-");
    if (!a || !b || !/^\d{1,2}:\d{2}$/.test(a.trim()) || !/^\d{1,2}:\d{2}$/.test(b.trim())) continue;
    const s = atMin(day, hm(a)), e = atMin(day, hm(b));
    if (Number.isFinite(s.getTime()) && Number.isFinite(e.getTime()) && e > s) out.push([s, e]);
  }
  return out;
}

export function freeIntervals(r: Rules, day: Date, events: CalEvent[], busy: [Date, Date][], now?: Date,
  opts?: { includeSoftBuffers?: boolean; includePiano?: boolean }): Interval[] {
  if ((r.rest_days ?? []).includes(isoDow(day))) return [];
  const [ws, we] = studyWindow(r, day);
  let pieces: [Date, Date][] = [[ws, we]];
  const spans = fixedSpans(r, day, events, { includePiano: opts?.includePiano }).filter((f) => !isSlotHold(f) && !(opts?.includeSoftBuffers && isRecommendationSpan(f)));
  const blockers: [Date, Date][] = spans.map((f) => [f.s, f.e] as [Date, Date]).concat(busy);
  if (now && fmtDate(now) === fmtDate(day)) {
    const rounded = new Date(Math.ceil(now.getTime() / 300000) * 300000);
    blockers.push([startOfDay(day), rounded]);
  }
  for (const [bs, be] of blockers) {
    const next: [Date, Date][] = [];
    for (const [s, e] of pieces) {
      if (be <= s || bs >= e) { next.push([s, e]); continue; }
      if (bs > s) next.push([s, bs]);
      if (be < e) next.push([be, e]);
    }
    pieces = next;
  }
  const q = opts?.includeSoftBuffers ? [] : quietRanges(r, day);
  return pieces.sort((a, b) => a[0].getTime() - b[0].getTime())
    .filter(([s, e]) => minutesBetween(s, e) >= r.min_block_min)
    .map(([s, e]) => ({ s, e, quiet: q, pace: 1 }));
}

const isQuietMs = (iv: Interval, midMs: number): boolean =>
  iv.quiet.some(([a, b]) => a.getTime() <= midMs && midMs < b.getTime());

export function splitChunks(minutes: number, block: number, minBlock: number): number[] {
  minutes = Math.round(minutes);
  if (minutes <= 0) return [];
  block = Math.max(15, block); // a saved 0 would throw
  const out: number[] = Array(Math.floor(minutes / block)).fill(block);
  const rem = minutes % block;
  if (!rem) return out;
  if (!out.length) return [rem]; // never inflate: a 5-19m piece stays 5-19m (callers drop slivers explicitly)
  if (rem >= minBlock) { out.push(rem); return out; }
  if (rem <= 10) { out[out.length - 1] += rem; return out; } // a few extra minutes on the last block
  // otherwise spread evenly (in 5-minute steps) so no block exceeds the block length or is a sliver
  const n = out.length + 1;
  const even = Array(n).fill(Math.floor(minutes / n / 5) * 5);
  let left = minutes - even.reduce((a, b) => a + b, 0);
  for (let i = 0; left > 0; i = (i + 1) % n) { const d = Math.min(5, left); even[i] += d; left -= d; }
  return even;
}

/** Each time-of-day window in minutes of the day. */
const WINDOW = { morning: [0, 12 * 60], afternoon: [12 * 60, 17 * 60], evening: [17 * 60, 24 * 60] } as const;

class Pool {
  constructor(public byDay: Map<string, Interval[]>, private brk: number, private minBlock: number) {}
  capacity(d: string): number { return (this.byDay.get(d) ?? []).reduce((a, iv) => a + minutesBetween(iv.s, iv.e), 0); }

  /** exactly [s, s+minutes] on day d, if that time is free */
  takeAt(d: string, s: Date, minutes: number): { s: Date; e: Date; quiet: boolean } | null {
    const e = new Date(s.getTime() + minutes * 60000);
    const ivs = this.byDay.get(d) ?? [];
    const iv = ivs.find((x) => x.s <= s && x.e >= e);
    if (!iv) return null;
    const quiet = isQuietMs(iv, (s.getTime() + e.getTime()) / 2);
    const rest = [{ ...iv, e: new Date(s.getTime() - this.brk * 60000) }, { ...iv, s: new Date(e.getTime() + this.brk * 60000) }];
    this.byDay.set(d, ivs.flatMap((x) => (x === iv ? rest : [x])).filter((x) => minutesBetween(x.s, x.e) >= this.minBlock));
    return { s, e, quiet };
  }

  take(days: string[], minutes: number, deadline: Date | null, preferQuiet: boolean | null, usePace = false,
    windows?: ("morning" | "afternoon" | "evening")[], requireFull = false):
    { s: Date; e: Date; quiet: boolean } | null {
    const mb = this.minBlock;
    const ranges = windows?.length ? windows.map((w) => WINDOW[w]) : [[0, 24 * 60] as const];
    for (const d of days) {
      const cands: { iv: Interval; s: Date; dur: number }[] = [];
      for (const iv of this.byDay.get(d) ?? []) for (const [from, to] of ranges) {
        const day = startOfDay(iv.s), a = atMin(day, from), b = atMin(day, to);
        const s = iv.s < a ? a : iv.s, last = iv.e > b ? b : iv.e;
        const avail = minutesBetween(s, deadline && deadline < last ? deadline : last);
        let dur = Math.min(minutes, avail);
        if (usePace && iv.pace > 1.3 && dur > 30) dur = 30; // CfC expects a slow slot: shorter block
        if (dur < minutes && minutes - dur < mb) dur = minutes - mb;
        if (dur >= (requireFull ? minutes : Math.min(minutes, mb))) cands.push({ iv, s, dur });
      }
      if (!cands.length) continue;
      const rank = (c: { iv: Interval; s: Date; dur: number }) => {
        const q = isQuietMs(c.iv, c.s.getTime() + c.dur * 30000);
        return [preferQuiet === null ? 0 : q === preferQuiet ? 0 : 1, usePace ? Math.round(c.iv.pace * 100) : 0, c.s.getTime()];
      };
      cands.sort((a, b) => { const ra = rank(a), rb = rank(b); return ra[0] - rb[0] || ra[1] - rb[1] || ra[2] - rb[2]; });
      const { iv, s, dur } = cands[0];
      const e = new Date(s.getTime() + dur * 60000);
      const quiet = isQuietMs(iv, (s.getTime() + e.getTime()) / 2);
      const after = new Date(e.getTime() + this.brk * 60000);
      for (const o of this.byDay.get(d)!) if (o !== iv && o.s >= e && o.s < after) o.s = after;
      const before = { ...iv, e: new Date(s.getTime() - this.brk * 60000) };
      iv.s = after;
      this.byDay.set(d, this.byDay.get(d)!.flatMap((x) => (x === iv ? [before, iv] : [x])).filter((x) => minutesBetween(x.s, x.e) >= mb));
      return { s, e, quiet };
    }
    return null;
  }
}

export interface PlanResult { blocks: Block[]; atRisk: AtRisk[]; shortfall: Record<string, number> }
export type PaceFn = (at: Date, taskType: string, minutes: number, key: string) => number;

const effMinutes = (t: Task): number => t.human_minutes ?? t.estimated_minutes;

/** Days until the next look at something reviewed: longer each time it sticks, always before that
 *  course's next test. Null = it has stuck (or no day is left before the test). */
export function nextReviewGap(st: State, now: Date, course: string, prev = 0, shaky = false): number | null {
  const gap = shaky || !prev ? 2 : Math.round(prev * 2.5);
  const tests = st.tasks.filter((t) => !t.deleted_at && t.status === "open" && t.category === "test" && t.course === course && t.due_at && parseLocal(t.due_at) > now);
  const days = Math.min(...tests.map((t) => Math.round((startOfDay(parseLocal(t.due_at!)).getTime() - startOfDay(now).getTime()) / 864e5)));
  const capped = Math.min(gap, days - 1);
  return capped < 1 || gap > 35 ? null : capped;
}

/** Spare time before the tightest deadline of the coming week: free time minus the work due by then. */
export function cushion(st: State, now: Date, pace?: PaceFn): { minutes: number; task: Task } | null {
  const r = st.rules, end = addDays(startOfDay(now), 7);
  const due = st.tasks.filter((t) => !t.deleted_at && t.status === "open" && !isPianoItem(t) && t.due_at && parseLocal(t.due_at) > now && parseLocal(t.due_at) < end)
    .sort((a, b) => a.due_at!.localeCompare(b.due_at!));
  // a pinned task block already holds its time, so it leaves both the free time and the work
  const pinned = st.blocks.filter((b) => !b.deleted_at && b.status === "planned" && b.locked && parseLocal(b.end) > now);
  const spans = pinned.map((b) => [parseLocal(b.start), parseLocal(b.end)] as [Date, Date]);
  const pianoIds = new Set(st.tasks.filter(isPianoItem).map((t) => t.id));
  const free = Array.from({ length: 7 }, (_, i) => {
    const d = addDays(startOfDay(now), i);
    return freeIntervals(r, d, st.events, spans.concat(pianoBusySpans(r, st.events, st.blocks, pianoIds, d)), now, { includePiano: true });
  }).flat();
  let need = 0, best: { minutes: number; task: Task } | null = null;
  for (const t of due) {
    const held = pinned.filter((b) => b.task_id === t.id).reduce((n, b) => n + minutesBetween(parseLocal(b.start), parseLocal(b.end)), 0);
    const left = Math.max(0, effMinutes(t) - t.logged_minutes - held);
    need += pace && t.human_minutes == null ? left * pace(now, t.task_type, left, t.course) : left;
    const by = parseLocal(t.due_at!);
    const have = free.reduce((n, iv) => n + Math.max(0, minutesBetween(iv.s, iv.e < by ? iv.e : by)), 0) * r.block_min / (r.block_min + r.break_min);
    const minutes = Math.round((have - need) / 5) * 5;
    if (left && (!best || minutes < best.minutes)) best = { minutes, task: t };
  }
  return best;
}

/** Re-plan everything from `now`: keeps done and locked blocks, regenerates the rest. */
/** Workload adjustments from the momentum baseline. Deadlines and sleep are never touched. */
export interface Adjust { blockMin?: number; breakMin?: number; tier2Factor?: number; dailyCap?: number }

export function plan(state: State, now: Date,
  opts: { horizonDays?: number; pace?: PaceFn; newId?: () => string; adjust?: Adjust } = {}): PlanResult {
  const adj = opts.adjust ?? {};
  const r = { ...state.rules, block_min: adj.blockMin ?? state.rules.block_min, break_min: adj.breakMin ?? state.rules.break_min };
  const dailyCap = adj.dailyCap ?? DAILY_CAP;
  const t2 = Math.min(1.2, Math.max(0.3, adj.tier2Factor ?? 1));
  const horizon = opts.horizonDays ?? 7;
  const newId = opts.newId ?? (() => Math.random().toString(36).slice(2, 10));
  const today = startOfDay(now);
  const days = Array.from({ length: horizon }, (_, i) => addDays(today, i));
  const dayKeys = days.map(fmtDate);
  const horizonEnd = addDays(today, horizon);

  const pianoTaskIds = new Set(state.tasks.filter((t) => !t.deleted_at && isPianoItem(t)).map((t) => t.id));
  const taskById = new Map(state.tasks.filter((t) => !t.deleted_at).map((t) => [t.id, t]));
  // A future planned block only keeps its slot while its task still deserves the time: a task
  // that is gone, finished, dismissed or moved to classwork frees the slot — even a locked one.
  // Done blocks and time already past are always kept (history and the block under way).
  const staleHold = (b: Block): boolean => {
    if (!b.task_id || b.status !== "planned" || parseLocal(b.end) <= now) return false;
    const t = taskById.get(b.task_id);
    return !t || t.status !== "open" || t.work_mode === "classwork";
  };
  const kept = state.blocks.filter((b) => !b.deleted_at && !(b.task_id && pianoTaskIds.has(b.task_id)) && !staleHold(b)
    && (b.status === "done" || b.locked || parseLocal(b.start) < now));
  const futureLocked = kept.filter((b) => b.status === "planned" && b.locked && parseLocal(b.start) >= now);
  // A block already under way (started, not yet ended) is kept time too: credit its remaining
  // minutes toward the task/bucket so replan doesn't double-schedule the same work later today.
  const inProgress = kept.filter((b) => b.status === "planned" && parseLocal(b.start) < now && parseLocal(b.end) > now);
  const busy = new Map<string, [Date, Date][]>();
  const lockedTask = new Map<string, number>();
  const lockedBucketWeek = new Map<string, number>();
  const aimeDaysUsed = new Set<string>();
  const tier1AimeDays = new Set<string>();
  const tier1AimeWeek = new Map<string, number>();
  for (const b of kept) {
    if (b.status === "missed") continue;
    const t = b.task_id ? taskById.get(b.task_id) : undefined;
    if (isThinkAcademyOrAIME(b) || (t && isThinkAcademyOrAIME(t))) {
      const [s, e] = spanOfBlock(b);
      aimeDaysUsed.add(b.date || fmtDate(s));
      tier1AimeDays.add(b.date || fmtDate(s));
      if (b.kind === "task") {
        const wk = isoWeek(s);
        tier1AimeWeek.set(wk, (tier1AimeWeek.get(wk) ?? 0) + minutesBetween(s, e));
      }
    }
  }
  const brkMs = r.break_min * 60000;
  // a block already under way keeps its time: nothing new is planned on top of it
  for (const b of kept) {
    if (b.status !== "planned") continue; // pinned or not (a running timer pins its block)
    const [s, e] = spanOfBlock(b);
    if (s < now && e > now) (busy.get(b.date) ?? busy.set(b.date, []).get(b.date)!).push([s, new Date(e.getTime() + brkMs)]);
  }
  for (const b of futureLocked) {
    const [s, e] = spanOfBlock(b);
    // a break on both sides of a pinned block, like between planned ones
    (busy.get(b.date) ?? busy.set(b.date, []).get(b.date)!).push([new Date(s.getTime() - brkMs), new Date(e.getTime() + brkMs)]);
    if (b.task_id) lockedTask.set(b.task_id, (lockedTask.get(b.task_id) ?? 0) + minutesBetween(s, e));
    else { const k = `${reviewKey(b.title) ?? b.bucket}|${isoWeek(s)}`; lockedBucketWeek.set(k, (lockedBucketWeek.get(k) ?? 0) + minutesBetween(s, e)); }
  }
  // In-progress blocks: credit the minutes still to run (now..end) so the task/bucket isn't
  // planned again for the same minutes. Their full span is already in `busy` above.
  for (const b of inProgress) {
    const [s, e] = spanOfBlock(b);
    const remaining = minutesBetween(now, e);
    if (remaining <= 0) continue;
    if (b.task_id) lockedTask.set(b.task_id, (lockedTask.get(b.task_id) ?? 0) + remaining);
    else { const k = `${reviewKey(b.title) ?? b.bucket}|${isoWeek(s)}`; lockedBucketWeek.set(k, (lockedBucketWeek.get(k) ?? 0) + remaining); }
  }
  // review time already done this week counts toward that week's review target
  for (const b of kept) {
    const rk = b.status === "done" ? reviewKey(b.title) : null;
    if (rk) { const k = `${rk}|${isoWeek(parseLocal(b.start))}`; lockedBucketWeek.set(k, (lockedBucketWeek.get(k) ?? 0) + minutesBetween(parseLocal(b.start), parseLocal(b.end))); }
  }
  // grades: below-goal or slipping classes get more homework time, an earlier start, and weekly review
  const focus = subjectFocus(state, now);

  const byDay = new Map<string, Interval[]>();
  days.forEach((d, i) => {
    const key = dayKeys[i];
    if (isManualDay(r, key)) { byDay.set(key, []); return; }
    byDay.set(key, freeIntervals(r, d, state.events,
      (busy.get(key) ?? []).concat(pianoBusySpans(r, state.events, state.blocks, pianoTaskIds, d)), now, { includePiano: true }));
  });
  if (opts.pace) for (const ivs of byDay.values()) for (const iv of ivs) iv.pace = opts.pace(iv.s, "Goal", r.block_min, "__buckets__");
  const pool = new Pool(byDay, r.break_min, r.min_block_min);
  const out: Block[] = [];
  const atRisk: AtRisk[] = [];
  const emit = (s: Date, e: Date, quiet: boolean, b: Partial<Block>) =>
    out.push({ id: newId(), date: fmtDate(s), start: fmtLocal(s), end: fmtLocal(e), quiet, locked: false, status: "planned",
      kind: "task", bucket: SCHOOL, title: "", load: 3, ...b });

  // ---------------------------------------------------------------- Habits
  // one block on each of a routine's days, placed first so the rest of the plan works around it
  for (const [i, key] of dayKeys.entries()) {
    if (isManualDay(r, key)) continue;
    const dow = isoDow(days[i]);
    for (const hb of r.habits ?? []) {
      const on = hb.days?.length ? hb.days.includes(dow) : !(r.rest_days ?? []).includes(dow);
      if (!on || hb.minutes < 5 || skipped(r, key, hb.id) || (hb.bucket ? skipped(r, key, hb.bucket) : false) || kept.some((b) => b.habit === hb.id && b.date === key && b.status !== "missed")) continue;
      const hbGoalDays = hb.bucket ? r.goal_days?.[hb.bucket] : undefined;
      if (hbGoalDays?.length && !hbGoalDays.includes(dow)) continue;
      const fixedStart = hb.start && /^\d{2}:\d{2}$/.test(hb.start) ? pool.takeAt(key, parseLocal(`${key}T${hb.start}`), hb.minutes) : null;
      const got = fixedStart ?? pool.take([key], hb.minutes, null, null, false, hb.bucket ? r.goal_windows?.[hb.bucket] : undefined);
      if (!got) continue;
      emit(got.s, got.e, got.quiet, { kind: "bucket", habit: hb.id, bucket: hb.bucket || SCHOOL, title: hb.title, load: 2 });
    }
  }

  // ---------------------------------------------------------------- Tier 1
  const todayStr = fmtDate(now);
  const urgentCut = new Date(now.getTime() + r.preclear_hours * 3600000);
  // deadline = when the planner wants it done (high priority pulls it forward); hard = the real
  // pre-clear/due time (null = no due date), which alone decides whether work is at risk
  type Req = { t: Task; mins: number; deadline: Date; hard: Date | null; due: Date | null; urgent: boolean; preclear: boolean; late: boolean; mustToday: boolean };
  const reqs: Req[] = [];
  for (const t of state.tasks) {
    if (t.deleted_at || isPianoItem(t)) continue;
    if (t.status !== "open" || t.work_mode === "classwork") continue;
    let mins = effMinutes(t) - t.logged_minutes - (lockedTask.get(t.id) ?? 0);
    if (opts.pace && t.human_minutes == null) mins = Math.round((mins * opts.pace(now, t.task_type, mins, t.course)) / 5) * 5;
    const fb = t.human_minutes == null ? focusFor(focus, t.course)?.boost ?? 1 : 1;
    if (fb > 1) mins = Math.round((mins * fb) / 5) * 5;
    if (mins < 5) continue;
    const due = t.due_at ? parseLocal(t.due_at) : null;
    let pre = t.preclear_by ? parseLocal(t.preclear_by) : null;
    if (pre && pre <= now) pre = null;
    const mondayAimeFinish = isoDow(now) === 1 && isThinkAcademyOrAIME(t)
      && /\baime\b/i.test(r.day_focus?.["1"] ?? "")
      && !!due && due > now && due <= addDays(today, 3);
    const mustToday = isDoTodayTask(t, now) || mondayAimeFinish;
    let deadline = mustToday ? atMin(today, 23 * 60 + 59) : (pre ?? due ?? horizonEnd);
    let late = false;
    if (!mustToday && deadline <= now) { deadline = horizonEnd; late = true; }
    const hard = mustToday ? atMin(today, 23 * 60 + 59) : (late ? null : pre ?? due);
    // High priority pulls work forward; low priority waits until closer to the deadline.
    if (!mustToday && t.priority === "high" && deadline > now) {
      const pulled = new Date(now.getTime() + Math.min(2 * 24 * 3600000, (deadline.getTime() - now.getTime()) / 2));
      if (pulled < deadline) deadline = pulled;
    } else if (!mustToday && t.priority === "low" && due && due > now) {
      deadline = due;
    }
    reqs.push({ t, mins, deadline, hard, due, urgent: mustToday || late || !!pre || deadline <= urgentCut, preclear: !!pre, late, mustToday });
  }
  const tier1Day = new Map<string, number>(), taskDay = new Map<string, number>();
  for (const b of kept) {
    if (b.status !== "done" && !b.locked) continue;
    const start = parseLocal(b.start), end = parseLocal(b.end), day = fmtDate(start);
    if (dayKeys.includes(day)) tier1Day.set(day, (tier1Day.get(day) ?? 0) + minutesBetween(start, end));
  }
  // In-progress (unlocked) blocks count toward today's study load too, or tier1Day
  // undercounts today and the planner piles duplicate work on top of the running block.
  for (const b of inProgress) {
    if (b.locked) continue; // already counted above
    const day = fmtDate(parseLocal(b.start));
    if (dayKeys.includes(day)) tier1Day.set(day, (tier1Day.get(day) ?? 0) + minutesBetween(parseLocal(b.start), parseLocal(b.end)));
  }
  const between = (a: Date, b: Date) => dayKeys.filter((_k, i) => days[i] >= startOfDay(a) && days[i] <= startOfDay(b));

  // Reserve time on days with an active weekly focus / AIME review / Sunday half-AIME rule so
  // non-urgent Tier 1 homework spreads around dedicated goals instead of starving them.
  const sunAimeCap = new Map<string, number>();
  const wkNowFocus = isoWeek(now);
  const bucketRemWeek = (key: string) => {
    const b = state.buckets.find((x) => x.key === key && x.target_hours > 0);
    if (!b) return 0;
    return Math.max(0, Math.round((b.target_hours * 60 * t2) / 5) * 5
      - (b.week === wkNowFocus ? b.logged_minutes : 0)
      - (lockedBucketWeek.get(`${key}|${wkNowFocus}`) ?? 0));
  };
  const friHasAimeReview = /\baime\b/i.test(r.day_focus?.["5"] ?? "") && /\breview\b/i.test(r.day_focus?.["5"] ?? "");
  const sunHasAimeHalf = /\baime\b/i.test(r.day_focus?.["7"] ?? "") && /\bhalf\b/i.test(r.day_focus?.["7"] ?? "");
  const thuDual = (r.goal_days?.PHYSICS?.includes(4) ?? false) && (r.goal_days?.RESEARCH?.includes(4) ?? false);
  const satHasProj = /\bproject\b/i.test(r.day_focus?.["6"] ?? "") && (r.goal_days?.RESEARCH?.includes(6) ?? false);
  const aimeRemWeek = bucketRemWeek("AIME");
  const physRemWeek = bucketRemWeek("PHYSICS");
  const resRemWeek = bucketRemWeek("RESEARCH");
  const usaRemWeek = bucketRemWeek("USAAIO");
  for (const [i, k] of dayKeys.entries()) {
    const dow = isoDow(days[i]);
    const budget = Math.min(pool.capacity(k), studyCap(r, k, dailyCap));
    let reserve = 0;
    if (dow === 7 && sunHasAimeHalf && aimeRemWeek >= r.min_block_min) {
      reserve = Math.min(aimeRemWeek, Math.floor((budget * 0.5) / 5) * 5);
    } else if ((dow === 5 && friHasAimeReview || dow === 3 && /\baime\b/i.test(r.day_focus?.["3"] ?? "")) && aimeRemWeek >= r.min_block_min) {
      reserve = Math.min(aimeRemWeek, r.block_min);
    } else if (dow === 4 && thuDual && (physRemWeek >= r.min_block_min || resRemWeek >= r.min_block_min)) {
      const want = (physRemWeek >= r.min_block_min ? r.block_min : 0) + (resRemWeek >= r.min_block_min ? r.block_min : 0);
      reserve = Math.min(want, Math.floor((budget * 0.55) / 5) * 5);
    } else if (dow === 6 && satHasProj && resRemWeek >= r.min_block_min) {
      reserve = Math.min(resRemWeek, r.block_min);
    } else if (dow === 1 && /\busaaio\b/i.test(r.day_focus?.["1"] ?? "") && usaRemWeek >= r.min_block_min) {
      reserve = Math.min(usaRemWeek, r.block_min);
    } else if (dow === 2 && /\bphysics\b/i.test(r.day_focus?.["2"] ?? "") && physRemWeek >= r.min_block_min) {
      reserve = Math.min(physRemWeek, r.block_min);
    }
    if (reserve > 0 && budget - reserve >= r.min_block_min) sunAimeCap.set(k, budget - reserve);
  }

  // Goal restrictions for Tier-1: a Think Academy/AIME task counts toward the AIME goal, so
  // goal_days/goal_windows["AIME"] bind it; other tasks have no bucket goal. Deadlines/sleep
  // still win as a last resort (mustToday/late/overdue) so due work is never dropped for a window.
  const goalKeyForTask = (t: Task): string | null => (isThinkAcademyOrAIME(t) ? "AIME" : null);
  const goalDayOk = (t: Task, d: string): boolean => {
    const k = goalKeyForTask(t);
    if (!k) return true;
    const allowed = r.goal_days?.[k];
    return !allowed?.length || allowed.includes(isoDow(parseLocal(`${d}T12:00:00`)));
  };
  const goalWindowsFor = (t: Task) => { const k = goalKeyForTask(t); return k ? r.goal_windows?.[k] : undefined; };

  const placeTask = ({ t, mins, deadline, hard, due, urgent, preclear, late, mustToday }: Req) => {
    const isAimeTask = isThinkAcademyOrAIME(t);
    const isAimeHw = isAimeTask && mins >= 50 && !mustToday;
    const chunks = isAimeHw ? splitAimeSessions(mins, r.block_min, r.min_block_min) : splitChunks(mins, r.block_min, r.min_block_min);
    const weak = focusFor(focus, t.course)?.level === "focus";
    // a review waits until the day before it is due; a test gets one block a day, over more days
    const test = t.category === "test";
    const first = mustToday ? today
      : isAimeHw ? addDays(startOfDay(deadline), -Math.max(4, chunks.length * 2 + 1))
      : t.review_gap && !late ? addDays(startOfDay(deadline), t.review_gap > 1 ? -1 : 0) : urgent ? today : t.category && MULTI_DAY.has(t.category)
      ? addDays(startOfDay(deadline), -((test ? chunks.length : Math.ceil(chunks.length / 2)) + 1 + (weak ? 1 : 0)))
      : addDays(startOfDay(deadline), weak ? -4 : -3);
    const window = mustToday ? [todayStr] : between(first < today ? today : first, deadline);
    const prefer = t.cognitive_load >= 4 || weak ? true : (urgent ? null : false);
    let unplaced = 0;
    const title = t.course ? `${t.course}: ${t.title}` : t.title;
    const takeFromPool = (daysPool: string[], c: number, dl: Date, useCaps: boolean, requireFull = false) => {
      if (!daysPool.length) return null;
      let g = null;
      const sunMax = (d: string) => sunAimeCap.get(d);
      const underSun = (d: string) => { const m = sunMax(d); return m == null || (tier1Day.get(d) ?? 0) + c <= m; };
      const wins = goalWindowsFor(t);
      // Tier-1 fallbacks (cap / light-day / any-day) must not silently escape goal_days;
      // goal_windows are passed to Pool.take so a block only lands inside an allowed window.
      const inGoal = daysPool.filter((d) => goalDayOk(t, d));
      const goalEscapeOk = mustToday || late; // real deadline pressure beats a standing goal day
      const poolDays = goalEscapeOk ? daysPool : inGoal;
      if (useCaps) {
        const spread = isAimeHw ? poolDays : poolDays.filter((d) => !MULTI_DAY.has(t.category) || (taskDay.get(`${t.id}|${d}`) ?? 0) < (test ? 1 : 2) * r.block_min);
        g = pool.take(spread.filter((d) => underSun(d) && (tier1Day.get(d) ?? 0) + c <= studyCap(r, d, dailyCap)), c, dl, prefer, false, wins, requireFull);
        if (test) g ??= pool.take(spread.filter((d) => underSun(d) && (r.day_caps?.[d] == null || (tier1Day.get(d) ?? 0) + c <= r.day_caps[d])), c, dl, prefer, false, wins, requireFull);
      }
      if (!mustToday && !urgent) {
        g ??= pool.take(poolDays.filter(underSun), c, dl, prefer, false, wins, requireFull);
      }
      // a day the student asked to keep light takes extra work only when nowhere else can
      g ??= pool.take(poolDays.filter((d) => r.day_caps?.[d] == null || (tier1Day.get(d) ?? 0) + c <= r.day_caps[d]), c, dl, prefer, false, wins, requireFull);
      g ??= pool.take(poolDays, c, dl, prefer, false, wins, requireFull);
      // Last resort only under deadline pressure: nearest in-goal-day slot ignoring windows,
      // then (mustToday/late only) any day. Never silently outside goal_days otherwise.
      if (!g && !goalEscapeOk) g = pool.take(inGoal, c, dl, prefer, false, undefined, requireFull);
      if (!g && goalEscapeOk) g = pool.take(daysPool, c, dl, prefer, false, undefined, requireFull);
      return g;
    };
    const put = (c: number, win: string[], dl: Date, useCaps: boolean): boolean => {
      let got = null;
      if (isAimeHw) {
        // >=1 day gap is a hard rule for Think Academy/AIME sessions: try a >=2-day gap
        // first, then distinct days (>=1-day gap). NEVER stack two sittings on one day —
        // unplaced minutes surface as at-risk/shortfall instead of a same-day fallback.
        // (A task already due today arrives here with mustToday/late, and its chunks are
        // placed by the must-today path below / reported at-risk if they cannot fit spaced.)
        const spaced = win.filter((d) => aimeGapOk(d, aimeDaysUsed, 2));
        const distinct = win.filter((d) => aimeGapOk(d, aimeDaysUsed, 1));
        got = takeFromPool(spaced, c, dl, useCaps, true)
          ?? takeFromPool(spaced, c, dl, useCaps, false)
          ?? takeFromPool(distinct, c, dl, useCaps, true)
          ?? takeFromPool(distinct, c, dl, useCaps, false);
      } else {
        got = takeFromPool(win, c, dl, useCaps, false);
      }
      if (!got) return false;
      const dur = minutesBetween(got.s, got.e);
      // A partial take leaves a remainder: only re-queue it when it's a usable block.
      // A < min_block_min sliver is dropped (reported via unplaced/shortfall by callers
      // that track it) instead of being unshifted back as an awkward micro-chunk that
      // then fails every pool take and distorts AIME spacing.
      if (dur < c) {
        const rem = c - dur;
        if (rem >= r.min_block_min) chunks.unshift(rem);
        else unplaced += rem;
      }
      const d = fmtDate(got.s);
      tier1Day.set(d, (tier1Day.get(d) ?? 0) + dur);
      taskDay.set(`${t.id}|${d}`, (taskDay.get(`${t.id}|${d}`) ?? 0) + dur);
      if (isAimeTask) {
        aimeDaysUsed.add(d);
        tier1AimeDays.add(d);
        const wk = isoWeek(got.s);
        tier1AimeWeek.set(wk, (tier1AimeWeek.get(wk) ?? 0) + dur);
      }
      emit(got.s, got.e, got.quiet, { kind: "task", task_id: t.id, bucket: SCHOOL, title, load: t.cognitive_load });
      return true;
    };
    while (chunks.length) { const c = chunks.shift()!; if (!put(c, window, deadline, !urgent)) unplaced += c; }
    // For "must do today" tasks that still have minutes unplaced, squeeze into today's soft buffers
    // (after-school decompress / event prep / quiet rules) without touching school, events, dinner or sleep.
    if (mustToday && unplaced > 0 && !isManualDay(r, todayStr) && !(isAimeHw && aimeDaysUsed.has(todayStr))) {
      const todayBusy = kept.concat(out)
        .filter((b) => b.date === todayStr && b.status !== "missed")
        .map((b) => {
          const [s, e] = spanOfBlock(b);
          return [s, new Date(e.getTime() + r.break_min * 60000)] as [Date, Date];
        });
      // dinner stays protected: only the after-school decompress, event prep and quiet rules give way
      const dinner = fixedSpans(r, today, state.events).filter((f) => f.kind === "dinner").map((f) => [f.s, f.e] as [Date, Date]);
      const softToday = freeIntervals(r, today, state.events, todayBusy.concat(dinner), now, { includeSoftBuffers: true });
      const softPool = new Pool(new Map([[todayStr, softToday]]), r.break_min, r.min_block_min);
      const remChunks = splitChunks(unplaced, r.block_min, r.min_block_min);
      unplaced = 0;
      while (remChunks.length) {
        const c = remChunks.shift()!;
        const got = softPool.take([todayStr], c, deadline, null, false, undefined, false);
        if (!got) { unplaced += c; continue; }
        const dur = minutesBetween(got.s, got.e);
        if (dur < c) {
          const rem = c - dur;
          if (rem >= r.min_block_min) remChunks.unshift(rem);
          else unplaced += rem;
        }
        tier1Day.set(todayStr, (tier1Day.get(todayStr) ?? 0) + dur);
        taskDay.set(`${t.id}|${todayStr}`, (taskDay.get(`${t.id}|${todayStr}`) ?? 0) + dur);
        if (isAimeTask) {
          aimeDaysUsed.add(todayStr);
          tier1AimeDays.add(todayStr);
          const wk = isoWeek(got.s);
          tier1AimeWeek.set(wk, (tier1AimeWeek.get(wk) ?? 0) + dur);
        }
        // Keep pool synchronized for any subsequent tasks on today
        const beforeToday = pool.byDay.get(todayStr) ?? [];
        const bEnd = new Date(got.e.getTime() + r.break_min * 60000);
        pool.byDay.set(todayStr, beforeToday.flatMap((iv) => {
          if (bEnd <= iv.s || got.s >= iv.e) return [iv];
          const parts: Interval[] = [];
          if (got.s > iv.s) parts.push({ ...iv, e: new Date(got.s.getTime() - r.break_min * 60000) });
          if (bEnd < iv.e) parts.push({ ...iv, s: bEnd });
          return parts;
        }).filter((iv) => minutesBetween(iv.s, iv.e) >= r.min_block_min));
        emit(got.s, got.e, got.quiet, { kind: "task", task_id: t.id, bucket: SCHOOL, title, load: t.cognitive_load });
      }
    }
    // a pulled-forward (high priority) or no-due-date deadline is only a wish: what did not fit
    // before it still has until the real deadline (or the end of the horizon)
    const real = hard ?? horizonEnd;
    if (!mustToday && unplaced && real > deadline) {
      const spill = splitChunks(unplaced, r.block_min, r.min_block_min);
      unplaced = 0;
      chunks.push(...spill);
      while (chunks.length) { const c = chunks.shift()!; if (!put(c, between(today, real), real, true)) unplaced += c; }
    }
    if (!mustToday && unplaced && preclear && due && due > deadline) {
      const moved = unplaced; unplaced = 0;
      const spill = splitChunks(moved, r.block_min, r.min_block_min);
      chunks.push(...spill);
      while (chunks.length) { const c = chunks.shift()!; if (!put(c, between(today, due), due, false)) unplaced += c; }
      atRisk.push({ task_id: t.id, title: t.title, minutes: moved,
        reason: `only part fits before the pre-clear time; ${moved} min moved after it (still before the due time)` });
    }
    // work for deadlines past the horizon is planned later as days roll into view: not at risk
    // and a task with no due date is never "at risk" (overdue work still is)
    if (unplaced && (mustToday || late || (hard != null && hard <= horizonEnd))) atRisk.push({ task_id: t.id, title: t.title, minutes: unplaced,
      reason: mustToday ? "not enough free time today before sleep cutoff" : "not enough free time before the deadline (sleep and buffers are protected)" });
  };
  // earliest deadline first (keeps everything feasible); within the same day the priority matrix
  // (urgent x important, plus quick wins) decides who gets the better slots
  const prio = new Map(reqs.map((x) => [x.t.id, priorityScore(taskSignals(x.t, state, now))]));
  const dayOf = (d: Date) => fmtDate(d);
  const byMatrix = (a: Req, b: Req) => Number(!a.mustToday) - Number(!b.mustToday)
    || dayOf(a.deadline).localeCompare(dayOf(b.deadline))
    || (prio.get(b.t.id)! - prio.get(a.t.id)!) || a.deadline.getTime() - b.deadline.getTime();
  reqs.filter((x) => x.urgent).sort((a, b) => byMatrix(a, b) || b.t.cognitive_load - a.t.cognitive_load).forEach(placeTask);
  reqs.filter((x) => !x.urgent).sort(byMatrix).forEach(placeTask);

  // ---------------------------------------------------------------- Tier 2 buckets
  const shortfall: Record<string, number> = {};
  const buckets = state.buckets.filter((b) => b.key !== SCHOOL && b.target_hours > 0)
    .concat(focus.filter((f) => f.reviewMin > 0).map((f) => ({ key: `REVIEW:${f.course}`, name: `${REVIEW}${f.course}`,
      target_hours: f.reviewMin / 60, logged_minutes: 0, week: "", load: 4 })));
  const weeks = new Map<string, Date[]>();
  days.forEach((d) => { const w = isoWeek(d); (weeks.get(w) ?? weeks.set(w, []).get(w)!).push(d); });
  const thisWeek = isoWeek(now);
  for (const [wk, wdays] of weeks) {
    const mon = mondayOf(wdays[0]);
    const all = Array.from({ length: 7 }, (_, i) => addDays(mon, i));
    const caps = new Map<string, number>();
    // Window-filtered capacity per day+window: a goal restricted to afternoon/evening must
    // not be assigned to a day whose only free time is in the morning.
    const winCaps = new Map<string, number>();
    const winCap = (k: string, wins?: ("morning" | "afternoon" | "evening")[]) => {
      if (!wins?.length) return caps.get(k) ?? 0;
      const key = `${k}|${wins.join(",")}`;
      let v = winCaps.get(key);
      if (v == null) {
        const d = parseLocal(`${k}T12:00:00`);
        const ivs = d < today || isManualDay(r, k) ? [] : byDay.has(k) ? byDay.get(k)!
          : freeIntervals(r, d, state.events, pianoBusySpans(r, state.events, state.blocks, pianoTaskIds, d), undefined, { includePiano: true });
        v = 0;
        for (const iv of ivs) for (const w of wins) {
          const [from, to] = WINDOW[w];
          const s = Math.max(iv.s.getTime(), atMin(d, from).getTime());
          const e = Math.min(iv.e.getTime(), atMin(d, to).getTime());
          if (e > s) v += Math.round((e - s) / 60000);
        }
        winCaps.set(key, v);
      }
      return v;
    };
    for (const d of all) {
      const k = fmtDate(d);
      caps.set(k, d < today || isManualDay(r, k) ? 0 : byDay.has(k) ? pool.capacity(k)
        : freeIntervals(r, d, state.events, pianoBusySpans(r, state.events, state.blocks, pianoTaskIds, d), undefined, { includePiano: true }).reduce((a, iv) => a + minutesBetween(iv.s, iv.e), 0));
    }
    const queue = new Map<string, { b: (typeof buckets)[number]; c: number }[]>();
    const sessions: { b: (typeof buckets)[number]; cs: number[] }[] = [];
    for (const b of buckets) {
      const target = Math.round((b.target_hours * 60 * t2) / 5) * 5;
      let remaining = wk === thisWeek && b.week === thisWeek ? target - b.logged_minutes : target;
      remaining -= lockedBucketWeek.get(`${b.key}|${wk}`) ?? 0;
      if (b.key === "AIME") remaining -= tier1AimeWeek.get(wk) ?? 0;
      const chunks = splitChunks(Math.max(0, remaining), r.block_min, r.min_block_min);
      if (!chunks.length) continue;
      // a session = up to two back-to-back blocks of the same goal (one sitting, one subject)
      for (let i = 0; i < chunks.length; i += 2) sessions.push({ b, cs: chunks.slice(i, i + 2) });
    }
    // Give each session a day: spread a goal over different days, keep few subjects per day,
    // and fill days in proportion to their free time. Unplaceable minutes are a shortfall.
    const elig = all.map(fmtDate).filter((k) => (caps.get(k) ?? 0) > 0);
    const usedTime = new Map(elig.map((k) => [k, 0])), usedStudy = new Map(elig.map((k) => [k, 0]));
    const subj = new Map(elig.map((k) => [k, new Set<string>()]));
    const maxSubj = (k: string) => (isSchoolDay(r, parseLocal(`${k}T12:00:00`)) ? 3 : 4);
    // a day's goal room: its free time, and the daily study cap left after homework
    // (course reviews may go one block over the cap)
    const capLeft = (k: string, key: string) =>
      Math.max(0, studyCap(r, k, dailyCap) - (tier1Day.get(k) ?? 0)) + (key.startsWith("REVIEW:") ? r.block_min : 0) - usedStudy.get(k)!;
    const study = (x: { cs: number[] }) => x.cs.reduce((a, c) => a + c, 0);
    const span = (x: { cs: number[] }) => study(x) + (x.cs.length - 1) * r.break_min;
    // every goal's first sitting before anyone's second; harder goals first within a round
    const rank = new Map<object, number>(), seen = new Map<string, number>();
    for (const x of sessions) { const n = seen.get(x.b.key) ?? 0; rank.set(x, n); seen.set(x.b.key, n + 1); }
    // within a round, goals that already have time this week (pinned or done) wait for the ones that don't
    const have = (b: (typeof buckets)[number]) => (lockedBucketWeek.get(`${b.key}|${wk}`) ?? 0) + (wk === thisWeek && b.week === thisWeek ? b.logged_minutes : 0);
    const byRound = (list: typeof sessions) => [...list].sort((a, z) => rank.get(a)! - rank.get(z)! || have(a.b) - have(z.b) || z.b.load - a.b.load);
    const place = (ses: (typeof sessions)[number], k: string) => {
      usedTime.set(k, usedTime.get(k)! + span(ses) + r.break_min);
      usedStudy.set(k, usedStudy.get(k)! + study(ses));
      subj.get(k)!.add(ses.b.key);
      if (ses.b.key === "AIME") aimeDaysUsed.add(k);
      (queue.get(k) ?? queue.set(k, []).get(k)!).push(...ses.cs.map((c) => ({ b: ses.b, c })));
    };
    const pickDay = (ses: (typeof sessions)[number], pass: number) => {
      const wins = r.goal_windows?.[ses.b.key];
      const fits = (k: string) => {
        // Capacity must be measured inside the goal's allowed windows, not the whole day.
        if (usedTime.get(k)! + span(ses) > winCap(k, wins) || study(ses) > capLeft(k, ses.b.key)) return false;
        const dow = isoDow(parseLocal(`${k}T12:00:00`));
        // On Thursday (or any day shared by Physics + Project in goal_days), split pass 1 evenly so both goals get room.
        if (pass === 1 && dow === 4 && (r.goal_days?.PHYSICS?.includes(4) ?? false) && (r.goal_days?.RESEARCH?.includes(4) ?? false)
          && (ses.b.key === "PHYSICS" || ses.b.key === "RESEARCH")) {
          const dayRoom = Math.min(caps.get(k)!, Math.max(0, studyCap(r, k, dailyCap) - (tier1Day.get(k) ?? 0)));
          const shareLimit = Math.max(r.min_block_min, Math.floor((dayRoom * 0.55) / 5) * 5);
          const alreadyThisGoal = (queue.get(k) ?? []).filter((q) => q.b.key === ses.b.key).reduce((s, q) => s + q.c, 0);
          if (alreadyThisGoal + study(ses) > shareLimit) return false;
        }
        return true;
      };
      const load = (k: string) => usedTime.get(k)! / Math.max(1, caps.get(k)!);
      const allowed = r.goal_days?.[ses.b.key];
      const okDay = (k: string) => !skipped(r, k, ses.b.key) &&
        (!allowed?.length || allowed.includes(isoDow(parseLocal(`${k}T12:00:00`))));
      const pick = (ok: (k: string) => boolean) =>
        elig.filter((k) => okDay(k) && fits(k) && ok(k)).sort((a, z) => load(a) - load(z) || a.localeCompare(z))[0];
      if (ses.b.key === "AIME") {
        // Hard spacing: never on a day already used by any AIME/Think Academy sitting
        // (Tier-1 days are seeded into aimeDaysUsed); prefer >=2-day gaps, then >=1-day.
        return pick((d) => aimeGapOk(d, aimeDaysUsed, 2) && subj.get(d)!.size < maxSubj(d))
          ?? pick((d) => aimeGapOk(d, aimeDaysUsed, 2))
          ?? pick((d) => aimeGapOk(d, aimeDaysUsed, 1) && subj.get(d)!.size < maxSubj(d))
          ?? pick((d) => aimeGapOk(d, aimeDaysUsed, 1));
      }
      return pick((d) => !subj.get(d)!.has(ses.b.key) && subj.get(d)!.size < maxSubj(d))
        ?? pick((d) => subj.get(d)!.has(ses.b.key) || subj.get(d)!.size < maxSubj(d))
        ?? pick(() => true);
    };
    // pass 1: whole sittings (up to two blocks); pass 2: what did not fit, one block at a time
    const singles: typeof sessions = [];
    for (const ses of byRound(sessions)) {
      const k = pickDay(ses, 1);
      if (k) place(ses, k);
      else for (const c of ses.cs) { const one = { b: ses.b, cs: [c] }; rank.set(one, rank.get(ses)!); singles.push(one); }
    }
    for (const ses of byRound(singles)) {
      const k = pickDay(ses, 2);
      if (k) place(ses, k);
      else shortfall[ses.b.key] = (shortfall[ses.b.key] ?? 0) + study(ses);
    }
    let carry: { b: (typeof buckets)[number]; c: number }[] = [];
    for (const k of [...new Set([...queue.keys(), ...wdays.map(fmtDate)])].sort()) {
      const queued = queue.get(k) ?? [];
      const fromQueue = new Set(queued);
      const items = carry.concat(queued);
      carry = [];
      if (!byDay.has(k)) { carry = items; continue; } // out-of-horizon day: keep the work, don't drop it
      // One subject at a time (its blocks back to back): reviews first, then hardest goal.
      // The day already holds only a few subjects and fits the daily cap (assigned above).
      const grouped = new Map<string, typeof items>();
      for (const it of items) (grouped.get(it.b.key) ?? grouped.set(it.b.key, []).get(it.b.key)!).push(it);
      const ordered = [...grouped.values()]
        .sort((a, z) => Number(!a[0].b.key.startsWith("REVIEW:")) - Number(!z[0].b.key.startsWith("REVIEW:")) || z[0].b.load - a[0].b.load)
        .flat();
      for (const item of ordered) {
        const { b, c } = item;
        if (skipped(r, k, b.key)) { carry.push({ b, c }); continue; }
        // Carry-over must respect goal_days too (the queue day was picked with them, but a
        // carried item lands on later days): never spill onto a disallowed weekday.
        const allowedDays = r.goal_days?.[b.key];
        if (allowedDays?.length && !allowedDays.includes(isoDow(parseLocal(`${k}T12:00:00`)))) { carry.push({ b, c }); continue; }
        // AIME spacing in carry-over: items queued for exactly this day were already
        // spacing-validated when the day was picked, so they emit. A carried item may
        // not land on a Tier-1 AIME day or within 1 day of any AIME day already emitted
        // this week (tier1AimeDays + aimeDaysUsed as updated by emitted Tier-2 blocks).
        if (b.key === "AIME" && !fromQueue.has(item) && !aimeGapOk(k, tier1AimeDays, 1)) { carry.push({ b, c }); continue; }
        if (b.key === "AIME" && !fromQueue.has(item) && aimeDaysUsed.has(k)) { carry.push({ b, c }); continue; }
        let left = c;
        while (left >= r.min_block_min) {
          const usedToday = tier1Day.get(k) ?? 0;
          const roomToday = studyCap(r, k, dailyCap) + (b.key.startsWith("REVIEW:") ? r.block_min : 0) - usedToday;
          if (roomToday < r.min_block_min) break;
          // Prefer an in-goal-window slot; only if none fits today, take the day's slot
          // (carry-over is already past its queued day, so don't lose it entirely) — but
          // never on a disallowed goal day (guarded above). Queued-for-today items keep
          // their goal windows strictly: falling back to any window would put e.g. AIME
          // in the morning just because the afternoon is full.
          const goalWins = r.goal_windows?.[b.key];
          const got = pool.take([k], Math.min(left, roomToday), null, b.load >= 4, !!opts.pace, goalWins)
            ?? (fromQueue.has(item) ? null : pool.take([k], Math.min(left, roomToday), null, b.load >= 4, !!opts.pace, undefined));
          if (!got) break;
          const placed = minutesBetween(got.s, got.e);
          left -= placed;
          tier1Day.set(k, usedToday + placed);
          if (b.key === "AIME") aimeDaysUsed.add(k);
          const dow = String(isoDow(got.s));
          const focusHint = r.day_focus?.[dow] ?? "";
          let blockTitle = b.name;
          if (b.key === "AIME" && /\breview\b/i.test(focusHint)) blockTitle = "AIME Review";
          else if (b.key === "RESEARCH" && /\bproject\b/i.test(focusHint)) blockTitle = "Synopsys Project";
          emit(got.s, got.e, got.quiet, { kind: "bucket", bucket: b.key.startsWith("REVIEW:") ? SCHOOL : b.key, title: blockTitle, load: b.load });
        }
        if (left >= r.min_block_min) carry.push({ b, c: left });
      }
    }
    const lastWeek = isoWeek(days[days.length - 1]);
    if (!(wk === lastWeek && fmtDate(wdays[wdays.length - 1]) < fmtDate(all[6])))
      for (const { b, c } of carry) shortfall[b.key] = (shortfall[b.key] ?? 0) + c;
  }

  const blocks = kept.concat(out).sort((a, b) => a.start.localeCompare(b.start));
  return { blocks, atRisk, shortfall };
}

/** Validate a manual edit against protected time. Returns an error message or null. */
export function validateBlock(r: Rules, events: CalEvent[], start: string, end: string): string | null {
  events = events.filter((e) => !e.deleted_at);
  const s = parseLocal(start), e = parseLocal(end);
  if (e <= s || fmtDate(s) !== fmtDate(e)) return "block must start and end on the same day";
  if ((r.rest_days ?? []).includes(isoDow(s))) return "rest day: no study is planned that day (remove the rest day to place a block)";
  const [ws, we] = studyWindow(r, s);
  if (s < ws || e > we) return "outside study hours (school or sleep cutoff)";
  for (const f of fixedSpans(r, s, events)) if (!isHiddenHold(f) && s < f.e && e > f.s) return `overlaps protected block: ${f.title}`;
  return null;
}

export interface ScheduleQuality {
  /** back-to-back high-load runs with no break (cognitive-load pacing) */
  overloads: { date: string; title: string; minutes: number }[];
  /** high-load blocks outside quiet/peak hours */
  offPeakHighLoad: { date: string; title: string; start: string }[];
  /** per-day study minutes across the horizon (balance view) */
  dayLoads: { date: string; minutes: number }[];
  /** institutional one-line summary of the plan's pacing */
  summary: string;
}

/**
 * Institutional schedule-quality audit over a planned set of blocks: flags
 * back-to-back overload without breaks and high-load work outside quiet hours,
 * and summarizes day balance. Deadlines/rotation constraints are the caller's
 * to judge — this only describes pacing, it never moves work.
 */
export function scheduleQuality(state: State, blocks: Block[], now: Date): ScheduleQuality {
  const planned = blocks.filter((b) => !b.deleted_at && b.status === "planned" && parseLocal(b.end) > now)
    .sort((a, b) => a.start.localeCompare(b.start));
  const overloads: ScheduleQuality["overloads"] = [];
  const offPeakHighLoad: ScheduleQuality["offPeakHighLoad"] = [];
  const byDay = new Map<string, number>();
  for (const b of planned) byDay.set(b.date, (byDay.get(b.date) ?? 0) + minutesBetween(parseLocal(b.start), parseLocal(b.end)));
  // quiet ranges per day, for the peak-hours check
  const quietFor = (day: Date): [Date, Date][] => quietRanges(state.rules, day);
  let runMin = 0, runTitle = "";
  for (let i = 0; i < planned.length; i++) {
    const b = planned[i];
    const [s, e] = spanOfBlock(b);
    const prev = planned[i - 1];
    const gap = prev && prev.date === b.date ? minutesBetween(parseLocal(prev.end), s) : Infinity;
    if (gap < state.rules.break_min) {
      runMin += minutesBetween(s, e);
      if (!runTitle) runTitle = prev?.title ?? b.title;
    } else {
      if (runMin >= 90) overloads.push({ date: prev?.date ?? b.date, title: runTitle, minutes: runMin });
      runMin = minutesBetween(s, e); runTitle = b.title;
    }
    if (b.load >= 4) {
      const mid = new Date((s.getTime() + e.getTime()) / 2);
      const quiet = quietFor(startOfDay(s)).some(([qs, qe]) => qs <= mid && mid < qe);
      // Peak hours = quiet windows, or daytime before the evening wind-down. High-load work
      // outside quiet hours AND in the late-evening/early-morning trough is off-peak.
      const trough = mid.getHours() >= 21 || mid.getHours() < 7;
      if (!quiet && trough) offPeakHighLoad.push({ date: b.date, title: b.title, start: b.start });
    }
  }
  if (runMin >= 90 && planned.length) overloads.push({ date: planned[planned.length - 1].date, title: runTitle, minutes: runMin });
  const dayLoads = [...byDay.entries()].sort((a, b) => a[0].localeCompare(b[0])).map(([date, minutes]) => ({ date, minutes }));
  const loads = dayLoads.map((d) => d.minutes);
  const spread = loads.length ? Math.max(...loads) - Math.min(...loads) : 0;
  const parts: string[] = [];
  if (overloads.length) parts.push(`${overloads.length} back-to-back overload run${overloads.length > 1 ? "s" : ""} without a break`);
  if (offPeakHighLoad.length) parts.push(`${offPeakHighLoad.length} high-load block${offPeakHighLoad.length > 1 ? "s" : ""} outside quiet hours in the late/early trough (≥9 PM or <7 AM)`);
  if (!parts.length) parts.push("clean pacing: breaks between blocks, hard work in quiet hours");
  if (spread > 120) parts.push("uneven days — consider spreading work when deadlines allow");
  else if (loads.length > 1) parts.push("days are balanced");
  return { overloads, offPeakHighLoad, dayLoads, summary: parts.join(" · ") };
}
