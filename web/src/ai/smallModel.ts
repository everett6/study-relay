// A planner for small models (LFM3 1.7B, local or in the browser). The full planner prompt is too
// much for them: they dump every setting or pick the wrong tool. So the work is split in two short,
// grammar-constrained steps: pick the action(s), then fill in that action's fields from a closed list.
// Dates are computed here from day words, never by the model.

import { isPianoItem } from "../core/schedule";
import { SCHOOL, type State } from "../core/types";
import { addDays, fmtDate, pad } from "../core/time";
import { matchTasks, parseDate, resolveBucket, splitClauses, tidy, validateCalls, type ToolCall } from "./heuristics";

/** One constrained model call: returns the parsed JSON, or null. */
export type AskJSON = (system: string, user: string, schema: object, maxTokens: number) => Promise<unknown>;

/** Models too small for the full planner prompt. */
export const isSmallModel = (name: string | undefined): boolean => !!name && /lfm|(^|[^\d])[0-3](\.\d+)?b\b/i.test(name);

const WEEK = ["monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday"];
const DAY = ["today", "tomorrow", ...WEEK];
const str = { type: "string" };
const one = (values: string[]) => ({ type: "string", enum: values });
const obj = (properties: Record<string, object>) => ({ type: "object", properties, required: Object.keys(properties), additionalProperties: false });
const time = { type: "string", pattern: "^[0-2][0-9]:[0-5][0-9]$" };
const HOURS = Array.from({ length: 68 }, (_, i) => 360 + i * 15).map((m) => `${pad(Math.floor(m / 60))}:${pad(m % 60)}`);
const days = (extra: string[] = []) => ({ type: "array", minItems: 1, maxItems: 7, items: one([...DAY, ...extra]) });

interface Ctx { now: Date; state: State; goals: string[]; tasks: string[] }
interface Action {
  /** one line for the picking step; examples use different wording than real tests */
  pick: string;
  fields: (c: Ctx) => Record<string, object>;
  hint?: string;
  /** an action only runs when the message itself points that way, and nothing in it rules it out */
  needs?: RegExp;
  not?: RegExp;
  build: (a: Record<string, any>, c: Ctx) => ToolCall | null;
}

const RECURRING = /\bonly\b|\b(?:(?:mon|tues|wednes|thurs|fri|satur|sun)days|weekends|weekdays)\b/;
const PAST = /\b(yesterday|last (night|week|month|year|(mon|tues|wednes|thurs|fri|satur|sun)day)|went)\b/;
const date = (word: unknown, c: Ctx): string | null => (typeof word === "string" ? parseDate(word, c.now) : null);
/** Day words (incl. every_day / this_week) to dates. */
function dates(words: unknown, c: Ctx, schoolOnly = false): string[] {
  const out = new Set<string>();
  const dow = (c.now.getDay() + 6) % 7;
  for (const w of Array.isArray(words) ? words : [words]) {
    if (w === "every_day") for (let i = 0; i < 7; i++) out.add(fmtDate(addDays(c.now, i)));
    else if (w === "this_week") for (let i = 0; i < Math.max(1, (schoolOnly ? 5 : 7) - dow); i++) out.add(fmtDate(addDays(c.now, i)));
    else { const d = date(w, c); if (d) out.add(d); }
  }
  return [...out].sort();
}
/** Students mean the afternoon: "5" is 17:00, and a bedtime of "10" is 22:00. */
export function pm(t: unknown, bedtime = false): string | null {
  const m = typeof t === "string" ? t.match(/^(\d{1,2}):(\d{2})$/) : null;
  if (!m) return null;
  let h = Number(m[1]);
  const min = Number(m[2]);
  if (min > 59) return null;
  if (h === 0) return `00:${m[2]}`; // midnight is midnight: never noon
  // Bare hours 1-7 mean PM for school-age scheduling (parity with heuristics parseTime):
  // "at 7" is 19:00, never 07:00. A bedtime of 8-11 stays PM via the bedtime rule.
  if (h <= 7 || (bedtime && h < 12)) h += 12;
  return h > 23 ? null : `${pad(h)}:${m[2]}`;
}
const what = (c: Ctx) => one([...c.goals, ...c.tasks]);
const call = (tool: ToolCall["tool"], args: Record<string, unknown>): ToolCall => ({ tool, args });

