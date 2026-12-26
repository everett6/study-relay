// Fallbacks used when WebGPU or the 3B model is unavailable: a workload estimator and a
// rule-based command parser that emits the same tool calls the LLM is asked for.

import { parseBlockEdit } from "./blockWords";
import { WEEKDAY_RE } from "./memory";
import { targetFrom } from "../core/grades";
import type { Bucket, Category, Rules, Task, TaskType } from "../core/types";
import { addDays, fmtDate, pad } from "../core/time";
import { splitChunks } from "../core/schedule";

export const TASK_TYPE: Record<Category, TaskType> = { homework: "HW", quiz: "Quiz", test: "Exam", project: "Project", lab: "Lab" };
/** Minutes-since-midnight as "HH:MM" (the one formatting every time parser converges on). */
const hmStr = (mins: number): string => `${pad(Math.floor(mins / 60))}:${pad(mins % 60)}`;
const BASE_MIN: Record<Category, number> = { homework: 35, quiz: 40, test: 120, project: 150, lab: 75 };
const BASE_LOAD: Record<Category, number> = { homework: 3, quiz: 3, test: 5, project: 4, lab: 3 };
const QUANT = ["math", "calculus", "physics", "chemistry", "statistics", "precalc", "algebra"];
const COURSE_FACTOR: [string, number][] = [["physics", 1.25], ["calculus", 1.2], ["chemistry", 1.15], ["english", 1.1], ["history", 1.05], ["spanish", 0.9]];

export interface Estimate { task_type: TaskType; cognitive_load: number; minutes: number; confidence: number; source: "llm" | "heuristic"; why?: string }