export const ACTIONS: Record<string, Action> = {
  move: { pick: "change WHEN an existing block happens (\"shift chess to Friday\", \"push X later\", \"X in the evening instead\")",
    needs: /\b(move|push|shift|resched|switch|swap|instead|later|earlier|postpone|bump|put|rather)/,
    fields: (c) => ({ what: what(c), from_day: one([...DAY, "unknown"]), to_day: one([...DAY, "same_day"]), time_of_day: one(["morning", "afternoon", "evening", "unspecified"]) }),
    hint: "from_day = where it is now. to_day = where it should go (same_day if only the time changes).",
    build: (a, c) => {
      const from = date(a.from_day, c), to = a.to_day === "same_day" ? from : date(a.to_day, c);
      return to ? call("move_block", { target: a.what, ...(from ? { from_date: from } : {}), to_date: to, window: a.time_of_day === "unspecified" ? "afternoon" : a.time_of_day }) : null;
    } },
  add_at_time: { pick: "add a study block at an exact clock time (\"chess 4 to 5 Friday\")",
    needs: /^(?=.*\b(add|put|block|create|make|schedule|study)\b)(?=.*(\d|\bnoon\b))/, not: /\b(move|push|shift|change|rename|longer|shorter)\b/,
    fields: (c) => ({ what: what(c), day: one(DAY), start: time, end: time }),
    build: (a, c) => { const s = pm(a.start), e = pm(a.end); return s && e && e > s ? call("add_block", { what: a.what, dates: [date(a.day, c)], start: s, end: e, kind: "study" }) : null; } },
  change_block: { pick: "change one block's start time or length (\"chess at 5 instead\", \"make chess 30 min longer\")",
    needs: /^(?=.*\b(change|make|move|start|longer|shorter|extend|shorten|push|instead)\b)(?=.*\d)/,
    fields: (c) => ({ what: what(c), day: one([...DAY, "unknown"]), start: one(["same", ...HOURS]), longer_minutes: { type: "integer" } }),
    hint: "start = the new start time, or same. longer_minutes = minutes to add (negative = shorter), or 0.",
    build: (a, c) => {
      const s = a.start === "same" ? null : pm(a.start), n = Number(a.longer_minutes) || 0;
      return s || n ? call("edit_block", { target: a.what, date: date(a.day, c), ...(s ? { start: s } : {}), ...(n ? { add_minutes: n } : {}) }) : null;
    } },
  shift_day: { pick: "move a WHOLE day's study earlier or later (\"I woke up late, start at 10\", \"push everything back an hour\")",
    needs: /\b(everything|whole|all (my|the|of)|woke|wake|schedule|my (day|night|morning|evening))\b/, not: RECURRING,
    fields: () => ({ day: one(DAY), start: one(["unspecified", ...HOURS]), later_minutes: { type: "integer" } }),
    hint: "start = when the first block should begin, or unspecified. later_minutes = minutes later (negative = earlier), or 0.",
    build: (a, c) => {
      const n = Number(a.later_minutes) || 0, raw = typeof a.start === "string" && a.start !== "unspecified" ? a.start : null;
      const s = raw ? pm(raw) : null;
      return s || n ? call("shift_day", { date: date(a.day, c), ...(s ? { start: s } : { shift_minutes: n }) }) : null;
    } },
  do_task_on_day: { pick: "do a whole assignment on a chosen day (\"I'll write the essay Thursday night\")",
    needs: /\b(do|doing|work on|finish|write|tackle|knock|study|get)\b/,
    not: RECURRING,
    fields: (c) => ({ task: one(c.tasks), day: one(DAY), time_of_day: one(["morning", "afternoon", "evening", "unspecified"]) }),
    build: (a, c) => call("schedule_task", { task_query: a.task, date: date(a.day, c), window: a.time_of_day === "unspecified" ? null : a.time_of_day }) },
  swap_order: { pick: "put one block before another on a day (\"history first, then math\")",
    needs: /\b(before|after|first|then|order|swap|ahead of)\b/,
    fields: (c) => ({ first: what(c), second: what(c), day: one(DAY) }),
    build: (a, c) => call("order_blocks", { first: a.first, then: a.second, date: date(a.day, c) }) },
  remove: { pick: "delete one subject's study block (\"drop the chess block Friday\")", needs: /\b(remove|delete|drop|cancel|skip|get rid|take (out|off))\b/,
    fields: (c) => ({ what: what(c), day: one([...DAY, "unknown"]) }),
    build: (a, c) => call("remove_block", { target: a.what, date: date(a.day, c) }) },
  keep: { pick: "pin a block so it never moves (\"lock in chess Friday\", \"don't touch X\")",
    needs: /\b(keep|lock|pin|stay|leave|don't (move|touch)|do not (move|touch))/,
    fields: (c) => ({ what: what(c), day: one([...DAY, "unknown"]) }),
    build: (a, c) => call("keep_block", { target: a.what, date: date(a.day, c) }) },
  clear_day: { pick: "erase ALL study on one day (\"wipe Friday\")",
    // the most destructive pick: it takes the verb and the day
    needs: new RegExp(`^(?=.*\\b(clear|wipe|erase|empty|free|nothing|delete everything|no (study(ing)?|work))\\b)(?=.*\\b(today|tonight|tomorrow|(${WEEK.join("|")}))\\b)`),
    not: PAST,
    fields: () => ({ day: one(DAY) }), build: (a, c) => call("clear_day", { date: date(a.day, c) }) },
  stop_after: { pick: "no more studying after a clock time (\"done for the night after 9\")",
    needs: /\b(after|past)\b.*\d|\b(done|finished|stop|stopping|quit)\b.*\b(at|by)\b.*\d/,
    fields: () => ({ day: one(DAY), time }),
    build: (a, c) => { const t = pm(a.time, true); return t ? call("cancel_study", { date: date(a.day, c), after: t }) : null; } },
  protect_time: { pick: "keep a time range free: lunch, a meal, a break, chores (\"snack 4 to 4:30\")",
    needs: /\d|\bnoon\b/,
    fields: () => ({ title: str, start: time, end: time, days: days(["every_day", "this_week"]) }),
    hint: "title = one or two words such as Lunch or Break. Times are 24-hour.",
    build: (a, c) => { const s = pm(a.start), e = pm(a.end); return s && e ? call("block_time", { title: a.title, start: s, end: e, dates: dates(a.days, c) }) : null; } },
  event: { pick: "a one-time appointment or activity with a time (\"party Friday 6 to 8\")",
    needs: /\d|\bnoon\b/,
    fields: () => ({ title: str, day: one(DAY), start: time, end: time }),
    build: (a, c) => { const s = pm(a.start), e = pm(a.end); return s ? call("add_event", { title: a.title, date: date(a.day, c), start: s, end: e && e > s ? e : null }) : null; } },
  test: { pick: "an upcoming test, quiz or exam (\"history exam on Friday\")",
    // an upcoming one with a day: "my test last week went badly" adds nothing
    needs: /^(?=.*\b(test|quiz|exam|midterm|final))(?=.*\b(today|tonight|tomorrow|(mon|tues|wednes|thurs|fri|satur|sun)day|next week))/,
    not: PAST,
    fields: () => ({ subject: str, day: one(DAY) }),
    build: (a, c) => call("add_exam", { course: a.subject, date: date(a.day, c), start: null }) },
  no_school: { pick: "no school on some days (\"school is closed Friday\", \"I'm sick today\")",
    needs: /\bno (school|class(es)?)\b|\b(school|class(es)?)\b.{0,12}\b(closed|cancel+ed|off)\b|\b(don't|do not|won't) have (any )?(school|class)|\b(i'm|i am|i feel) sick\b|\b(holiday|day off|snow day|skipping school|staying home)\b/,
    fields: () => ({ days: days(["this_week"]) }),
    build: (a, c) => { const d = dates(a.days, c, true); return d.length ? call("days_off", { dates: d, away: false }) : null; } },
  trip: { pick: "away on a trip with no studying (\"at my cousin's Friday and Saturday\")",
    needs: new RegExp(`^(?=.*\\b(trip|travel|vacation|going|away|visit|skiing|camping|at my|out of town|flying))(?=.*\\b(today|tomorrow|week|weekend|(${WEEK.join("|")})s?)\\b)`),
    not: PAST,
    fields: () => ({ title: str, days: days() }),
    build: (a, c) => { const d = dates(a.days, c); return d.length ? call("days_off", { dates: d, away: true, title: a.title }) : null; } },
  due_date: { pick: "an assignment's deadline changed (\"the report is due Thursday now\")",
    needs: /\b(due|deadline|extended|extension)/,
    fields: (c) => ({ task: one(c.tasks), day: one(DAY) }),
    build: (a, c) => call("set_due", { task_query: a.task, date: date(a.day, c), time: null }) },
  finished: { pick: "an assignment is finished (\"turned in the report\")", needs: /\b(done|finish|complet|turned|submitted|handed|did)/,
    fields: (c) => ({ task: one(c.tasks) }), build: (a) => call("mark_done", { task_query: a.task }) },
  focus_day: { pick: "make a day mostly about one goal (\"Friday is for chess\")",
    needs: /\b(day|focus|mostly|all about|for)\b/,
    fields: (c) => ({ goal: one(c.goals), day: one(DAY) }),
    build: (a, c) => call("focus_day", { bucket: a.goal, date: date(a.day, c) }) },
  workload: { pick: "more or less studying overall (\"I'm exhausted, go easy\", \"pile it on\")",
    // a request or how they feel right now, not any mention of work or time
    needs: /\b(give|want|need|make|reduce|cut|increase|add|lighten|lighter|heavier|easy|easier|tired|exhausted|drained|wrecked|overwhelmed|swamped|handle|take on|pile|(have|got) (extra|more|some|free) time)\b/,
    not: /\bthan\b|\bnever\b|\b(yesterday|last (night|week))\b/,
    fields: () => ({ level: one(["lighter", "heavier", "normal"]), day: one([...DAY, "every_day"]) }),
    build: (a, c) => call("set_workload", { level: a.level, date: a.day === "every_day" ? null : date(a.day, c) }) },
  weekly_hours: { pick: "hours PER WEEK for one goal (\"4 hours of chess weekly\")",
    needs: /\b(hours?|hrs?)\b|\d ?h\b/,
    fields: (c) => ({ goal: one(c.goals), hours: { type: "number" } }),
    build: (a) => call("set_bucket_target", { bucket: a.goal, hours: a.hours }) },
  goal_days: { pick: "a goal is only studied on certain weekdays, every week (\"chess just on Fridays\")",
    needs: new RegExp(`\\b(only|just|every|always)\\b|${RECURRING.source}`),
    fields: (c) => ({ goal: one(c.goals), days: { type: "array", minItems: 1, maxItems: 7, items: one([...WEEK, "weekends", "weekdays"]) } }),
    build: (a) => {
      const nums = new Set<number>();
      for (const d of a.days as string[]) {
        if (d === "weekends") [6, 7].forEach((n) => nums.add(n));
        else if (d === "weekdays") [1, 2, 3, 4, 5].forEach((n) => nums.add(n));
        else if (WEEK.includes(d)) nums.add(WEEK.indexOf(d) + 1);
      }
      return call("set_goal_days", { bucket: a.goal, days: [...nums].sort() });
    } },
  rest_day: { pick: "a weekday with no studying, every week (\"Fridays are always off\")",
    needs: /\b(off|rest|no (study|studying|work)|never|any(thing)?)\b/,
    fields: () => ({ weekday: one(WEEK) }),
    build: (a, c) => call("set_schedule", { rest_days: [...new Set([...(c.state.rules.rest_days ?? []), WEEK.indexOf(a.weekday) + 1])].sort() }) },
  bedtime: { pick: "change bedtime (\"lights out at 11\")", needs: /\b(sleep|bed|bedtime|lights out)\b.*\d|\d.*\b(sleep|bed|bedtime|lights out)\b/,
    fields: () => ({ time }),
    build: (a) => { const t = pm(a.time, true); return t ? call("set_schedule", { sleep_cutoff: t }) : null; } },
  block_length: { pick: "how long each study block is (\"half hour sessions\")", needs: /\b(block|session|minute|min|long|longer|short|shorter)s?\b/,
    fields: () => ({ minutes: { type: "integer" } }),
    build: (a) => call("set_schedule", { block_min: a.minutes }) },
  school_end: { pick: "what time school gets out (\"I get out at 2 on Fridays\")",
    needs: /\b(school|get out|dismiss|class(es)?)\b.*\d/,
    fields: () => ({ weekday: one([...WEEK, "every_day"]), time }),
    build: (a, c) => {
      const t = pm(a.time);
      if (!t) return null;
      return a.weekday === "every_day" ? call("set_schedule", { school_end: t })
        : call("set_schedule", { school_end_by_day: { ...(c.state.rules.school_end_by_day ?? {}), [String(WEEK.indexOf(a.weekday) + 1)]: t } });
    } },
  timer: { pick: "start, pause or stop a focus timer now (\"start the clock\")",
    needs: /\b(timer|focus|pomodoro|clock|start|pause|resume|stop)\b/,
    fields: (c) => ({ action: one(["start", "pause", "resume", "stop"]), goal: one([...c.goals, "none"]) }),
    build: (a) => call("timer", { action: a.action, target: a.goal === "none" ? null : a.goal }) },
  email: { pick: "write an email to someone", needs: /\b(e-?mail|message|write to|draft)\b/,
    fields: () => ({ to: str, subject: str }),
    build: (a) => call("draft_email", { to: a.to, subject: a.subject, reason: "you asked for this email", body: `Hi,\n\nI wanted to reach out about ${String(a.subject).toLowerCase()}.\n\nThank you,\n` }) },
  undo: { pick: "reverse the last change (\"go back\")", needs: /\b(undo|revert|go back|put (it|that) back|never ?mind)\b/, fields: () => ({}), build: () => call("undo_last", {}) },
  inspect_knowledge: { pick: "look up combined knowledge before planning: school schedule, classes/teachers/syllabus, open homework, class notes, or the study graph (\"what's on the bio syllabus\", \"plan my homework using class notes\", \"who teaches chem\")",
    needs: /\b(syllabus|class notes?|lecture|homework|hw|teacher|period|bell schedule|school|classes|what (are|is) we (doing|covering)|current unit|study graph|knowledge graph|plan|prepare|study for)\b/,
    fields: () => ({ topic: one(["all", "school", "classes", "syllabus", "homework", "class_notes", "graph"]), course: str, query: str }),
    hint: "topic = which knowledge (all when unsure). course = the class name if the message names one, else empty string. query = a few words from the message, else empty string.",
    build: (a, c) => {
      const topic = ["all", "school", "classes", "syllabus", "homework", "class_notes", "graph"].includes(String(a.topic)) ? String(a.topic) : "all";
      const course = typeof a.course === "string" && a.course.trim() && !/^(none|null|unknown)$/i.test(a.course.trim()) ? a.course.trim() : null;
      const query = typeof a.query === "string" && a.query.trim() && !/^(none|null|unknown)$/i.test(a.query.trim()) ? a.query.trim().slice(0, 200) : null;
      void c;
      return call("inspect_knowledge", { topic, course, query });
    } },
  question: { pick: "only a question or chat; nothing to change", fields: () => ({}), build: () => null },
};

/** Clock times written in the message, as HH:MM with only am/pm applied. Durations don't count. */
export function clockTimes(message: string): string[] {
  const out: string[] = [];
  for (const m of message.matchAll(/(?<![\w:.])(\d{1,2})(?::(\d{2}))?\s*(a\.?m\.?|p\.?m\.?)?(?![\d:]|\s*(?:min|minute|hour|hr|h\b|%|st\b|nd\b|rd\b|th\b))/g)) {
    // Chapter/age/page numbers are not clock times: "chapter 5", "I'm 16", "page 12".
    const before = message.slice(Math.max(0, (m.index ?? 0) - 24), m.index ?? 0).toLowerCase();
    if (/\b(chapter|ch|page|pg|problem|question|exercise|unit|lesson|level|grade|age|years? old|i'?m|i am)\s*$/.test(before) && !m[2] && !m[3]) continue;
    let h = Number(m[1]);
    const mer = (m[3] ?? "").toLowerCase();
    if (mer.startsWith("p") && h < 12) h += 12;
    else if (mer.startsWith("a") && h === 12) h = 0; // "12:30 am" is 00:30, never 12:30
    if (h <= 23 && Number(m[2] ?? 0) <= 59) out.push(`${pad(h)}:${m[2] ?? "00"}`);
  }
  return out;
}
const MORE = /\b(more|heavier|extra|harder|pile|increase|bump up)\b/;
const LESS = /\b(less|lighter|easier|fewer|tired|exhausted|wrecked|drained|reduce|cut|go easy)\b/;

const WHEN = new RegExp(`\\b(today|tonight|tomorrow|${WEEK.join("|")})\\b`, "g");
/** Hold the model's choices to the message: names it picked must be mentioned (or are replaced by the
 *  one that is), and when the message names a single day, that is the day. Null = can't be trusted. */
export function ground(a: Record<string, unknown>, message: string, c: Ctx): Record<string, unknown> | null {
  const out = { ...a };
  const goal = resolveBucket(message, c.state.buckets);
  const open = c.state.tasks.filter((t) => t.status === "open" && !isPianoItem(t));
  const task = matchTasks(message, open)[0];
  const label = (t: (typeof open)[number]) => `${t.course}: ${t.title}`.slice(0, 90);
  const mentions = (v: string) => (c.goals.includes(v) ? goal === v
    : matchTasks(message, open.filter((t) => label(t) === v)).length > 0);
  // swap_order: when neither field is mentioned by our matcher, keep the model's picks
  // (they came from the closed goal/task enum) instead of rejecting the whole action.
  const swapUnmentioned = typeof out.first === "string" && typeof out.second === "string"
    && !mentions(out.first as string) && !mentions(out.second as string);
  let named = 0;
  for (const k of ["what", "task", "goal", "first", "second"]) {
    if (typeof out[k] !== "string" || out[k] === "none") continue;
    if (!mentions(out[k] as string)) {
      if (swapUnmentioned && (k === "first" || k === "second")) { named++; continue; }
      const better = k === "task" ? (task ? label(task) : null) : k === "goal" ? goal : goal ?? (task ? label(task) : null);
      if (!better || named) return null;
      out[k] = better;
    }
    named++;
  }
  if (out.first !== undefined && out.first === out.second) return null;
  const said = [...new Set([...message.matchAll(WHEN)].map((m) => (m[1] === "tonight" ? "today" : m[1])))];
  if (said.length === 1) for (const k of ["day", "to_day"]) {
    if (typeof out[k] === "string" && out[k] !== "same_day" && out[k] !== "every_day") out[k] = said[0];
  }
  // "do AIME on tuesday night": the one named day is where it goes, not a guess about where it was
  if (said.length === 1 && typeof out.from_day === "string" && out.from_day !== said[0] && out.from_day !== "unknown") {
    out.from_day = out.to_day === "same_day" ? said[0] : "unknown";
  }
  const times = clockTimes(message);
  if (typeof out.time === "string" && times.length === 1) out.time = times[0];
  if (typeof out.start === "string" && times.length === 2) [out.start, out.end] = times;
  if (typeof out.level === "string") {
    if (MORE.test(message) !== LESS.test(message)) out.level = MORE.test(message) ? "heavier" : "lighter";
    if (!said.length) out.day = "every_day";
  }
  return out;
}

/** Reads like a question or chat rather than an instruction. */
export const isQuestion = (message: string): boolean =>
  /\?\s*$/.test(message) || /^(what|when|why|how|where|which|who|is|are|am|does|did|do i|should|can i)\b/.test(message);

/** The answer's shape in words, for runtimes that can't hold a model to a schema while it writes. */
export function shapeHint(schema: unknown): string {
  const describe = (s: any): string => s?.enum ? `one of ${s.enum.map((v: string) => JSON.stringify(v)).join(", ")}`
    : s?.type === "array" ? `a list, each item ${describe(s.items)}`
    : s?.pattern ? "a 24-hour time like \"16:00\"" : s?.type === "integer" || s?.type === "number" ? "a number" : "text";
  const props = Object.entries((schema as { properties?: object } | null)?.properties ?? {});
  return props.length ? `\nReply with ONLY a JSON object with exactly these keys:\n${props.map(([k, v]) => `"${k}": ${describe(v)}`).join("\n")}` : "";
}

/** Whether an answer fits the shape asked for. A grammar guarantees it; other runtimes don't. */
export function fits(value: unknown, s: any): boolean {
  if (s.enum) return s.enum.includes(value);
  if (s.type === "object") return Object.entries(s.properties ?? {}).every(([k, p]) => fits((value as Record<string, unknown>)?.[k], p));
  if (s.type === "array") return Array.isArray(value) && value.length >= (s.minItems ?? 0) && value.every((v) => fits(v, s.items));
  if (s.pattern) return typeof value === "string" && /^\d{1,2}:\d{2}$/.test(value);
  if (s.type === "integer" || s.type === "number") return value !== "" && value !== null && Number.isFinite(Number(value));
  return typeof value === "string" && !!value.trim();
}

export interface SmallPlan { calls: ToolCall[]; rejected: number; question: boolean }

export async function smallPlan(ask: AskJSON, text: string, state: State, now: Date): Promise<SmallPlan> {
  const ctx: Ctx = {
    now, state,
    goals: state.buckets.filter((b) => b.key !== SCHOOL).map((b) => b.key),
    tasks: state.tasks.filter((t) => t.status === "open" && !isPianoItem(t)).slice(0, 14).map((t) => `${t.course}: ${t.title}`.slice(0, 90)),
  };
  if (!ctx.tasks.length) ctx.tasks = ["(no assignments)"];
  const today = `Today is ${now.toLocaleDateString("en-US", { weekday: "long" })}.`;
  const message = tidy(text);
  // "question" is only on offer when the message reads like one: otherwise small models hide behind it
  const asking = isQuestion(message);
  const names = Object.keys(ACTIONS).filter((n) => asking || n !== "question");
  const picked = await ask(
    `You label a student's message to their study planner. ${today}\nPick the action it asks for. Pick more than one ONLY if the message asks for several different things.\n` +
    names.map((n) => `- ${n}: ${ACTIONS[n].pick}`).join("\n") + `\nStudy goals: ${ctx.goals.join(", ")}. Reply as JSON {"actions":[...]}.`,
    message, obj({ actions: { type: "array", minItems: 1, maxItems: 4, items: one(names) } }), 80) as { actions?: unknown } | null;
  // never more actions than the message has parts; unsupported picks don't take a slot
  const wanted = (n: string) => n !== "question" && !!ACTIONS[n] && (ACTIONS[n].needs?.test(message) ?? true) && !ACTIONS[n].not?.test(message);
  const actions = [...new Set(Array.isArray(picked?.actions) ? picked.actions.map(String) : [])].filter(wanted)
    .slice(0, Math.max(1, splitClauses(message).length));
  const calls: ToolCall[] = [];
  let rejected = 0;
  for (const name of actions) {
    const spec = ACTIONS[name];
    const fields = spec.fields(ctx);
    const filled = Object.keys(fields).length ? await ask(
      `${today} Fill in the details for the action "${name}" (${spec.pick}) using ONLY the student's message. ${spec.hint ?? ""}\n` +
      `Use day words (today, tomorrow, monday...). Times are HH:MM 24-hour; school-age times like 4 mean 16:00.`,
      message, obj(fields), 160) as Record<string, unknown> | null : {};
    let made: ToolCall | null = null;
    const held = filled ? ground(filled, message, ctx) : null;
    if (held && fits(held, obj(fields))) { try { made = spec.build(held, ctx); } catch { made = null; } }
    const [valid] = made ? validateCalls([made]) : [];
    if (valid) calls.push(valid); else rejected++;
  }
  // a supported action that produced nothing is a miss to report; a remark with none is just that
  if (!asking && !calls.length && actions.length) rejected = Math.max(1, rejected);
  return { calls, rejected, question: asking && !calls.length };
}