/** Concrete workload facts pulled out of a Canvas title + directions + comments (problem counts, words, pages, report parts). */
export function workSignals(t: Pick<Task, "title" | "description" | "comments" | "points">): string[] {
  const text = `${t.title} ${t.description ?? ""} ${(t.comments ?? []).join(" ")}`.toLowerCase();
  const out: string[] = [];
  const m = text.match(/(?:problems?|#|exercises?|questions?)\s*(\d+)\s*[-–]\s*(\d+)/);
  if (m) {
    let n = Math.max(1, Number(m[2]) - Number(m[1]) + 1);
    const half = /\b(odd|even)\b/.test(text);
    if (half) n = Math.ceil(n / 2);
    out.push(`${n} problems${half ? " (odds/evens)" : ""}`);
  } else {
    const q = text.match(/\b(\d{1,3})\s+(?:problems|questions|exercises)\b/);
    if (q) out.push(`${q[1]} problems`);
  }
  const w = text.match(/(\d{3,4})\s*(?:[-–]\s*(\d{3,4}))?\s*words?/);
  if (w) out.push(`${w[2] ? `${w[1]}-${w[2]}` : w[1]} words`);
  const p = text.match(/(?:pp?\.?|pages?)\s*(\d+)\s*[-–]\s*(\d+)/);
  if (p) out.push(`${Number(p[2]) - Number(p[1]) + 1} pages`);
  const ch = text.match(/\bchapters?\s*(\d+)\s*[-–]\s*(\d+)/);
  if (ch) out.push(`${Number(ch[2]) - Number(ch[1]) + 1} chapters`);
  const timed = text.match(/(\d{2,3})\s*(?:-| )?min(?:ute)?s?\b.*\b(?:timed|time limit)|\b(?:timed|time limit)\D{0,20}(\d{2,3})\s*min/);
  if (timed) out.push(`timed ${timed[1] ?? timed[2]} min`);
  const tags: [RegExp, string][] = [
    [/\b(error analysis|uncertainty)\b/, "error analysis"], [/\blab report\b/, "lab report"], [/\brubric\b/, "has a rubric"],
    [/\b(presentation|slides|present)\b/, "presentation"], [/\b(video|record)\b/, "video"], [/\b(group|partner)s?\b/, "group work"],
    [/\b(annotat\w*)\b/, "annotations"], [/\b(outline|draft)\b/, "draft"], [/\b(cit\w+|mla|apa|works cited|sources)\b/, "citations"],
    [/\b(study guide|review sheet)\b/, "study guide"], [/\bcalculator inactive|no calculator\b/, "no calculator"],
  ];
  for (const [re, tag] of tags) if (re.test(text)) out.push(tag);
  const sub = (t.description ?? "").match(/Submit: ([^\n]+)/);
  if (sub) out.push(`submit ${sub[1]}`);
  return [...new Set(out)].slice(0, 6);
}

export function heuristicEstimate(t: Pick<Task, "category" | "course" | "title" | "description" | "comments" | "points">): Estimate {
  const cat = t.category;
  const course = (t.course || "").toLowerCase();
  const text = `${t.title} ${t.description ?? ""} ${(t.comments ?? []).join(" ")}`.toLowerCase();
  const quant = QUANT.some((q) => course.includes(q));
  let minutes = BASE_MIN[cat] ?? 40;
  const plainMatch = text.match(/(?:problems?|#|exercises?)\s*(\d+)\s*[-–]\s*(\d+)/);
  const decMatch = text.match(/\b(\d+)\.(\d+)\s*[-–]\s*\1\.(\d+)\b/);
  const m = plainMatch
    ? [plainMatch[0], plainMatch[1], plainMatch[2]]
    : decMatch && Number(decMatch[3]) >= Number(decMatch[2])
    ? [decMatch[0], decMatch[2], decMatch[3]]
    : null;
  if (m && Number(m[2]) >= Number(m[1]) && cat === "homework") {
    let n = Math.max(1, Number(m[2]) - Number(m[1]) + 1);
    if (/\b(odd|even)\b/.test(text)) n = Math.ceil(n / 2);
    minutes = n * (quant ? 3 : 2);
  }
  const words = text.match(/(\d{3,4})\s*(?:[-–]\s*(\d{3,4}))?\s*words?/);
  if (words) minutes = Math.max(minutes, Number(words[2] ?? words[1]) / 9);
  const pages = text.match(/pp?\.?\s*(\d+)\s*[-–]\s*(\d+)/);
  if (pages && cat === "homework") minutes = Math.max(minutes, (Number(pages[2]) - Number(pages[1]) + 1) * 9);
  if (/\b(read|reading|annotate)\b/.test(text)) minutes += 10;
  if (/\b(error analysis|uncertainty|full lab report)\b/.test(text)) minutes += 20;
  if (t.points) minutes *= Math.min(1.5, Math.max(0.8, 1 + 0.25 * Math.log10(Math.max(t.points, 1) / 10)));
  minutes *= COURSE_FACTOR.find(([k]) => course.includes(k))?.[1] ?? 1;
  let load = BASE_LOAD[cat] ?? 3;
  if ((cat === "homework" || cat === "quiz") && quant) load++;
  if (course.includes("spanish")) load--;
  const conf = 0.45 + ((t.description ?? "").length > 60 ? 0.1 : 0) + ((t.comments?.length ?? 0) > 0 ? 0.05 : 0) + (t.points ? 0.1 : 0) + (m || words ? 0.05 : 0);
  const sig = workSignals(t);
  return { task_type: TASK_TYPE[cat] ?? "HW", cognitive_load: Math.max(1, Math.min(5, load)),
    minutes: Math.max(10, Math.round(minutes / 5) * 5), confidence: Math.round(Math.min(conf, 0.7) * 100) / 100, source: "heuristic",
    why: sig.length ? sig.join(" · ") : `typical ${cat}${t.points ? `, ${t.points} pts` : ""}` };
}

export function applyEstimate(t: Task, e: Estimate, blockMin = 45, minBlock = 20): Task {
  t.task_type = e.task_type;
  t.cognitive_load = e.cognitive_load;
  t.llm_minutes = e.minutes;
  t.estimated_minutes = e.minutes;
  t.confidence = e.confidence;
  t.est_source = t.human_minutes != null ? "human" : e.source;
  if (e.why) t.est_why = e.why.slice(0, 120);
  t.recommended_45m_blocks = splitChunks(t.human_minutes ?? e.minutes, blockMin, minBlock);
  return t;
}

// ------------------------------------------------------------------ commands
export type ToolName = "add_event" | "preclear_task" | "cancel_study" | "set_bucket_target" | "move_block" | "add_block" | "edit_block" | "shift_day"
  | "set_estimate" | "set_load" | "mark_done" | "ask_canvas" | "timer" | "draft_email" | "check_in" | "keep_block"
  | "schedule_task" | "order_blocks" | "set_grade_target" | "set_schedule" | "set_goal_days" | "days_off" | "block_time" | "set_due" | "set_workload" | "focus_day" | "undo_last" | "add_task" | "remove_block"
  | "add_exam" | "set_weekly_focus" | "clear_day" | "set_priority" | "explain_plan" | "save_goal" | "remove_goal" | "plan_work"
  | "delete_task" | "delete_event" | "edit_task" | "triage_inbox" | "break_down_goal" | "set_habit" | "ask_user" | "remember" | "configure_ai" | "prioritize" | "decision_matrix" | "look_up" | "inspect_knowledge";
export interface ToolCall { tool: ToolName; args: Record<string, unknown> }

export const TOOL_SPECS: Record<ToolName, string> = {
  set_habit: "title:string, minutes:int, days:int[]|null (1=Mon..7=Sun; null = every day), bucket:AIME|USAAIO|RESEARCH|ACT|PHYSICS|null, start:HH:MM|null (only when the student gave a time: \"affecienta 3:00-3:30 every day\" -> start 15:00, minutes 30), remove:boolean|null — a routine done every day or on set weekdays (\"Affecienta vocab 15 min every day\", \"scales Mon/Wed/Fri 20 min\"): exactly one block of that length on each of those days, every week. Never a task for this",
  remember: "kind:profile|lesson|slang, text:string, term:string|null, meaning:string|null, forget:boolean|null — YOUR OWN long-term memory, shown to you in every future chat. profile = a lasting fact about the student or how they like things (\"wakes up at 7:30\", \"likes short direct answers\"); lesson = a rule you learned from being corrected (\"'add X to my weekly calendar' means timed blocks with plan_work, not set_bucket_target\"); slang = a word, nickname or misspelling the student uses (term \"affecient\", meaning \"Affecienta ACT vocab\"). forget=true removes the note matching text/term. This does NOT change the schedule: also make the call that does",
  prioritize: "limit:int|null — rank the open tasks with the built-in priority matrix (urgent x important, effort x impact) and say what to do first. Use for \"what should I do first\", \"what's most important\", \"prioritize my tasks\", \"use the matrix\". Changes nothing; to put the top items on the calendar, also call plan_work",
  decision_matrix: "question:string, options:string[] (2-6), criteria:[{name:string, weight:number 1-5, lower_better:boolean|null}] (2-6), scores:number[][] (one row per option, one 0-10 score per criterion, in order) — weighted decision matrix for ANY choice the student is weighing (\"MIT PRIMES or RSI?\", \"study physics or AIME tonight?\", \"which laptop\"). Pick sensible criteria and honest scores from what you know; the app computes totals, the winner and how robust it is. Changes nothing",
  ask_user: "question:string, options:string[] (2-4 short answers) — ask the student ONE question when the request is unclear in a way that changes what you would do (one-time or every day? how long? which assignment? which day?). Make no other calls in the same turn",
  add_event: "title:string, date:YYYY-MM-DD, start:HH:MM, end:HH:MM|null (defaults to 2 hours after start) — scheduled event (banquet, practice, concert, meeting); pre-clears Tier 1 work due by tomorrow",
  preclear_task: "task_query:string, date:YYYY-MM-DD, before:HH:MM",
  cancel_study: "date:YYYY-MM-DD, after:HH:MM|null — drop study blocks until the sleep cutoff",
  set_bucket_target: "bucket:AIME|USAAIO|RESEARCH|ACT|PHYSICS, hours:number",
  move_block: "target:string (bucket key or task words), from_date:YYYY-MM-DD|null, to_date:YYYY-MM-DD, window:morning|afternoon|evening|null, start:HH:MM|null (exact time, only if the student gave one), override:boolean|null (true when overriding recommendations or existing blocks) — move an existing calendar block; the rest re-plans itself",
  add_block: "what:string (goal key, assignment words, or any name), dates:YYYY-MM-DD[] (one per day meant), start:HH:MM, end:HH:MM, kind:study|busy|event — put a block at an EXACT time the student gave (\"add a block 4-5 for AIME tomorrow\", \"guitar 6-6:30 Mon and Wed\" = busy, \"mock test Saturday 9-12\" = study). No clock time given -> plan_work instead",
  edit_block: "target:string (goal key, assignment words, or the block's/event's name; \"block\" when only a time is given), date:YYYY-MM-DD|null (the day it is on now), at:HH:MM|null (a time inside it now, to tell several apart), to_date:YYYY-MM-DD|null, start:HH:MM|null, end:HH:MM|null, minutes:int|null (new length), add_minutes:int|null (longer, negative = shorter), shift_minutes:int|null (later, negative = earlier), title:string|null (new name), goal:string|null (switch it to this goal) — change an existing block or event; give ONLY what changes",
  plan_work: "items:[{what:string, minutes:int|null}], date:YYYY-MM-DD|null, window:morning|afternoon|evening|null, override:boolean|null (true when overriding recommendations or other blocks on that day) — put pieces of work on the calendar as study blocks, ONE item per piece (\"finish english hw, the physics worksheet and AIME on Friday\", \"add X and Y to Friday\"). The planner picks the times from the student's usual hours, difficulty and breaks; never ask the student for times",
  schedule_task: "task_query:string, date:YYYY-MM-DD, window:morning|afternoon|evening|null — put ALL remaining work for one assignment on that day (\"do the essay on Saturday\")",
  order_blocks: "first:string, then:string, date:YYYY-MM-DD|null — reorder two blocks on a day so `first` comes before `then` (\"chem before calc tonight\")",
  set_grade_target: "course:string, target:number(percent)|null — the grade the student wants in a class; the planner gives below-goal classes more time and weekly review (\"I want an A in chem\", \"get precalc to 95\")",
  set_schedule: "one or more of school_days:number[] (1=Mon..7=Sun), school_start:HH:MM, school_end:HH:MM, school_end_by_day:object{weekday:HH:MM}, commute_min:number, after_school_min:number, dinner_start:HH:MM, dinner_min:number, sleep_cutoff:HH:MM, weekend_start:HH:MM, block_min:number, break_min:number, min_block_min:number, preclear_hours:number, event_prep_min:number, rest_days:number[], quiet_weekday:string[], quiet_weekend:string[], quiet_by_day:object{weekday:string[]} — change only explicitly requested settings; preserve the rest and re-plan",
  block_time: "title:string, start:HH:MM, end:HH:MM, dates:YYYY-MM-DD[] — protect time from studying (lunch, a meal, a break, chores): one entry per date meant (\"lunch 1-1:45 every day this week\" -> all those dates); repeating it with the same title changes the time",
  set_due: "task_query:string, date:YYYY-MM-DD, time:HH:MM|null — an assignment's due date changed (\"the essay is due Friday now\")",
  set_workload: "level:lighter|normal|heavier, date:YYYY-MM-DD|null (null = every day), daily_minutes:int|null — more or less studying (\"less work today\", \"I have time, give me more\")",
  focus_day: "bucket:AIME|USAAIO|RESEARCH|ACT|PHYSICS, date:YYYY-MM-DD — make a day about one goal (\"today is a physics day\")",
  undo_last: "no args — reverse the previous chat change (\"undo that\", \"put it back\")",
  days_off: "dates:YYYY-MM-DD[], away:boolean, title:string|null — one-off days with NO SCHOOL (\"no school today\", \"no school this week\", sick day, break); away=true also keeps those days free of study (trip: \"skiing Thu-Sat\"). Never use set_schedule school_days for a one-off day",
  set_goal_days: "bucket:AIME|USAAIO|RESEARCH|ACT|PHYSICS, days:number[]|null (1=Mon..7=Sun; [] = any day), windows:(morning|afternoon|evening)[]|null — which weekdays and/or time-of-day windows a weekly goal may be studied (\"AIME on weekends only\" -> days:[6,7], \"no AIME in the morning\" -> windows:[\"afternoon\",\"evening\"])",
  add_task: "title:string, due_date:YYYY-MM-DD, description:string|null, estimated_minutes:int|null, course:string|null, work_mode:homework|classwork|null — save a dated milestone; use College Planning for college milestones",
  keep_block: "target:string (bucket key or task words), date:YYYY-MM-DD|null — pin it where it is so re-planning never moves it (\"keep\", \"don't move\", \"leave\")",
  shift_day: "date:YYYY-MM-DD|null (null = today), start:HH:MM|null (the first study block starts here), shift_minutes:int|null (later, negative = earlier), override:boolean|null (true only if the student said to override other things) — move EVERY remaining study block of ONE day together, same order and lengths (\"move everything Saturday to 9:45\", \"push my whole night back 30 min\", \"woke up late, shift today\"). One day only: never use set_schedule for this",
  remove_block: "target:string (bucket key or task words), date:YYYY-MM-DD|null, at:HH:MM|null — delete ONE specific study block from the calendar (\"remove my AIME block\", \"drop the research session tonight\"); the rest re-plans around it",
  set_estimate: "task_query:string, minutes:int",
  set_load: "task_query:string, cognitive_load:1-5",
  mark_done: "task_query:string",
  ask_canvas: "what:grades|assignments|announcements|modules|syllabus, course:string|null, search:string|null — read the student's Canvas classes live (syllabus up to 1800 chars, assignment directions included)",
  inspect_knowledge: "topic:all|school|classes|syllabus|homework|class_notes|graph, course:string|null, query:string|null — READ-ONLY combined knowledge inspection: school bell schedule/rules/day rotation, classes with teachers/periods/syllabi/modules/current units, open homework with directions/comments/worksheets, recent class notes + learned concepts, and Study Graph bridges/bottlenecks. Use FIRST whenever a request needs planning/scheduling or synthesis across school, classes, syllabus, homework or class notes; the app feeds the real facts back so you can plan from them. Changes nothing",
  look_up: "source:web|mine, query:string, site:maa|usaaio|wikipedia|null, topic:grades|assignments|exams|events|study_time|worksheets|inbox|goals|syllabus|class_notes|classes|school|null — READ-ONLY lookup, changes nothing. web = trusted sites only: maa (AMC/AIME/USAMO dates, qualifying scores, rules), usaaio (USAAIO rounds, deadlines, news), wikipedia (general facts and concepts). mine = the student's own saved records in full: every grade with its history, all assignments including finished and past ones, missing/zero work, exams, events, logged study time per goal, worksheets, inbox messages, saved goals, plus syllabus/course contexts, recent class notes, classes/teachers, and school schedule/rules. Use it when the Background doesn't hold the answer (\"when is the AIME\", \"what was my chem grade last week\", \"how many hours of USAAIO this month\", \"which physics assignments did I finish\", \"what is entropy\", \"what did we cover in bio\", \"who teaches chem\"). Live Canvas announcements/modules/syllabus -> ask_canvas. Make no schedule changes in the same turn",
  timer: "action:start|pause|resume|stop, target:string|null (bucket key or task words)",
  draft_email: "to:string (email or who, e.g. 'counselor'), subject:string, body:string, reason:string — creates a draft the student reviews; never sends",
  check_in: "mood:1-5 (1 rough .. 5 great) — the student said how they feel",
  add_exam: "course:string, date:YYYY-MM-DD, start:HH:MM|null, weight:number|null (percent of grade), units:string[]|null — a graded exam or test; the planner builds a study ramp before it and treats it as a hard deadline",
  set_weekly_focus: "focus:string — the one thing that matters most this week ('this week is all about the AIME'); the planner protects time for it and mentions it in check-ins",
  clear_day: "date:YYYY-MM-DD — wipe every study block on that day ('clear my whole Tuesday')",
  set_priority: "task_query:string, priority:high|normal|low — how much a task matters; high pulls work forward, low yields to everything else",
  explain_plan: "date:YYYY-MM-DD|null — explain why the plan looks the way it does; use when the student asks why, how come, or wants the reasoning",
  save_goal: "text:string, kind:goal|note, by:YYYY-MM-DD|null — remember a long-range goal (\"my goal is to qualify for AIME\") or a lasting preference (kind note: \"remember I focus best in the morning\"); saved goals guide every plan",
  remove_goal: "text:string — forget a saved goal or preference, named by words from it",
  delete_task: "task_query:string — delete a task and its planned blocks (\"delete the chemistry worksheet\", \"remove that duplicate task\")",
  delete_event: "title:string, date:YYYY-MM-DD|null — delete/cancel a calendar event or blackout (\"cancel the dentist event\", \"remove banquet from tonight\")",
  edit_task: "task_query:string, title:string|null, course:string|null, category:homework|quiz|test|lab|project|null, work_mode:homework|classwork|null, first_step:string|null — rename or update a task's details, work_mode (\"the I am poem is classwork\" -> work_mode:\"classwork\"), or first step",
  triage_inbox: "action:approve_all|accept|dismiss|to_task, query:string|null — manage inbox items (approve_all accepts all new inbox items; it never sends email, only the student can press Send)",
  break_down_goal: "goal:string, course:string|null, steps:[{title:string, due_date:YYYY-MM-DD, minutes:int|null, description:string|null}] — LONG-TERM: break a goal or big project into sequenced milestone tasks and save the goal",
  configure_ai: "model:string|null, add_fallback:string|null, remove_fallback:string|null, fallbacks:string[]|null, auto_route:auto|fallback|pinned|null, context_length:int|null, clear_memory:boolean|null — edit Relay AI model, fallback pool, auto-routing mode, context length, or clear chat memory",
};

export type SchedulePatch = Partial<Pick<Rules,
  "school_days" | "rest_days" | "school_start" | "school_end" | "school_end_by_day" | "commute_min" |
  "after_school_min" | "dinner_start" | "dinner_min" | "sleep_cutoff" | "weekend_start" |
  "block_min" | "break_min" | "min_block_min" | "preclear_hours" | "event_prep_min" |
  "quiet_weekday" | "quiet_weekend" | "quiet_by_day">>;

const TIME_SETTINGS = ["school_start", "school_end", "dinner_start", "sleep_cutoff", "weekend_start"] as const;
const MINUTE_SETTINGS = {
  commute_min: [0, 180],
  after_school_min: [0, 240],
  dinner_min: [15, 240],
  block_min: [20, 180],
  break_min: [0, 90],
  min_block_min: [10, 120],
  preclear_hours: [0, 168],
  event_prep_min: [0, 240],
} as const;

/** Validate a partial routine update without changing any settings the user left out. */
const DAY_NAMES = ["mon", "tue", "wed", "thu", "fri", "sat", "sun"];
const DAY_FULL_NAMES = ["monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday"];
/** 1=Mon..7=Sun from a number, "3", "Wed", "wednesday", "Weds", "Thurs"…; null if it isn't a weekday.
 *  The token must BE a day name — prefixes of other words ("sunblock", "monopoly") never match. */
export function dayNum(v: unknown): number | null {
  if (typeof v === "number") return Number.isInteger(v) && v >= 1 && v <= 7 ? v : null;
  if (typeof v !== "string") return null;
  const t = v.trim().toLowerCase();
  if (/^[1-7]$/.test(t)) return Number(t);
  if (!/^[a-z]+$/.test(t) || t.length > 9) return null;
  const fi = DAY_FULL_NAMES.indexOf(t);
  if (fi >= 0) return fi + 1;
  // abbreviations only: mon, tue(s), wed(s), thu(r|rs|urs), fri, sat, sun
  const i = DAY_NAMES.findIndex((d) => t === d
    || (d === "tue" && t === "tues")
    || (d === "wed" && t === "weds")
    || (d === "thu" && /^th(u|ur|urs)$/.test(t)));
  return i >= 0 ? i + 1 : null;
}
/** Weekday lists and weekday-keyed objects in model output -> ISO numbers ("Mon" -> 1, "Sunday" -> 7). */
export function normalizeDays(args: Record<string, unknown>, listKeys: string[], objectKeys: string[]): void {
  for (const k of listKeys) if (Array.isArray(args[k])) {
    const nums = (args[k] as unknown[]).map(dayNum);
    if (nums.every((n) => n !== null)) args[k] = [...new Set(nums as number[])];
  }
  for (const k of objectKeys) {
    const o = args[k];
    if (typeof o !== "object" || o === null || Array.isArray(o)) continue;
    const out: Record<string, unknown> = {};
    for (const [day, val] of Object.entries(o)) {
      const n = dayNum(day);
      if (n === null) return; // leave it for the validator to reject
      out[String(n)] = val;
    }
    args[k] = out;
  }
}

export function validateSchedulePatch(value: unknown): SchedulePatch | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const input = value as Record<string, unknown>;
  const allowed = new Set<string>([
    ...TIME_SETTINGS, ...Object.keys(MINUTE_SETTINGS), "school_days", "rest_days",
    "school_end_by_day", "quiet_weekday", "quiet_weekend", "quiet_by_day",
  ]);
  // null means "unchanged" in model output: treat it as omitted, never as a rejection.
  for (const k of Object.keys(input)) if (input[k] == null) delete input[k];
  if (!Object.keys(input).length || Object.keys(input).some((key) => !allowed.has(key))) return null;
  const patch: SchedulePatch = {};
  const validTime = (time: unknown) => typeof time === "string" && /^([01]\d|2[0-3]):[0-5]\d$/.test(time);
  const validDays = (days: unknown): days is number[] => Array.isArray(days) &&
    days.length <= 7 && days.every((day) => typeof day === "number" && Number.isInteger(day) && day >= 1 && day <= 7) &&
    new Set(days).size === days.length;
  const validWindows = (windows: unknown): windows is string[] => Array.isArray(windows) && windows.length <= 6 &&
    windows.every((window) => {
      if (typeof window !== "string") return false;
      const match = window.match(/^((?:[01]\d|2[0-3]):[0-5]\d)-((?:[01]\d|2[0-3]):[0-5]\d)$/);
      return !!match && match[1] < match[2];
    });

  for (const key of TIME_SETTINGS) {
    if (key in input) {
      if (!validTime(input[key])) return null;
      if (key === "school_start") {
        const time = input[key] as string;
        if (time < "05:00" || time > "12:00") return null;
        patch.school_start = time;
      } else if (key === "school_end") {
        const time = input[key] as string;
        if (time < "10:00" || time > "22:00") return null;
        patch.school_end = time;
      } else if (key === "dinner_start") {
        const time = input[key] as string;
        if (time < "16:00" || time > "22:00") return null;
        patch.dinner_start = time;
      } else if (key === "sleep_cutoff") {
        const time = input[key] as string;
        if (time < "18:00") return null;
        patch.sleep_cutoff = time;
      } else {
        const time = input[key] as string;
        if (time < "05:00" || time > "18:00") return null;
        patch.weekend_start = time;
      }
    }
  }
  for (const key of Object.keys(MINUTE_SETTINGS) as (keyof typeof MINUTE_SETTINGS)[]) {
    if (key in input) {
      const value = input[key];
      const [min, max] = MINUTE_SETTINGS[key];
      if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max) return null;
      patch[key] = value;
    }
  }
  if ("school_days" in input) {
    if (!validDays(input.school_days)) return null;
    patch.school_days = [...input.school_days].sort((a, b) => a - b);
  }
  if ("rest_days" in input) {
    if (!validDays(input.rest_days)) return null;
    patch.rest_days = [...input.rest_days].sort((a, b) => a - b);
  }
  if ("school_end_by_day" in input) {
    const overrides = input.school_end_by_day;
    if (typeof overrides !== "object" || overrides === null || Array.isArray(overrides)) return null;
    const clean: Record<string, string> = {};
    for (const [day, time] of Object.entries(overrides)) {
      if (!/^[1-7]$/.test(day) || !validTime(time)) return null;
      clean[day] = time;
    }
    patch.school_end_by_day = clean;
  }
  if ("quiet_weekday" in input) {
    if (!validWindows(input.quiet_weekday)) return null;
    patch.quiet_weekday = [...input.quiet_weekday];
  }
  if ("quiet_weekend" in input) {
    if (!validWindows(input.quiet_weekend)) return null;
    patch.quiet_weekend = [...input.quiet_weekend];
  }
  if ("quiet_by_day" in input) {
    const windowsByDay = input.quiet_by_day;
    if (typeof windowsByDay !== "object" || windowsByDay === null || Array.isArray(windowsByDay)) return null;
    const clean: Record<string, string[]> = {};
    for (const [day, windows] of Object.entries(windowsByDay)) {
      if (!/^[1-7]$/.test(day) || !validWindows(windows)) return null;
      clean[day] = [...windows];
    }
    patch.quiet_by_day = clean;
  }
  return patch;
}

export const BUCKET_ALIASES: Record<string, string[]> = {
  AIME: ["aime", "competition math", "comp math", "amc", "contest math"],
  USAAIO: ["usaaio", "usaio", "ai olympiad", "olympiad"],
  RESEARCH: ["research", "isef", "synopsys", "science fair"],
  ACT: ["act prep", "act"],
  PHYSICS: ["physics", "extra stem", "stem"],
};
const WEEKDAYS = ["monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday"];
const STOP = new Set(["my", "the", "a", "an", "for", "of", "to", "on", "in", "ap", "estimate", "as", "is", "task",
  "assignment", "minutes", "min", "instead", "please", "class"]);
const CATEGORY_WORDS: Record<string, Category> = { homework: "homework", hw: "homework", quiz: "quiz", test: "test",
  exam: "test", lab: "lab", project: "project", essay: "project", dbq: "project" };

export function parseTime(text: string, evening = false): string | null {
  const m = text.match(/\b(\d{1,2})(?::(\d{2}))?\s*(a\.?m\.?|p\.?m\.?)?(?![\d.])/i);
  if (!m) return /\bnoon\b/i.test(text) ? "12:00" : null;
  let h = Number(m[1]);
  const mi = Number(m[2] ?? 0), mer = (m[3] ?? "").toLowerCase();
  if (h > 23 || mi > 59) return null;
  // 0 on a 12-hour clock is 12 AM: bare/"0:30 am" -> 00:30 (never noon 12:30); "0:30 pm" -> 12:30.
  if (mer.startsWith("p") && h < 12) h += 12;
  else if (mer.startsWith("a") && h === 12) h = 0;
  // Bare 1-7 (and any bare hour in an evening context) means PM for school-age scheduling:
  // "before 5" / "at 6 tonight" are evening times. Morning contexts must say am (or pass
  // evening=false with an hour > 7, which stays AM). This is the documented ambiguity rule.
  else if (!mer && h >= 1 && h < 12 && (h <= 7 || evening)) h += 12; // "before 5" on a school day = 5 PM; h=0 stays 00 (12 AM)
  return hmStr(h * 60 + mi);
}

export function parseDate(text: string, today: Date): string | null {
  const t = text.toLowerCase();
  if (/\b(tonight|today|this (evening|afternoon|morning))\b/.test(t)) return fmtDate(today);
  if (/\btomorrow\b/.test(t)) return fmtDate(addDays(today, 1));
  const m = t.match(new RegExp(`\\b(next\\s+)?(${WEEKDAYS.join("|")})\\b`));
  if (m) {
    let delta = (WEEKDAYS.indexOf(m[2]) - ((today.getDay() + 6) % 7) + 7) % 7;
    if (m[1] && delta === 0) delta = 7;
    return fmtDate(addDays(today, delta));
  }
  return t.match(/\b(\d{4}-\d{2}-\d{2})\b/)?.[1] ?? null;
}

const parseWindow = (t: string): string | null => {
  const m = t.toLowerCase().match(/\b(morning|afternoon|evening|night|tonight)\b/);
  return m ? ({ night: "evening", tonight: "evening" } as Record<string, string>)[m[1]] ?? m[1] : null;
};

export function resolveBucket(text: string, buckets: Pick<Bucket, "key" | "name">[]): string | null {
  const t = text.toLowerCase();
  for (const b of buckets) if (new RegExp(`\\b${b.key.toLowerCase()}\\b`).test(t)) return b.key;
  for (const [key, al] of Object.entries(BUCKET_ALIASES))
    if (buckets.some((b) => b.key === key) && al.some((a) => new RegExp(`\\b${a}\\b`).test(t))) return key;
  return null;
}

const tokens = (s: string) => new Set((s.toLowerCase().match(/[a-z0-9]+/g) ?? []).filter((w) => !STOP.has(w) && w.length > 1));

export function matchTasks<T extends Pick<Task, "course" | "title" | "category" | "status">>(query: string, tasks: T[]): T[] {
  const all = tokens(query);
  const hint = new Set([...all].filter((w) => w in CATEGORY_WORDS).map((w) => CATEGORY_WORDS[w]));
  const q = [...all].filter((w) => !(w in CATEGORY_WORDS) || w === "essay");
  const scored: [number, T][] = [];
  for (const t of tasks) {
    if (t.status !== "open") continue;
    const ct = tokens(t.course), tt = tokens(t.title);
    let s = 0;
    // "calc" → Calculus, "chem" → Chemistry, "lit" → Literature: a 3+ letter prefix counts
    const pre = (set: Set<string>, w: string) => w.length >= 3 && [...set].some((x) => x.length > w.length && x.startsWith(w));
    // "storyboard" should find "Story Board"
    const joined = t.title.toLowerCase().replace(/[^a-z0-9]+/g, "");
    for (const w of q) s += ct.has(w) ? 2 : tt.has(w) ? 1 : pre(ct, w) ? 1.75 : pre(tt, w) ? 0.75 : w.length >= 7 && joined.includes(w) ? 1.5 : 0;
    if (hint.has(t.category)) s += 1.5;
    if (s > 0) scored.push([s, t]);
  }
  if (!scored.length) return [];
  const best = Math.max(...scored.map(([s]) => s));
  return best >= 1 ? scored.filter(([s]) => s === best).map(([, t]) => t) : [];
}

export const splitClauses = (text: string): string[] =>
  text.trim().split(/[;,]\s*|\.\s+|\s+and\s+(?!a half\b)(?=[a-z])|\s+but\s+|\s+so\s+(?=(?:get|finish|pre-?clear|cancel|drop|skip|move|push|set|start|pause|mark)\b)|\s+then\s+|\s+also\s+/i).map((p) => p.replace(/^[\s.]+|[\s.]+$/g, "")).filter(Boolean);

/** Enhanced rule parsing for schedule editing - handles more natural language patterns */
export function parseScheduleEdit(text: string, now: Date, buckets: Pick<Bucket, "key" | "name">[]): ToolCall[] {
  const calls: ToolCall[] = [];
  const whole = text.toLowerCase().trim();
  
  // "keep X but move Y" - split into two calls
  const keepMoveMatch = whole.match(/\b(keep|don'?t move|do not move|lock|pin)\s+(?:my\s+)?(.+?)\s+(?:but|then)\s+(move|shift|push|reschedule)\s+(.+)$/i);
  if (keepMoveMatch) {
    const keepTarget = keepMoveMatch[2].replace(/\s+(?:block|session)\s*$/i, "").trim();
    const moveTarget = keepMoveMatch[4].replace(/\s+(?:block|session)\s*$/i, "").trim();
    const to = parseDate(keepMoveMatch[4], now) ?? parseDate(text, now);
    if (to) {
      calls.push({ tool: "keep_block", args: { target: TASK_WORDS.test(keepTarget) ? keepTarget : resolveBucket(keepTarget, buckets) ?? keepTarget, date: parseDate(keepTarget, now) ?? parseDate(text, now) } });
      const fromMatch = keepMoveMatch[4].match(/\bfrom\s+(.+)$/i);
      const cleanMoveTarget = fromMatch ? keepMoveMatch[4].slice(0, fromMatch.index).trim() : moveTarget;
      const fromDate = fromMatch ? parseDate(fromMatch[1], now) : null;
      calls.push({ tool: "move_block", args: {
        target: TASK_WORDS.test(cleanMoveTarget) ? cleanMoveTarget : resolveBucket(cleanMoveTarget, buckets) ?? cleanMoveTarget,
        ...(fromDate ? { from_date: fromDate } : {}),
        to_date: to,
        window: parseWindow(keepMoveMatch[4]) ?? "afternoon",
      } });
      return calls;
    }
  }
  
  // "move X to Y" patterns - only if it's a clear move command (not "don't move")
  // Must start with move/shift/push/reschedule, not "don't move"
  const moveMatch = whole.match(/^(?:move|shift|push|reschedule)\s+(?:my\s+)?(.+?)\s+to\s+(.+)$/i);
  if (moveMatch) {
    const target = moveMatch[1].replace(/\s+(?:block|session)\s*$/i, "").trim();
    const to = parseDate(moveMatch[2], now);
    if (to) {
      const fromMatch = moveMatch[1].match(/\bfrom\s+(.+)$/i);
      const cleanTarget = fromMatch ? moveMatch[1].slice(0, fromMatch.index).trim() : target;
      const fromDate = fromMatch ? parseDate(fromMatch[1], now) : null;
      calls.push({ tool: "move_block", args: {
        target: TASK_WORDS.test(cleanTarget) ? cleanTarget : resolveBucket(cleanTarget, buckets) ?? cleanTarget,
        ...(fromDate ? { from_date: fromDate } : {}),
        to_date: to,
        window: parseWindow(moveMatch[2]) ?? "afternoon",
      } });
      return calls;
    }
  }
  
  // "move X to Y" patterns in middle of sentence (after "and" or ",")
  const moveMatch2 = whole.match(/(?:^|[,;]\s*|\s+and\s+)(move|shift|push|reschedule)\s+(?:my\s+)?(.+?)\s+to\s+(.+)$/i);
  if (moveMatch2) {
    const target = moveMatch2[2].replace(/\s+(?:block|session)\s*$/i, "").trim();
    const to = parseDate(moveMatch2[3], now);
    if (to) {
      const fromMatch = moveMatch2[2].match(/\bfrom\s+(.+)$/i);
      const cleanTarget = fromMatch ? moveMatch2[2].slice(0, fromMatch.index).trim() : target;
      const fromDate = fromMatch ? parseDate(fromMatch[1], now) : null;
      calls.push({ tool: "move_block", args: {
        target: TASK_WORDS.test(cleanTarget) ? cleanTarget : resolveBucket(cleanTarget, buckets) ?? cleanTarget,
        ...(fromDate ? { from_date: fromDate } : {}),
        to_date: to,
        window: parseWindow(moveMatch2[3]) ?? "afternoon",
      } });
      return calls;
    }
  }
  
  return calls;
}

/** Words that mean an assignment, not a weekly goal ("the physics lab" is a task, "physics" is a goal). */
const DAY_WORDS = "today|tonight|tomorrow|monday|tuesday|wednesday|thursday|friday|saturday|sunday|weekend";
/** "finish english hw, the physics worksheet and AIME on friday" -> the pieces of work, the day and
 *  the part of the day. With `forced` (the /calendar command) any list counts, even one item. */
export function parseWorkList(text: string, now: Date, forced = false): { items: { what: string; minutes: number | null }[]; date: string | null; window: string | null } | null {
  let t = tidy(text).replace(/^\/(?:calendar|cal)\b\s*/, "");
  if (!forced) {
    if (!/\b(finish(?:ing)?|do(?:ing)?|work(?:ing)? on|get(?:ting)? (?:done|through)|knock out|tackle|study(?:ing)?|add|schedule|plan|put)\b/.test(t)) return null;
    if (/\b(move|push|cancel|remove|delete|email|e-mail|drop|skip|instead|before|after \d|mark|done with|finished)\b/.test(t)) return null;
    if (/\badd (?:a )?task\b/.test(t) && /\bdue\b/.test(t)) return null; // "add task X due tomorrow" creates a task (parseCommon), it isn't planning work
    if (!new RegExp(`\\b(${DAY_WORDS})\\b`).test(t) && !/\b(add|schedule|put)\b.*\b(calendar|blocks?)\b/.test(t)) return null;
  }
  const date = parseDate(t, now);
  const window = parseWindow(t);
  t = t.replace(new RegExp(`\\b(?:on|by|for|to|this|next|in the)?\\s*(?:this\\s+|next\\s+)?(?:${DAY_WORDS})(?:\\s+(?:morning|afternoon|evening|night))?\\b`, "g"), " ")
    .replace(/\b(?:in the\s+)?(?:morning|afternoon|evening)\b/g, " ")
    .replace(/\b(?:can you|could you|please|help me|i need to|i have to|i wanna|i want to|i'?ll|let me|i'?m going to|my calendar|the calendar|calendar|on my|to my)\b/g, " ")
    .replace(/\b(?:add|schedule|plan|put)\s+(?:a\s+|some\s+)?(?:tasks?|blocks?|work|time|study time)?\s*(?:to|for|on|in)?\b/g, " ")
    .replace(/\b(?:including|include|that includes|like|such as)\b/g, ",")
    .replace(/[.!?:]+/g, ",");
  const items: { what: string; minutes: number | null }[] = [];
  for (let part of t.split(/,|\band\b|&|\bplus\b|\bthen\b/)) {
    let minutes: number | null = null;
    const mm = part.match(/\b(\d+(?:\.\d+)?)\s*(h|hrs?|hours?|m|mins?|minutes?)\b/);
    if (mm) {
      minutes = Math.round(Number(mm[1]) * (mm[2].startsWith("h") ? 60 : 1));
      part = part.replace(mm[0], " ");
    }
    const what = part.replace(/\s+due\s+(?:on\s+|by\s+)?(?:today|tonight|tomorrow|monday|tuesday|wednesday|thursday|friday|saturday|sunday|\d{4}-\d{2}-\d{2})\s*$/i, " ")
      .replace(/\b(?:also|finish(?:ing)?|do(?:ing)?|work(?:ing)? on|get(?:ting)? (?:done|through)|knock out|tackle|study(?:ing)?|for|my|the|some|a|an|of|with)\b/g, " ")
      .replace(/[()]/g, " ").replace(/\s+/g, " ").trim();
    if (what.length > 1) items.push({ what, minutes });
  }
  return items.length ? { items, date, window } : null;
}

export const TASK_WORDS = /\b(lab|homework|hw|reading|essay|quiz|test|exam|problem set|pset|project|assignment|worksheet|draft|annotations?|report)\b/i;

/** What a block target names: a weekly goal or an assignment. A goal word inside a longer task title
 *  ("Email teacher re: True Self…") doesn't make it the Self goal: the goal wins only when the target
 *  is short or starts with the goal's name. */
export function resolveTarget<T extends Pick<Task, "course" | "title" | "category" | "status">>(
  q: string, buckets: Pick<Bucket, "key" | "name">[], tasks: T[]): { key: string | null; task: T | undefined } {
  const task = matchTasks(q, tasks)[0];
  const key = resolveBucket(q, buckets);
  if (!key || !task) return { key, task: key ? undefined : task };
  if (TASK_WORDS.test(q)) return { key: null, task };
  const t = q.toLowerCase().trim();
  const name = buckets.find((b) => b.key === key)?.name.toLowerCase() ?? "";
  const lead = [key.toLowerCase(), name, ...(BUCKET_ALIASES[key] ?? [])].some((n) => n && t.startsWith(n));
  return tokens(q).size <= 3 || lead ? { key, task: undefined } : { key: null, task };
}

const TYPOS: [RegExp, string][] = [
  [/\b(tmrw|tmr|tmw|tommorow|tommorrow|tomorow)\b/g, "tomorrow"], [/\bphyics\b/g, "physics"],
  [/\b(schedyle|scheudle|schedual|shedule)\b/g, "schedule"], [/\b(cant)\b/g, "can't"], [/\b(dont)\b/g, "don't"], [/\b(im)\b/g, "i'm"], [/\btheres\b/g, "there's"],
  [/\bmon\b/g, "monday"], [/\btues?\b/g, "tuesday"], [/\bweds?\b/g, "wednesday"], [/\bthu(rs?)?\b/g, "thursday"], [/\bfri\b/g, "friday"],
];
const ALL_DAYS = "monday|tuesday|wednesday|thursday|friday|saturday|sunday";
/** Lower-cased text with common typos and day abbreviations spelled out. */
export function tidy(text: string): string {
  let t = text.toLowerCase().replace(/[\u2018\u2019]/g, "'").replace(/\s+/g, " ").trim();
  for (const [re, to] of TYPOS) t = t.replace(re, to);
  // "sat" and "sun" are words too: only read them as days next to another day
  if (new RegExp(`\\b(${ALL_DAYS})\\b`).test(t)) t = t.replace(/\bsat\b(?! (prep|test|practice|exam))/g, "saturday").replace(/\bsun\b/g, "sunday");
  return t;
}

/** Clock times in everyday speech: school-age evenings, so 1-7 means PM and so does a bedtime. */
const spoken = (h: string, m: string | undefined, mer: string | undefined, evening = false): string | null =>
  parseTime(`${h}${m ? `:${m}` : ""}${mer ?? ""}`, evening);

/** The schedule requests students make most, understood without any AI model. */
export function parseCommon(text: string, now: Date, buckets: Pick<Bucket, "key" | "name">[], existingRestDays: number[] = []): ToolCall[] {
  const t = tidy(text);
  const calls: ToolCall[] = [];
  const today = fmtDate(now);
  const dayOf = (s: string) => parseDate(s, now);
  // a question is not an instruction
  if (/\?\s*$/.test(t) && !/^(can|could|will|would) (you|i)\b/.test(t)) return [];
  if (/^(what|when|why|how|is|are|does|did|should|am)\b/.test(t)) return [];
  const restOfWeek = (weekdaysOnly: boolean) => {
    const dow = (now.getDay() + 6) % 7; // 0 = Monday
    return Array.from({ length: Math.max(0, (weekdaysOnly ? 5 : 7) - dow) }, (_, i) => fmtDate(addDays(now, i)));
  };
  let m: RegExpMatchArray | null;
  // goals and preferences keep the student's own wording and capitals
  const said = text.trim().replace(/\s+/g, " ").replace(/[.!]+$/, "");
  if ((m = said.match(/^(?:my (?:(?:long[- ]term|big|main) )?goal is(?: to)?|(?:new|add a|save a) goal:?|i have a (?:new )?goal(?: to| of)?) (.{3,280})$/i))) {
    return [{ tool: "save_goal", args: { text: m[1], kind: "goal", by: null } }];
  }
  if ((m = said.match(/^(?:please )?remember(?: that)? (.{3,280})$/i)) && !/^(?:to|when|if|what|how)\b/i.test(m[1])) {
    return [{ tool: "save_goal", args: { text: m[1], kind: "note", by: null } }];
  }
  if ((m = said.match(/^(?:please )?(?:forget|remove|delete|drop) (?:the |my )?goal (?:about |to |of )?(.{2,200})$/i))) {
    return [{ tool: "remove_goal", args: { text: m[1] } }];
  }
  if (/^(please )?(undo|revert)( (that|it|this|the last (change|one)))?[.!]?$|^put (it|that) back[.!]?$/.test(t)) return [{ tool: "undo_last", args: {} }];

  if (/\b(no school|(there )?(isn't|is not|aint) (any )?school|(don't|do not) have school|school is (cancel+ed|closed|off))\b/.test(t)) {
    const dates = /\bthis week\b/.test(t) ? restOfWeek(true) : [/\btomorrow\b/.test(t) ? fmtDate(addDays(now, 1))
      : dayOf(t.match(new RegExp(`no school (?:on |this |next )?(${ALL_DAYS})`))?.[1] ?? "") ?? today];
    if (dates.length) calls.push({ tool: "days_off", args: { dates, away: false } });
  }
  if ((m = t.match(/\b(?:going |i'm |we're )?(skiing|camping|travell?ing|on (?:a )?(?:trip|vacation))\b([^.;]*)/))) {
    const named = [...m[2].matchAll(new RegExp(`\\b(${ALL_DAYS})\\b`, "g"))].map((x) => x[1]);
    let dates = named.map((d) => dayOf(d)!);
    if (named.length === 2 && /\b(to|through|thru|-|until|till)\b/.test(m[2])) {
      const startD = dayOf(named[0]);
      let endD = dayOf(named[1]);
      // A range whose end resolves BEFORE its start wraps the week boundary
      // ("Friday to Monday" said on a Sunday): push the end into the next week
      // instead of walking 7 days past an end that is never reached.
      if (startD && endD && endD < startD) endD = fmtDate(addDays(new Date(`${endD}T12:00`), 7));
      if (startD && endD) {
        dates = [];
        for (let d = new Date(`${startD}T12:00`); dates.length < 14; d = addDays(d, 1)) {
          dates.push(fmtDate(d));
          if (fmtDate(d) >= endD!) break;
        }
      }
    }
    if (!dates.length && dayOf(m[2])) dates = [dayOf(m[2])!];
    const title = m[1].startsWith("on") ? "Trip" : m[1][0].toUpperCase() + m[1].slice(1);
    if (dates.length) calls.push({ tool: "days_off", args: { dates: [...new Set(dates)].sort(), away: true, title } });
  }
  const range = String.raw`(\d{1,2})(?::(\d{2}))?\s*(am|pm)?\s*(?:-|–|to|until|till)\s*(\d{1,2})(?::(\d{2}))?\s*(am|pm)?`;
  if ((m = t.match(new RegExp(`\\b(lunch|break|breakfast|chores|shower)\\b[^.;\\d]{0,25}?${range}`)))) {
    const [, what, h1, m1, a1, h2, m2, a2] = m;
    const start = spoken(h1, m1, a1 ?? (what === "breakfast" ? "am" : a2), what !== "breakfast"), end = spoken(h2, m2, a2, what !== "breakfast");
    const tail = t.slice((m.index ?? 0));
    const dates = /\b(every ?day|daily|all week|this week)\b/.test(t) ? restOfWeek(false)
      : what === "lunch" && !dayOf(tail) ? Array.from({ length: 7 }, (_, i) => fmtDate(addDays(now, i))) : [dayOf(tail) ?? today];
    if (start && end && start < end) calls.push({ tool: "block_time", args: { title: what[0].toUpperCase() + what.slice(1), start, end, dates } });
  }
  if ((m = t.match(new RegExp(`\\b(?:keep|leave|hold|save|block off)\\s+${range}\\s+(?:free|open)\\b(?:[^.;]*?\\bfor (?:a |an |my )?([a-z]+))?`)))
    ?? (m = t.match(new RegExp(`\\b(?:keep|leave|hold|save|block off)\\s+${range}[^.;]*?\\bfor (?:a |an |my )?([a-z]+)`)))) {
    const [, h1, m1, a1, h2, m2, a2, why] = m;
    const start = spoken(h1, m1, a1 ?? a2, true), end = spoken(h2, m2, a2, true);
    if (start && end && start < end) calls.push({ tool: "block_time", args: { title: why ? why[0].toUpperCase() + why.slice(1) : "Free time", start, end, dates: [dayOf(t) ?? today] } });
  }
  // a weekly dismissal change ("on wednesdays i get out at 1:30"); a single day's early release is not one
  if ((m = t.match(/\bschool start(?: time)? (?:to|is|at) (\d{1,2})(?::(\d{2}))?\s*(am)?\b/) ?? (/\b(every|always|from now on|weekdays|each day|regular|usual|normal)\b/.test(t) ? t.match(/\bschool (?:starts|begins|will start) (?:at )?(\d{1,2})(?::(\d{2}))?\s*(am)?\b/) : null))) {
    calls.push({ tool: "set_schedule", args: { school_start: `${pad(Number(m[1]))}:${m[2] ?? "00"}` } });
  }
  if ((m = t.match(/\b(?:school (?:ends|gets out|lets out)|i get out(?: of school)?)\s+(?:early )?(?:on [a-z]+ )?at (\d{1,2})(?::(\d{2}))?\s*(am|pm)?/))) {
    const end = spoken(m[1], m[2], m[3]);
    const weekly = [...t.matchAll(new RegExp(`\\b(?:(${ALL_DAYS})s|every (${ALL_DAYS}))\\b`, "g"))].map((x) => dayNum(x[1] ?? x[2])!);
    if (end && weekly.length) calls.push({ tool: "set_schedule", args: { school_end_by_day: Object.fromEntries(weekly.map((d) => [String(d), end])) } });
    else if (end && !dayOf(t)) calls.push({ tool: "set_schedule", args: { school_end: end } });
  }
  if ((m = t.match(/\b(?:sleep|go to bed|bed ?time|in bed)\b[^.;\d]{0,20}?\b(?:at|by|is)\s*(\d{1,2})(?::(\d{2}))?\s*(am|pm)?/))) {
    const at = spoken(m[1], m[2], m[3], true);
    if (at && at >= "18:00") calls.push({ tool: "set_schedule", args: { sleep_cutoff: at } });
  }
  if ((m = t.match(/\b(?:can't|cannot|no|don't|do not|stop)\b[^.;]{0,30}?\b(?:anything|study(?:ing)?|work)\b[^.;]{0,15}?\bafter\s+(\d{1,2})(?::(\d{2}))?\s*(am|pm)?/))) {
    const after = spoken(m[1], m[2], m[3], true);
    if (after) calls.push({ tool: "cancel_study", args: { date: dayOf(t) ?? today, after } });
  } else if (!/\b(move|touch|change|keep)\b/.test(t) && (m = t.match(new RegExp(`\\b(?:no|nothing|don't|do not)\\b[^.;]{0,20}?\\b(?:study(?:ing)?|work)\\b[^.;]{0,15}?\\b(?:on |this )(${ALL_DAYS})(s?)\\b`)))) {
    if (m[2]) calls.push({ tool: "set_schedule", args: { rest_days: [...new Set([...existingRestDays, dayNum(m[1])!])].sort((a, b) => a - b) } });
    else calls.push({ tool: "clear_day", args: { date: dayOf(m[1])! } });
  }
  if ((m = t.match(/\b(today|tonight|tomorrow|monday|tuesday|wednesday|thursday|friday|saturday|sunday) is (?:an? )?(.+?) day\b/))) {
    const bucket = resolveBucket(m[2], buckets);
    if (bucket) calls.push({ tool: "focus_day", args: { bucket, date: dayOf(m[1])! } });
  }
  // "only do ACT on saturdays": a weekly rule for one goal
  if (/\b(only|just)\b/.test(t) && !/\b(no|not|never|don't|do not|except|hours?|hrs?|minutes?)\b/.test(t) && splitClauses(t).length === 1) {
    const bucket = resolveBucket(t, buckets);
    const nums = new Set([...t.matchAll(new RegExp(`\\b(${ALL_DAYS})s\\b`, "g"))].map((x) => dayNum(x[1])!));
    if (/\bweekends\b|\bon (?:the )?weekend\b/.test(t)) [6, 7].forEach((n) => nums.add(n));
    if (/\bweekdays\b/.test(t)) [1, 2, 3, 4, 5].forEach((n) => nums.add(n));
    if (bucket && nums.size) calls.push({ tool: "set_goal_days", args: { bucket, days: [...nums].sort() } });
  }
  // only a request counts ("give me less work"), not a remark ("i have more work than i can handle")
  const ask = "\\b(?:give(?: me)?|i want|i need|i'd like|can i (?:have|get)|let me do|do|add|schedule|make(?: sure)?|reduce|increase|cut)\\b[^.;]{0,30}?";
  const wants = (a: string, b: string) => new RegExp(`${ask}\\b(?:${a})\\b[^.;]{0,20}?\\b(?:work|workload|studying|study)\\b|\\b(?:workload|work)\\b[^.;]{0,15}?\\b(?:${b})\\b(?! than)`).test(t);
  const lighter = wants("less|lighter|fewer|easier", "lighter|reduced|less") || /\b(?:reduce|cut|lighten)\b[^.;]{0,15}\b(?:work|workload|studying)\b/.test(t) || /^(?:less|lighter) (?:work|workload|studying)\b/.test(t);
  const heavier = wants("more|heavier|extra", "heavier|increased") || /\bincrease\b[^.;]{0,15}\b(?:work|workload|studying)\b/.test(t) || /^(?:more|extra) (?:work|studying)\b/.test(t);
  if (lighter !== heavier) calls.push({ tool: "set_workload", args: { level: lighter ? "lighter" : "heavier", date: /\b(today|tonight|tomorrow)\b/.test(t) ? dayOf(t) : null } });
  if ((m = t.match(new RegExp(`^(?:the |my )?(.+?) (?:is (?:now )?due|(?:got|was|has been) extended (?:to|until)|(?:deadline|due date) (?:is now|moved to|got moved to|changed to)) (?:on |next |this )?(today|tomorrow|${ALL_DAYS})(?: now| instead)?[.!]?$`)))) {
    calls.push({ tool: "set_due", args: { task_query: m[1], date: dayOf(m[2])!, time: null } });
  }
  // "I have math homework due tomorrow 45m" / "add task bio worksheet due tomorrow 30m":
  // a NEW dated task (not set_due, which moves an existing one; not add_exam, below).
  // The trailing duration is optional and becomes the estimate; course comes from the
  // bucket the title names, else null (the engine then uses its default course).
  if ((m = t.match(new RegExp(`^(?:add task |add a task |i have |i've got |i got |there's |there is )?(?:a |an |my |the )?(.+?) due (?:on |by )?(today|tonight|tomorrow|${ALL_DAYS}|\\d{4}-\\d{2}-\\d{2})(?:\\s+for\\s+(\\d+(?:\\.\\d+)?\\s*-?\\s*(?:minutes?|mins?|min|hours?|hrs?|hr|h)|an hour and a half|half an hour|a couple(?: of)? hours|an hour)|(\\s+\\d+(?:\\.\\d+)?\\s*-?\\s*(?:minutes?|mins?|min|m|hours?|hrs?|hr|h)))?[.!]?$`)))
    && !/\b(?:test|exam|midterm|final|quiz)\b/.test(m[1])
    && !/^(?:is|was|got|has been|deadline|due date)\b/.test(m[1].trim())
    && !calls.some((c) => c.tool === "set_due")) {
    const dur = m[3] ?? m[4];
    const dm = dur?.trim().match(/^(\d+(?:\.\d+)?)\s*-?\s*(minutes?|mins?|min|m|hours?|hrs?|hr|h)$/)
      ?? dur?.trim().match(/^(an hour and a half|half an hour|a couple(?: of)? hours|an hour)$/);
    const mins = dm && /^\d/.test(dm[1]) ? Math.round(Number(dm[1]) * (/^h/.test(dm[2]) ? 60 : 1))
      : dm ? (/half an hour/.test(dm[1]) ? 30 : /and a half/.test(dm[1]) ? 90 : /couple/.test(dm[1]) ? 120 : 60) : null;
    const title = m[1].replace(/\s+/g, " ").trim();
    const due = dayOf(m[2]);
    if (due && title.length >= 2 && title.length <= 160 && (mins == null || (mins >= 5 && mins <= 1200)))
      calls.push({ tool: "add_task", args: { title, due_date: due, estimated_minutes: mins, course: resolveBucket(title, buckets), work_mode: null, description: null } });
  }
  const cap = (x: string) => x.replace(/^\w/, (c) => c.toUpperCase());
  const when = `today|tonight|tomorrow|(?:on |this |next )?(?:${ALL_DAYS})`;
  if ((m = t.match(new RegExp(`\\b(?:i have|i've got|i got|there's) (?:a |an |my )?([a-z ]{2,30}?) (?:test|exam|midterm|final|quiz) (?:on )?(${when})\\b`)))) {
    calls.push({ tool: "add_exam", args: { course: cap(m[1]), date: dayOf(m[2])!, start: null } });
  }
  if ((m = t.match(new RegExp(`\\b(?:i have|i've got|i got|there's) (?:a |an |my )?([a-z ]{2,30}?) (${when}) (?:at |from )?${range}`)))
    && !/\b(lunch|break|breakfast|school|test|exam)\b/.test(m[1])) {
    const start = spoken(m[3], m[4], m[5] ?? m[8], true), end = spoken(m[6], m[7], m[8], true);
    if (start && end && start < end) calls.push({ tool: "add_event", args: { title: cap(m[1]), date: dayOf(m[2])!, start, end } });
  }
  if ((m = t.match(/^(?:i'm |i am )?(?:done|finished) (?:w|with) (?:the |my )?(.+?)[.!]?$/))) calls.push({ tool: "mark_done", args: { task_query: m[1] } });
  if ((m = t.match(/\b(?:move|push|shift|put) (?:my |the )?(.+?)(?: stuff| block| session| work)? (?:to|on) (?:the |this )?weekend\b/))) {
    const target = resolveBucket(m[1], buckets) ?? m[1];
    calls.push({ tool: "move_block", args: { target, to_date: dayOf("saturday")!, window: "morning" } });
  }
  return calls;
}

export const HABIT_WORDS = /\b(every ?day|daily|each day|every (?:mon|tues|wednes|thurs|fri|satur|sun)day|every weekday|weekdays|each (?:morning|night|evening)|every (?:morning|night|evening)|routine|habit)\b/;
const DAY_NUM: Record<string, number> = { mon: 1, tue: 2, wed: 3, thu: 4, fri: 5, sat: 6, sun: 7 };

/** "Affecienta vocab 15 min every day" -> a daily routine. Without a length it asks instead of guessing.
 *  Clock times ("lunch 1-1:45 every day") are protected time, not a routine, so they're left alone. */
export function parseHabit(text: string): ToolCall | null {
  const t = text.toLowerCase();
  // A question about a routine ("What is my routine on weekdays?") is not a habit to set.
  if (/\?\s*$/.test(t.trim()) || /^(what|when|why|how|is|are|does|did|should)\b/.test(t.trim())) return null;
  if (!HABIT_WORDS.test(t)) return null;
  if (/\b(lunch|dinner|breakfast|sleep|bed|school|no studying|rest)\b/.test(t)) return null;
  // a fixed time: "affecient from 3:00-3:30 every day" -> start 15:00, 30 min (1-7 without am = afternoon)
  // ("15-20 min" is a length, not 3:00-8:00)
  const range = t.match(/\b(\d{1,2})(?::(\d{2}))?\s*(am|pm)?\s*(?:-|–|to|until)\s*(\d{1,2})(?::(\d{2}))?\s*(am|pm)?\b(?!\s*(?:min|mins|minutes|m\b|hours?|hrs?|h\b))/);
  const at = range ? null : t.match(/\bat\s+(\d{1,2})(?::(\d{2}))?\s*(am|pm)?\b/);
  if (!range && !at && /\b\d{1,2}:\d{2}\b|\b\d{1,2}\s*(am|pm)\b/.test(t)) return null;
  const hr = (h: string, ap?: string) => { let n = Number(h) % 12; if (ap === "pm" || (!ap && n >= 1 && n <= 7)) n += 12; if (!ap && Number(h) === 12) n = 12; return n; };
  let start: string | null = null, fixedMin: number | null = null;
  if (range) {
    const ap2 = range[6] ?? range[3];
    const s1 = hr(range[1], range[3] ?? ap2) * 60 + Number(range[2] ?? 0), e1 = hr(range[4], ap2) * 60 + Number(range[5] ?? 0);
    if (e1 <= s1 || e1 - s1 > 120) return null;
    start = hmStr(s1);
    fixedMin = e1 - s1;
  } else if (at) {
    const s1 = hr(at[1], at[3]) * 60 + Number(at[2] ?? 0);
    start = hmStr(s1);
  }
  const plain = range ? text.replace(range[0], " ") : at ? text.replace(new RegExp(at[0], "i"), " ") : text;
  const stop = /^(?:(?:please|pls|can you|could you|u can|ok|okay|yo)\s+)*(stop|quit|remove|delete|cancel|no more|drop|get rid of)\b(?!-)/.test(t.trim()) || /\bno more\b/.test(t);
  // "15-20 min" -> the shorter end (start small; it can grow)
  const mm = plain.toLowerCase().match(/(\d{1,3})(?:\s*(?:-|–|to)\s*\d{1,3})?\s*(?:-?\s*)(min|mins|minutes|m\b|hours?|hrs?|h\b)/);
  const minutes = fixedMin ?? (mm ? Number(mm[1]) * (/^h/.test(mm[2]) ? 60 : 1) : null);
  const days = /every weekday|weekdays/.test(t) ? [1, 2, 3, 4, 5]
    : [...t.matchAll(new RegExp(WEEKDAY_RE.source, "g"))].map((x) => DAY_NUM[x[1]]).filter((d, i, a) => a.indexOf(d) === i);
  const title = plain.replace(/\b(from|at|until)\b/gi, " ").replace(/\b(please|can you|could you|i want to|i want|i need to|add|put|schedule|make|create|set up|start|stop|quit|remove|delete|cancel|no more|drop|a|an|the|my)\b/gi, " ")
    .replace(HABIT_WORDS, " ").replace(/\b(every|each|on|for|of|and|block|blocks|session|sessions|day|days|time|routine|habit)\b/gi, " ")
    .replace(/\d{1,3}(?:\s*(?:-|–|to)\s*\d{1,3})?\s*-?\s*(min|mins|minutes|m|hours?|hrs?|h)\b/gi, " ")
    .replace(new RegExp(WEEKDAY_RE.source, "gi"), " ").replace(/[^\w\s/&'-]/g, " ").replace(/\s+/g, " ").trim();
  if (title.length < 3) return null;
  const name = title.charAt(0).toUpperCase() + title.slice(1);
  if (stop) return { tool: "set_habit", args: { title: name, remove: true } };
  if (!minutes || minutes < 5 || minutes > 120) {
    return { tool: "ask_user", args: { question: `How long should ${name} be each ${days.length ? "of those days" : "day"}?`, options: ["10 min", "15 min", "20 min", "30 min"] } };
  }
  return { tool: "set_habit", args: { title: name, minutes, days: days.length && days.length < 7 ? days : null, bucket: null, ...(start ? { start } : {}) } };
}

export function ruleParse(text: string, now: Date, buckets: Pick<Bucket, "key" | "name">[], existingRestDays: number[] = []): ToolCall[] {
  // An answer to our own question: read the original request plus the answer.
  const ans = text.match(/^([\s\S]*?)\n\(You asked: [\s\S]*?The student answered: “([\s\S]*?)”/);
  if (ans) text = `${ans[1].trim()} ${ans[2].trim()}`;
  // Habits are per-clause: a habit in one clause must not swallow trailing clauses.
  const clauses = splitClauses(text);
  if (clauses.length > 1) {
    const firstHabit = parseHabit(clauses[0]);
    if (firstHabit && firstHabit.tool === "set_habit") {
      const rest = ruleParse(clauses.slice(1).join("; "), now, buckets);
      return [firstHabit, ...rest];
    }
  }
  const habit = parseHabit(text);
  if (habit) return [habit];
  const block = parseBlockEdit(text, now, buckets);
  if (block) return block;
  const work = parseWorkList(text, now);
  if (work && (work.items.length >= 2 || (work.items.length === 1 && work.items[0].minutes != null && work.date))) return [{ tool: "plan_work", args: { ...work } }];
  const common = parseCommon(text, now, buckets, existingRestDays);
  if (common.length) return common;
  // First try enhanced schedule editing patterns
  const scheduleCalls = parseScheduleEdit(text, now, buckets);
  if (scheduleCalls.length > 0) return scheduleCalls;
  
  const calls: ToolCall[] = [];
  const ctxDate = parseDate(text, now) ?? fmtDate(now);
  const whole = text.toLowerCase().trim();
  let em: RegExpMatchArray | null;
  if ((em = whole.match(/\b(?:email|e-mail|write to|message|draft (?:an? )?(?:email|note) to)\s+(?:my\s+|the\s+)?([\w.@+-]+(?:\s+counselor|\s+teacher)?)\s*(?:about|re|regarding|asking|to ask)?\s*(.*)$/))) {
    const topic = em[2].trim() || "a quick question";
    const subject = topic.charAt(0).toUpperCase() + topic.slice(1, 70);
    return [{ tool: "draft_email", args: { to: em[1], subject, reason: `you asked to email ${em[1]}`,
      body: `Hi,\n\nI wanted to reach out about ${topic}.\n\nThank you,\n` } }];
  }
  for (const clause of splitClauses(text)) {
    const c = clause.toLowerCase();
    const d = parseDate(c, now) ?? ctxDate;
    let m: RegExpMatchArray | null;
    if ((m = c.match(/^(?:i\s+)?(?:want|need|wanna|would like)\s+(?:to\s+(?:get|have|keep)\s+)?(an?\s+[abc][+-]?|\d{2,3}%?)\s+in\s+(?:my\s+)?(.+?)$/))
      || (m = c.match(/^(?:i\s+(?:want|need)\s+to\s+)?(?:raise|get|bring up|pull up|improve)\s+(?:my\s+)?(.+?)\s+(?:grade\s+)?to\s+(an?\s+[abc][+-]?|\d{2,3}%?)$/))) {
      const first = /^(an?\s+[abc]|\d)/.test(m[1]);
      const target = targetFrom(first ? m[1] : m[2]);
      const course = (first ? m[2] : m[1]).replace(/\s+grade$/, "").trim();
      if (target != null) { calls.push({ tool: "set_grade_target", args: { course, target } }); continue; }
    }
    if ((m = c.match(/^(?:i want to\s+|let me\s+|i'?ll\s+|i'?d rather\s+)?(?:do|work on|study)\s+(?:my\s+|the\s+)?(.+?)\s+(?:before|first,? then|ahead of)\s+(?:my\s+|the\s+)?(.+?)(?:\s+(?:tonight|today|tomorrow))?$/))) {
      calls.push({ tool: "order_blocks", args: { first: resolveBucket(m[1], buckets) ?? m[1], then: resolveBucket(m[2], buckets) ?? m[2], date: parseDate(c, now) } });
      continue;
    }
    if ((m = c.match(/\b(?:pre-?clear|finish|knock out|get)\s+(?:my\s+)?(.+?)\s+(?:done\s+)?(?:before|by)\s+(.+)$/))) {
      const prev = [...calls].reverse().find((x) => x.tool === "add_event");
      const t = /^then\b/.test(m[2].trim()) && prev ? String(prev.args.start) : parseTime(m[2]);
      const dt = /^then\b/.test(m[2].trim()) && prev ? String(prev.args.date) : d;
      if (t) { calls.push({ tool: "preclear_task", args: { task_query: m[1], date: dt, before: t } }); continue; }
    }
    if ((m = c.match(/^(?:i want to\s+|let me\s+|i'?ll\s+|i'?d rather\s+|i'?m going to\s+)?(?:do|work on|finish|knock out|tackle)\s+(?:my\s+|the\s+)?(.+?)\s+(?:on\s+|this\s+|next\s+)?(today|tonight|tomorrow|monday|tuesday|wednesday|thursday|friday|saturday|sunday)(?:\s+(morning|afternoon|evening|night))?$/))
      && TASK_WORDS.test(m[1])) {
      const d2 = parseDate(m[2], now);
      if (d2) { calls.push({ tool: "schedule_task", args: { task_query: m[1], date: d2, window: m[3] === "night" ? "evening" : m[3] ?? (m[2] === "tonight" ? "evening" : null) } }); continue; }
    }
    if ((m = c.match(/^(?:but\s+|and\s+|please\s+)?(?:keep|don'?t (?:move|touch)|do not (?:move|touch)|leave|lock|pin)\s+(?:my\s+|the\s+)?(.+?)(?:\s+(?:block|session))?(?:\s+(?:where it is|in place|as is|alone|the same|today|tonight|tomorrow|it has to be today))*[.!]?$/))
      && !/\b(everything|all|rest|free|open)\b/.test(m[1])) {
      const words = m[1].replace(/,.*$/, "").trim();
      const target = TASK_WORDS.test(words) ? words : resolveBucket(words, buckets) ?? words;
      const hasDay = parseDate(c, now);
      calls.push({ tool: "keep_block", args: { target, date: hasDay ?? null } });
      continue;
    }
    if ((m = c.match(/\bwhen(?: is|'s| are| does)? (?:the )?(aime|amc(?: ?1[02])?|usamo|usajmo|usaaio(?: round \d)?)\b/))) {
      calls.push({ tool: "look_up", args: { source: "web", site: /usaaio/.test(m[1]) ? "usaaio" : "maa", query: `when is the ${m[1]}` } });
      continue;
    }
    if ((m = c.match(/\bhow (?:many hours|much time|long)\b.*\b(?:study|studied|did|spent|logged|done)\b/))) {
      calls.push({ tool: "look_up", args: { source: "mine", topic: "study_time", query: c } });
      continue;
    }
    if ((m = c.match(/\b(grades?|score|scores|announcements?|news|syllabus|modules?|units?|missing(?:\s+assignments?)?|what'?s due|due this week|assignments?)\b(?:.*?\b(?:in|for)\s+(?:my\s+)?(.+?))?\??$/))
      && /\b(what|show|how|my|any|list|check|tell|whats|what's|missing)\b/.test(c)) {
      const k = m[1];
      const what = /grade|score/.test(k) ? "grades" : /announce|news/.test(k) ? "announcements" : /syllabus/.test(k) ? "syllabus"
        : /module|unit/.test(k) ? "modules" : "assignments";
      calls.push({ tool: "ask_canvas", args: { what, course: m[2]?.replace(/\b(class|course|right now|now)\b/g, "").trim() || null,
        search: /missing/.test(c) ? "missing" : null } });
      continue;
    }
    if ((m = c.match(/^(?:let'?s\s+)?(start|begin|pause|resume|stop|end|finish)\s+(?:a\s+|the\s+|my\s+)?(?:(.+?)\s+)?(?:timer|focus(?: mode| session)?|study mode|pomodoro|session)(?:\s+(?:for|on)\s+(.+))?$/)
      ?? c.match(/^(?:let'?s\s+)?(focus)\s+on\s+(.+)$/))) {
      const verb = m[1];
      const action = verb === "focus" || verb === "start" || verb === "begin" ? "start" : verb === "pause" ? "pause"
        : verb === "resume" ? "resume" : "stop";
      const target = (m[3] ?? m[2] ?? "").trim();
      calls.push({ tool: "timer", args: { action, target: target ? resolveBucket(target, buckets) ?? target : null } });
      continue;
    }
    if ((m = c.match(/\bi(?:'m| am| feel| feel like| felt)\s+(?:so\s+|really\s+|kinda\s+|pretty\s+|very\s+|super\s+)?(\w+)/))) {
      const w = m[1];
      const mood = /^(great|amazing|awesome|good|energized|motivated|productive|fine|okay|ok)$/.test(w)
        ? (/^(fine|okay|ok)$/.test(w) ? 3 : /^good$/.test(w) ? 4 : 5)
        : /^(tired|meh|bored|distracted|sleepy)$/.test(w) ? 2
          : /^(stressed|overwhelmed|exhausted|burnt|burned|anxious|sad|sick|drained|dead|cooked)$/.test(w) ? 1 : 0;
      if (mood) { calls.push({ tool: "check_in", args: { mood } }); continue; }
    }
    if (/\b(cancel|drop|skip|clear|no)\b.*\b(study|studying|block|blocks|session|work)\b/.test(c) && !/\bpre-?clear\b/.test(c)) {
      const a = c.match(/\bafter\s+(.+)$/);
      calls.push({ tool: "cancel_study", args: { date: d, after: a ? parseTime(a[1], true) : null } });
      continue;
    }
    if ((m = c.match(/(?:bump|set|change|raise|lower|increase|decrease|make|put)\s+(?:my\s+)?(.+?)\s+(?:(?:weekly\s+)?(?:target|goal|hours|bucket)(?:\s+\w+)?\s+)?(?:to|at|=)\s+(\d+(?:\.\d+)?)\s*(?:hours?|hrs?|h)?/)) && !/\b(estimate|start|end|time)\b/.test(m[1])) {
      const b = resolveBucket(m[1].replace(/\s+(goal|target)$/, ""), buckets);
      if (b) { calls.push({ tool: "set_bucket_target", args: { bucket: b, hours: Number(m[2]) } }); continue; }
    }
    if ((m = c.match(/\b(?:move|shift|push)\s+(?:my\s+)?(.+?)\s+(?:block\s+|session\s+)?to\s+(.+)$/))) {
      const to = parseDate(m[2], now);
      if (to) {
        const fromMatch = m[1].match(/\bfrom\s+(.+)$/);
        const target = (fromMatch ? m[1].slice(0, fromMatch.index) : m[1])
          .replace(/\s+(?:block|session)\s*$/i, "").replace(/^(?:my|the)\s+/i, "").trim();
        const fromDate = fromMatch ? parseDate(fromMatch[1], now) : null;
        calls.push({ tool: "move_block", args: {
          target: resolveBucket(target, buckets) ?? target,
          ...(fromDate ? { from_date: fromDate } : {}),
          to_date: to,
          window: parseWindow(m[2]) ?? "afternoon",
        } });
        continue;
      }
    }
    if ((m = c.match(/(?:mark|set|change|make|update)\s+(?:my\s+|the\s+)?(.+?)\s+estimate\s+(?:as|to|at|=)\s+(\d+(?:\.\d+)?)\s*(hours?|hrs?|h|minutes?|mins?|m)?\b/)
      ?? c.match(/^(?:my\s+|the\s+)?(.+?)\s+(?:will take|takes|should take|needs)\s+(?:like\s+|about\s+)?(?:(\d+(?:\.\d+)?)\s*(hours?|hrs?|h|minutes?|mins?)|(an? hour and a half|half an hour|an? hour|a couple(?: of)? hours))\b/))) {
      const phrase = m[4];
      const mins = phrase
        ? (/half an hour/.test(phrase) ? 30 : /and a half/.test(phrase) ? 90 : /couple/.test(phrase) ? 120 : 60)
        : Number(m[2]) * ((m[3] ?? "").startsWith("h") ? 60 : 1);
      calls.push({ tool: "set_estimate", args: { task_query: m[1], minutes: Math.round(mins) } });
      continue;
    }
    if ((m = c.match(/(?:set|mark|make)\s+(?:my\s+)?(.+?)\s+(?:difficulty|load|cognitive load)\s+(?:as|to|at|=)\s+([1-5])/))
      ?? (m = c.match(/^(?:the\s+|my\s+)?(.+?)\s+is\s+[^,]*,\s*(?:difficulty|load)\s+([1-5])\b/))) {
      calls.push({ tool: "set_load", args: { task_query: m[1], cognitive_load: Number(m[2]) } });
      continue;
    }
    if ((m = c.match(/(?:mark|set)\s+(?:my\s+)?(.+?)\s+(?:as\s+)?(?:done|finished|complete|completed|submitted)$/)
      ?? c.match(/^i\s+(?:(?:already|just)\s+)?(?:finished|completed|submitted|turned in)\s+(?:my\s+|the\s+)?(.+)$/))) {
      calls.push({ tool: "mark_done", args: { task_query: m[1] } });
      continue;
    }
    if (!/^\s*(why|what|when|how|is|are|does|did|should)\b/.test(c) && (m = c.match(/(?:(?:i have|i've got|i got|there(?:'s| is)|attending|i'm going to|going to|add)\s+(?:a|an|my|the)?\s*)?(.+?)\s+(?:(?:tonight|today|tomorrow|this evening|(?:on\s+)?(?:mon|tue|wed|thu|fri|sat|sun)\w*)\s+)?(?:at|from)?\s*(\d{1,2}(?::\d{2})?\s*(?:a\.?m\.?|p\.?m\.?)?(?:\s+(?:tonight|today|tomorrow))?(?:\s+(?:to|until|till|-)\s+\d{1,2}(?::\d{2})?\s*(?:a\.?m\.?|p\.?m\.?)?)?(?:\s+(?:tonight|today|tomorrow))?(?:\s+for\s+(?:\d+(?:\.\d+)?\s*-?\s*(?:minutes?|mins?|min|hours?|hrs?|hr|h)\b|an hour and a half|half an hour|a couple(?: of)? hours|an hour))?)$/))) {
      const title = m[1].replace(/\b(tonight|today|tomorrow|this evening|event|on|from|at|(?:mon|tue|wed|thu|fri|sat|sun)\w*)\b/g, "").trim() || "Event";
      const span = m[2].split(/\s+(?:to|until|till|-)\s+/);
      const hasMer = /\b(am|pm|a\.m\.|p\.m\.)/i.test(m[2]);
      const start = parseTime(span[0], true);
      // "reschedule dentist for saturday at 1" changes something; it's never a new event of that name
      const edit = /^(?:re-?schedule|move|push|shift|change|switch|rename|call|end|start|stop|extend|shorten|delete|remove|cancel|bring|slide|make|cut)\b/i.test(title);
      if (start && !edit && (hasMer || /\b(at|from|tonight|today|tomorrow)\b/.test(c))) {
        const end = span[1] ? parseTime(span[1], true) : null;
        // "at 6pm today for 1 hour": no explicit end, so the stated duration sets it
        // (an explicit range end above always wins; out-of-day ends fall back to null).
        let durEnd: string | null = null;
        if (!span[1] && start) {
          const num = m[2].match(/\bfor\s+(\d+(?:\.\d+)?)\s*-?\s*(minutes?|mins?|min|hours?|hrs?|hr|h)\b\s*$/);
          const word = m[2].match(/\bfor\s+(an hour and a half|half an hour|a couple(?: of)? hours|an hour)\s*$/);
          const mins = num ? Math.round(Number(num[1]) * (/^h/.test(num[2]) ? 60 : 1))
            : word ? (/half an hour/.test(word[1]) ? 30 : /and a half/.test(word[1]) ? 90 : /couple/.test(word[1]) ? 120 : 60) : null;
          if (mins != null && mins >= 5 && mins <= 720) {
            const e = Number(start.slice(0, 2)) * 60 + Number(start.slice(3)) + mins;
            if (e < 24 * 60) durEnd = hmStr(e);
          }
        }
        calls.push({ tool: "add_event", args: { title: title.replace(/\b\w/g, (x) => x.toUpperCase()), date: d, start, end: end ?? durEnd } });
      }
    }
  }
  // The model is the only parser when one is loaded, but the rules path still has to cover the
  // newer tools so the app stays capable when the relay is unreachable.
  if (!calls.length) {
    const wants = intendedTools(text);
    const day = parseDate(text, now);
    if (wants.has("clear_day") && day) {
      return [{ tool: "clear_day", args: { date: day } }];
    }
    const cwMatch = text.match(/^(?:mark|set|classify)\s+(?:the\s+|my\s+)?(.+?)\s+(?:as\s+)?(classwork|in[- ]?class|homework)\b/i)
      ?? text.match(/^(?:(?:actually|btw|hey),?\s*)?(?:the\s+|my\s+)?(.+?)\s+is\s+(classwork|in[- ]?class|homework)\b/i);
    if (cwMatch && !/^(?:what|which|when|where|how|why)\b/i.test(cwMatch[1].trim())) {
      const q = cwMatch[1].replace(/^(?:the|my|assignment|task)\s+/i, "").trim();
      const work_mode = /class/i.test(cwMatch[2]) ? "classwork" : "homework";
      if (q.length > 1) return [{ tool: "edit_task", args: { task_query: q, work_mode } }];
    }
    if (wants.has("set_weekly_focus")) {
      // Match on the original text so "AIME" keeps its capitalization.
      const m = text.match(/(?:this week|my focus|focus this week|priority this week|main goal)\s*(?:is|are|:|=)\s*(.+)$/i);
      const focus = m?.[1]?.trim().replace(/[.!?]+$/, "");
      if (focus && focus.length > 2) return [{ tool: "set_weekly_focus", args: { focus } }];
    }
    if (wants.has("set_priority")) {
      const low = /\b(low|less important|can wait|not urgent)\b/.test(whole);
      const high = /\b(high|top|most important|urgent|first)\b/.test(whole);
      const task = findTaskIn(text, buckets);
      if ((low || high) && task) {
        return [{ tool: "set_priority", args: { task_query: task, priority: low && !high ? "low" : "high" } }];
      }
    }
    if (wants.has("explain_plan")) {
      return [{ tool: "explain_plan", args: day ? { date: day } : {} }];
    }
    // "help me plan my week" alone: the week is already planned, so say what comes first
    if (wants.has("prioritize") && (/\b(prioriti[sz]e|first|next|most important|start|matrix|eisenhower)\b/.test(whole) || /\bplan (out )?(my|the|this) week\b/.test(whole))) {
      return [{ tool: "prioritize", args: { limit: 5 } }];
    }
  }
  return calls;
}

/** Best task title match for the rules path, or "" when nothing matches. */
function findTaskIn(text: string, _buckets: Pick<Bucket, "key" | "name">[]): string {
  const t = text.toLowerCase();
  const m = t.match(/(?:make|set|mark|bump|prioriti[sz]e)\s+(?:the\s+|my\s+)?(.+?)\s+(?:high|top|most important|low|less important|priority)/);
  return m?.[1]?.trim() ?? "";
}

/** Validate tool calls from the LLM; anything malformed is dropped. */
export function validateCalls(raw: unknown): ToolCall[] {
  const list = Array.isArray(raw) ? raw : (raw as { calls?: unknown })?.calls ?? (raw ? [raw] : []);
  if (!Array.isArray(list)) return [];
  const out: ToolCall[] = [];
  const isDate = (v: unknown) => typeof v === "string" && /^\d{4}-\d{2}-\d{2}$/.test(v);
  const isTime = (v: unknown) => {
    if (typeof v !== "string") return false;
    const m = v.match(/^(\d{2}):(\d{2})$/);
    return !!m && Number(m[1]) <= 23 && Number(m[2]) <= 59;
  };
  const normTime = (v: unknown) => {
    if (typeof v !== "string") return v;
    const m = v.trim().match(/^(\d{1,2}):(\d{2})(?::\d{2})?\s*([ap])\.?m\.?$/i);
    if (m) {
      let h = Number(m[1]) % 12;
      if (m[3].toLowerCase() === "p") h += 12;
      return `${pad(h)}:${m[2]}`;
    }
    const m2 = v.trim().match(/^(\d{1,2}):(\d{2})(?::\d{2})?$/);
    return m2 ? `${pad(Number(m2[1]))}:${m2[2]}` : v;
  };
  for (const c of list as Record<string, unknown>[]) {
    const tool = (c?.tool ?? c?.name) as ToolName;
    let args = (c?.args ?? c?.arguments ?? c?.parameters) as Record<string, unknown>;
    if (c && typeof c === "object") {
      // flat form {"tool":"x","date":…}, or stray keys next to "args": the other keys are arguments too
      const { tool: _t, name: _n, args: _a, arguments: _b, parameters: _p, ...rest } = c;
      if (args == null) args = rest;
      else if (typeof args === "object") args = { ...rest, ...args };
    }
    if (typeof args === "string") { try { args = JSON.parse(args); } catch { continue; } }
    if (!(tool in TOOL_SPECS) || typeof args !== "object" || !args) continue;
    args = { ...args };
    if (tool === "ask_canvas" && args.what == null) args.what = args.ask ?? args.ask_type ?? args.type;
    if (tool === "look_up") {
      if (args.query == null) args.query = args.q ?? args.question ?? args.search ?? "";
      if (args.topic === "teachers") args.topic = "classes";
      if (args.source == null) args.source = args.topic != null && args.site == null ? "mine" : "web";
      if (args.source === "web" && !args.site) {
        const q = String(args.query).toLowerCase();
        args.site = /\b(aime|amc|usamo|usajmo|maa)\b/.test(q) ? "maa" : /\b(usaaio|usa-?na-?aio|ai olympiad|ioai)\b/.test(q) ? "usaaio" : "wikipedia";
      }
    }
    for (const k of ["start", "end", "before", "after", "at"]) if (args[k] != null) args[k] = normTime(args[k]);
    if (tool === "set_goal_days") normalizeDays(args, ["days"], []);
    if ((tool === "block_time" || tool === "add_block") && args.dates == null && isDate(args.date)) args.dates = [args.date];
    if (tool === "set_due" && args.time != null) args.time = normTime(args.time);
    // "lunch 1:00-1:45" often comes back as 01:00: nobody protects time in the middle of the night
    if (tool === "block_time" && /^0[1-5]:/.test(String(args.start))) {
      const pm = (v: unknown) => String(v).replace(/^(\d{2})/, (h) => (Number(h) < 12 ? String(Number(h) + 12).padStart(2, "0") : h));
      args.start = pm(args.start); args.end = pm(args.end);
    }
    if (tool === "set_schedule") {
      for (const k of TIME_SETTINGS) if (args[k] != null) args[k] = normTime(args[k]);
      // "quiet_weekend": ["Sunday"] means "no study on Sunday": that is a rest day, not a time window
      for (const k of ["quiet_weekday", "quiet_weekend"]) {
        const v = args[k];
        if (Array.isArray(v) && v.length && v.every((x) => dayNum(x) !== null)) {
          args.rest_days = [...new Set([...(Array.isArray(args.rest_days) ? args.rest_days : []), ...v])];
          delete args[k];
        }
      }
      normalizeDays(args, ["school_days", "rest_days"], ["school_end_by_day", "quiet_by_day"]);
      if (typeof args.school_end_by_day === "object" && args.school_end_by_day !== null && !Array.isArray(args.school_end_by_day)) {
        const overrides: Record<string, unknown> = {};
        for (const [day, time] of Object.entries(args.school_end_by_day)) overrides[day] = normTime(time);
        args.school_end_by_day = overrides;
      }
    }
    const ok = {
      add_event: () => typeof args.title === "string" && isDate(args.date) && isTime(args.start) && (args.end == null || args.end === "" || isTime(args.end)),
      preclear_task: () => typeof args.task_query === "string" && isDate(args.date) && isTime(args.before),
      cancel_study: () => isDate(args.date) && (args.after == null || isTime(args.after)),
      set_bucket_target: () => typeof args.bucket === "string" && Number.isFinite(Number(args.hours)) && Number(args.hours) >= 0 && Number(args.hours) <= 40,
      move_block: () => {
        if (!isTime(args.start)) delete args.start;
        return typeof args.target === "string" && isDate(args.to_date) && (args.from_date == null || isDate(args.from_date));
      },
      add_block: () => {
        args.what ??= args.title ?? args.target;
        if (args.end == null && isTime(args.start) && Number(args.minutes) >= 5) {
          const startMins = Number(String(args.start).slice(0, 2)) * 60 + Number(String(args.start).slice(3));
          const e = startMins + Math.round(Number(args.minutes));
          // Clamp to end-of-day: hmStr(1470) would be "24:30", which isTime rejects.
          args.end = e >= 24 * 60 ? "23:59" : hmStr(e);
        }
        if (!["study", "busy", "event"].includes(String(args.kind))) args.kind = "study";
        return typeof args.what === "string" && !!args.what.trim() && isTime(args.start) && isTime(args.end) && String(args.start) < String(args.end)
          && Array.isArray(args.dates) && args.dates.length > 0 && args.dates.length <= 31 && args.dates.every(isDate);
      },
      edit_block: () => {
        if (typeof args.target !== "string") args.target = typeof args.what === "string" ? args.what : "block";
        const ok2 = (k: string, f: (v: unknown) => boolean) => args[k] == null || args[k] === "" || f(args[k]);
        const int = (lo: number, hi: number) => (v: unknown) => Number.isFinite(Number(v)) && Number(v) >= lo && Number(v) <= hi;
        if (!ok2("date", isDate) || !ok2("to_date", isDate) || !ok2("at", isTime) || !ok2("start", isTime) || !ok2("end", isTime)
          || !ok2("minutes", int(0, 720)) || !ok2("add_minutes", int(-720, 720)) || !ok2("shift_minutes", int(-1080, 1080))) return false;
        for (const k of ["minutes", "add_minutes", "shift_minutes"]) if (args[k] != null) args[k] = Math.round(Number(args[k])) || null;
        return ["to_date", "start", "end", "minutes", "add_minutes", "shift_minutes", "title", "goal"].some((k) => args[k] != null && args[k] !== "");
      },
      set_estimate: () => typeof args.task_query === "string" && Number(args.minutes) >= 5 && Number(args.minutes) <= 1200,
      set_load: () => typeof args.task_query === "string" && Number(args.cognitive_load) >= 1 && Number(args.cognitive_load) <= 5,
      mark_done: () => typeof args.task_query === "string",
      look_up: () => typeof args.query === "string" && args.query.length <= 200
        && (args.source === "mine" || (args.source === "web" && args.query.trim() !== "" && ["maa", "usaaio", "wikipedia"].includes(String(args.site))))
        && (args.topic == null || ["grades", "assignments", "exams", "events", "study_time", "worksheets", "inbox", "goals", "syllabus", "class_notes", "classes", "school"].includes(String(args.topic))),
      inspect_knowledge: () => {
        if (args.topic == null) args.topic = "all";
        if (args.topic === "teachers") args.topic = "classes";
        if (args.query == null && typeof args.q === "string") args.query = args.q;
        if (typeof args.query === "string") args.query = args.query.slice(0, 200);
        if (typeof args.course === "string") args.course = args.course.slice(0, 80);
        return ["all", "school", "classes", "syllabus", "homework", "class_notes", "graph"].includes(String(args.topic))
          && (args.course == null || typeof args.course === "string")
          && (args.query == null || typeof args.query === "string");
      },
      ask_canvas: () => ["grades", "assignments", "announcements", "modules", "syllabus", "courses"].includes(String(args.what)),
      timer: () => ["start", "pause", "resume", "stop"].includes(String(args.action)),
      draft_email: () => typeof args.to === "string" && typeof args.subject === "string" && typeof args.body === "string",
      check_in: () => Number(args.mood) >= 1 && Number(args.mood) <= 5,
      keep_block: () => typeof args.target === "string" && (args.date == null || isDate(args.date)),
      shift_day: () => {
        if (args.date === "") args.date = null;
        if (args.shift_minutes != null) args.shift_minutes = Math.round(Number(args.shift_minutes)) || null;
        return (args.date == null || isDate(args.date)) && (args.start == null || isTime(args.start))
          && (isTime(args.start) || (Number.isFinite(args.shift_minutes) && Math.abs(Number(args.shift_minutes)) <= 720 && args.shift_minutes != null));
      },
      remove_block: () => typeof args.target === "string" && args.target.trim().length > 0 && (args.date == null || isDate(args.date)) && (args.at == null || isTime(args.at)),
      add_exam: () => typeof args.course === "string" && args.course.trim().length > 0 && isDate(args.date)
        && (args.start == null || isTime(args.start))
        && (args.weight == null || (Number(args.weight) >= 0 && Number(args.weight) <= 100))
        && (args.units == null || (Array.isArray(args.units) && args.units.every((u) => typeof u === "string"))),
      set_weekly_focus: () => typeof args.focus === "string" && args.focus.trim().length > 2,
      clear_day: () => isDate(args.date),
      set_priority: () => typeof args.task_query === "string" && ["high", "normal", "low"].includes(String(args.priority)),
      explain_plan: () => args.date == null || isDate(args.date),
      save_goal: () => typeof args.text === "string" && args.text.trim().length > 2 && args.text.length <= 300 && (args.by == null || isDate(args.by)),
      remove_goal: () => typeof args.text === "string" && args.text.trim().length > 1,
      set_grade_target: () => {
        if (typeof args.target === "string") args.target = targetFrom(args.target); // models often say "A"
        return typeof args.course === "string" && args.course.length > 1 && (args.target == null || (Number(args.target) >= 50 && Number(args.target) <= 110));
      },
      schedule_task: () => typeof args.task_query === "string" && isDate(args.date),
      set_habit: () => {
        if (typeof args.title !== "string" || args.title.trim().length < 2) return false;
        if (args.remove === true) return true;
        if (Array.isArray(args.days)) args.days = [...new Set(args.days.map(Number).map((d) => (d === 0 ? 7 : d)).filter((d) => d >= 1 && d <= 7))].sort();
        else args.days = null;
        if (args.bucket != null && typeof args.bucket !== "string") args.bucket = null;
        args.start = isTime(normTime(args.start)) ? normTime(args.start) : null;
        const m = Number(args.minutes);
        return Number.isFinite(m) && m >= 5 && m <= 120;
      },
      prioritize: () => { args.limit = Number.isInteger(Number(args.limit)) && Number(args.limit) > 0 ? Math.min(12, Number(args.limit)) : 5; return true; },
      decision_matrix: () => {
        const opts = args.options, crit = args.criteria, sc = args.scores;
        if (!Array.isArray(opts) || opts.length < 2 || opts.length > 8 || !opts.every((o) => typeof o === "string" && o.trim())) return false;
        if (!Array.isArray(crit) || !crit.length || crit.length > 8) return false;
        args.criteria = crit.map((c) => typeof c === "string" ? { name: c, weight: 3 } : c)
          .filter((c): c is Record<string, unknown> => !!c && typeof c === "object" && typeof (c as Record<string, unknown>).name === "string")
          .map((c) => ({ name: String(c.name).slice(0, 40), weight: Math.max(0, Math.min(5, Number(c.weight) || 3)), lower_better: c.lower_better === true }));
        if ((args.criteria as unknown[]).length !== crit.length) return false;
        if (!Array.isArray(sc) || sc.length !== opts.length || !sc.every((r) => Array.isArray(r) && r.length === crit.length && r.every((x) => Number.isFinite(Number(x))))) return false;
        if (typeof args.question !== "string") args.question = "";
        return true;
      },
      remember: () => {
        if (!["profile", "lesson", "slang"].includes(String(args.kind))) args.kind = args.term ? "slang" : "profile";
        if (typeof args.text !== "string") args.text = args.term && args.meaning ? `${args.term} = ${args.meaning}` : "";
        args.text = String(args.text).trim().slice(0, 300);
        if (args.forget === true) return String(args.text || args.term || "").length > 1;
        if (args.kind === "slang") return typeof args.term === "string" && args.term.trim().length > 0 && typeof args.meaning === "string" && args.meaning.trim().length > 1;
        return String(args.text).length > 4;
      },
      ask_user: () => {
        if (typeof args.question !== "string" || args.question.trim().length < 5) return false;
        args.options = Array.isArray(args.options) ? args.options.map(String).map((x) => x.trim()).filter(Boolean).slice(0, 4) : [];
        return true;
      },
      plan_work: () => {
        if (typeof args.items === "string") {
          const s = (args.items as string).trim();
          let parsed: unknown = null;
          try { parsed = JSON.parse(s); } catch { parsed = null; }
          args.items = Array.isArray(parsed) ? parsed
            : parsed && typeof parsed === "object" ? [parsed]
            : s.split(/,|\band\b/).map((what: string) => ({ what }));
        }
        if (!Array.isArray(args.items)) return false;
        args.items = args.items.map((x: unknown) => (typeof x === "string" ? { what: x } : x))
          .filter((x: unknown): x is { what: string; minutes?: unknown } => !!x && typeof (x as { what?: unknown }).what === "string" && (x as { what: string }).what.trim().length > 1)
          .slice(0, 10);
        if (args.window != null && !["morning", "afternoon", "evening"].includes(String(args.window))) args.window = null;
        return (args.items as unknown[]).length > 0 && (args.date == null || isDate(args.date));
      },
      order_blocks: () => typeof args.first === "string" && typeof args.then === "string" && args.first !== args.then && (args.date == null || isDate(args.date)),
      set_schedule: () => validateSchedulePatch(args) !== null,
      days_off: () => Array.isArray(args.dates) && args.dates.length > 0 && args.dates.length <= 21 && args.dates.every(isDate),
      block_time: () => typeof args.title === "string" && !!args.title.trim() && isTime(args.start) && isTime(args.end) && String(args.start) < String(args.end) &&
        Array.isArray(args.dates) && args.dates.length > 0 && args.dates.length <= 31 && args.dates.every(isDate),
      set_due: () => typeof args.task_query === "string" && isDate(args.date) && (args.time == null || isTime(args.time)),
      set_workload: () => (args.level == null
        ? (Number(args.daily_minutes) >= 30 && Number(args.daily_minutes) <= 360) // minutes-only form
        : ["lighter", "normal", "heavier"].includes(String(args.level))) // a given level must be exact
        && (args.date == null || isDate(args.date)),
      focus_day: () => typeof args.bucket === "string" && isDate(args.date),
      undo_last: () => true,
      set_goal_days: () => typeof args.bucket === "string"
        && (args.days == null || (Array.isArray(args.days) && args.days.length <= 7 &&
          args.days.every((d) => Number.isInteger(d) && (d as number) >= 1 && (d as number) <= 7)))
        && (args.windows == null || (Array.isArray(args.windows) && args.windows.every((w) => ["morning", "afternoon", "evening"].includes(String(w)))))
        && (args.days != null || args.windows != null),
      add_task: () => typeof args.title === "string" && args.title.trim().length > 0 && args.title.length <= 160
        && isDate(args.due_date)
        && (args.description == null || (typeof args.description === "string" && args.description.length <= 500))
        && (args.course == null || (typeof args.course === "string" && args.course.trim().length > 0 && args.course.length <= 80))
        && (args.work_mode == null || ["homework", "classwork"].includes(String(args.work_mode)))
        && (args.estimated_minutes == null || (Number.isInteger(Number(args.estimated_minutes)) && Number(args.estimated_minutes) >= 5 && Number(args.estimated_minutes) <= 1200)),
      delete_task: () => typeof args.task_query === "string" && args.task_query.trim().length > 0,
      delete_event: () => typeof args.title === "string" && args.title.trim().length > 0 && (args.date == null || isDate(args.date)),
      edit_task: () => typeof args.task_query === "string" && args.task_query.trim().length > 0
        && (args.category == null || ["homework", "quiz", "test", "lab", "project"].includes(String(args.category)))
        && (args.work_mode == null || ["homework", "classwork"].includes(String(args.work_mode))),
      triage_inbox: () => ["approve_all", "accept", "dismiss", "to_task"].includes(String(args.action)),
      break_down_goal: () => typeof args.goal === "string" && args.goal.trim().length > 1
        && Array.isArray(args.steps) && args.steps.length > 0 && args.steps.length <= 12
        && args.steps.every((s: unknown) => !!s && typeof (s as { title?: unknown }).title === "string" && isDate((s as { due_date?: unknown }).due_date)),
      configure_ai: () => (args.model == null || (typeof args.model === "string" && args.model.trim().length > 0))
        && (args.add_fallback == null || (typeof args.add_fallback === "string" && args.add_fallback.trim().length > 0))
        && (args.remove_fallback == null || typeof args.remove_fallback === "string")
        && (args.fallbacks == null || (Array.isArray(args.fallbacks) && args.fallbacks.every((x) => typeof x === "string")))
        && (args.auto_route == null || ["auto", "fallback", "pinned"].includes(String(args.auto_route)))
        && (args.context_length == null || (Number(args.context_length) >= 2048 && Number(args.context_length) <= 2000000)),
    }[tool]();
    if (ok) out.push({ tool, args });
  }
  return out;
}

/** Which tools a message could plausibly be asking for. Model calls outside this set are dropped,
 *  so a small model can't make changes nobody asked for (e.g. "I feel great" → three Canvas lookups). */
export function intendedTools(text: string): Set<ToolName> {
  const t = text.toLowerCase();
  const out = new Set<ToolName>();
  const on = (tool: ToolName, re: RegExp) => { if (re.test(t)) out.add(tool); };
  const timeish = /\b\d{1,2}(:\d{2})?\s*(am|pm)?\b|\bnoon\b|tonight|tomorrow|today|monday|tuesday|wednesday|thursday|friday|saturday|sunday|weekend/;
  on("add_event", /practice|banquet|concert|meeting|game|appointment|dentist|doctor|debate|rehearsal|club|party|event|dinner with|tournament|competition|recital|class at|session at|going to|have (a |an )?\w+ (at|from|on)/);
  // a named thing with an explicit clock range on a day is an event even without an event keyword ("robotics saturday 4-6")
  if (/\b\d{1,2}(:\d{2})?\s*(am|pm)?\s*(?:-|–|to|until|till)\s*\d{1,2}(:\d{2})?\s*(am|pm)?\b/.test(t) && /\b(monday|tuesday|wednesday|thursday|friday|saturday|sunday|today|tomorrow|tonight)\b/.test(t)) out.add("add_event");
  if (!timeish.test(t)) out.delete("add_event");
  on("preclear_task", /\b(before|by)\b.*\d|done before|finish(ed)? .*before|get .* done/);
  on("cancel_study", /no more stud|stop studying|cancel|night off|day off|skip (studying|tonight)|done studying|clear (my )?(evening|night)/);
  on("set_bucket_target", /hours? (a|per) week|\bgoal\b|target|bump|\bh\/w(ee)?k|weekly/);
  on("set_bucket_target", /\b(more|less|increase|decrease|raise|lower|add|extra)\b.{0,30}\b(time|hours?)\b/);
  const tm = t.replace(/(don'?t|do not|never)\s+(move|touch|push)/g, "");
  if (/\bmove\b|\bpush\b|reschedule|shift|switch .* to|swap|later|earlier|instead|postpone|bump .* to (mon|tue|wed|thu|fri|sat|sun)/.test(tm)) out.add("move_block");
  const clock = /\b\d{1,2}(:\d{2})?\s*(am|pm)\b|\b\d{1,2}:\d{2}\b|\b\d{1,2}\s*(-|–|to|until|till)\s*\d{1,2}\b|\b(at|from)\s+\d{1,2}\b|\bnoon\b/;
  if (clock.test(t)) { out.add("add_block"); out.add("edit_block"); }
  on("edit_block", /\b(edit|change|rename|call it|resize|extend|shorten|lengthen|longer|shorter|earlier|later|swap|switch|make|move|shift|push|start|end)\b/);
  on("shift_day", /\b(everything|whole|all (my|the|of)|schedule|my (day|night|morning|evening|stuff)|late|woke|wake)\b/);
  on("add_block", /\b(add|create|put|make)\b.{0,30}\b(block|session|time)\b/);
  on("schedule_task", /\b(do|work on|finish|get|spend|knock out|tackle|start)\b.*\b(on|this|next|tomorrow|tonight|today|monday|tuesday|wednesday|thursday|friday|saturday|sunday|weekend)\b/);
  on("order_blocks", /\b(before|after|first|then|ahead of|order)\b/);
  on("set_grade_target", /\b(grade|an? [abc][+-]?\b|get .+ to \d|raise|bring up|improve|pull up)\b/);
  on("set_schedule", /\b(?:change|set|update|adjust|move|shift|make|shorten|extend)\b.{0,60}\b(?:school|class|schedule|routine|dinner|sleep|bedtime|study window|quiet time|commute|break|school days|rest day)\b/);
  on("set_schedule", /\b(?:school|class(?:es)?|dinner|bedtime|sleep|commute)\b.{0,30}\b(?:starts?|begins?|ends?|is|are|lets? out|gets? out)\b.{0,40}\d|\bfrom now on\b|\bevery (?:week|weekday|weekend)\b/);
  on("add_task", /\b(?:add|create|save|track|schedule)\b.{0,100}\b(?:task|milestone|deadline|roadmap|to-?do)\b/);
  on("keep_block", /\bkeep\b|don'?t (move|touch)|do not (move|touch)|\bleave\b|\block\b|\bpin\b|stay(s)? (where|put)|as is/);
  on("remove_block", /\b(remove|delete|drop|cancel|clear|get rid of|take out|skip)\b.{0,40}\b(block|session|slot|study time)\b|\b(remove|delete|drop|take out)\b.{0,30}\b(aime|usaaio|research|act|physics|self)\b/);
  on("clear_day", /\b(clear|wipe|empty|free up|nothing on|no study)\b.{0,25}\b(monday|tuesday|wednesday|thursday|friday|saturday|sunday|mon|tue|wed|thu|fri|sat|sun|tomorrow|today)\b/);
  on("set_weekly_focus", /\b(this week|my focus|focus this week|priority this week|main goal)\b.{0,40}\b(is|are|:|=)\b/);
  on("set_priority", /\b(make|set|mark|bump|prioriti[sz]e)\b.{0,30}\b(high|top|most important|low|less important)\b.{0,30}\b(priority)?\b/);
  on("explain_plan", /\b(why|how come|explain|walk me through|what's the reasoning)\b.{0,40}\b(plan|schedule|today|tomorrow|week|block|workload)\b/);
  on("set_estimate", /\b(take|takes|took|taking)\b|\d+\s*(min|mins|minutes|hours?|hrs?)\b|hour and a half|half an hour|quick one|forever/);
  on("set_load", /hard|easy|difficult|brutal|tough|simple|difficulty|\bload\b|intense|killer/);
  on("mark_done", /\bdone\b|finished|turned in|submitted|completed|handed in|already did/);
  on("ask_canvas", /grade|score|assignment|announcement|missing|syllabus|module|due\b|canvas|\bnews\b|what'?s (up|new) in/);
  on("inspect_knowledge", /\b(school|class(es)?|syllabus|syllabi|homework|hw|class notes?|lecture notes?|what (are|is) we (doing|covering|learning)|current unit|module|teacher|period|bell schedule|study graph|knowledge graph|bottleneck|bridge)\b/);
  on("inspect_knowledge", /\b(plan|prepare|study for|catch up|get ready|prioritize|what should i|how should i|schedule|work on|finish|do)\b.{0,60}\b(homework|hw|assignment|test|quiz|exam|syllabus|class|school|bio|chem|physics|calc|math|english|history|spanish)\b/);
  on("look_up", /\b(when is|when's|when does|what date|deadline|look (it |that )?up|search|google|what is|what's an?|who (is|was)|define|meaning of|wiki|aime|amc|usamo|usaaio|olympiad|history|how many|how much time|logged|last (week|month)|this month|finished|completed|average|grades?|scores?|assignments?|exams?|tests?|inbox|emails?|worksheets?|goals?)\b/);
  on("look_up", /\b(syllabus|class notes?|lecture|what (did|do) we (cover|learn|do) in|covered in class|teacher|who teaches|period|bell schedule|school (hours|schedule|rules)|which classes)\b/);
  on("timer", /timer|focus|pomodoro|session|\bpause\b|\bresume\b|start (studying|working)|let'?s (study|work)/);
  on("draft_email", /email|e-mail|\bmail\b|write to|message (my|the)|reply to|counselor|teacher/);
  on("check_in", /feel|tired|burnt|burned out|exhausted|stress|great|awesome|motivated|sad|ugh|rough|meh|overwhelmed|anxious|happy|energ/);
  on("plan_work", /\b(add|put|plan|schedule|fit|squeeze|study|block|session|blocks|sessions|override|force|combine|unify)\b/);
  on("set_goal_days", /\b(only|every|weekend|weekends|weekday|weekdays|mon|tue|wed|thu|fri|sat|sun)\b.{0,40}\b(only|days?|aime|usaaio|research|act|physics)\b/);
  // "AIME is a fridays thing for me": a goal tied to a named weekday. A bare time-of-day word
  // ("dont start the morning with aime") is NOT offered set_goal_days on its own: that message is
  // a memory/preference request (remember/save_goal), and offering the window tool there would let
  // a model claim it saved the preference while only setting a window (or vice versa).
  if (/\b(aime|usaaio|research|act|physics)\b/.test(t) && /\b(mondays?|tuesdays?|wednesdays?|thursdays?|fridays?|saturdays?|sundays?|weekends?|weekdays?)\b/.test(t)) out.add("set_goal_days");
  on("days_off", /\b(day off|days off|off on|no school|break|holiday|vacation)\b/);
  on("block_time", /\b(block|busy|unavailable|lunch|dinner|break|practice|meeting)\b/);
  on("focus_day", /\b(focus|prioriti[sz]e|mostly|all day)\b/);
  on("undo_last", /\b(undo|revert|go back|take that back)\b/);
  on("delete_task", /\b(delete|remove|drop|trash|cancel)\b.{0,40}\b(task|assignment|homework|hw|project|lab|quiz|test|item|worksheet|essay|reading)\b/);
  on("delete_task", /\b(worksheet|essay|reading)\b.{0,30}\b(delete|remove|drop|trash|gone|get rid)\b/);
  on("delete_event", /\b(delete|remove|cancel|drop|override|ignore)\b.{0,40}\b(event|banquet|practice|appointment|meeting|blackout|lunch|dinner|class|skipped|block)\b|(?:don'?t|do not|no)\s+have\b.{0,40}\b(class|event|practice|meeting|banquet|lunch|dinner)\b|\bno\s+(?:class|practice|meeting|dinner|physics)\b|\bskip\s+(?:dinner|lunch|class)\b/);
  on("edit_task", /\b(rename|edit|update|change)\b.{0,40}\b(task|assignment|title|course|first step|step)\b|\b(classwork|homework)\b.{0,30}\b(not|instead|actually|is|mark|set)\b|\bis\s+(classwork|in[- ]?class|homework)\b|\b(mark|set|classify)\b.{0,40}\b(classwork|homework)\b/);
  on("triage_inbox", /\b(inbox|draft|drafts|approve all|accept all|send all)\b/);
  on("break_down_goal", /\b(break down|decompose|milestone|milestones|roadmap|steps for|plan out)\b/);
  on("configure_ai", /\b(relay ai|auto[- ]?route|fallback|model pool|switch model|primary model|context length|clear (ai )?memory|configure ai|ai settings|change (the )?model|use (the )?free model|paid model|openrouter)\b/);
  on("set_habit", HABIT_WORDS);
  on("set_habit", /\b(every (day|morning|night|evening|weekday|weekend)|daily|routine|habit|15 min|20 min|30 min|vocab|scales|affecienta)\b.{0,40}\b(every|daily|routine|habit|day|weekday)\b|\b(add|set up|start|make)\b.{0,40}\b(routine|habit|every day|daily)\b/);
  on("days_off", /\b(school is (cancel+ed|closed|off|cancelled)|no school|school'?s (cancelled|canceled|closed|off)|cancel+ed school)\b/);
  on("triage_inbox", /\b(inbox|email|emails|e-mail|mail)\b.{0,40}\b(approve|accept|dismiss|triage|clear|sort|process|to[- ]?do|task)\b|\b(approve|accept|dismiss|triage|clear|sort|process)\b.{0,40}\b(inbox|email|emails|e-mail|mail)\b/);
  on("set_goal_days", /\b(only|just|every|weekends?|weekdays?)\b.{0,40}\b(days?|mondays?|tuesdays?|wednesdays?|thursdays?|fridays?|saturdays?|sundays?)\b/);
  // these had no rule, so the model was told to use them without being shown how
  on("set_due", /\b(due|deadline|extended|extension|pushed back)\b/);
  on("set_workload", /\b(less|more|lighter|heavier|easy|easier|tired|exhausted|overwhelmed|swamped|sick|too much|free time|workload)\b/);
  on("add_exam", /\b(test|quiz|exam|midterm|finals?)\b/);
  on("days_off", /\b(sick|trip|travel|away|vacation|out of town|skiing|camping|no class(es)?|snow day)\b/);
  on("save_goal", /\b(goal|remember|want to|dream|aim|hope to|prefer)\b/);
  on("remove_goal", /\b(forget|drop|remove|no longer|not anymore)\b/);
  on("edit_task", /\b(rename|call it|change the name|name)\b/);
  if (/the student answered/.test(t)) {
    const hadSetSchedule = out.has("set_schedule");
    for (const k of Object.keys(TOOL_SPECS) as ToolName[]) out.add(k);
    if (!hadSetSchedule) out.delete("set_schedule");
  }
  on("prioritize", /\b(prioriti[sz]e|what (should|do) i (do|work on|start)( with)? (first|next)|most important|where (do|should) i start|what'?s? (first|next)|matrix|eisenhower|urgent)\b/);
  on("prioritize", /^(please )?(can you )?(help me )?plan (out )?(my|the|this) week\W*$/i);
  on("decision_matrix", /\b(should i|which (one|is better|should)|decide|decision|pros and cons|compare|worth it|\bvs\.?\b|versus|or should)\b/);
  out.add("ask_user"); // asking is always allowed; it changes nothing
  out.add("remember"); // so is learning
  return out;
}

/** Final calls for the app: the rule parser's precise matches first, then model calls for anything
 *  the rules didn't cover. Model calls must pass the intent check. */
export function mergeCalls(model: ToolCall[], rules: ToolCall[], text: string): ToolCall[] {
  const ok = intendedTools(text);
  const gated = model.filter((c) => ok.has(c.tool));
  const ruleTools = new Set(rules.map((c) => c.tool));
  // never move something the student said to keep
  const sig = (v: unknown) => new Set(String(v ?? "").toLowerCase().split(/[^a-z0-9.]+/).filter((w) => w.length > 2 && !STOP.has(w)));
  const kept = [...rules, ...gated].filter((c) => c.tool === "keep_block").map((c) => sig(c.args.target));
  const clashes = (c: ToolCall) => (c.tool === "move_block" || c.tool === "edit_block") && kept.some((k) => [...sig(c.args.target)].some((w) => k.has(w)));
  const seen = new Set<string>();
  const out: ToolCall[] = [];
  for (const c of [...rules, ...gated.filter((c) => !ruleTools.has(c.tool))].filter((c) => !clashes(c))) {
    const k = c.tool + JSON.stringify(c.args);
    if (!seen.has(k)) { seen.add(k); out.push(c); }
  }
  return out.slice(0, 16);
}
