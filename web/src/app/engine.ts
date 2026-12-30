// App engine: owns the store, the CfC net and the LLM client, and turns user actions,
// chat/voice commands and relay (MCP) edits into a consistent re-planned state.

import type { Block, CalEvent, Draft, InboxItem, Session, State, Subtimer, SubtimerStatus, Task, WorkFlag, WorkMode } from "../core/types";
import { classify, type FlagIn } from "../core/canvas";
import { TASK_TYPE } from "../ai/heuristics";
import { SCHOOL } from "../core/types";
import { addDays, atMin, fmtDate, fmtLocal, hm, hm12, isoDow, isoWeek, mondayOf, parseLocal, startOfDay } from "../core/time";
import { focusFor, matchCourse, recordGrades, subjectFocus } from "../core/grades";
import { aimeGapOk, customTitle, fixedSpans, freeIntervals, isDoTodayTask, isHiddenHold, isPianoItem, isThinkAcademyOrAIME, nextReviewGap, plan, splitChunks, studyWindow, validateBlock, type PaceFn, studyCap } from "../core/schedule";
import { Store, api } from "../core/store";
import { CfCScheduler, features } from "../ai/cfcScheduler";
import { applyEstimate, heuristicEstimate, matchTasks, parseDate, resolveBucket, resolveTarget, validateSchedulePatch, type ToolCall } from "../ai/heuristics";
import { needlessOverlapAsk, LLMClient, shortDue as shortDueText } from "../ai/llmClient";
import { decide, decisionText, EFFORT_IMPACT, QUADRANT, rankClasswork, rankTasks, type DecisionCriterion, type DecisionResult, type TaskRank } from "../core/matrix";
import { resolveWork, schedulePieces, type WorkItem, type WorkPlan } from "./planWork";
import { parseWorkList } from "../ai/heuristics";
import { betterTry, canTry, failed, inventedTimes, previewOf } from "./turn";
import { undoInto } from "../core/undo";
import { applyTimeEdit, checkRange, clearLegacyDayClearedEvents, describeWork, findAutoSlot, findOnCalendar, GENERIC, hmAdd, LATE_START, minutesOf, realDate, shiftPlan, spanOf, type Found } from "./blocks";

export const SLASH_HELP = "Commands:\n" +
  "/calendar <work> [day] [morning|afternoon|evening] — puts each piece of work on your calendar at good times, e.g. “/calendar english hw, physics worksheet, AIME friday”\n" +
  "/undo — undo the last chat change\n" +
  "/help — this list";

/** Slash commands run directly, without the model. */
function slashCommand(text: string, now: Date): { calls: ToolCall[]; reply: string; thinking: string; via: "rules" } | { help: string } | null {
  const t = text.trim();
  if (!t.startsWith("/")) return null;
  const cmd = t.slice(1).split(/\s+/)[0].toLowerCase();
  if (cmd === "calendar" || cmd === "cal") {
    const work = parseWorkList(t, now, true);
    if (!work) return { help: "Tell me what to put on the calendar, e.g. “/calendar english hw, physics worksheet and AIME friday”." };
    return { calls: [{ tool: "plan_work", args: { ...work } }], reply: "", thinking: "", via: "rules" };
  }
  if (cmd === "undo") return { calls: [{ tool: "undo_last", args: {} }], reply: "", thinking: "", via: "rules" };
  return { help: SLASH_HELP };
}
import { DAY_NAMES, moduleText, openTasks, recordDecision, classNotesLines, studyGraphLines } from "../ai/context";
import { lookMine } from "./myData";
import { addNote, autoLesson, clipText, expandSlang, isCorrection, removeNote, ungroundedClaims } from "../ai/memory";
import { ADJUST, checkIn, emptyMomentum, reconcile, recordSession } from "../ai/momentum";

export const uid = (): string =>
  (globalThis.crypto?.randomUUID?.() ?? Math.random().toString(36).slice(2) + Date.now().toString(36)).replace(/-/g, "").slice(0, 10);

/** Two open tasks are the same work only when the deadline matches too: "Vocab quiz" comes back every week. */
export const workKey = (t: Task): string => `${t.course.trim().toLowerCase()}|${t.title.trim().toLowerCase()}|${t.due_at ?? ""}`;

export interface Reply { text: string; tone?: "ok" | "warn" | "info"; data?: unknown }

export const TRACE_ACTIONS: Record<ToolCall["tool"], string> = {
  add_event: "Add calendar event",
  preclear_task: "Protect a task before a deadline",
  cancel_study: "Cancel study blocks",
  set_bucket_target: "Adjust weekly goal",
  move_block: "Move a study block",
  add_block: "Add a calendar block",
  edit_block: "Edit a calendar block",
  shift_day: "Move a whole day's blocks",
  set_estimate: "Adjust task estimate",
  set_load: "Adjust task effort",
  mark_done: "Mark task complete",
  ask_canvas: "Check Canvas",
  inspect_knowledge: "Inspect school knowledge",
  look_up: "Look it up",
  timer: "Control focus timer",
  draft_email: "Draft an email",
  check_in: "Log a check-in",
  keep_block: "Pin a study block",
  schedule_task: "Schedule a task",
  plan_work: "Plan work on the calendar",
  set_habit: "Set a daily routine",
  ask_user: "Ask you a question",
  order_blocks: "Order study blocks",
  set_grade_target: "Set a grade target",
  set_schedule: "Change routine settings",
  set_goal_days: "Choose days for a weekly goal",
  days_off: "Mark days with no school",
  block_time: "Protect time from studying",
  set_due: "Change a due date",
  set_workload: "Change the study load",
  focus_day: "Make it a focus day",
  undo_last: "Undo the last change",
  add_task: "Save a dated milestone",
  remove_block: "Remove a study block",
  add_exam: "Add an exam",
  set_weekly_focus: "Set this week's focus",
  save_goal: "Save a goal",
  remove_goal: "Remove a goal",
  clear_day: "Clear a whole day",
  set_priority: "Change task priority",
  explain_plan: "Explain the plan",
  delete_task: "Delete a task",
  delete_event: "Delete a calendar event",
  edit_task: "Edit task details",
  triage_inbox: "Manage inbox and drafts",
  break_down_goal: "Break down a long-term goal",
  remember: "Remember a note or lesson",
  configure_ai: "Update Relay AI settings",
  prioritize: "Rank tasks with the priority matrix",
  decision_matrix: "Weigh a choice with a decision matrix",
};

/** Fingerprint of everything the planner reads. Plans are rebuilt whenever it changes. */
export function planKey(st: State): string {
  const pianoTaskIds = new Set(st.tasks.filter(isPianoItem).map((t) => t.id));
  const parts = JSON.stringify([
    st.tasks.filter((t) => !isPianoItem(t)).map((t) => [t.id, t.status, t.due_at, t.do_today, t.do_today_date ?? "", t.estimated_minutes, t.human_minutes, t.cognitive_load, t.preclear_by, t.course, t.work_mode, t.title, t.description, t.category, t.priority, t.points, t.logged_minutes, t.review_gap]),
    st.events.filter((e) => !isPianoItem(e)).map((e) => [e.id, e.kind, e.start, e.end, e.title]),
    st.buckets.map((b) => [b.key, b.target_hours, b.logged_minutes, b.load]),
    st.rules,
    st.blocks.filter((b) => !isPianoItem(b) && !(b.task_id && pianoTaskIds.has(b.task_id))
      && (b.locked || b.status !== "planned")).map((b) => [b.id, b.start, b.end, b.status, b.locked, b.title, b.bucket, b.task_id]),
    st.momentum?.mode,
    (st.grades ?? []).filter((g) => !/\bpiano\b/i.test(g.course))
      .map((g) => [g.course, g.score, g.target, g.ignore, g.history[0]?.date, g.history[g.history.length - 1]?.date]),
  ]);
  let h = 0x811c9dc5; // FNV-1a
  for (let i = 0; i < parts.length; i++) { h ^= parts.charCodeAt(i); h = Math.imul(h, 0x01000193); }
  return (h >>> 0).toString(36);
}

/** A reply that says a change happened (\"I've moved…\", \"Updated your…\"). */
const dayLabel = (d: string) => new Date(`${d}T12:00`).toLocaleDateString("en-US", { weekday: "short", month: "short", day: "numeric" });

/** Removals first, then pins, then moves and additions, so re-planning keeps what the student kept. */
const FREE_FIRST = new Set<ToolCall["tool"]>(["delete_task", "delete_event", "remove_block", "clear_day", "cancel_study", "days_off", "set_goal_days"]);
const rank = (t: ToolCall["tool"]): number => FREE_FIRST.has(t) ? 0 : t === "keep_block" ? 1 : t === "move_block" || t === "edit_block" || t === "shift_day" ? 2 : 3;
const inOrder = (calls: ToolCall[]): ToolCall[] => [...calls].sort((a, b) => rank(a.tool) - rank(b.tool));
const CLAIMS_CHANGE = /\b(i'?ve|i have|i)\s+(moved|removed|cleared|updated|changed|set|added|adjusted|rescheduled|blocked|scheduled|saved|stored|noted|remembered)\b|^(updated|moved|removed|cleared|changed|set|added|done|saved)\b/i;

/** Keep removed routines (and a goal the student took off) away from those days, or the planner puts them back. */
function keepOff(s: State, gone: Block[], today: string, goal: string | null = null): void {
  const skip = Object.fromEntries(Object.entries(s.rules.skip_goal_dates ?? {}).filter(([d]) => d >= today));
  for (const b of gone) for (const key of [b.habit, goal]) if (key) skip[b.date] = [...new Set([...(skip[b.date] ?? []), key])];
  s.rules.skip_goal_dates = skip;
}

/** Drop hidden removed/skipped slot holds overlapping `[s, e]` when the student puts work back there. */
function clearHiddenHolds(events: CalEvent[], s: Date, e: Date): CalEvent[] {
  return events.filter((ev) => !isHiddenHold(ev) || parseLocal(ev.end) <= s || parseLocal(ev.start) >= e);
}

/** Build initial per-problem / per-step stopwatches when starting a focus session. */
export function buildDefaultSubtimers(
  title: string,
  bucket: string,
  task?: Task,
  uidFn: () => string = uid,
): Subtimer[] {
  const mk = (labels: string[]): Subtimer[] =>
    labels.map((label) => ({ id: uidFn(), label, state: "idle", elapsed_sec: 0, status: "open" }));

  if (task?.steps?.length) {
    return mk(task.steps.map((s, i) => (s.title || `#${i + 1}`).trim().slice(0, 32) || `#${i + 1}`));
  }

  const effectiveTitle = title || task?.title || "";
  const isProblemSet =
    bucket === "AIME" ||
    /\bthink\s*academy\b|thinkacademy|\baime\b/i.test(effectiveTitle) ||
    /problem|drill|worksheet/i.test(effectiveTitle);

  if (isProblemSet) {
    const range =
      effectiveTitle.match(/#(\d{1,2})\s*[-–—]\s*#?(\d{1,2})/) ??
      effectiveTitle.match(/\bproblems?\s+#?(\d{1,2})\s*[-–—]\s*#?(\d{1,2})/i);
    if (range) {
      const a = Number(range[1]);
      const b = Number(range[2]);
      const count = b - a + 1;
      if (a >= 1 && b >= a && count >= 1 && count <= 15) {
        return mk(Array.from({ length: count }, (_, i) => `#${a + i}`));
      }
    }
    const countMatch = effectiveTitle.match(/\b(\d{1,2})\s+problems?\b/i);
    if (countMatch) {
      const n = Number(countMatch[1]);
      if (n >= 1 && n <= 15) {
        return mk(Array.from({ length: n }, (_, i) => `#${i + 1}`));
      }
    }
  }

  return mk(["#1", "#2", "#3", "#4", "#5"]);
}

function isThinkAcademyEvent(e: CalEvent): boolean {
  return !isHiddenHold(e) && /\bthink\s*academy\b|thinkacademy/i.test(e.title);
}

function isThinkAcademyHwTask(t: Task): boolean {
  const hay = `${t.course} ${t.title}`;
  if (/\bthink\s*academy\b|thinkacademy/i.test(hay)) return true;
  if (t.course === "AIME" && (t.category === "homework" || /\b(hw|homework|class|problems?|worksheet)\b/i.test(t.title))) return true;
  return /\baime\b.*\b(class|hw|homework|assignment|problems?)\b/i.test(hay);
}

function findMissingThinkAcademyWeek(st: State, now: Date): { classDate: string; dueAt: string } | null {
  const horizonMs = now.getTime() + 7 * 86400000;
  const upcoming = st.events
    .filter(isThinkAcademyEvent)
    .map((e) => ({ e, start: parseLocal(e.start) }))
    .filter(({ start }) => !Number.isNaN(start.getTime()) && start.getTime() > now.getTime() && start.getTime() <= horizonMs)
    .sort((a, b) => a.start.getTime() - b.start.getTime())[0];

  if (!upcoming) return null;
  const classDate = fmtDate(upcoming.start);
  const classWeek = isoWeek(upcoming.start);
  let dueAt = `${classDate}T17:30`;
  if (/\baime\b/i.test(st.rules.day_focus?.["1"] ?? "")) {
    const mon = mondayOf(upcoming.start);
    if (mon > now && mon < upcoming.start) dueAt = `${fmtDate(mon)}T20:00`;
  }
  const id = `ta-hw-${classDate}`;

  const exists = st.tasks.some((t) => {
    if (t.id === id) return true;
    if (!isThinkAcademyHwTask(t)) return false;
    if (t.status === "open") {
      if (!t.due_at) return true;
      const due = parseLocal(t.due_at);
      if (isoWeek(due) === classWeek) return true;
      return Math.abs(due.getTime() - upcoming.start.getTime()) <= 4 * 86400000;
    }
    return !!t.due_at && isoWeek(parseLocal(t.due_at)) === classWeek;
  });

  return exists ? null : { classDate, dueAt };
}

/**
 * Ensures an open weekly Think Academy AIME homework task exists whenever a ThinkAcademy
 * class event falls within the next 7 days and no open AIME homework task covers that class week.
 */
export function ensureThinkAcademyWeeklyHomework(st: State, now: Date): boolean {
  const missing = findMissingThinkAcademyWeek(st, now);
  if (!missing) return false;
  const task: Task = {
    id: `ta-hw-${missing.classDate}`,
    source: "manual",
    course: "AIME",
    title: "Think Academy AIME Homework (10 problems: 2×5 spaced)",
    description: "Weekly Think Academy AIME homework: 2 spaced sessions of 5 problems each before Wednesday class.",
    category: "homework",
    task_type: "HW",
    due_at: missing.dueAt,
    cognitive_load: 5,
    llm_minutes: 90,
    estimated_minutes: 90,
    confidence: 0.9,
    recommended_45m_blocks: splitChunks(90, st.rules.block_min, st.rules.min_block_min),
    est_source: "human",
    est_why: "Think Academy weekly AIME homework (2×5 spaced)",
    logged_minutes: 0,
    status: "open",
    priority: "high",
  };
  st.tasks.push(task);
  return true;
}

export class Engine {
  cfc: CfCScheduler;
  clock: () => Date;
  onTimer: (s: State["timer"]) => void = () => {};

  constructor(public store: Store, public llm: LLMClient, clock: () => Date = () => new Date()) {
    this.cfc = CfCScheduler.fromJSON(store.state.cfc);
    this.clock = clock;
    // One rule for every edit, wherever it comes from (chat, drag, Canvas sync, settings, inbox):
    // if anything the planner reads changed, re-plan everything else around it.
    store.afterMutate = (st) => { if (planKey(st) !== st.meta.plan_key) this.replanInto(st); };
  }

  get state(): State { return this.store.state; }

  /** Called after every load/pull: adopt the synced CfC weights and handle relay-side edits. */
  afterSync(force = false): void {
    const s = this.state;
    if (s.cfc && (s.cfc.updates ?? 0) > this.cfc.updates) this.cfc = CfCScheduler.fromJSON(s.cfc);
    const now = this.clock();
    const pendingMiss = s.blocks.some((b) => b.status === "planned" && parseLocal(b.end).getTime() + 20 * 60000 < now.getTime());
    const changed = planKey(s) !== s.meta.plan_key; // e.g. Claude edited a task over MCP, or another device did
    const needsTaHw = !!findMissingThinkAcademyWeek(s, now);
    if (force || changed || s.feedback.length || s.meta.needs_replan || pendingMiss || !s.momentum || needsTaHw) {
      this.store.update((st) => {
        this.consumeFeedback(st);
        ensureThinkAcademyWeeklyHomework(st, now);
        this.replanInto(st, now);
      });
    }
  }

  private energyNow(st: State): string {
    const e = st.momentum?.energy ?? 0.6;
    return e < 0.33 ? "low" : e > 0.7 ? "high" : "med";
  }

  pace(st: State): PaceFn {
    const energy = this.energyNow(st);
    const eventDays = new Set(st.events.filter((e) => e.kind === "event" && !isPianoItem(e)).map((e) => e.start.slice(0, 10)));
    return (at, taskType, minutes, key) =>
      this.cfc.predict(at, features(at, taskType, minutes, this.cfc.paceFor(key), energy, eventDays.has(fmtDate(at))));
  }

  /** Train the CfC on feedback queued by MCP tools or other devices. */
  consumeFeedback(st: State): void {
    for (const f of st.feedback) {
      if (!(f.ai_minutes > 0 && f.real_minutes > 0)) continue;
      const at = new Date(f.at);
      const at2 = Number.isNaN(at.getTime()) ? this.clock() : at;
      this.cfc.observe(at2, features(at2, f.task_type || "HW", f.ai_minutes, this.cfc.paceFor(f.course || f.bucket),
        f.energy ?? this.energyNow(st), false), f.real_minutes / f.ai_minutes, f.course || f.bucket);
    }
    st.feedback = [];
    st.cfc = this.cfc.toJSON();
  }

  /** Close out passed blocks (hit/miss), update the baseline, then re-plan from now. */
  replanInto(st: State, now = this.clock()): { missed: Block[] } {
    st.momentum ??= emptyMomentum(now);
    const pianoTaskIds = new Set(st.tasks.filter(isPianoItem).map((t) => t.id));
    const isPianoBlock = (b: Block) => !!b.task_id && pianoTaskIds.has(b.task_id);
    const pianoBlocks = st.blocks.filter(isPianoBlock);
    st.blocks = st.blocks.filter((b) => !isPianoBlock(b));
    if (st.timer.state !== "idle" && st.timer.block_id) { // keep the block being worked on in place
      const running = st.blocks.find((b) => b.id === st.timer.block_id);
      if (running) running.locked = true;
    }
    const { missed } = reconcile(st, now);
    const res = plan(st, now, { pace: this.pace(st), newId: uid, adjust: ADJUST[st.momentum!.mode] });
    st.blocks = [...pianoBlocks, ...res.blocks.filter((b) => parseLocal(b.start) > addDays(startOfDay(now), -14))]; // trim old history
    st.meta.at_risk = res.atRisk;
    st.meta.needs_replan = false;
    st.meta.plan_key = planKey(st);
    return { missed };
  }

  replan(): void { this.store.update((st) => { this.replanInto(st); }); }

  async estimateMissing(): Promise<number> {
    const todo = this.state.tasks.filter((t) => t.status === "open" && !isPianoItem(t) && !t.estimated_minutes);
    if (!todo.length) return 0;
    // Always seed instant heuristic estimates first so the Matrix renders immediately on any browser.
    this.store.update((st) => {
      const byId = new Map(st.tasks.map((x) => [x.id, x]));
      for (const t of todo) {
        const cur = byId.get(t.id);
        if (cur) applyEstimate(cur, heuristicEstimate(cur), st.rules.block_min, st.rules.min_block_min);
      }
      this.replanInto(st);
    });
    if (this.llm.ready) await this.refineTasks(todo.map((t) => t.id));
    return todo.length;
  }

  private async refineTasks(ids: string[]): Promise<void> {
    if (!ids.length || !this.llm.ready) return;
    const idSet = new Set(ids);
    const todo = this.state.tasks.filter((t) => idSet.has(t.id) && t.status === "open" && !isPianoItem(t) && t.human_minutes == null);
    if (!todo.length) return;
    const focus = subjectFocus(this.state, this.clock());
    const refined: [string, ReturnType<typeof heuristicEstimate>][] = [];
    for (const t of todo) {
      // A failed refinement must never escape: the heuristic estimates above are already applied.
      try {
        const e = await this.llm.estimate(t, this.state.tasks, focusFor(focus, t.course));
        if (e.source === "llm") refined.push([t.id, e]);
      } catch { /* keep the heuristic estimate for this task */ }
    }
    if (refined.length) {
      this.store.update((st) => {
        const byId = new Map(st.tasks.map((x) => [x.id, x]));
        for (const [id, e] of refined) {
          const cur = byId.get(id);
          if (cur && cur.human_minutes == null) applyEstimate(cur, e, st.rules.block_min, st.rules.min_block_min);
        }
        this.replanInto(st);
      });
    }
  }

  /** Human correction from the matrix: exact override + an online CfC update. */
  correctEstimate(taskId: string, minutes: number): void {
    const now = this.clock();
    this.store.update((st) => {
      const t = st.tasks.find((x) => x.id === taskId);
      if (!t) return;
      const ai = t.llm_minutes || t.estimated_minutes;
      t.human_minutes = Math.round(minutes);
      t.est_source = "human";
      t.recommended_45m_blocks = splitChunks(t.human_minutes, st.rules.block_min, st.rules.min_block_min);
      if (ai > 0) this.cfc.observe(now, features(now, t.task_type, ai, this.cfc.paceFor(t.course), this.energyNow(st), false), minutes / ai, t.course);
      st.cfc = this.cfc.toJSON();
      this.replanInto(st, now);
    });
  }

  /** Save fresh Canvas grades (adds today's point to each course's history); the plan follows via planKey. */
  updateGrades(fresh: { course: string; score: number | null; grade: string | null }[], now = this.clock()): void {
    if (!fresh.length) return;
    this.store.update((st) => { st.grades = recordGrades(st.grades, fresh, now); });
  }

  /** Save the latest zeros / missing work. Missing work Canvas still accepts gets a make-up task right away;
   *  anything no longer flagged (turned in, regraded) drops off and its make-up task closes. */
  updateFlags(fresh: FlagIn[], now = this.clock()): { added: number; planned: number } {
    let added = 0, planned = 0;
    this.store.update((st) => {
      const old = new Map((st.flags ?? []).map((f) => [f.id, f]));
      const next: WorkFlag[] = [];
      for (const f of fresh) {
        const prev = old.get(f.id);
        const flag: WorkFlag = { ...f, status: prev?.status ?? "open", task_id: prev?.task_id, seen: fmtLocal(now) };
        // only recent missing work gets make-up time automatically; older items are just flagged
        const recent = !!f.due_at && parseLocal(f.due_at).getTime() > now.getTime() - 14 * 86400000;
        if (!prev) { added++; if (f.kind === "missing" && f.can_submit && recent) { this.makeupInto(st, flag, now); planned++; } }
        next.push(flag);
        old.delete(f.id);
      }
      for (const gone of old.values()) { // fixed on Canvas: close its make-up task
        const t = gone.task_id ? st.tasks.find((x) => x.id === gone.task_id) : undefined;
        if (t && t.status === "open") t.status = "done";
      }
      // Clean up any legacy redo tasks (there are no redo assignments).
      st.tasks = st.tasks.filter((t) => !(t.source === "makeup" && t.title.startsWith("Redo: ")));
      st.flags = next.filter((f) => f.kind !== "zero");
    });
    return { added, planned };
  }

  /** Add a make-up task for a flagged missing assignment, due in two days, so the planner fits it in first. */
  private makeupInto(st: State, f: WorkFlag, now: Date): void {
    const id = `makeup-${f.id}`;
    if (!st.tasks.some((t) => t.id === id)) {
      const due = addDays(startOfDay(now), 2); due.setHours(21, 0);
      const cat = classify(f.title);
      const t: Task = { id, source: "makeup", course: f.course, title: `Make up: ${f.title}`,
        description: `Missing on Canvas (${f.points} pts). Turn it in late.`,
        category: cat, task_type: TASK_TYPE[cat], points: f.points, due_at: fmtLocal(due), cognitive_load: 3, llm_minutes: 0,
        estimated_minutes: 0, human_minutes: null, confidence: 0, recommended_45m_blocks: [], est_source: "heuristic", logged_minutes: 0, status: "open" };
      applyEstimate(t, heuristicEstimate(t), st.rules.block_min, st.rules.min_block_min);
      st.tasks.push(t);
    } else {
      const t = st.tasks.find((x) => x.id === id)!;
      t.status = "open";
    }
    f.status = "planned";
    f.task_id = id;
  }

  planMakeup(flagId: string): void {
    this.store.update((st) => { const f = st.flags?.find((x) => x.id === flagId); if (f) this.makeupInto(st, f, this.clock()); });
  }

  /** Take a planned make-up back off the plan (the flag stays). */
  unplanMakeup(flagId: string): void {
    this.store.update((st) => {
      const f = st.flags?.find((x) => x.id === flagId);
      if (!f) return;
      if (f.task_id) st.tasks = st.tasks.filter((t) => t.id !== f.task_id);
      f.task_id = undefined;
      f.status = "open";
    });
  }

  /** Hide a flag (excused, can't be made up). Its make-up task goes too. */
  dismissFlag(flagId: string): void {
    this.store.update((st) => {
      const f = st.flags?.find((x) => x.id === flagId);
      if (!f) return;
      f.status = "dismissed";
      if (f.task_id) st.tasks = st.tasks.filter((t) => t.id !== f.task_id);
      f.task_id = undefined;
    });
  }

  /** A draft (never sent automatically) asking the teacher about late/missing work. */
  draftTeacherEmail(flagId: string): Draft | null {
    const f = this.state.flags?.find((x) => x.id === flagId);
    if (!f) return null;
    const what = `I didn't turn in “${f.title}”`;
    return this.addDraft({ to: `${f.course} teacher`, subject: `${f.course}: ${f.title}`, reason: `missing work in ${f.course}`,
      body: `Hi,\n\n${what}${f.due_at ? ` (due ${parseLocal(f.due_at).toLocaleDateString("en-US", { month: "short", day: "numeric" })})` : ""}. Could I still turn it in for partial credit? If so, when would you need it by?\n\nThank you,\n` });
  }

  /** Set (or clear) the goal for one class; below-goal classes get more time and weekly review. */
  setGradeTarget(course: string, target: number | null, now = this.clock()): { ok: boolean; text: string } {
    const grades = this.state.grades ?? [];
    const hit = matchCourse(grades, course);
    if (!hit) return { ok: false, text: grades.length ? `I couldn't find a class called “${course}”.` : "I don't have your grades yet. Tap Sync Canvas first." };
    this.store.update((st) => { const g = st.grades?.find((x) => x.course === hit.course); if (g) g.target = target; });
    const f = subjectFocus(this.state, now).find((x) => x.course === hit.course);
    if (!f) return { ok: true, text: `${hit.course}: goal saved.` };
    return { ok: true, text: f.reviewMin
      ? `${hit.course}: goal ${f.target}%. You're at ${f.score}%, so I added ${f.reviewMin} min of review a week and give its homework ${Math.round((f.boost - 1) * 100)}% more time.`
      : `${hit.course}: goal ${f.target}%. You're at ${f.score}%, which already meets it.` };
  }

  setGradeIgnore(course: string, ignore: boolean): void {
    this.store.update((st) => { const g = st.grades?.find((x) => x.course === course); if (g) g.ignore = ignore; });
  }

  setTaskLoad(taskId: string, load: number): void {
    this.store.update((st) => { const t = st.tasks.find((x) => x.id === taskId); if (t) t.cognitive_load = load; this.replanInto(st); });
  }

  /** Set whether a task is done in class (`classwork`) or at home (`homework`) and replan. */
  setTaskWorkMode(taskId: string, mode: WorkMode): void {
    const t = this.state.tasks.find((x) => x.id === taskId);
    if (!t) return;
    const now = this.clock();
    this.manual(`${mode === "classwork" ? "Mark classwork" : "Mark homework"}: ${t.title}`, (st) => {
      const tk = st.tasks.find((x) => x.id === taskId);
      if (!tk) return;
      tk.work_mode = mode;
      if (mode === "classwork") {
        st.blocks = st.blocks.filter((b) => !(b.task_id === taskId && b.status === "planned" && !b.locked && parseLocal(b.end) > now));
      }
    });
  }

  /** Set explicit priority (`high` / `normal` / `low`) for a task and replan. */
  setTaskPriority(taskId: string, priority: "high" | "normal" | "low"): void {
    const t = this.state.tasks.find((x) => x.id === taskId);
    if (!t) return;
    this.manual(`Set priority (${priority}): ${t.title}`, (st) => {
      const tk = st.tasks.find((x) => x.id === taskId);
      if (tk) tk.priority = priority;
    });
  }

  /** Toggle strict `do_today` on a task and replan immediately. */
  setTaskDoToday(taskId: string, doToday: boolean): void {
    const t = this.state.tasks.find((x) => x.id === taskId);
    if (!t) return;
    const pinDate = fmtDate(this.clock());
    this.manual(`${doToday ? "Do today" : "Unpin from today"}: ${t.title}`, (st) => {
      const tk = st.tasks.find((x) => x.id === taskId);
      if (!tk) return;
      tk.do_today = doToday;
      if (doToday) tk.do_today_date = pinDate; else delete tk.do_today_date;
    });
  }

  /** Move a task to a Priority Matrix quadrant by updating its importance (`priority`) & urgency (`do_today`) and replanning. */
  moveTaskToQuadrant(taskId: string, quadrant: "do" | "schedule" | "quick" | "later"): void {
    const t = this.state.tasks.find((x) => x.id === taskId);
    if (!t) return;
    const map: Record<"do" | "schedule" | "quick" | "later", { priority: "high" | "low"; doToday: boolean; label: string }> = {
      do: { priority: "high", doToday: true, label: "Do now" },
      schedule: { priority: "high", doToday: false, label: "Plan it" },
      quick: { priority: "low", doToday: true, label: "Quick" },
      later: { priority: "low", doToday: false, label: "Later" },
    };
    const next = map[quadrant];
    const pinDate = fmtDate(this.clock());
    this.manual(`Move to ${next.label}: ${t.title}`, (st) => {
      const tk = st.tasks.find((x) => x.id === taskId);
      if (!tk) return;
      tk.priority = next.priority;
      tk.do_today = next.doToday;
      if (next.doToday) tk.do_today_date = pinDate; else delete tk.do_today_date;
    });
  }

  /** Apply a batch update across multiple selected tasks (e.g. from Matrix multi-select) and replan once. */
  batchUpdateTasks(
    ids: string[],
    patch: { priority?: "high" | "normal" | "low"; do_today?: boolean; done?: boolean },
  ): number {
    const idSet = new Set(ids);
    const matches = this.state.tasks.filter((t) => idSet.has(t.id) && t.status === "open");
    if (!matches.length) return 0;
    const now = this.clock();
    this.manual(`Update ${matches.length} task${matches.length === 1 ? "" : "s"}`, (st) => {
      for (const tk of st.tasks) {
        if (!idSet.has(tk.id) || tk.status !== "open") continue;
        if (patch.priority) tk.priority = patch.priority;
        if (patch.do_today !== undefined) {
          tk.do_today = patch.do_today;
          if (patch.do_today) tk.do_today_date = fmtDate(now); else delete tk.do_today_date;
        }
        if (patch.done) {
          tk.status = "done";
          st.blocks = st.blocks.filter((b) => !(b.task_id === tk.id && b.status === "planned" && parseLocal(b.end) > now));
        }
      }
    });
    return matches.length;
  }

  /** Apply free-model Matrix distillation updates across selected open tasks in one replan. */
  applyMatrixDistill(items: {
    task_id: string;
    quadrant?: "do" | "schedule" | "quick" | "later";
    priority: "high" | "normal" | "low";
    do_today: boolean;
    est_minutes: number;
    cognitive_load: number;
    first_step?: string;
  }[]): number {
    const byId = new Map(items.map((it) => [it.task_id, it]));
    let changed = 0;
    this.manual(`AI Distill (${items.length} task${items.length === 1 ? "" : "s"})`, (st) => {
      const quadMap: Record<"do" | "schedule" | "quick" | "later", { priority: "high" | "low"; doToday: boolean }> = {
        do: { priority: "high", doToday: true },
        schedule: { priority: "high", doToday: false },
        quick: { priority: "low", doToday: true },
        later: { priority: "low", doToday: false },
      };
      for (const tk of st.tasks) {
        if (tk.status !== "open") continue;
        const patch = byId.get(tk.id);
        if (!patch) continue;
        changed++;
        // Honor the model's quadrant exactly like moveTaskToQuadrant when present;
        // otherwise fall back to the item's explicit priority/do_today.
        const quad = patch.quadrant && patch.quadrant in quadMap ? quadMap[patch.quadrant] : null;
        tk.priority = quad ? quad.priority : patch.priority;
        tk.do_today = quad ? quad.doToday : patch.do_today;
        if (tk.do_today) tk.do_today_date = fmtDate(this.clock()); else delete tk.do_today_date;
        tk.cognitive_load = Math.max(1, Math.min(5, Math.round(patch.cognitive_load)));
        if (patch.est_minutes >= 5 && Number.isFinite(patch.est_minutes)) {
          const mins = Math.max(5, Math.min(480, Math.round(patch.est_minutes)));
          if (tk.human_minutes == null) {
            // No human override yet: the distilled estimate becomes the AI estimate
            // (never human_minutes — that field is reserved for the student's own numbers).
            // CfC is NOT trained here: both `mins` and the prior AI estimate are model
            // guesses, so observing `mins / ai` would self-reinforce the model's own
            // pace bias. CfC trains only on human corrections (correctEstimate) and
            // actual completed sessions (finishSession / completeBlock).
            tk.llm_minutes = mins;
            tk.estimated_minutes = mins;
            tk.est_source = "llm";
            tk.recommended_45m_blocks = splitChunks(mins, st.rules.block_min, st.rules.min_block_min);
          } else {
            // Preserve the human estimate untouched, and never train CfC on a guessed
            // est_minutes here: the human number is ground truth, the guess is not.
            tk.est_source = "human";
          }
        }
        if (patch.first_step?.trim()) {
          tk.first_step = patch.first_step.trim().slice(0, 240);
          tk.first_step_done = false;
        }
      }
    });
    return changed;
  }

  /** Apply free-model Homework distillation (estimate, load, first step, ordered steps) and replan. */
  applyHomeworkDistill(
    taskId: string,
    res: { est_minutes: number; cognitive_load: number; first_step: string; steps: { title: string; minutes: number; load: number }[] },
  ): void {
    const t = this.state.tasks.find((x) => x.id === taskId);
    if (!t) return;
    this.manual(`Distill HW: ${t.title}`, (st) => {
      const tk = st.tasks.find((x) => x.id === taskId);
      if (!tk) return;
      if (res.est_minutes >= 5 && Number.isFinite(res.est_minutes)) {
        const mins = Math.max(5, Math.min(480, Math.round(res.est_minutes)));
        if (tk.human_minutes == null) {
          // Record the new AI estimate only — never train CfC on `mins / ai`:
          // both sides are model guesses. CfC trains on human corrections and
          // actual completed sessions only (see applyMatrixDistill).
          tk.llm_minutes = mins;
          tk.estimated_minutes = mins;
          tk.est_source = "llm";
          tk.recommended_45m_blocks = splitChunks(mins, st.rules.block_min, st.rules.min_block_min);
        } else {
          tk.est_source = "human";
        }
      }
      tk.cognitive_load = Math.max(1, Math.min(5, Math.round(res.cognitive_load)));
      if (res.steps?.length) {
        // Clamp + dedupe (case-insensitive on title) so re-distilling never grows
        // or duplicates the step list; done steps are kept first, then new open steps.
        const seen = new Set<string>();
        const clean = (s: { title: string; minutes: number; load: number; done?: boolean }) => {
          const title = (s.title ?? "").trim().slice(0, 200);
          if (!title) return null;
          const key = title.toLowerCase();
          if (seen.has(key)) return null;
          seen.add(key);
          const minutes = Number.isFinite(s.minutes) ? Math.max(5, Math.min(240, Math.round(s.minutes))) : 15;
          const load = Number.isFinite(s.load) ? Math.max(1, Math.min(5, Math.round(s.load))) : Math.max(1, Math.min(5, Math.round(tk.cognitive_load ?? 3)));
          return { ...s, title, minutes, load };
        };
        const doneSteps = (tk.steps ?? []).filter((s) => s.done).map(clean).filter((s): s is NonNullable<typeof s> => !!s);
        const fresh = res.steps.slice(0, 8).map(clean).filter((s): s is NonNullable<typeof s> => !!s);
        // Cap total steps (done + fresh) so repeated distills stay bounded.
        tk.steps = [...doneSteps, ...fresh].slice(0, 12);
      }
      const nextStep = tk.steps?.find((s) => !s.done);
      tk.first_step = res.first_step?.trim()?.slice(0, 300) || (nextStep ? `${nextStep.title} (${nextStep.minutes} min)` : tk.first_step);
      tk.first_step_done = false;
    });
  }

  /** Apply a probability threshold (0..1) from the Classwork Probability Matrix to open tasks. */
  applyClassworkThreshold(threshold: number, setRestHomework = false): { classwork: number; homework: number } {
    const now = this.clock();
    const evals = rankClasswork(this.state, now, this.state.tasks.filter((t) => t.status === "open" && !isPianoItem(t)));
    const cwIds = new Set<string>();
    const hwIds = new Set<string>();
    for (const ev of evals) {
      if (ev.prob >= threshold) cwIds.add(ev.task.id);
      else if (setRestHomework) hwIds.add(ev.task.id);
    }
    this.manual(`Classwork selection (>= ${Math.round(threshold * 100)}%)`, (st) => {
      for (const tk of st.tasks) {
        if (cwIds.has(tk.id)) tk.work_mode = "classwork";
        else if (hwIds.has(tk.id)) tk.work_mode = "homework";
      }
      st.blocks = st.blocks.filter((b) => !(b.task_id && cwIds.has(b.task_id) && b.status === "planned" && !b.locked && parseLocal(b.end) > now));
    });
    return { classwork: cwIds.size, homework: hwIds.size };
  }

  /** Clear a day so the student can build it manually.
   * Removes planned non-piano blocks (never done or piano), adds date to manual_days,
   * and clears legacy "Day cleared" blackout events. Undo works via this.manual(). */
  clearDay(date: string, opts?: { includePinned?: boolean }): { cleared: number; keptPinned: number } {
    if (!realDate(date)) return { cleared: 0, keptPinned: 0 };
    const includePinned = !!opts?.includePinned;
    let cleared = 0;
    let keptPinned = 0;
    this.manual(`Clear ${date}`, (st) => {
      const blocksOnDate = st.blocks.filter((b) => !b.deleted_at && b.date === date && b.status === "planned" && !isPianoItem(b));
      cleared = blocksOnDate.filter((b) => !b.locked || includePinned).length;
      keptPinned = blocksOnDate.filter((b) => b.locked && !includePinned).length;
      st.blocks = st.blocks.filter((b) => !(
        !b.deleted_at &&
        b.date === date &&
        b.status === "planned" &&
        (!b.locked || includePinned) &&
        !isPianoItem(b)
      ));
      st.rules.manual_days = [...new Set([...(st.rules.manual_days ?? []), date])].sort();
      st.events = clearLegacyDayClearedEvents(st.events, date);
    });
    return { cleared, keptPinned };
  }

  /** Remove a day from manual_days so auto-scheduling resumes (undoable via this.manual()). */
  resumeAutoDay(date: string): void {
    if (!realDate(date)) return;
    this.manual(`Resume auto-plan ${date}`, (st) => {
      const next = (st.rules.manual_days ?? []).filter((d) => d !== date);
      if (next.length) st.rules.manual_days = next;
      else delete st.rules.manual_days;
      st.events = clearLegacyDayClearedEvents(st.events, date);
    });
  }

  /** Copy non-deleted, non-piano study blocks from fromDate to toDate.
   * Preserves order & duration. Falls back to findAutoSlot if same-clock-time is occupied.
   * Marks toDate in rules.manual_days (single this.manual call so one Undo reverts the whole copy!). */
  copyDayBlocks(fromDate: string, toDate: string): { copied: number; skipped: number; error?: string } {
    if (!realDate(fromDate) || !realDate(toDate)) {
      return { copied: 0, skipped: 0, error: "Pick valid source and destination dates." };
    }
    if (fromDate === toDate) {
      return { copied: 0, skipped: 0, error: "Source and destination dates must be different." };
    }
    const pickFrom = (st: State) => st.blocks
      .filter((b) => !b.deleted_at && b.date === fromDate && b.status !== "missed" && !isPianoItem(b))
      .sort((a, b) => a.start.localeCompare(b.start));
    if (!pickFrom(this.state).length) {
      return { copied: 0, skipped: 0 };
    }
    const now = this.clock();
    let copied = 0;
    let skipped = 0;
    this.manual(`Copy day ${fromDate} → ${toDate}`, (st) => {
      const fromBlocks = pickFrom(st);
      if (!fromBlocks.length) return;
      st.events = clearLegacyDayClearedEvents(st.events, toDate);
      st.rules.manual_days = [...new Set([...(st.rules.manual_days ?? []), toDate])].sort();
      const pushCopy = (b: Block, startHM: string, endHM: string, quiet: boolean) => {
        st.blocks.push({
          id: uid(),
          ...spanOf(toDate, startHM, endHM),
          kind: b.kind,
          ...(b.task_id ? { task_id: b.task_id } : {}),
          bucket: b.bucket,
          title: b.title,
          load: b.load,
          quiet,
          ...(b.habit ? { habit: b.habit } : {}),
          locked: true,
          status: "planned",
          updated_at: Date.now(),
        });
        copied++;
      };
      for (const b of fromBlocks) {
        const dur = Math.max(5, minutesOf(b));
        const startHM = b.start.slice(11);
        const endHM = hmAdd(startHM, dur);
        const check = endHM ? checkRange(st, toDate, startHM, endHM) : null;
        if (endHM && parseLocal(`${toDate}T${startHM}`) >= now && parseLocal(`${toDate}T${endHM}`) > now && check && !check.error && !check.overlaps.length) {
          pushCopy(b, startHM, endHM, b.quiet);
          continue;
        }
        const slot = findAutoSlot(st, toDate, dur, {
          goal: b.kind === "bucket" && b.bucket !== SCHOOL ? b.bucket : undefined,
          taskId: b.task_id,
          kind: "study",
          now,
        });
        if ("error" in slot) {
          skipped++;
          continue;
        }
        pushCopy(b, slot.start, slot.end, slot.quiet);
      }
    });
    return { copied, skipped };
  }

  markDone(taskId: string, done = true): void {
    this.store.update((st) => {
      const t = st.tasks.find((x) => x.id === taskId);
      if (t?.review_gap && done && t.status === "open") this.queueReview(st, t, false);
      if (t?.review_gap && !done) st.tasks = st.tasks.filter((x) => x.id !== `rev-${t.id}`); // undo takes its follow-up back
      if (t) t.status = done ? "done" : "open";
      if (done) { // done work gives its future slots back right away, so the replan below reassigns them on the spot
        const now = this.clock();
        st.blocks = st.blocks.filter((b) => !(b.task_id === taskId && b.status === "planned" && parseLocal(b.end) > now));
      }
      this.replanInto(st);
    });
  }

  /** Plan the next look at something: from memory first, spaced wider each time it sticks.
   *  shortcut: reviews ticked off by another AI app (server side) end the chain. */
  private queueReview(st: State, of: { id: string; course: string; title: string; review_gap?: number }, shaky: boolean): void {
    const now = this.clock(), id = `rev-${of.id}`;
    const gap = nextReviewGap(st, now, of.course, of.review_gap, shaky);
    if (gap == null || st.tasks.some((x) => x.id === id)) return;
    st.tasks.push({
      id, source: "manual", course: of.course, title: of.title.startsWith("Review") ? of.title : `Review: ${of.title}`,
      category: "quiz", task_type: "Quiz", due_at: fmtLocal(addDays(now, gap)).slice(0, 11) + "21:00", review_gap: gap,
      first_step: "Write what you remember before opening your notes", cognitive_load: 3, llm_minutes: 20, estimated_minutes: 20,
      confidence: 0.85, recommended_45m_blocks: [20], est_source: "human", logged_minutes: 0, status: "open",
    });
  }

  /** Check if moving a block conflicts with protected time, and how many minutes would fit before it. */
  previewMoveConflict(id: string, date: string, startHM: string): { reason: string; fitMin: number } | null {
    const b = this.state.blocks.find((x) => x.id === id);
    if (!b) return null;
    const dur = (parseLocal(b.end).getTime() - parseLocal(b.start).getTime()) / 60000;
    const s = parseLocal(`${date}T${startHM}`);
    const e = new Date(s.getTime() + dur * 60000);
    const err = validateBlock(this.state.rules, this.state.events, fmtLocal(s), fmtLocal(e));
    if (!err) return null;
    const [ws, we] = studyWindow(this.state.rules, s);
    let fitMin = 0;
    if (s >= ws && s < we) {
      let maxEnd = we.getTime();
      for (const f of fixedSpans(this.state.rules, s, this.state.events)) {
        if (isHiddenHold(f)) continue;
        if (s >= f.s && s < f.e) { maxEnd = s.getTime(); break; }
        if (f.s > s && f.s.getTime() < maxEnd) maxEnd = f.s.getTime();
      }
      const fit = Math.floor((maxEnd - s.getTime()) / 60000);
      if (fit >= 15 && fit < dur) fitMin = fit;
    }
    return { reason: err, fitMin };
  }

  /** Manual drag/drop or edit of a block; locked so the planner respects it. */
  moveBlock(id: string, date: string, startHM: string, opts?: { durationMin?: number }): string | null {
    const b = this.state.blocks.find((x) => x.id === id);
    if (!b || b.deleted_at || b.status === "done") return "block not found";
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !/^\d{2}:\d{2}$/.test(startHM)) return "Pick a valid date and time.";
    const probeS = parseLocal(`${date}T${startHM}`);
    const probeDur = opts?.durationMin && opts.durationMin > 0 ? opts.durationMin
      : (parseLocal(b.end).getTime() - parseLocal(b.start).getTime()) / 60000;
    if (!Number.isFinite(probeS.getTime()) || !(probeDur > 0)) return "Pick a valid date and time.";
    const probeErr = validateBlock(this.state.rules, this.state.events, fmtLocal(probeS), fmtLocal(new Date(probeS.getTime() + probeDur * 60000)));
    if (probeErr) return probeErr;
    const dur = opts?.durationMin && opts.durationMin > 0
      ? opts.durationMin
      : (parseLocal(b.end).getTime() - parseLocal(b.start).getTime()) / 60000;
    const s = parseLocal(`${date}T${startHM}`);
    const e = new Date(s.getTime() + dur * 60000);
    const err = validateBlock(this.state.rules, this.state.events, fmtLocal(s), fmtLocal(e));
    if (err === "block must start and end on the same day") return err;
    this.manual(`Move ${b.title}`, (st) => {
      st.events = clearHiddenHolds(st.events, s, e);
      const x = st.blocks.find((y) => y.id === id);
      if (x) Object.assign(x, { date, start: fmtLocal(s), end: fmtLocal(e), locked: true, updated_at: Date.now() });
    });
    return null;
  }

  /** A calendar edit by hand, undoable like a chat change. */
  private manual(label: string, fn: (s: State) => void): void {
    const before = structuredClone(this.state);
    this.store.update((s) => { fn(s); this.replanInto(s); });
    this.pushUndo(before, label, { manual: true });
  }

  /** Insert made blocks/events (shared by addAutoBlock/addBlock): study blocks are pinned, others are events. */
  private insertBlocks(
    made: { id: string; quiet: boolean; date: string; start: string; end: string; updated_at: number }[],
    kind: "study" | "busy" | "event", title: string, task: Task | undefined,
    goal: { key: string; name: string; load?: number } | undefined,
  ): void {
    this.manual(`Add ${title || task?.title || goal?.name || "block"}`, (s) => {
      for (const m of made) {
        const { date, quiet, ...when } = m;
        if (kind !== "study") { s.events.push({ ...when, title: title || (kind === "event" ? "Event" : "Busy"), kind: kind === "event" ? "event" : "blackout" }); continue; }
        s.events = clearHiddenHolds(s.events, parseLocal(when.start), parseLocal(when.end));
        s.blocks.push({ ...when, date, quiet, locked: true, status: "planned",
          ...(task ? { kind: "task" as const, task_id: task.id, bucket: SCHOOL, title: title || `${task.course}: ${task.title}`, load: task.cognitive_load }
            : { kind: "bucket" as const, bucket: goal?.key ?? SCHOOL, title: title || goal?.name || "Study", load: goal?.load ?? 3 }) });
      }
    });
  }

  /** Place a block automatically by duration without requiring manual start/end times. */
  addAutoBlock(spec: { kind: "study" | "busy" | "event"; title?: string; goal?: string; taskId?: string; dates: string[]; durationMin: number }): string | null {
    const dates = [...new Set(spec.dates)].sort();
    if (!dates.length) return "Pick a date.";
    const dur = Math.round(spec.durationMin);
    if (!Number.isFinite(dur) || dur < 5) return "Duration must be at least 5 minutes.";
    const title = (spec.title ?? "").trim().slice(0, 80);
    const task = spec.taskId ? this.state.tasks.find((t) => t.id === spec.taskId) : undefined;
    const goal = this.state.buckets.find((b) => b.key === spec.goal);
    if (isPianoItem({ title: task ? task.title : title, course: task?.course })) return "Piano isn't planned here, so it can't be added.";
    const now = this.clock();
    const planned: { date: string; start: string; end: string; quiet: boolean }[] = [];
    for (const d of dates) {
      const slot = findAutoSlot(this.state, d, dur, { goal: spec.goal, taskId: spec.taskId, kind: spec.kind, now });
      if ("error" in slot) return slot.error;
      planned.push({ date: d, start: slot.start, end: slot.end, quiet: slot.quiet });
    }
    const made = planned.map((p) => ({ id: uid(), quiet: p.quiet, ...spanOf(p.date, p.start, p.end), updated_at: Date.now() }));
    this.insertBlocks(made, spec.kind, title, task, goal);
    return null;
  }

  /** Add the student's own block on one or more days: study (pinned) or time kept free (event/blackout). */
  addBlock(spec: { kind: "study" | "busy" | "event"; title?: string; goal?: string; taskId?: string; dates: string[]; start: string; end: string }): string | null {
    const dates = [...new Set(spec.dates)].sort();
    if (!dates.length) return "Pick a date.";
    for (const d of dates) {
      const c = checkRange(this.state, d, spec.start, spec.end);
      if (c.error) return c.error;
      if (parseLocal(`${d}T${spec.end}`) <= this.clock()) return "That time has already passed.";
    }
    const title = (spec.title ?? "").trim().slice(0, 80);
    const task = spec.taskId ? this.state.tasks.find((t) => t.id === spec.taskId) : undefined;
    const goal = this.state.buckets.find((b) => b.key === spec.goal);
    if (isPianoItem({ title: task ? task.title : title, course: task?.course })) return "Piano isn't planned here, so it can't be added.";
    const made = dates.map((d) => ({ id: uid(), quiet: false, ...spanOf(d, spec.start, spec.end), updated_at: Date.now() }));
    this.insertBlocks(made, spec.kind, title, task, goal);
    return null;
  }

  /** Change anything about a block. It is pinned, unless `pinned: false` hands it back to the planner. */
  editBlock(id: string, patch: { title?: string; date?: string; start?: string; end?: string; goal?: string; taskId?: string; pinned?: boolean }): string | null {
    const cur = this.state.blocks.find((x) => x.id === id);
    if (!cur) return "That block was just re-planned. Open it again.";
    const when = spanOf(patch.date ?? cur.date, patch.start ?? cur.start.slice(11), patch.end ?? cur.end.slice(11));
    const c = checkRange(this.state, when.date, when.start.slice(11), when.end.slice(11), new Set([id]));
    if (c.error) return c.error;
    if (when.start !== cur.start && parseLocal(when.end) <= this.clock()) return "That time has already passed.";
    const task = patch.taskId ? this.state.tasks.find((t) => t.id === patch.taskId) : undefined;
    const goal = patch.goal ? this.state.buckets.find((b) => b.key === patch.goal) : undefined;
    const title = patch.title?.trim().slice(0, 80);
    const next: Block = { ...cur, ...when, locked: patch.pinned ?? true, updated_at: Date.now() };
    if (task) Object.assign(next, { kind: "task", task_id: task.id, bucket: SCHOOL, title: `${task.course}: ${task.title}`, load: task.cognitive_load });
    else if (goal && (goal.key !== cur.bucket || cur.task_id)) { delete next.task_id; delete next.habit; Object.assign(next, { kind: "bucket", bucket: goal.key, title: goal.name, load: goal.load }); }
    if (title) next.title = title;
    if (isPianoItem(next)) return "Piano isn't planned here, so it can't be used as a name.";
    this.manual(`Edit ${cur.title}`, (s) => {
      s.events = clearHiddenHolds(s.events, parseLocal(when.start), parseLocal(when.end));
      // the relay may have re-planned meanwhile: the student's version replaces or rejoins the plan
      const i = s.blocks.findIndex((x) => x.id === id);
      if (i >= 0) s.blocks[i] = structuredClone(next); else if (next.locked) s.blocks.push(structuredClone(next));
    });
    return null;
  }

  /** Change an event or protected time. */
  editEvent(id: string, patch: { title?: string; kind?: "event" | "blackout"; start?: string; end?: string }): string | null {
    const cur = this.state.events.find((x) => x.id === id);
    if (!cur) return "That event is no longer there.";
    const next = { ...cur, ...patch, title: patch.title?.trim().slice(0, 80) || cur.title, updated_at: Date.now() };
    const s0 = parseLocal(next.start), e0 = parseLocal(next.end);
    if (!(s0.getTime() > 0) || !(e0.getTime() > 0)) return "Pick a start and an end time.";
    if (e0 <= s0) return "The end has to be after the start.";
    if (isPianoItem(next)) return "Piano isn't planned here, so it can't be used as a name.";
    this.manual(`Edit ${cur.title}`, (s) => {
      const i = s.events.findIndex((x) => x.id === id);
      if (i >= 0) s.events[i] = structuredClone(next); else s.events.push(structuredClone(next));
    });
    return null;
  }

  /** Put all remaining work for one task on `date` (inside `window` if given), as kept blocks. */
  scheduleTaskOn(taskId: string, date: string, window: string | null, now = this.clock()): { placed: number; short: number } {
    const st = this.state;
    const t = st.tasks.find((x) => x.id === taskId);
    if (!t || isPianoItem(t)) return { placed: 0, short: 0 };
    const r = st.rules;
    const lockedElsewhere = st.blocks.filter((b) => b.task_id === taskId && b.locked && b.date !== date && b.status === "planned")
      .reduce((m, b) => m + (parseLocal(b.end).getTime() - parseLocal(b.start).getTime()) / 60000, 0);
    const need = Math.max(0, (t.human_minutes ?? t.estimated_minutes) - t.logged_minutes - lockedElsewhere);
    const chunks = splitChunks(need, r.block_min, r.min_block_min);
    const ranges: Record<string, [number, number]> = { morning: [360, 720], afternoon: [720, 1110], evening: [1110, 1439] };
    const [lo, hi] = window ? ranges[window] ?? [0, 1439] : [0, 1439];
    const day = parseLocal(`${date}T00:00`);
    // Respect the goal restrictions the planner itself obeys: an AIME/Think Academy task
    // counts toward AIME, so goal_days/goal_windows bind it here too.
    const goalKey = isThinkAcademyOrAIME(t) ? "AIME" : null;
    const allowedDays = goalKey ? r.goal_days?.[goalKey] : undefined;
    if (allowedDays?.length && !allowedDays.includes(isoDow(day))) return { placed: 0, short: Math.round(need) };
    const allowedWindows = goalKey ? r.goal_windows?.[goalKey] : undefined;
    const winLo = allowedWindows?.length ? Math.min(...allowedWindows.map((w) => ranges[w]?.[0] ?? 0)) : lo;
    const winHi = allowedWindows?.length ? Math.max(...allowedWindows.map((w) => ranges[w]?.[1] ?? 1439)) : hi;
    const effLo = Math.max(lo, winLo), effHi = Math.min(hi, winHi);
    if (effHi - effLo < r.min_block_min) return { placed: 0, short: Math.round(need) };
    const usedDays = new Set(st.blocks.filter((b) => b.task_id === t.id && b.date !== date && b.status === "planned").map((b) => b.date));
    if (goalKey === "AIME" && !aimeGapOk(date, usedDays, 1)) return { placed: 0, short: Math.round(need) };
    const busy: [Date, Date][] = st.blocks.filter((b) => b.date === date && b.task_id !== taskId && (b.locked || b.status === "done"))
      .map((b) => [parseLocal(b.start), parseLocal(b.end)]);
    const placed: Block[] = [];
    for (const len of chunks) {
      const iv = freeIntervals(r, day, st.events, busy, now).find((x) => {
        const s0 = Math.max(x.s.getHours() * 60 + x.s.getMinutes(), effLo), e0 = Math.min(x.e.getHours() * 60 + x.e.getMinutes(), effHi);
        return e0 - s0 >= len;
      });
      if (!iv) break;
      const s = atMin(day, Math.max(iv.s.getHours() * 60 + iv.s.getMinutes(), effLo));
      const e = new Date(s.getTime() + len * 60000);
      busy.push([s, new Date(e.getTime() + r.break_min * 60000)]);
      placed.push({ id: uid(), date, start: fmtLocal(s), end: fmtLocal(e), kind: "task", task_id: t.id, bucket: SCHOOL,
        title: `${t.course}: ${t.title}`, load: t.cognitive_load, quiet: false, locked: true, status: "planned" });
    }
    const mins = placed.reduce((m, b) => m + (parseLocal(b.end).getTime() - parseLocal(b.start).getTime()) / 60000, 0);
    if (placed.length) {
      this.store.update((s) => {
        s.blocks = s.blocks.filter((b) => !(b.task_id === taskId && b.status === "planned" && (!b.locked || b.date === date))).concat(placed);
        this.replanInto(s, now);
      });
    }
    return { placed: Math.round(mins), short: Math.max(0, Math.round(need - mins)) };
  }

  /** Put several pieces of work on the calendar as kept blocks (see planWork.ts). Each piece is
   *  broken into ordered steps first: by the model from the assignment's directions, or a template. */
  async planWork(items: WorkItem[], date: string | null, window: string | null, now = this.clock(), override = false): Promise<WorkPlan> {
    const { pieces, tasks } = resolveWork(this.state, items, uid);
    const minStep = this.state.rules.min_block_min;
    await Promise.all(pieces.map(async (p) => {
      if (p.steps) return;
      const subject = p.task ?? { course: p.bucket ?? "", title: p.title, category: "homework" as const };
      p.steps = (await this.llm.breakDown(subject, p.minutes, p.load, minStep)).steps;
    }));
    const plan = schedulePieces(this.state, pieces, tasks, { date, window, override }, now, uid);
    if (plan.blocks.length) {
      const replaced = new Set(plan.replaces);
      this.store.update((s) => {
        for (const t of plan.tasks) if (plan.blocks.some((b) => b.task_id === t.id)) s.tasks.push({ ...t, steps: plan.steps[t.id] });
        for (const t of s.tasks) {
          if (!plan.steps[t.id] || plan.tasks.some((x) => x.id === t.id)) continue;
          // keep the steps already finished, then the plan's
          t.steps = [...(t.steps ?? []).filter((x) => x.done), ...plan.steps[t.id].filter((x) => !x.done)];
        }
        s.blocks = s.blocks.filter((b) => !(b.task_id && replaced.has(b.task_id) && b.status === "planned")).concat(plan.blocks);
        this.replanInto(s, now);
      });
    }
    return plan;
  }

  /** Put one saved assignment on the calendar; its title is a name, never read as a message. */
  async planTask(id: string): Promise<string> {
    const t = this.state.tasks.find((x) => x.id === id);
    if (!t) return "That assignment is gone.";
    const before = structuredClone(this.state);
    const plan = await this.planWork([{ what: t.title, taskId: id }], null, null);
    if (!plan.blocks.length) return ["No free time for that in the next 7 days", ...plan.notes].join(". ") + ".";
    this.pushUndo(before, `Plan ${t.title}`);
    return ["On your calendar:", ...plan.lines, ...plan.notes].join(" ");
  }

  /** Make `first` come before `then` on a day by swapping their slots (both become kept). */
  orderBlocks(first: string, then: string, date: string, now = this.clock()): { ok: boolean; text: string } {
    const st = this.state;
    const find = (q: string) => {
      const { key, task } = resolveTarget(q, st.buckets, openTasks(st));
      return st.blocks.filter((b) => b.date === date && b.status === "planned" && parseLocal(b.end) > now
        && (key ? b.kind === "bucket" && b.bucket === key : !!task && b.task_id === task.id)).sort((x, y) => x.start.localeCompare(y.start))[0];
    };
    const a = find(first), b = find(then);
    if (!a || !b) return { ok: false, text: `I need both on ${date}'s plan; I couldn't find ${!a ? first : then} there.` };
    if (a.start < b.start) {
      this.store.update((s) => { for (const x of s.blocks) if (x.id === a.id || x.id === b.id) x.locked = true; this.replanInto(s, now); });
      return { ok: true, text: `${first} is already before ${then}. I kept both in place.` };
    }
    const lenA = parseLocal(a.end).getTime() - parseLocal(a.start).getTime();
    const lenB = parseLocal(b.end).getTime() - parseLocal(b.start).getTime();
    const s0 = parseLocal(b.start), aEnd = parseLocal(a.end);
    let newA: [string, string] = [fmtLocal(s0), fmtLocal(new Date(s0.getTime() + lenA))];
    // keep both inside the slots they had: the later one ends where the earlier one ended,
    // so a dinner or event between them stays between them
    let sB = new Date(aEnd.getTime() - lenB);
    if (sB.getTime() < s0.getTime() + lenA + st.rules.break_min * 60000) {
      const gap = Math.max(st.rules.break_min * 60000, parseLocal(a.start).getTime() - parseLocal(b.end).getTime());
      sB = new Date(s0.getTime() + lenA + gap);
    }
    let newB: [string, string] = [fmtLocal(sB), fmtLocal(new Date(sB.getTime() + lenB))];
    // a longer block would run into dinner, an event or bedtime: trade the slots as they are, and the replan finds time for the rest
    const tight = [newA, newB].some(([s, e]) => validateBlock(st.rules, st.events, s, e));
    if (tight) { newA = [b.start, b.end]; newB = [a.start, a.end]; }
    this.store.update((s) => {
      for (const x of s.blocks) {
        if (x.id === a.id) Object.assign(x, { start: newA[0], end: newA[1], locked: true });
        if (x.id === b.id) Object.assign(x, { start: newB[0], end: newB[1], locked: true });
      }
      this.replanInto(s, now);
    });
    return { ok: true, text: `Swapped: ${first} at ${hm12(newA[0])}, then ${then} at ${hm12(newB[0])}.${tight ? " Each took the other's time slot, so their lengths changed." : ""}` };
  }

  removeBlock(id: string): void {
    const b = this.state.blocks.find((x) => x.id === id);
    if (!b) return;
    this.manual(`Skip ${b.title}`, (st) => {
      st.blocks = st.blocks.filter((x) => x.id !== id);
      keepOff(st, [b], fmtDate(this.clock()));
    });
  }

  /** Delete a block cleanly without blacking out its time slot. */
  deleteBlock(id: string): void {
    const b = this.state.blocks.find((x) => x.id === id);
    if (b) this.manual(`Delete ${b.title}`, (st) => { st.blocks = st.blocks.filter((x) => x.id !== id); keepOff(st, [b], fmtDate(this.clock())); });
  }

  /** Delete a calendar event or blackout and replan around the freed time. */
  deleteEvent(id: string): void {
    const e = this.state.events.find((x) => x.id === id);
    if (e) this.manual(`Delete ${e.title}`, (st) => { st.events = st.events.filter((x) => x.id !== id); });
  }

  // ------------------------------------------------------------------ timer & subtimers
  private pauseRunningSubtimers(timer: State["timer"], now: Date): void {
    if (!timer.subtimers) return;
    for (const sub of timer.subtimers) {
      if (sub.state === "running") {
        sub.elapsed_sec = this.subtimerElapsed(sub, now);
        sub.state = "paused";
        delete sub.started_at;
      }
    }
  }

  timerStart(opts: { blockId?: string; taskId?: string; bucket?: string; minutes?: number }): void {
    const now = this.clock();
    this.store.update((st) => {
      const b = opts.blockId ? st.blocks.find((x) => x.id === opts.blockId) : undefined;
      const taskId = opts.taskId ?? b?.task_id;
      const task = taskId ? st.tasks.find((x) => x.id === taskId) : undefined;
      const bucket = opts.bucket ?? b?.bucket ?? SCHOOL;
      const planned = opts.minutes ?? (b ? (parseLocal(b.end).getTime() - parseLocal(b.start).getTime()) / 60000 : st.rules.block_min);
      const bucketName = st.buckets.find((x) => x.key === bucket)?.name;
      const title = b?.title ?? task?.title ?? bucketName ?? bucket;
      const subtimers = buildDefaultSubtimers(title, bucket, task);
      if (subtimers.length) {
        subtimers[0].state = "running";
        subtimers[0].started_at = now.toISOString();
      }
      st.timer = {
        state: "running",
        block_id: b?.id,
        task_id: taskId,
        bucket,
        planned_min: Math.round(planned),
        started_at: now.toISOString(),
        elapsed_sec: 0,
        ...(subtimers.length ? { subtimers, active_subtimer_id: subtimers[0].id } : {}),
      };
    });
    this.onTimer(this.state.timer);
  }

  timerElapsed(t = this.state.timer, at = this.clock()): number {
    if (t.state !== "running" || !t.started_at) return t.elapsed_sec;
    return t.elapsed_sec + (at.getTime() - new Date(t.started_at).getTime()) / 1000;
  }

  subtimerElapsed(sub: Subtimer, at = this.clock()): number {
    if (sub.state !== "running" || !sub.started_at) return sub.elapsed_sec;
    return sub.elapsed_sec + Math.max(0, (at.getTime() - new Date(sub.started_at).getTime()) / 1000);
  }

  subtimerSelect(id: string): void {
    const cur = this.state.timer;
    if (cur.state === "idle" || !cur.subtimers?.some((s) => s.id === id)) return;
    const now = this.clock();
    this.store.update((st) => {
      const subs = st.timer.subtimers;
      const target = subs?.find((s) => s.id === id);
      if (!subs || !target || st.timer.state === "idle") return;
      for (const s of subs) {
        if (s.id !== id && s.state === "running") {
          s.elapsed_sec = this.subtimerElapsed(s, now);
          s.state = "paused";
          delete s.started_at;
        }
      }
      st.timer.active_subtimer_id = id;
      if (st.timer.state === "running") {
        if (target.state !== "running") {
          target.state = "running";
          target.started_at = now.toISOString();
        }
      } else {
        if (target.state === "running") target.elapsed_sec = this.subtimerElapsed(target, now);
        target.state = "paused";
        delete target.started_at;
      }
    });
    this.onTimer(this.state.timer);
  }

  subtimerToggle(id: string): void {
    const cur = this.state.timer;
    if (cur.state === "idle" || !cur.subtimers?.some((s) => s.id === id)) return;
    const now = this.clock();
    this.store.update((st) => {
      const subs = st.timer.subtimers;
      const target = subs?.find((s) => s.id === id);
      if (!subs || !target || st.timer.state === "idle") return;
      if (target.state === "running") {
        target.elapsed_sec = this.subtimerElapsed(target, now);
        target.state = "paused";
        delete target.started_at;
        st.timer.active_subtimer_id = id;
      } else {
        for (const s of subs) {
          if (s.id !== id && s.state === "running") {
            s.elapsed_sec = this.subtimerElapsed(s, now);
            s.state = "paused";
            delete s.started_at;
          }
        }
        st.timer.active_subtimer_id = id;
        if (st.timer.state === "paused") {
          st.timer.state = "running";
          st.timer.started_at = now.toISOString();
        }
        target.state = "running";
        target.started_at = now.toISOString();
      }
    });
    this.onTimer(this.state.timer);
  }

  subtimerNext(outcome: "solved" | "review" = "solved"): void {
    const cur = this.state.timer;
    if (cur.state === "idle" || !cur.subtimers?.length) return;
    const now = this.clock();
    this.store.update((st) => {
      const subs = st.timer.subtimers;
      if (!subs?.length || st.timer.state === "idle") return;
      const activeIdx = st.timer.active_subtimer_id
        ? subs.findIndex((s) => s.id === st.timer.active_subtimer_id)
        : 0;
      const idx = activeIdx >= 0 ? activeIdx : 0;
      const active = subs[idx];
      if (active) {
        if (active.state === "running") active.elapsed_sec = this.subtimerElapsed(active, now);
        active.state = "done";
        active.status = outcome;
        delete active.started_at;
      }
      this.pauseRunningSubtimers(st.timer, now);
      const next =
        subs.slice(idx + 1).find((s) => s.id !== active?.id && s.state !== "done") ??
        subs.slice(0, idx).find((s) => s.id !== active?.id && s.state !== "done");
      if (next) {
        st.timer.active_subtimer_id = next.id;
        if (st.timer.state === "running") {
          next.state = "running";
          next.started_at = now.toISOString();
        } else {
          next.state = "paused";
          delete next.started_at;
        }
      } else if (active) {
        st.timer.active_subtimer_id = active.id;
      }
    });
    this.onTimer(this.state.timer);
  }

  subtimerMark(id: string, status: SubtimerStatus): void {
    const cur = this.state.timer;
    if (cur.state === "idle" || !cur.subtimers?.some((s) => s.id === id)) return;
    this.store.update((st) => {
      const sub = st.timer.subtimers?.find((s) => s.id === id);
      if (!sub) return;
      sub.status = status;
      if (status === "open" && sub.state === "done") sub.state = "paused";
    });
    this.onTimer(this.state.timer);
  }

  subtimerRename(id: string, label: string): void {
    const cur = this.state.timer;
    if (cur.state === "idle" || !cur.subtimers?.some((s) => s.id === id)) return;
    this.store.update((st) => {
      const subs = st.timer.subtimers;
      const idx = subs?.findIndex((s) => s.id === id) ?? -1;
      if (!subs || idx < 0) return;
      const cleaned = label.trim().slice(0, 40);
      subs[idx].label = cleaned || `#${idx + 1}`;
    });
    this.onTimer(this.state.timer);
  }

  subtimerAdd(label?: string): string {
    if (this.state.timer.state === "idle") return "";
    const now = this.clock();
    let createdId = "";
    this.store.update((st) => {
      if (st.timer.state === "idle") return;
      const subs = (st.timer.subtimers ??= []);
      const maxNum = subs.reduce((m, s) => {
        const hit = s.label.match(/^#(\d+)$/);
        return hit ? Math.max(m, Number(hit[1])) : m;
      }, subs.length);
      const nextIndex = maxNum + 1;
      const text = label?.trim().slice(0, 40) || `#${nextIndex}`;
      const running = st.timer.state === "running";
      if (running) this.pauseRunningSubtimers(st.timer, now);
      createdId = uid();
      subs.push({
        id: createdId,
        label: text,
        state: running ? "running" : "paused",
        elapsed_sec: 0,
        status: "open",
        ...(running ? { started_at: now.toISOString() } : {}),
      });
      st.timer.active_subtimer_id = createdId;
    });
    this.onTimer(this.state.timer);
    return createdId;
  }

  subtimerReset(id: string): void {
    const cur = this.state.timer;
    if (cur.state === "idle" || !cur.subtimers?.some((s) => s.id === id)) return;
    const now = this.clock();
    this.store.update((st) => {
      const sub = st.timer.subtimers?.find((s) => s.id === id);
      if (!sub || st.timer.state === "idle") return;
      const wasRunning = sub.state === "running";
      sub.elapsed_sec = 0;
      delete sub.started_at;
      sub.status = "open";
      if (wasRunning && st.timer.state === "running") {
        sub.state = "running";
        sub.started_at = now.toISOString();
      } else if (sub.state === "running" || sub.state === "done") {
        sub.state = "paused";
      }
    });
    this.onTimer(this.state.timer);
  }

  timerPause(): void {
    const now = this.clock();
    this.store.update((st) => {
      if (st.timer.state !== "running") return;
      st.timer.elapsed_sec = this.timerElapsed(st.timer, now);
      st.timer.state = "paused";
      delete st.timer.started_at;
      this.pauseRunningSubtimers(st.timer, now);
    });
    this.onTimer(this.state.timer);
  }

  timerResume(): void {
    const now = this.clock();
    this.store.update((st) => {
      if (st.timer.state !== "paused") return;
      st.timer.state = "running";
      st.timer.started_at = now.toISOString();
      const subs = st.timer.subtimers;
      if (subs?.length) {
        const active = st.timer.active_subtimer_id
          ? subs.find((s) => s.id === st.timer.active_subtimer_id && s.state !== "done")
          : undefined;
        const target = active ?? subs.find((s) => s.state !== "done");
        if (target) {
          this.pauseRunningSubtimers(st.timer, now);
          target.state = "running";
          target.started_at = now.toISOString();
          st.timer.active_subtimer_id = target.id;
        }
      }
    });
    this.onTimer(this.state.timer);
  }

  timerCancel(): void {
    this.store.update((st) => { st.timer = { state: "idle", elapsed_sec: 0 }; });
    this.onTimer(this.state.timer);
  }

  /**
   * Post-session check from Study Mode: logs time to the bucket/task, trains the CfC on
   * real vs. expected minutes, records a hit/partial for the baseline and re-plans.
   */
  setTimerNextAction(text: string): void {
    this.store.update((st) => {
      if (st.timer.state !== "idle") st.timer.next_action = text.trim() || undefined;
    });
  }

  finishSession(fb: { energy: "low" | "med" | "high"; outcome: "done" | "need_more" | "partial"; moreMinutes?: number; note?: string; confidence?: 1 | 2 | 3 }, opts?: { actualOverrideMin?: number }): void {
    const now = this.clock();
    this.store.update((st) => {
      const t = st.timer;
      if (t.state === "idle") return;
      const elapsedMin = Math.max(1, Math.round(this.timerElapsed(t, now) / 60));
      // completeBlock's top-up path passes the user-confirmed FINAL minutes here so
      // CfC + momentum train on those, not on the stub elapsed (audit #524 #4).
      const actual = opts?.actualOverrideMin != null && Number.isFinite(opts.actualOverrideMin)
        ? Math.max(1, Math.round(opts.actualOverrideMin))
        : elapsedMin;
      const planned = t.planned_min ?? st.rules.block_min;
      const wk = isoWeek(now); // a tab left open since last week still holds last week's totals
      for (const b of st.buckets) if (b.week !== wk) Object.assign(b, { week: wk, logged_minutes: 0 });
      const bucket = st.buckets.find((b) => b.key === (t.bucket ?? SCHOOL));
      if (bucket) bucket.logged_minutes += actual;
      const frozen: Subtimer[] = (t.subtimers ?? []).map((sub) => ({
        id: sub.id,
        label: sub.label,
        state: sub.state === "running" ? "paused" : sub.state,
        elapsed_sec: this.subtimerElapsed(sub, now),
        ...(sub.status ? { status: sub.status } : {}),
      }));
      const note = fb.note?.trim() || undefined;
      const session: Session = {
        id: uid(),
        bucket: t.bucket ?? SCHOOL,
        task_id: t.task_id,
        planned_min: planned,
        actual_min: actual,
        energy: fb.energy,
        outcome: fb.outcome,
        ...(fb.confidence ? { confidence: fb.confidence } : {}),
        ...(note ? { note } : {}),
        ...(frozen.length ? { subtimers: frozen } : {}),
        ended_at: fmtLocal(now), // local wall clock, like every other stored time
      };
      st.sessions.push(session);
      const block = t.block_id ? st.blocks.find((b) => b.id === t.block_id) : undefined;
      if (block) block.status = "done";
      const task = t.task_id ? st.tasks.find((x) => x.id === t.task_id) : undefined;
      if (task) {
        const est = task.human_minutes ?? task.estimated_minutes;
        task.logged_minutes += actual;
        if (fb.outcome === "done") {
          task.status = "done";
          if (est > 0) this.cfc.observe(now, features(now, task.task_type, est, this.cfc.paceFor(task.course), fb.energy, false),
            task.logged_minutes / est, task.course);
        } else if (fb.outcome === "need_more" && fb.moreMinutes) {
          const total = task.logged_minutes + fb.moreMinutes;
          if (est > 0) this.cfc.observe(now, features(now, task.task_type, est, this.cfc.paceFor(task.course), fb.energy, false), total / est, task.course);
          task.human_minutes = total;
          task.est_source = "human";
        }
      } else if (planned > 0 && fb.outcome !== "partial") { // bucket session: planned vs. how long a block's worth really took
        this.cfc.observe(now, features(now, "Goal", planned, this.cfc.paceFor("__buckets__"), fb.energy, false),
          Math.max(0.5, Math.min(2, actual / planned)), "__buckets__");
      }
      if (task?.review_gap) { if (fb.outcome === "done") this.queueReview(st, task, fb.confidence === 1); }
      else if (fb.confidence === 1 && note) this.queueReview(st, { id: uid(), course: task?.course || (t.bucket ?? "Review"), title: note.slice(0, 80) }, true);
      else if (fb.confidence === 1) {
        const reviewSubs = frozen.filter((s) => s.status === "review").map((s) => s.label);
        if (reviewSubs.length) {
          this.queueReview(st, { id: uid(), course: task?.course || (t.bucket ?? "Review"), title: `${t.bucket ?? "Review"}: ${reviewSubs.join(", ")}`.slice(0, 80) }, true);
        }
      }
      recordSession(st, now, { blockId: block?.id, planned, actual, energy: fb.energy });
      st.timer = { state: "idle", elapsed_sec: 0 };
      st.cfc = this.cfc.toJSON();
      this.replanInto(st, now);
    });
    this.onTimer(this.state.timer);
  }

  cleanupImportedTasks(): number {
    const cutoff = addDays(this.clock(), -14).getTime();
    let removed = 0;
    this.store.update((st) => {
      const seen = new Set<string>();
      st.tasks = st.tasks.filter((t) => {
        if (t.status !== "open") return true;
        const key = workKey(t);
        if (seen.has(key)) {
          removed++;
          if (t.source !== "canvas") return false;
          t.status = "dismissed";
          return true;
        }
        seen.add(key);
        if (t.source !== "manual" && t.due_at && parseLocal(t.due_at).getTime() < cutoff) {
          t.status = "done";
          removed++;
        }
        return true;
      });
      if (removed) this.replanInto(st);
    });
    return removed;
  }

  clearSampleData(): number {
    let removed = 0;
    this.store.update((st) => {
      const before = st.tasks.length;
      st.tasks = st.tasks.filter((t) => !t.id.startsWith("canvas-900") && t.source !== "demo");
      removed = before - st.tasks.length;
      if (removed) this.replanInto(st);
    });
    return removed;
  }

  checkIn(mood: number): void {
    this.store.update((st) => { checkIn(st, this.clock(), mood); this.replanInto(st); });
  }

  /**
   * Today quick-Done for one planned block: logs the block's PLANNED minutes (never a
   * 1-minute stub), marks the block done, credits bucket/task logged minutes, trains
   * CfC like finishSession, records momentum, and replans. If a DIFFERENT block's
   * timer is running/paused it is left completely untouched (never clobbered); if
   * THIS block's timer is the active one, it is finished cleanly first.
   */
  completeBlock(blockId: string, actualMinutes?: number): void {
    const now = this.clock();
    const target = this.state.blocks.find((b) => b.id === blockId);
    if (!target || target.deleted_at || target.status === "done") return;
    const planned = Math.max(1, Math.round((parseLocal(target.end).getTime() - parseLocal(target.start).getTime()) / 60000));
    const actual = Math.max(1, Math.round(actualMinutes ?? planned));
    const activeTimer = this.state.timer;
    const timerForThis = activeTimer.state !== "idle" && activeTimer.block_id === blockId;
    if (timerForThis) {
      // Finish this block's running session with the FINAL (topped-up) minutes so
      // CfC observe() and the momentum record use the user-confirmed actual —
      // never the stub elapsed, and never a second observe afterwards (#524 #4).
      const stubMin = Math.max(1, Math.round(this.timerElapsed(activeTimer, now) / 60));
      this.finishSession({ energy: "med", outcome: "done" }, { actualOverrideMin: Math.max(actual, stubMin) });
      return;
    }
    this.store.update((st) => {
      const block = st.blocks.find((b) => b.id === blockId);
      if (!block || block.deleted_at || block.status === "done") return;
      block.status = "done";
      const wk = isoWeek(now);
      for (const b of st.buckets) if (b.week !== wk) Object.assign(b, { week: wk, logged_minutes: 0 });
      const bucket = st.buckets.find((b) => b.key === block.bucket);
      if (bucket) bucket.logged_minutes += actual;
      const task = block.task_id ? st.tasks.find((t) => t.id === block.task_id) : undefined;
      if (task) {
        const est = task.human_minutes ?? task.estimated_minutes;
        task.logged_minutes += actual;
        task.status = "done";
        if (est > 0) this.cfc.observe(now, features(now, task.task_type, est, this.cfc.paceFor(task.course), "med", false),
          task.logged_minutes / est, task.course);
      } else if (planned > 0) {
        this.cfc.observe(now, features(now, "Goal", planned, this.cfc.paceFor("__buckets__"), "med", false),
          Math.max(0.5, Math.min(2, actual / planned)), "__buckets__");
      }
      if (task?.review_gap) this.queueReview(st, task, false);
      st.sessions.push({
        id: uid(), bucket: block.bucket, ...(task ? { task_id: task.id } : {}),
        planned_min: planned, actual_min: actual, energy: "med", outcome: "done", ended_at: fmtLocal(now),
      });
      recordSession(st, now, { blockId: block.id, planned, actual, energy: "med" });
      st.cfc = this.cfc.toJSON();
      // NOTE: st.timer is deliberately untouched — another block's session keeps running.
      this.replanInto(st, now);
    });
    this.onTimer(this.state.timer);
  }

  // ------------------------------------------------------------------ tasks & inbox
  addTasks(tasks: Task[]): void {
    const now = this.clock();
    const autoEstIds: string[] = [];
    this.store.update((st) => {
      const ids = new Set(st.tasks.map((t) => t.id));
      for (const raw of tasks) {
        if (ids.has(raw.id)) continue;
        const t = { ...raw };
        if (!t.do_today && isDoTodayTask(t, now)) { t.do_today = true; t.do_today_date = fmtDate(now); }
        else if (t.do_today && !t.do_today_date) t.do_today_date = fmtDate(now);
        else if (!t.do_today) delete t.do_today_date;
        if (!t.estimated_minutes && t.human_minutes == null && !isPianoItem(t)) {
          applyEstimate(t, heuristicEstimate(t), st.rules.block_min, st.rules.min_block_min);
          autoEstIds.push(t.id);
        }
        st.tasks.push(t);
        ids.add(t.id);
      }
      this.replanInto(st, now);
    });
    if (autoEstIds.length && this.llm.ready) void this.refineTasks(autoEstIds);
    void this.estimateMissing();
  }

  setInboxStatus(id: string, status: InboxItem["status"]): void {
    this.store.update((st) => { const it = st.inbox.find((x) => x.id === id); if (it) it.status = status; });
  }

  addInbox(item: Omit<InboxItem, "id" | "status" | "received_at" | "external_id">): void {
    this.store.update((st) => {
      st.inbox.push({ ...item, id: uid(), external_id: `local-${uid()}`, status: "new", received_at: fmtLocal(this.clock()) });
    });
  }

  /** Best guess at an address for "counselor", "Ms. Rivera", etc. from emails already seen. */
  resolveRecipient(who: string): string {
    if (/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(who.trim())) return who.trim();
    const w = who.toLowerCase().replace(/\b(my|the|teacher|mr|mrs|ms|dr)\.?\b/g, " ").trim();
    const items = [...this.state.inbox].reverse().filter((i) => i.source === "email");
    const hit = items.find((i) => (w.includes("counselor") && i.tags.includes("counselor")) ||
      (w && w.split(/\s+/).some((p) => p.length > 2 && i.from.toLowerCase().includes(p))));
    return hit?.from.match(/<([^>]+)>/)?.[1] ?? (hit?.from.includes("@") ? hit.from : "");
  }

  addDraft(d: Pick<Draft, "to" | "subject" | "body" | "reason"> & { inbox_id?: string }): Draft {
    const draft: Draft = { id: uid(), status: "draft", created_at: fmtLocal(this.clock()), ...d, to: this.resolveRecipient(d.to) || d.to };
    this.store.update((st) => { st.drafts.push(draft); });
    return draft;
  }

  updateDraft(id: string, patch: Partial<Pick<Draft, "to" | "subject" | "body">>): void {
    this.store.update((st) => {
      const d = st.drafts.find((x) => x.id === id);
      if (!d) return;
      Object.assign(d, patch);
      if (d.status === "failed") { d.status = "draft"; d.error = undefined; }
    });
  }

  deleteDraft(id: string): void { this.store.update((st) => { st.drafts = st.drafts.filter((x) => x.id !== id); }); }

  /** Only called from the Send button the student presses. */
  async sendDraft(id: string): Promise<void> {
    await this.store.flush();
    const d = this.state.drafts.find((x) => x.id === id);
    if (!d) throw new Error("draft not found");
    try {
      await api("/api/email/send", { draft_id: id, to: d.to, subject: d.subject, body: d.body });
    } finally {
      await this.store.pull().catch(() => {});
    }
  }

  /** Accept all new inbox items and send all pending (or previously failed) drafts. Only called from the Inbox button. */
  async approveAll(): Promise<{ accepted: number; sent: number; failed: number; errors: string[] }> {
    const newIds = this.state.inbox.filter((i) => i.status === "new").map((i) => i.id);
    const pendingDrafts = this.state.drafts.filter((d) => d.status === "draft" || d.status === "failed").map((d) => d.id);
    if (newIds.length > 0) {
      const idSet = new Set(newIds);
      this.store.update((st) => {
        for (const it of st.inbox) {
          if (idSet.has(it.id)) it.status = "accepted";
        }
      });
    }
    let sent = 0;
    const errors: string[] = [];
    for (const id of pendingDrafts) {
      try {
        await this.sendDraft(id);
        sent++;
      } catch (err) {
        const msg = (err as Error).message;
        errors.push(msg);
        const cur = this.state.drafts.find((x) => x.id === id);
        if (cur && cur.status !== "sent" && (cur.status !== "failed" || !cur.error)) {
          this.store.update((st) => {
            const d = st.drafts.find((x) => x.id === id);
            if (d && d.status !== "sent") { d.status = "failed"; d.error = d.error || msg; }
          });
        }
      }
    }
    return { accepted: newIds.length, sent, failed: errors.length, errors };
  }

  // ------------------------------------------------------------------ chat & voice
  lastThinking = "";
  lastVia: "llm" | "rules" | "error" = "error";
  lastReply = "";
  /** the matrix the last AI turn built (prioritize / decision_matrix), for the coach card to draw */
  lastMatrix: { kind: "tasks"; ranked: TaskRank[] } | { kind: "decision"; question: string; criteria: DecisionCriterion[]; result: DecisionResult } | null = null;
  /** the question the AI asked last turn; the next message is read as its answer */
  pendingAsk: { question: string; options: string[]; original: string } | null = null;
  /** a large change waiting for Apply or Cancel */
  private pendingApply: { calls: ToolCall[]; text: string; reply: string; via: "llm" | "rules"; preview: string } | null = null;
  lastTrace: string[] = [];
  /** The latest changes (chat or by hand), newest last, each undoable on its own. */
  private undoStack: { id: number; before: State; after: State; label: string; device?: string[]; manual?: boolean }[] = [];
  private undoSeq = 0;

  private pushUndo(before: State, label: string, extra: { device?: string[]; manual?: boolean } = {}): number {
    const id = ++this.undoSeq;
    this.undoStack.push({ id, before, after: structuredClone(this.state), label, ...extra });
    if (this.undoStack.length > 10) this.undoStack.shift();
    return id;
  }

  /** Take back the newest change only; anything that happened since stays. Returns its label, or null. */
  undoLast(): string | null {
    const step = this.undoStack.pop();
    if (!step) return null;
    // an on-device answer the student undid: the relay takes that kind of change from now on
    if (step.device?.length) this.llm.distrustDevice(step.device);
    const stamp = Date.now();
    this.store.update((st) => undoInto(st, step.before, step.after, stamp));
    return step.label;
  }
  undoLastAI(): string | null { return this.undoLast(); }

  /** Drop every undo/redo step (sign-out: the next user must not undo into the previous user's edits). */
  clearUndo(): void {
    this.undoStack = [];
  }

  get canUndoAI(): boolean { const top = this.undoStack[this.undoStack.length - 1]; return !!top && !top.manual; }
  /** The newest change made by hand (for the toast's Undo button), 0 if a chat change came after it. */
  get lastManual(): number { const top = this.undoStack[this.undoStack.length - 1]; return top?.manual ? top.id : 0; }
  undoManual(id: number): string | null { return id && this.lastManual === id ? this.undoLast() : null; }

  /** Run calls on a copy of the plan: what would happen, without it happening. */
  private async tryOut(calls: ToolCall[], text: string, now: Date): Promise<{ outcomes: Reply[]; state: State }> {
    const store = new Store(null, false);
    store.state = structuredClone(this.state);
    const copy = new Engine(store, this.llm.cloneForTrial(), this.clock);
    copy.lastTouched = [...this.lastTouched];
    // The trial shares the parent's model engine, whose native/browser closures
    // write trace fields (lastNotice/lastUsage/lastPromptTokens/…) on the client
    // that loaded it — the parent. Snapshot them and restore afterwards so a
    // trial never pollutes the real turn's Activity trace (verify-r3 RISK:7).
    const llm = this.llm;
    const saved = {
      lastNotice: llm.lastNotice, lastUsage: llm.lastUsage, lastRaw: llm.lastRaw,
      lastThinking: llm.lastThinking, lastPromptTokens: llm.lastPromptTokens,
      lastBy: llm.lastBy, lastOnDevice: llm.lastOnDevice, lastRepairs: llm.lastRepairs,
      lastRejected: llm.lastRejected, lastUnread: llm.lastUnread, lastError: llm.lastError,
      lastUnusable: llm.lastUnusable, lastSelfChecked: llm.lastSelfChecked,
    };
    const outcomes: Reply[] = [];
    try {
      for (const c of inOrder(calls)) outcomes.push(await copy.apply(structuredClone(c), text, now));
    } finally {
      Object.assign(llm, saved);
    }
    return { outcomes, state: store.state };
  }

  async run(text: string): Promise<Reply[]> {
    const now = this.clock();
    const waiting = this.pendingApply;
    this.pendingApply = null;
    const word = text.trim().toLowerCase().replace(/[.!]+$/, "");
    if (waiting && /^(cancel|no|nope|nah|nvm|never ?mind|don'?t)$/.test(word)) {
      this.pendingAsk = null;
      this.lastVia = waiting.via; this.lastReply = ""; this.lastMatrix = null;
      this.lastTrace = [`Request: ${text}`, "Cancelled; nothing changed."];
      this.noteOutcome("[What actually happened: the student cancelled, so nothing changed.]");
      return [{ tone: "info", text: "Cancelled. Nothing changed." }];
    }
    const confirmed = waiting && /^(apply|yes|yep|yeah|yup|ok|okay|sure|do it|go ahead|confirm|apply it)$/.test(word) ? waiting : null;
    if (waiting && !confirmed) this.pendingAsk = null; // a non-apply reply ends the preview: don't leak "Apply this?" into the next prompt
    if (confirmed) {
      this.pendingAsk = null;
      text = confirmed.text;
      Object.assign(this.llm, { lastRepairs: [], lastRejected: 0, lastUnread: "", lastError: "", lastUnusable: false, lastSelfChecked: false, lastNotice: "", lastUsage: null });
    }
    this.llm.restoreHistory(this.state.ai_memory);
    const storedMemory = JSON.stringify(this.state.ai_memory ?? []);
    const slash = confirmed ? null : slashCommand(text, now);
    if (slash && "help" in slash) {
      this.lastTrace = [`Request: ${text}`, "Decision source: Slash command"];
      return [{ tone: "info", text: slash.help }];
    }
    if (slash) { this.llm.lastOnDevice = false; this.llm.lastBy = "Slash command"; }
    // an answer to the question asked last turn goes back with the request it was about
    const asked = this.pendingAsk;
    this.pendingAsk = null;
    this.lastMatrix = null;
    const sent = !slash && asked && text.length <= 120
      ? `${asked.original}\n(You asked: “${asked.question}” The student answered: “${text}”. Now do it; don't ask again.)`
      : text;
    // being corrected is the best signal there is: write the lesson down even if the model doesn't
    const hist = this.llm.chatHistory;
    if (!slash && !asked && !confirmed && isCorrection(text) && hist.length >= 2 && hist[hist.length - 1].role === "assistant") {
      const lesson = autoLesson(hist[hist.length - 2].content, hist[hist.length - 1].content, text);
      this.store.update((s) => { s.ai_notes = addNote(s.ai_notes, { kind: "lesson", text: lesson, source: "auto", date: fmtDate(now) }); });
    }
    const res = confirmed ? { calls: confirmed.calls, modelCalls: confirmed.calls, reply: confirmed.reply, thinking: "", via: confirmed.via }
      : slash ?? await this.llm.command(sent, this.state, now);
    const { thinking, via } = res;
    let reply = res.reply;
    const notes: string[] = [];
    // one question per request: after an answer, act on it
    if (asked && res.calls.some((c) => c.tool === "ask_user")) {
      const rest = res.calls.filter((c) => c.tool !== "ask_user");
      if (rest.length) { res.calls = rest; notes.push("The AI asked a second question; it was dropped and the rest was done."); }
      else if (via === "llm") {
        const again = await this.llm.repair(sent, this.state, now, { calls: res.calls, reply }, 'The student already answered one question. Do not ask again: choose the most sensible option, reply with the complete JSON {"calls":[...],"reply":"..."} and say in the reply what you assumed.');
        const acts = again?.calls.filter((c) => c.tool !== "ask_user") ?? [];
        if (acts.length) { res.calls = acts; reply = again!.reply; notes.push("The AI asked a second question, so it was told to decide."); }
      }
    }
    // none of its calls could be read: show it the calls and let it try once more
    if (via === "llm" && !res.calls.length && this.llm.lastUnread) {
      const again = await this.llm.repair(sent, this.state, now, { calls: [], reply }, `Nothing has been changed. The app could not read these calls: ${this.llm.lastUnread}\nUse only the tools and argument names listed under Tools, and reply with the complete JSON {"calls":[...],"reply":"..."} for my message. If it can't be done with them, send "calls":[] and say so plainly.`);
      if (again?.calls.length) {
        res.calls = again.calls; reply = again.reply; this.llm.lastRejected = 0; this.llm.lastUnread = "";
        notes.push("The AI's first answer couldn't be read, so it was asked once more.");
      }
    }
    // the time was given, so an overlap is the student's choice: do it and name the overlap
    if (via === "llm" && !asked && res.calls.length === 1 && res.calls[0].tool === "ask_user" && needlessOverlapAsk(text, String(res.calls[0].args.question ?? ""))) {
      const again = await this.llm.repair(sent, this.state, now, { calls: res.calls, reply }, 'Do not ask. The student gave the time, so do it at that time even though it overlaps, keep the other items where they are, and name the overlap in the reply. Reply with the complete JSON {"calls":[...],"reply":"..."}.');
      const acts = again?.calls.filter((c) => c.tool !== "ask_user") ?? [];
      if (acts.length) { res.calls = acts; reply = again!.reply; notes.push("The AI asked which of two overlapping things wins; the time was given, so it was told to do it."); }
    }
    // a question means "don't change anything yet"
    const ask = res.calls.find((c) => c.tool === "ask_user");
    let calls = ask ? [] : res.calls;
    // Agentic knowledge loop: when the model first reaches for read-only knowledge
    // (inspect_knowledge / ask_canvas / look_up) AND the request also needs planning,
    // scheduling/action or multi-source synthesis, run those reads for real, feed the
    // observations back, and let the model build the plan/answer from the actual
    // syllabus + homework + class notes. Plain 1-call lookups never enter this loop.
    const knowledgeOut: Reply[] = [];
    if (!slash && !confirmed && !ask && via === "llm" && needsKnowledgeFollowUp(text)) {
      // K2: a planning/synthesis request must not plan blind — if the model emitted
      // only action calls, force one combined inspect first and feed it back.
      const hasRead = calls.some((c) => READONLY_KNOWLEDGE_TOOLS.has(c.tool));
      const hasAction = calls.some((c) => !READONLY_KNOWLEDGE_TOOLS.has(c.tool));
      if (!hasRead && hasAction) {
        calls = [{ tool: "inspect_knowledge", args: { topic: "all" } }, ...calls];
      }
      for (let round = 0; round < 2; round++) {
        const reads = calls.filter((c) => READONLY_KNOWLEDGE_TOOLS.has(c.tool));
        if (!reads.length) break;
        const observations: string[] = [];
        for (const c of reads) {
          try {
            const r = await this.apply(structuredClone(c), text, now);
            knowledgeOut.push(r);
            // K1: feed the RAW records back (not the LLM-summarized reply text) so
            // homework directions/syllabus details survive into the planning round.
            const raw = (r.data as { records?: string[]; summary?: string } | undefined);
            const facts = raw?.records?.length ? raw.records.join("\n") : r.text;
            observations.push(`${c.tool}(${Object.values(c.args).filter(Boolean).join(", ")}): ${facts}`.slice(0, 4000));
          } catch (e) {
            observations.push(`${c.tool}: failed (${(e as Error).message ?? e})`);
          }
        }
        const again = await this.llm.repair(sent, this.state, now, { calls, reply },
          `Tool observations from your read-only knowledge calls (real saved/live data — use these facts, do not invent others):\n${observations.join("\n").slice(0, 9000)}\n\nNow reply with the complete JSON {"calls":[...],"reply":"..."} for my original message: use plan_work/schedule_task/other action tools if planning or scheduling is needed, or give the complete synthesized answer in reply if no change is needed. Do not repeat the read-only calls unless you truly need one more fact.`, { allowRepeat: true });
        if (!again) break;
        const nextReads = again.calls.filter((c) => READONLY_KNOWLEDGE_TOOLS.has(c.tool));
        const seen = new Set(reads.map((c) => JSON.stringify(c)));
        const freshReads = nextReads.filter((c) => !seen.has(JSON.stringify(c)));
        calls = again.calls;
        reply = again.reply;
        notes.push(`Knowledge follow-up round ${round + 1}: fed ${observations.length} real tool observation(s) back to the AI.`);
        if (!freshReads.length) break;
        // Loop once more only for genuinely new reads — but keep this round's action calls:
        // replacing `calls` with only the reads dropped planned actions when round 2 returned null.
        const keepActions = calls.filter((c) => !READONLY_KNOWLEDGE_TOOLS.has(c.tool));
        calls = [...freshReads, ...keepActions];
      }
      // Whatever actions the final follow-up produced are what runs below; the reads
      // themselves already ran above and their facts are shown to the student.
      calls = calls.filter((c) => !READONLY_KNOWLEDGE_TOOLS.has(c.tool));
    }
    // try the calls on a copy first; if something fails, the model gets one chance to fix it
    let tried: Awaited<ReturnType<Engine["tryOut"]>> | null = null;
    if (!slash && !confirmed && canTry(calls)) {
      try {
        tried = await this.tryOut(calls, text, now);
        if (via === "llm" && !this.llm.lastSelfChecked && tried.outcomes.some(failed)) {
          const report = inOrder(calls).map((c, i) => `${c.tool}: ${failed(tried!.outcomes[i]) ? "FAILED" : "ok"} - ${tried!.outcomes[i].text}`).join("\n").slice(0, 1800);
          const again = await this.llm.repair(sent, this.state, now, { calls, reply }, `Nothing has been changed yet. A trial of your calls gave:\n${report}\nFix the failed part using the Plan (another tool, the right name, day or time) and reply with the complete JSON {"calls":[...],"reply":"..."} for my message, keeping the calls that worked. If it truly can't be done, keep the calls that work and say plainly what can't be done.`);
          if (again && canTry(again.calls)) {
            const second = await this.tryOut(again.calls, text, now);
            if (betterTry(tried.outcomes, second.outcomes)) {
              calls = again.calls; reply = again.reply; tried = second;
              notes.push("Part of the first try failed, so the AI was shown the result and fixed it.");
            }
          }
        }
        const preview = previewOf(text, calls, this.state, tried.state);
        if (preview) {
          this.pendingApply = { calls, text, reply, via: via === "llm" ? "llm" : "rules", preview };
          this.pendingAsk = { question: preview, options: ["Apply", "Cancel"], original: text };
        }
      } catch (e) { notes.push(`The trial run failed (${(e as Error).message}); running normally.`); tried = null; }
    }
    if (ask) {
      this.pendingAsk = { question: String(ask.args.question), options: (ask.args.options as string[]) ?? [], original: asked ? asked.original : text };
    }
    this.lastThinking = thinking;
    this.lastVia = via;
    this.lastReply = reply.trim();
    const model = this.llm.lastBy || (this.llm.status.modelLabel ?? this.llm.status.model ?? "AI");
    this.lastTrace = [
      `Request: ${text}`,
      `Decision source: ${via === "llm" ? model : via === "rules" ? "Built-in rules" : "OpenRouter unavailable"}`,
    ];
    const memory = this.llm.chatHistory.slice(-16);
    if (JSON.stringify(memory) !== storedMemory) {
      this.store.update((st) => { st.ai_memory = memory; });
      await this.store.flush();
      this.lastTrace.push(this.store.status === "synced"
        ? "Persistent AI memory synced to the relay."
        : "Persistent AI memory is saved locally and will sync when the relay is available.");
    }
    for (const f of this.llm.lastRepairs) this.lastTrace.push(`Corrected: ${f}.`);
    this.lastTrace.push(...notes);
    if (this.llm.lastSelfChecked) this.lastTrace.push("Self-check: the reply claimed a change without a call, so the AI was asked again and fixed it.");
    const out: Reply[] = [];
    const down = this.llm.lastError.replace(/\s+/g, " ").trim();
    if (down) this.lastTrace.push(`AI unavailable: ${down}`);
    if (this.pendingAsk) {
      this.lastTrace.push(`Action: ${this.pendingApply ? "Preview a large change" : TRACE_ACTIONS.ask_user}`, "Nothing changes until you answer.");
      this.lastReply = this.pendingAsk.question;
      if (this.pendingApply) this.noteOutcome(`[Nothing changed yet. The student was asked: ${this.pendingAsk.question}]`);
      return [{ tone: "info", text: this.pendingAsk.question }];
    }
    if (!calls.length) {
      this.lastTrace.push("No action tool was selected; no changes were made.");
      // synthesis-only follow-up: the knowledge reads already ran; show their facts + the model's answer
      if (knowledgeOut.length) {
        const facts = knowledgeOut.map((o) => o.text).join("\n");
        this.noteOutcome(`${reply ? `${reply}\n` : ""}[What actually happened: knowledge lookup — ${facts.slice(0, 1200)}]`);
        return [...knowledgeOut, ...(reply ? [{ tone: "info" as const, text: reply }] : [])];
      }
      if (down) {
        out.push({ tone: "warn", text: `${down}; nothing was changed. Check Settings → Connections and retry when AI is available.` });
        return out;
      }
      // never let a model's "Done, I updated…" stand when nothing actually ran
      if (this.llm.lastUnusable) {
        this.recordLesson("Always reply with valid JSON {\"calls\":[...],\"reply\":\"...\"} without prose narration.");
        out.push({ tone: "warn", text: "I couldn't read the AI's answer, so nothing changed. Tap Retry, or send it in smaller pieces (one change per message)." });
        return out;
      }
      if (via === "llm" && (this.llm.lastRejected > 0 || CLAIMS_CHANGE.test(reply))) {
        this.lastReply = ""; // "Done" must not stand next to "Nothing was changed"
        this.noteOutcome("[What actually happened: nothing was changed.]");
        if (this.llm.lastRejected > 0) this.recordLesson(`Emit valid tool argument types (${this.llm.lastRejected} call(s) failed schema validation).`);
        out.push({ tone: "warn", text: `Nothing was changed. ${this.llm.lastRejected > 0
          ? "The AI tried a change the app couldn't read."
          : "The AI answered without making a change."} Try again, or say it more directly (e.g. “AIME only on weekends”, “no studying on Sundays”, “school ends at 2:45 on Mondays”).` });
        return out;
      }
      const when = via === "llm" ? null : this.answerWhen(text, now);
      out.push({ tone: "info", text: reply || when || "I didn't catch a change in that. Try “I have a banquet at 7 tonight”, “what's my grade in bio?”, or “start a focus session for AIME”." });
      return out;
    }
    // Apply removals, then pins, then moves/additions so re-planning preserves what the student kept.
    const todo = inOrder(calls.filter((c) => c.tool !== "undo_last"));
    if (todo.length < calls.length) {
      const byHand = !this.canUndoAI;
      const label = this.undoLastAI();
      if (label && !byHand) this.recordLesson(`Avoid repeating undone action (${label}) unless explicitly requested.`);
      this.lastTrace.push(`Action: ${TRACE_ACTIONS.undo_last}`);
      out.push(label ? { tone: "ok", text: `Undid: ${label}.` }
        : { tone: "warn", text: "There's nothing to undo. The last 10 changes can be undone, until the page reloads." });
      if (!todo.length) {
        this.noteOutcome(`${reply ? `${reply}\n` : ""}[What actually happened: ${label ? `undid ${label}` : "nothing to undo"}]`);
        return out;
      }
    }
    // Snapshot before the first change so the whole AI turn can be undone as one step.
    const before = structuredClone(this.state);
    const results: Reply[] = [];
    for (const c of todo) {
      this.lastTrace.push(`Action: ${TRACE_ACTIONS[c.tool]}`);
      const result = await this.apply(c, text, now);
      this.lastTrace.push(`Outcome: ${result.text}`);
      if (result.tone === "ok") {
        const did = `${TRACE_ACTIONS[c.tool]}: ${result.text.split(/(?<=\.)\s/)[0]}`;
        this.store.update((s) => { s.decisions = recordDecision(s.decisions, c, did, text, fmtDate(now)); });
      }
      out.push(result);
      results.push(result);
    }
    // lookups change nothing, so they get no undo step (it would hide the real last change)
    if (!todo.every((c) => c.tool === "look_up" || c.tool === "ask_canvas" || c.tool === "inspect_knowledge")) {
      this.pushUndo(before, todo.map((c) => TRACE_ACTIONS[c.tool]).join(", "),
        { device: this.llm.lastOnDevice ? [...new Set(todo.map((c) => c.tool))] : undefined });
      this.lastTrace.push("Undo is available for this change.");
    }
    if (down) out.unshift({ tone: "info", text: this.llm.lastOnDevice
      ? `${down} OpenRouter couldn't answer, so ${this.llm.lastBy} handled the request; check the result.`
      : `${down} I used the built-in rules instead; check the result.` });
    if (via === "llm" && this.llm.lastRejected > 0) {
      this.recordLesson(`Ensure valid JSON tool arguments (${this.llm.lastRejected} call(s) were rejected).`);
      out.push({ tone: "warn", text: `${this.llm.lastRejected} requested change${this.llm.lastRejected > 1 ? "s" : ""} couldn't be applied (check the Activity trace).` });
    }
    // only claims that a call that WORKED backs up may stand
    // (a warning that still put blocks on the calendar, e.g. "went to the next free time", counts as done)
    const worked = [...(knowledgeOut.length ? ["inspect_knowledge", "look_up", "ask_canvas"] : []), ...todo.filter((_, i) => !failed(results[i])).map((c) => c.tool)];
    const unbacked = reply && via === "llm" ? ungroundedClaims(reply, worked) : [];
    const invented = reply && via === "llm" && !unbacked.length ? inventedTimes(reply, results, text, this.state, now) : [];
    if (invented.length) this.lastTrace.push(`The AI's reply named ${invented.join(" and ")}, which nothing is set to; its reply was hidden.`);
    const lookedOnly = todo.length > 0 && todo.every((c) => c.tool === "look_up" || c.tool === "inspect_knowledge" || c.tool === "ask_canvas");
    const showReply = reply && via === "llm" && !lookedOnly && !unbacked.length && !invented.length && (out.some((o) => o.tone !== "warn") || !CLAIMS_CHANGE.test(reply));
    if (unbacked.length) {
      this.lastTrace.push(`The AI's reply said it ${unbacked.join(" and ")}, but nothing did that; its reply was hidden.`);
      out.push({ tone: "warn", text: `Not done: the AI said it ${unbacked.join(" and ")}, but it didn't. Say that part again and I'll do it.` });
    }
    // the chat history shows the model what REALLY happened, so a false "done" can't teach it
    const facts = [...knowledgeOut, ...out].map((o) => `${failed(o) ? "(not done) " : ""}${o.text}`).join(" ");
    this.noteOutcome(`${showReply ? `${reply}\n` : ""}[What actually happened: ${facts}]`);
    if (showReply) out.unshift({ tone: "info", text: reply });
    else this.lastReply = ""; // the page shows lastReply, so a hidden reply must not stay there
    return knowledgeOut.length ? [...knowledgeOut, ...out] : out;
  }

  /** Put what really happened into the chat history the model sees next time. */
  private noteOutcome(text: string): void {
    const last = this.llm.chatHistory[this.llm.chatHistory.length - 1];
    if (last?.role !== "assistant") return;
    last.content = text.slice(0, 3000);
    this.store.update((s) => { s.ai_memory = this.llm.chatHistory.slice(-16); });
  }

  /** "what time is the dentist?" needs no model. */
  private answerWhen(text: string, now: Date): string | null {
    const m = expandSlang(text, this.state.ai_notes).toLowerCase().match(/^(?:what time|when)(?:'s| is| are| do i have| does)? (?:my |the )?(.+?)(?: start| again)?\??$/);
    const found = m ? this.lookUp(m[1].replace(/\b(today|tonight|tomorrow|on \w+day|this week)\b/g, " ").trim(), parseDate(m[1], now), null, now) : [];
    if (!found.length) return null;
    return found.slice(0, 3).map((f) => {
      const [s, e, t] = f.type === "event" ? [f.event.start, f.event.end, f.event.title] : [f.run[0].start, f.run[f.run.length - 1].end, f.run[0].title];
      return `${t}: ${dayLabel(s.slice(0, 10))} ${hm12(s)}–${hm12(e)}`;
    }).join("; ") + ".";
  }

  async clearChatMemory(): Promise<boolean> {
    this.llm.clearHistory();
    this.store.update((st) => { st.ai_memory = []; });
    await this.store.flush();
    return this.store.status === "synced";
  }

  /** Record a self-improvement lesson for the AI pipeline from undos or rejected calls. */
  recordLesson(text: string): void {
    const clean = text.trim().slice(0, 200);
    if (!clean) return;
    this.store.update((st) => {
      st.ai_notes = addNote(st.ai_notes, { kind: "lesson", text: clean, date: fmtDate(this.clock()), source: "auto" });
    });
  }

  private overlapNote(list: string[]): string {
    return list.length ? ` Heads up: it overlaps ${list.slice(0, 3).join(", ")}; you asked for that time, so I kept it.` : "";
  }

  private chatAddBlock(a: Record<string, unknown>, now: Date): Reply {
    const st = this.state, what = String(a.what).trim().slice(0, 80), start = String(a.start), end = String(a.end);
    const kind = a.kind === "busy" || a.kind === "event" ? a.kind : "study";
    const dates = [...new Set(a.dates as string[])].sort().filter((d) => parseLocal(`${d}T${end}`) > now);
    if (!dates.length) return { tone: "warn", text: "That time has already passed, so nothing was added." };
    if (isPianoItem({ title: what })) return { tone: "info", text: "Piano isn't planned here, so I left it out." };
    const checks = dates.map((d) => checkRange(st, d, start, end));
    const bad = checks.find((x) => x.error);
    if (bad) return { tone: "warn", text: `${bad.error} Nothing was added.` };
    const work = describeWork(st, what);
    const title = kind === "study" ? work.title : what.replace(/^\w/, (x) => x.toUpperCase()) || "Busy";
    const dup = (d: string) => kind === "study"
      ? st.blocks.some((b) => b.locked && b.status === "planned" && b.title === title && b.start === `${d}T${start}` && b.end === `${d}T${end}`)
      : st.events.some((e) => e.title === title && e.start === `${d}T${start}` && e.end === `${d}T${end}`);
    const fresh = dates.filter((d) => !dup(d));
    if (!fresh.length) return { tone: "info", text: `${title} is already on your calendar at that time.` };
    const made = fresh.map((d) => ({ id: uid(), ...spanOf(d, start, end), updated_at: Date.now() }));
    this.store.update((s) => {
      for (const { date, ...when } of made) {
        if (kind === "study") { s.events = clearHiddenHolds(s.events, parseLocal(when.start), parseLocal(when.end)); s.blocks.push({ ...when, date, quiet: false, locked: true, status: "planned", ...work }); }
        else s.events.push({ ...when, title, kind: kind === "event" ? "event" : "blackout" });
      }
      this.replanInto(s, now);
    });
    this.lastTouched = made.map((x) => x.id);
    const on = fresh.length === 1 ? dayLabel(fresh[0]) : fresh.map(dayLabel).join(", ");
    const skipped = (a.dates as string[]).length > dates.length ? " Days that have passed were skipped." : "";
    return { tone: "ok", text: `Added ${title}, ${hm12(`${fresh[0]}T${start}`)}–${hm12(`${fresh[0]}T${end}`)} on ${on}.${this.overlapNote([...new Set(checks.flatMap((x) => x.overlaps))])}${skipped}` };
  }

  /** What the last calendar change in chat touched, for "it" and "that". */
  private lastTouched: string[] = [];

  /** "it" / "that" / "the name": the item last changed, or the one the last answer was about. */
  private justMentioned(now: Date): Found | null {
    const st = this.state;
    const event = st.events.find((e) => this.lastTouched.includes(e.id) && !e.deleted_at && parseLocal(e.end) > now);
    const run = st.blocks.filter((b) => this.lastTouched.includes(b.id) && b.status === "planned" && parseLocal(b.end) > now).sort((x, y) => x.start.localeCompare(y.start));
    if (run.length) return { type: "block", run };
    if (event) return { type: "event", event };
    // ids can change in a re-plan (and after a reload): fall back on what the last answer named
    const said = [...this.llm.chatHistory].reverse().find((m) => m.role === "assistant")?.content.toLowerCase() ?? "";
    if (!said) return null;
    const hits = [...st.blocks.filter((b) => b.status === "planned" && parseLocal(b.end) > now), ...st.events.filter((e) => !e.deleted_at && parseLocal(e.end) > now)]
      .filter((x) => x.title.length > 2 && said.includes(x.title.toLowerCase()))
      .sort((x, y) => y.title.length - x.title.length || x.start.localeCompare(y.start));
    const hit = hits[0];
    return !hit ? null : "kind" in hit && (hit.kind === "event" || hit.kind === "blackout") ? { type: "event", event: hit as CalEvent } : { type: "block", run: [hit as Block] };
  }

  private lookUp(target: string, date: string | null, at: string | null, now: Date): Found[] {
    if (!at && /^\s*(?:it|that|this|its? name|the name|that (?:one|block)|this (?:one|block)|the (?:last|same) one)?\s*$/i.test(target)) {
      const hit = this.justMentioned(now);
      if (hit && (!date || (hit.type === "event" ? hit.event.start : hit.run[0].start).startsWith(date))) return [hit];
    }
    return findOnCalendar(this.state, target, date, at, now);
  }

  private chatShiftDay(a: Record<string, unknown>, now: Date): Reply {
    const start = typeof a.start === "string" && a.start ? a.start : null, shift = a.shift_minutes == null ? null : Number(a.shift_minutes);
    const date = typeof a.date === "string" && a.date ? a.date : fmtDate(now);
    if (date < fmtDate(now)) return { tone: "warn", text: "That day has passed, so nothing was moved." };
    if (start && parseLocal(`${date}T${start}`) <= now) return { tone: "warn", text: `${hm12(`${date}T${start}`)} has already passed, so nothing was moved.` };
    const p = shiftPlan(this.state, date, { start, shift, override: a.override === true }, now);
    if (p.blocked) return { tone: "warn", text: `Nothing was moved: ${p.blocked} would run past your ${a.override === true ? "day (midnight)" : `sleep time (${hm12(`${date}T${this.state.rules.sleep_cutoff}`)})`}. ${a.override === true ? "Remove something first." : "Say “override” to allow it, or remove something first."}` };
    if (!p.moves.length) return { tone: "warn", text: `There are no study blocks left on ${dayLabel(date)} to move.` };
    const changed = p.moves.filter((m) => this.state.blocks.find((b) => b.id === m.id)!.start !== m.start);
    if (!changed.length) return { tone: "info", text: `${dayLabel(date)} already looks like that.` };
    const was = new Map(p.moves.map((m) => [m.id, { ...this.state.blocks.find((b) => b.id === m.id)! }]));
    const stamp = Date.now();
    const next = p.moves.map((m) => ({ ...was.get(m.id)!, start: m.start, end: m.end, locked: true, updated_at: stamp }));
    this.store.update((s) => {
      s.blocks = [...s.blocks.filter((b) => !was.has(b.id)), ...structuredClone(next)];
      // a later start means free time before it: without this the planner would fill the gap again
      s.events = s.events.filter((e) => !(e.title === LATE_START && e.start.startsWith(date)));
      const old = [...was.values()].map((b) => b.start).sort()[0];
      const open = fmtLocal(studyWindow(s.rules, parseLocal(`${date}T00:00`))[0]), from = open < old ? open : old;
      if (next[0].start > from && next[0].start > old) s.events.push({ id: uid(), title: LATE_START, kind: "blackout", start: from, end: next[0].start, updated_at: stamp });
      this.replanInto(s, now);
    });
    this.lastTouched = next.map((b) => b.id);
    const lines = next.slice(0, 6).map((b) => `${b.title} ${hm12(b.start)}–${hm12(b.end)} (was ${hm12(was.get(b.id)!.start)})`);
    return { tone: "ok", text: `Moved ${dayLabel(date)}, only that day: ${lines.join("; ")}${next.length > 6 ? `; and ${next.length - 6} more` : ""}.` };
  }

  private chatEditBlock(a: Record<string, unknown>, now: Date): Reply {
    const st = this.state, str = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim() : null), num = (v: unknown) => (v == null ? null : Number(v));
    const target = String(a.target ?? "");
    const date = str(a.date), at = str(a.at);
    const found = this.lookUp(target, date, at, now);
    const where = `${date ? ` on ${dayLabel(date)}` : ""}${at ? ` at ${hm12(`2026-01-01T${at}`)}` : ""}`;
    if (!found.length) return { tone: "warn", text: `I couldn't find “${target}”${where} on your calendar, so nothing was changed.` };
    const hit: Found = found[0];
    const cur = hit.type === "event" ? hit.event : { start: hit.run[0].start, end: hit.run[hit.run.length - 1].end, study: hit.run.reduce((m, b) => m + minutesOf(b), 0) };
    const name = hit.type === "event" ? hit.event.title : hit.run[0].title;
    if (cur.start.slice(0, 10) !== cur.end.slice(0, 10)) return { tone: "warn", text: `${name} lasts more than a day. Edit it from the Week page.` };
    const edit = { date: str(a.to_date), start: str(a.start), end: str(a.end), minutes: num(a.minutes), addMinutes: num(a.add_minutes), shiftMinutes: num(a.shift_minutes) };
    // Only the start changed (end echoes the old end): this is a move, so the end follows —
    // don't silently shrink the block to the old end time.
    if (edit.start && edit.end && edit.end === cur.end.slice(11) && !edit.minutes && !edit.addMinutes) edit.end = null;
    const when = applyTimeEdit(cur, edit);
    if ("error" in when) return { tone: "warn", text: `${when.error} Nothing was changed.` };
    if (parseLocal(`${when.date}T${when.end}`) <= now) return { tone: "warn", text: "That time has already passed, so nothing was changed." };
    const title = str(a.title)?.slice(0, 80) ?? null;
    const goalRaw = str(a.goal);
    const goal = goalRaw ? st.buckets.find((b) => b.key === resolveBucket(goalRaw, st.buckets))
      ?? (/^school$/i.test(goalRaw) ? st.buckets.find((b) => b.key === SCHOOL) : undefined) : undefined;
    if (title && isPianoItem({ title })) return { tone: "info", text: "Piano isn't planned here, so nothing was changed." };
    const ids = new Set(hit.type === "event" ? [hit.event.id] : hit.run.map((b) => b.id));
    const check = checkRange(st, when.date, when.start, when.end, ids);
    if (check.error) return { tone: "warn", text: `${check.error} Nothing was changed.` };
    const span = spanOf(when.date, when.start, when.end), stamp = Date.now();
    const timed = span.start !== cur.start || span.end !== cur.end;
    if (!timed && !title && !goal) return { tone: "info", text: `${name} is already like that.` };
    if (hit.type === "event") {
      const id = hit.event.id, { date: _d, ...w } = span;
      this.store.update((s) => { const e = s.events.find((x) => x.id === id); if (e) Object.assign(e, w, title ? { title } : {}, { updated_at: stamp }); this.replanInto(s, now); });
    } else {
      // same length: the sitting moves as it is (breaks included); a new length makes it one block
      const run = hit.run, resized = !!(edit.minutes || edit.addMinutes || edit.end);
      const shift = parseLocal(span.start).getTime() - parseLocal(cur.start).getTime();
      const next: Block[] = (resized ? run.slice(0, 1) : run).map((b) => {
        const t = resized ? span : { start: fmtLocal(new Date(parseLocal(b.start).getTime() + shift)), end: fmtLocal(new Date(parseLocal(b.end).getTime() + shift)), date: span.date };
        const n: Block = { ...b, ...t, locked: true, updated_at: stamp };
        if (goal) { delete n.task_id; delete n.habit; Object.assign(n, { kind: "bucket", bucket: goal.key, title: goal.name, load: goal.load }); }
        if (title) n.title = title;
        return n;
      });
      this.store.update((s) => { s.blocks = [...s.blocks.filter((b) => !ids.has(b.id)), ...structuredClone(next)]; this.replanInto(s, now); });
    }
    this.lastTouched = [...ids];
    const bits = [title ? `renamed to “${title}”` : "", goal ? `now for ${goal.name}` : "",
      timed ? `now ${dayLabel(when.date)} ${hm12(span.start)}–${hm12(span.end)} (was ${dayLabel(cur.start.slice(0, 10))} ${hm12(cur.start)}–${hm12(cur.end)})` : ""].filter(Boolean);
    const others = found.length > 1 && !date && !at ? ` That was the next one of ${found.length}; name a day or time for another.` : "";
    return { tone: "ok", text: `Changed ${name}: ${bits.join(", ")}.${timed ? this.overlapNote(check.overlaps) : ""}${others}` };
  }

  async apply(c: ToolCall, original: string, now: Date): Promise<Reply> {
    const a = c.args as Record<string, string>;
    const st = this.state;
    const findTask = (q: string) => matchTasks(q, openTasks(st))[0];
    switch (c.tool) {
      case "add_task": {
        const title = String(a.title).trim();
        const course = typeof a.course === "string" && a.course.trim() ? a.course.trim() : "College Planning";
        const dueDate = String(a.due_date);
        const dueAt = `${dueDate}T23:59`;
        if (parseLocal(dueAt) < now) return { tone: "warn", text: `That milestone date (${dueDate}) has already passed, so I didn't add it.` };
        const rawEstimate = c.args.estimated_minutes;
        const estimate = rawEstimate == null || rawEstimate === "" ? 45 : Number(rawEstimate);
        if (!Number.isInteger(estimate) || estimate < 5 || estimate > 1200)
          return { tone: "warn", text: "Milestone estimate must be between 5 and 1,200 minutes; nothing was added." };
        const description = typeof a.description === "string" ? a.description.trim().slice(0, 500) : undefined;
        const duplicate = (t: Task) => t.status === "open"
          && t.course.toLowerCase() === course.toLowerCase()
          && t.title.toLowerCase() === title.toLowerCase()
          && t.due_at?.slice(0, 10) === dueDate;
        if (st.tasks.some(duplicate)) return { tone: "info", text: `“${title}” is already tracked for ${dueDate}.` };
        const workMode = a.work_mode === "classwork" || a.work_mode === "homework" ? a.work_mode : undefined;
        const milestone: Task = {
          id: uid(), source: "assistant", course, title, description, category: "project", task_type: "Project",
          ...(workMode ? { work_mode: workMode } : {}),
          due_at: dueAt, cognitive_load: 3, llm_minutes: estimate, estimated_minutes: estimate, human_minutes: null,
          confidence: 0.6, recommended_45m_blocks: splitChunks(estimate, st.rules.block_min, st.rules.min_block_min),
          est_source: "heuristic", logged_minutes: 0, status: "open",
        };
        let added = false;
        this.store.update((s) => {
          if (s.tasks.some(duplicate)) return;
          s.tasks.push(milestone);
          added = true;
          this.replanInto(s, now);
        });
        return added
          ? { tone: "ok", text: `Saved “${title}” in ${course} for ${dueDate}. Far-future milestones stay in Tasks and enter the Week plan as the date approaches.` }
          : { tone: "info", text: `“${title}” is already tracked for ${dueDate}.` };
      }
      case "add_event": {
        if (isPianoItem({ title: String(a.title) })) return { tone: "info", text: "Ignored the Piano event as requested; it won't affect your study plan." };
        let end = a.end ?? fmtLocal(new Date(parseLocal(`${a.date}T${a.start}`).getTime() + 2 * 3600000)).slice(11);
        // an event that would run past midnight (or has its end before its start) ends at 23:59 that day
        if (end <= a.start) end = "23:59";
        const clash = this.overlapNote(checkRange(st, a.date, a.start, end).overlaps);
        const start = parseLocal(`${a.date}T${a.start}`);
        const prepCut = new Date(start.getTime() - st.rules.event_prep_min * 60000);
        const horizon = addDays(startOfDay(start), 2);
        let pre = 0;
        this.store.update((s) => {
          s.events.push({ id: uid(), title: a.title, kind: "event", start: `${a.date}T${a.start}`, end: `${a.date}T${end}` });
          for (const t of s.tasks) {
            if (t.status !== "open" || !t.due_at) continue;
            const due = parseLocal(t.due_at);
            // only work due after the event starts moves to before it (something due earlier
            // already has an earlier deadline), and an earlier pre-clear time is kept
            if (due < horizon && due > prepCut && prepCut > now && !(t.preclear_by && t.preclear_by < fmtLocal(prepCut))) {
              t.preclear_by = fmtLocal(prepCut); pre++;
            }
          }
          this.replanInto(s, now);
        });
        const risk = this.state.meta.at_risk.length;
        return { tone: risk ? "warn" : "ok", text: `Added ${a.title} (${a.start}–${end}).${clash} ${pre ? `Moved ${pre} assignment${pre > 1 ? "s" : ""} due soon to before it.` : ""}${risk ? ` ${risk} item${risk > 1 ? "s are" : " is"} at risk; check Today.` : ""}`.trim() };
      }
      case "preclear_task": {
        const t = findTask(a.task_query);
        if (!t) return { tone: "warn", text: `I couldn't find a task matching “${a.task_query}”.` };
        this.store.update((s) => { const x = s.tasks.find((y) => y.id === t.id)!; x.preclear_by = `${a.date}T${a.before}`; this.replanInto(s, now); });
        return { tone: "ok", text: `${t.title} will be finished before ${a.before}.` };
      }
      case "cancel_study": {
        const after = a.after ?? (a.date === fmtDate(now) ? fmtLocal(now).slice(11) : "00:00");
        if (after >= st.rules.sleep_cutoff) return { tone: "warn", text: `Study already ends at your sleep cutoff (${st.rules.sleep_cutoff}), so nothing to cancel after ${after}.` };
        this.store.update((s) => {
          s.events.push({ id: uid(), title: "Night off", kind: "blackout", start: `${a.date}T${after}`, end: `${a.date}T${s.rules.sleep_cutoff}` });
          s.blocks = s.blocks.filter((b) => !(b.date === a.date && b.status === "planned" && b.end.slice(11) > after));
          this.replanInto(s, now);
        });
        return { tone: "ok", text: `Cleared study time on ${a.date} after ${after}. Anything due is rescheduled.` };
      }
      case "set_bucket_target": {
        const key = resolveBucket(String(a.bucket), st.buckets) ?? String(a.bucket).toUpperCase();
        if (!st.buckets.some((b) => b.key === key)) return { tone: "warn", text: `There's no goal called ${a.bucket}.` };
        const hrs = Number(a.hours);
        if (!Number.isFinite(hrs) || hrs < 0 || hrs > 80) return { tone: "warn", text: `“${a.hours}” isn't a usable number of hours per week, so nothing was changed.` };
        this.store.update((s) => { s.buckets.find((b) => b.key === key)!.target_hours = hrs; this.replanInto(s, now); });
        return { tone: "ok", text: `${key} is now ${a.hours} h/week.` };
      }
      case "days_off": {
        const dates = [...new Set((a.dates as unknown as string[]))].sort();
        const away = String(a.away) === "true";
        const title = typeof a.title === "string" && a.title.trim() ? a.title.trim().slice(0, 60) : away ? "Away" : "No school";
        const cut = fmtDate(addDays(startOfDay(now), -30));
        this.store.update((s) => {
          s.rules.no_school_dates = [...new Set([...(s.rules.no_school_dates ?? []).filter((d) => d >= cut), ...dates])].sort();
          if (away) for (const d of dates) {
            if (!s.events.some((e) => !e.deleted_at && e.kind === "blackout" && e.title === title && e.start === `${d}T00:00`))
              s.events.push({ id: uid(), title, kind: "blackout", start: `${d}T00:00`, end: `${d}T23:59` });
          }
          this.replanInto(s, now);
        });
        const fmt = (d: string) => new Date(`${d}T12:00`).toLocaleDateString("en-US", { weekday: "short", month: "short", day: "numeric" });
        return { tone: "ok", text: `No school on ${dates.map(fmt).join(", ")}${away ? `, and no study (${title})` : ""}. Your weekly routine is unchanged; the plan was rebuilt.` };
      }
      case "block_time": {
        const title = String(a.title).trim().slice(0, 60), start = String(a.start), end = String(a.end);
        const dates = [...new Set(a.dates as unknown as string[])].filter((d) => d >= fmtDate(now)).sort();
        if (!dates.length) return { tone: "warn", text: "Those dates have already passed, so nothing was changed." };
        this.store.update((s) => {
          for (const d of dates) {
            const times = { start: `${d}T${start}`, end: `${d}T${end}`, updated_at: Date.now() };
            const old = s.events.find((e) => !e.deleted_at && e.kind === "blackout" && e.title.toLowerCase() === title.toLowerCase() && e.start.startsWith(d));
            if (old) Object.assign(old, times); else s.events.push({ id: uid(), title, kind: "blackout", ...times });
            // pinned blocks that now sit inside protected time are re-planned
            for (const b of s.blocks) if (b.status === "planned" && b.locked && b.date === d && b.start < times.end && b.end > times.start) b.locked = false;
          }
          this.replanInto(s, now);
        });
        const when = dates.length === 1 ? dayLabel(dates[0]) : `${dates.length} days (${dayLabel(dates[0])} to ${dayLabel(dates[dates.length - 1])})`;
        return { tone: "ok", text: `${title} is protected ${hm12(`${dates[0]}T${start}`)}–${hm12(`${dates[0]}T${end}`)} on ${when}. Study is planned around it.` };
      }
      case "set_due": {
        const t = findTask(String(a.task_query));
        if (!t) return { tone: "warn", text: `I couldn't find an open assignment matching “${a.task_query}”.` };
        const due = `${a.date}T${typeof a.time === "string" ? a.time : "23:59"}`;
        this.store.update((s) => {
          const x = s.tasks.find((y) => y.id === t.id)!;
          x.due_at = due; x.due_override = due; x.updated_at = Date.now(); delete x.preclear_by;
          this.replanInto(s, now);
        });
        return { tone: "ok", text: `${t.title} is now due ${dayLabel(String(a.date))} at ${hm12(due)}. The plan was rebuilt around it.` };
      }
      case "set_workload": {
        const date = typeof a.date === "string" ? a.date : null;
        const level = String(a.level ?? "");
        const usual = st.rules.daily_study_min ?? ADJUST[st.momentum?.mode ?? "steady"].dailyCap ?? 150;
        const cur = date ? studyCap(st.rules, date, usual) : usual;
        const asked = Number(a.daily_minutes);
        const next = level === "normal" && !asked ? null
          : Math.max(30, Math.min(360, asked || (level === "lighter" ? Math.round((cur * 0.6) / 5) * 5 : cur + 60)));
        const span = (s: State) => s.blocks.filter((b) => b.status === "planned" && (date ? b.date === date : b.date < fmtDate(addDays(startOfDay(now), 7))))
          .reduce((sum, b) => sum + (parseLocal(b.end).getTime() - parseLocal(b.start).getTime()) / 60000, 0);
        const beforeMin = span(st);
        this.store.update((s) => {
          const caps = Object.fromEntries(Object.entries(s.rules.day_caps ?? {}).filter(([d]) => d >= fmtDate(now)));
          if (date) { if (next == null) delete caps[date]; else caps[date] = next; }
          else if (next == null) delete s.rules.daily_study_min; else s.rules.daily_study_min = next;
          s.rules.day_caps = caps;
          this.replanInto(s, now);
        });
        const after = span(this.state);
        const dur = (n: number) => (n < 60 ? `${n} min` : `${Math.floor(n / 60)}h${n % 60 ? ` ${n % 60}m` : ""}`);
        const where = date ? dayLabel(date) : "each day";
        const head = next == null ? `Back to the usual study budget ${date ? `on ${where}` : "every day"}.` : `Study budget ${date ? `on ${where}` : "per day"} is now ${dur(next)}.`;
        let note = "";
        if (next != null && next < cur && after > next) {
          const stays = [...new Set(this.state.blocks.filter((b) => b.status === "planned" && (date ? b.date === date : false)).map((b) => b.title))].slice(0, 3);
          note = stays.length ? ` Still on it because it's due soon or pinned: ${stays.join("; ")}. Say “move … to tomorrow” to push one anyway.`
            : " Homework due soon and pinned blocks can still go over.";
        }
        return { tone: "ok", text: `${head} Planned ${date ? "that day" : "next 7 days"}: ${dur(beforeMin)} → ${dur(after)}.${note}` };
      }
      case "focus_day": {
        const key = resolveBucket(String(a.bucket), st.buckets);
        const bucket = st.buckets.find((b) => b.key === key && b.key !== SCHOOL);
        if (!bucket) return { tone: "warn", text: `There's no goal called ${a.bucket}.` };
        const date = String(a.date);
        if (date < fmtDate(now)) return { tone: "warn", text: "That day has passed, so nothing was changed." };
        const { block_min: len, break_min: brk, min_block_min: min } = st.rules;
        const mine = (b: Block) => b.date === date && b.kind === "bucket" && b.bucket === bucket.key && (b.locked || b.status === "done");
        const have = st.blocks.filter(mine).reduce((s, b) => s + (parseLocal(b.end).getTime() - parseLocal(b.start).getTime()) / 60000, 0);
        let need = Math.max(0, Math.min(3 * len, Math.max(60, studyCap(st.rules, date))) - have);
        const pad = brk * 60000;
        const busy = st.blocks.filter((b) => b.date === date && (b.locked || b.status === "done"))
          .map((b) => [new Date(parseLocal(b.start).getTime() - pad), new Date(parseLocal(b.end).getTime() + pad)] as [Date, Date]);
        const added: Block[] = [];
        for (const iv of freeIntervals(st.rules, parseLocal(`${date}T00:00`), st.events, busy, now)) {
          let from = iv.s.getTime();
          while (need >= min) {
            const dur = Math.min(len, need, Math.floor((iv.e.getTime() - from) / 60000));
            if (dur < min) break;
            const s0 = new Date(from), e0 = new Date(from + dur * 60000);
            added.push({ id: uid(), date, start: fmtLocal(s0), end: fmtLocal(e0), kind: "bucket", bucket: bucket.key, title: bucket.name,
              load: bucket.load, quiet: false, locked: true, status: "planned" });
            need -= dur; from = e0.getTime() + pad;
          }
        }
        if (!added.length) return have ? { tone: "ok", text: `${dayLabel(date)} already has ${Math.round(have)} min of ${bucket.name} pinned.` }
          : { tone: "warn", text: `There's no free time left on ${dayLabel(date)} for ${bucket.name}, so nothing was changed.` };
        this.store.update((s) => { s.blocks.push(...added.map((b) => ({ ...b }))); this.replanInto(s, now); });
        return { tone: "ok", text: `${dayLabel(date)} is a ${bucket.key} day: ${added.length} pinned block${added.length > 1 ? "s" : ""}, ${hm12(added[0].start)}–${hm12(added[added.length - 1].end)}.` };
      }
      case "set_goal_days": {
        const key = resolveBucket(String(a.bucket), st.buckets);
        if (!key || key === SCHOOL) return { tone: "warn", text: `There's no goal called ${a.bucket}.` };
        const hasDays = Array.isArray(c.args.days);
        const days = hasDays ? [...new Set((c.args.days as number[]).map(Number))].sort((x, y) => x - y) : null;
        const hasWindows = Array.isArray(c.args.windows);
        const windows = hasWindows
          ? [...new Set((c.args.windows as string[]).map((w) => String(w) as "morning" | "afternoon" | "evening"))]
          : null;
        const inWin = (start: string, wins: ("morning" | "afternoon" | "evening")[]) => {
          const h = parseLocal(start).getHours();
          return wins.some((w) => (w === "morning" ? h < 12 : w === "afternoon" ? h >= 12 && h < 17 : h >= 17));
        };
        this.store.update((s) => {
          if (days !== null) {
            const g = { ...(s.rules.goal_days ?? {}) };
            if (days.length && days.length < 7) g[key] = days; else delete g[key];
            s.rules.goal_days = g;
          }
          if (windows !== null) {
            const gw = { ...(s.rules.goal_windows ?? {}) };
            if (windows.length && windows.length < 3) gw[key] = windows; else delete gw[key];
            s.rules.goal_windows = gw;
            if (windows.length && windows.length < 3) {
              for (const b of s.blocks) {
                if (b.kind === "bucket" && b.bucket === key && b.status === "planned" && parseLocal(b.end) > now && !inWin(b.start, windows)) {
                  b.locked = false;
                }
              }
            }
          }
          this.replanInto(s, now);
        });
        const parts: string[] = [];
        if (days !== null) parts.push(days.length && days.length < 7 ? `days: ${days.map((d) => DAY_NAMES[d]).join(", ")}` : "any day");
        if (windows !== null) parts.push(windows.length && windows.length < 3 ? `windows: ${windows.join(", ")}` : "any time of day");
        return { tone: "ok", text: `${key} updated (${parts.join("; ")}). The week was re-planned.` };
      }
      case "set_schedule": {
        const patch = validateSchedulePatch(c.args);
        if (!patch) return { tone: "warn", text: "I couldn't apply those routine settings. Check the times, days and limits, then try again." };
        // naming one weekday changes that day only; an empty object clears the overrides
        if (patch.school_end_by_day && Object.keys(patch.school_end_by_day).length) {
          patch.school_end_by_day = { ...st.rules.school_end_by_day, ...patch.school_end_by_day };
        }
        const next = { ...st.rules, ...patch };
        const schoolEnds = next.school_days.map((day) => next.school_end_by_day?.[String(day)] ?? next.school_end);
        if (schoolEnds.some((end) => end <= next.school_start)) {
          return { tone: "warn", text: "School dismissal must be later than the school start time. Your schedule was not changed." };
        }
        if (schoolEnds.some((end) => end >= next.sleep_cutoff) || next.dinner_start >= next.sleep_cutoff) {
          return { tone: "warn", text: "Your sleep cutoff must be later than school dismissal and dinner. Your schedule was not changed." };
        }
        this.store.update((s) => {
          Object.assign(s.rules, patch);
          this.replanInto(s, now);
        });
        const changes = Object.entries(patch).map(([key, value]) =>
          `${key.replace(/_/g, " ")}: ${Array.isArray(value) ? value.join(", ") : JSON.stringify(value)}`).join("; ");
        return { tone: "ok", text: `Updated your routine (${changes}) and rebuilt the study plan around it.` };
      }
      case "add_block": return this.chatAddBlock(c.args, now);
      case "edit_block": return this.chatEditBlock(c.args, now);
      case "shift_day": return this.chatShiftDay(c.args, now);
      case "move_block": {
        if (typeof a.start === "string" && a.start)
          return this.chatEditBlock({ target: a.target, date: a.from_date ?? null, to_date: a.to_date, start: a.start }, now);
        const { key, task } = resolveTarget(String(a.target), st.buckets, openTasks(st));
        if (!key && !task) return { tone: "warn", text: `I couldn't match “${a.target}” to a task or weekly goal, so nothing was changed.` };
        const fromDate = typeof a.from_date === "string" ? a.from_date : null;
        const matchesBlock = (b: Block) => b.status === "planned"
          && (fromDate == null || b.date === fromDate)
          && (key ? b.kind === "bucket" && b.bucket === key : b.task_id === task!.id);
        const source = (
          st.blocks.filter((b) => matchesBlock(b) && parseLocal(b.end) > now)
            .sort((a, b) => a.start.localeCompare(b.start))[0]
          ?? (fromDate != null ? st.blocks.filter(matchesBlock).sort((a, b) => a.start.localeCompare(b.start))[0] : undefined)
        );
        if (!source) return { tone: "warn", text: `I couldn't find a planned ${key ?? task!.title} block${fromDate ? ` on ${fromDate}` : ""} in the calendar, so nothing was changed.` };
        const fromDay = source.date;
        const ranges: Record<string, [string, string]> = { morning: ["06:00", "12:00"], afternoon: ["12:00", "18:30"], evening: ["18:30", "23:59"] };
        const winKey = typeof a.window === "string" && a.window in ranges ? a.window : null;
        const [ws, we] = winKey ? ranges[winKey] : ["00:00", "23:59"];
        const day = parseLocal(`${a.to_date}T00:00`);
        if (!(day.getTime() > 0) || String(a.to_date) < fmtDate(now)) return { tone: "warn", text: `${a.to_date} has already passed (or isn't a date), so nothing was moved.` };
        // the whole sitting moves: same subject, back to back (only breaks between) on that day
        const same = (b: Block) => b.status === "planned" && b.date === source.date && (key ? b.kind === "bucket" && b.bucket === key : b.task_id === task!.id);
        const run: Block[] = [source];
        for (const b of st.blocks.filter((x) => same(x) && x.start > source.start).sort((x, y) => x.start.localeCompare(y.start))) {
          const gap = (parseLocal(b.start).getTime() - parseLocal(run[run.length - 1].end).getTime()) / 60000;
          if (gap < 0 || gap > Math.max(st.rules.break_min, 15) + 10) break;
          run.push(b);
        }
        const ids = new Set(run.map((b) => b.id));
        const t0 = parseLocal(source.start).getTime();
        const override = c.args.override === true || /\boverride\b/i.test(original);
        const busy = st.blocks.filter((b) => !ids.has(b.id) && b.date === a.to_date
          && (override ? b.status === "done" : (b.locked || b.status === "done")))
          .map((b) => [parseLocal(b.start), parseLocal(b.end)] as [Date, Date]);
        const len = Math.round((parseLocal(run[run.length - 1].end).getTime() - t0) / 60000);
        // minutes from that day's midnight (a free stretch can end at 24:00, which getHours() reads as 0)
        const ofDay = (d: Date) => Math.round((d.getTime() - day.getTime()) / 60000);
        const pickGap = (includeSoftBuffers: boolean, loMin: number, hiMin: number) =>
          freeIntervals(st.rules, day, st.events, busy, now, { includeSoftBuffers }).find((iv) =>
            Math.min(ofDay(iv.e), hiMin) - Math.max(ofDay(iv.s), loMin) >= len);
        const slot = pickGap(false, hm(ws), hm(we))
          ?? (winKey ? pickGap(false, 0, 24 * 60) : undefined)
          ?? pickGap(true, hm(ws), hm(we))
          ?? (winKey ? pickGap(true, 0, 24 * 60) : undefined);
        if (!slot) return { tone: "warn", text: `No free ${len}-minute slot${winKey ? ` that ${winKey}` : ""} on ${a.to_date}.` };
        const loMin = Math.min(ofDay(slot.e), hm(we)) - Math.max(ofDay(slot.s), hm(ws)) >= len ? hm(ws) : 0;
        const sMin = Math.max(ofDay(slot.s), loMin);
        const s0 = new Date(day.getTime() + sMin * 60000), e0 = new Date(s0.getTime() + len * 60000);
        let moved = false;
        void e0;
        this.store.update((s) => {
          for (const r of run) {
            const block = s.blocks.find((b) => b.id === r.id && b.status === "planned");
            if (!block) continue;
            const off = parseLocal(r.start).getTime() - t0, dur = parseLocal(r.end).getTime() - parseLocal(r.start).getTime();
            const bs = new Date(s0.getTime() + off);
            Object.assign(block, { date: a.to_date, start: fmtLocal(bs), end: fmtLocal(new Date(bs.getTime() + dur)), locked: true });
            moved = true;
          }
          if (moved) this.replanInto(s, now);
        });
        if (!moved) return { tone: "warn", text: `That calendar block changed before I could move it; nothing was changed.` };
        const what = run.length > 1 ? `${source.title} (${run.length} blocks, ${hm12(fmtLocal(s0))}–${hm12(fmtLocal(new Date(s0.getTime() + len * 60000)))})` : source.title;
        return { tone: "ok", text: `Moved ${what} from ${fromDay} to ${a.to_date} at ${hm12(fmtLocal(s0))}.` };
      }
      case "set_habit": {
        const title = String(a.title).trim();
        const habits = st.rules.habits ?? [];
        const low = title.toLowerCase();
        const fuzzy = habits.filter((x) => x.title.toLowerCase().includes(low) || low.includes(x.title.toLowerCase()));
        const old = habits.find((x) => x.title.toLowerCase() === low) ?? (fuzzy.length === 1 && c.args.remove === true ? fuzzy[0] : undefined)
          ?? (fuzzy.length === 1 && fuzzy[0].title.toLowerCase().startsWith(low) && low.length >= fuzzy[0].title.length * 0.6 ? fuzzy[0] : undefined);
        if (c.args.remove === true) {
          if (!old) return { tone: "warn", text: `There's no routine called “${title}”, so nothing changed.` };
          this.store.update((s) => {
            s.rules.habits = (s.rules.habits ?? []).filter((x) => x.id !== old.id);
            s.blocks = s.blocks.filter((b) => !(b.habit === old.id && b.status === "planned"));
            this.replanInto(s, now);
          });
          return { tone: "ok", text: `Stopped ${old.title}.` };
        }
        const minutes = Math.round(Number(c.args.minutes));
        const days = (c.args.days as number[] | null) ?? [];
        const bucketRaw = typeof a.bucket === "string" && a.bucket.trim() ? a.bucket.trim().toUpperCase() : null;
        const bucket = bucketRaw && st.buckets.some((b) => b.key === bucketRaw) ? bucketRaw
          : bucketRaw ? undefined
          : /\b(act|vocab|sat)\b/i.test(title) ? "ACT" : /\baime|amc\b/i.test(title) ? "AIME" : undefined;
        const start = typeof a.start === "string" && /^\d{2}:\d{2}$/.test(a.start) ? a.start : undefined;
        const habit = { id: old?.id ?? `habit-${uid()}`, title: old && title.length < old.title.length ? old.title : title, minutes, ...(days.length ? { days } : {}), ...(bucket ? { bucket } : {}), ...(start ? { start } : {}) };
        // a one-off task for the same routine (made before routines existed) would double it up
        const words = (habit.title.toLowerCase().match(/[a-z]{4,}/g) ?? []).filter((w) => !["session", "daily", "every", "minutes", "practice"].includes(w));
        const generic = new Set(["session", "daily", "every", "minutes", "practice", "routine", "habit", "study", "block", "with", "day", "min", "mins"]);
        const dupes = words.length ? st.tasks.filter((t) => {
          if (t.status !== "open" || t.source === "canvas") return false;
          const tw: string[] = t.title.toLowerCase().match(/[a-z]+/g) ?? [];
          return words.every((w) => tw.includes(w)) && tw.every((w) => words.includes(w) || generic.has(w) || w.length <= 3);
        }) : [];
        this.store.update((s) => {
          s.rules.habits = [...(s.rules.habits ?? []).filter((x) => x.id !== habit.id), habit];
          const gone = new Set(dupes.map((t) => t.id));
          s.tasks = s.tasks.filter((t) => !gone.has(t.id));
          s.blocks = s.blocks.filter((b) => !(b.status === "planned" && ((b.task_id && gone.has(b.task_id)) || b.habit === habit.id)));
          this.replanInto(s, now);
        });
        const when = days.length ? days.map((d) => DAY_NAMES[d]).join(", ") : "every day";
        const placed = start ? this.state.blocks.filter((b) => b.habit === habit.id && b.status === "planned") : [];
        const atTime = start ? placed.filter((b) => b.start.slice(11, 16) === start).length : 0;
        const timeNote = start ? ` at ${hm12(`2000-01-01T${start}`)}${atTime < placed.length ? ` (${placed.length - atTime} day${placed.length - atTime > 1 ? "s" : ""} had no room then, so it went to the nearest free time)` : ""}` : "";
        return { tone: "ok", text: `${habit.title}: ${minutes} min ${when}${timeNote}, one block each day.${dupes.length ? ` Replaced the one-off task “${dupes[0].title}”${dupes.length > 1 ? ` and ${dupes.length - 1} more` : ""}.` : ""}` };
      }
      case "ask_user":
        return { tone: "info", text: String(a.question) };
      case "prioritize": {
        const ranked = rankTasks(st, now, openTasks(st));
        if (!ranked.length) return { tone: "info", text: "You have no open tasks, so there's nothing to rank." };
        const n = Number(c.args.limit) || 5;
        this.lastMatrix = { kind: "tasks", ranked: ranked.slice(0, 12) };
        const lines = ranked.slice(0, n).map((r, i) => `${i + 1}. ${r.task.course ? `${r.task.course}: ` : ""}${r.task.title} — ${QUADRANT[r.quadrant].label}, ${EFFORT_IMPACT[r.kind].toLowerCase()} (${shortDueText(r.task.due_at, now)}, ${Math.max(0, (r.task.human_minutes ?? r.task.estimated_minutes) - r.task.logged_minutes)}m)`);
        return { tone: "info", text: `By the priority matrix (urgent × important, then effort × impact):\n${lines.join("\n")}` };
      }
      case "decision_matrix": {
        const crit = Array.isArray(c.args.criteria) ? (c.args.criteria as DecisionCriterion[]).filter((x) => x && typeof x.name === "string") : [];
        const opts = Array.isArray(c.args.options) ? (c.args.options as unknown[]).map(String) : [];
        const scores = Array.isArray(c.args.scores) ? (c.args.scores as unknown[]).map((r) => (Array.isArray(r) ? r.map(Number) : [])) : [];
        const res = decide(opts, crit, scores);
        if (!res) return { tone: "warn", text: "I couldn't build that decision matrix (I need at least 2 options and 1 criterion)." };
        this.lastMatrix = { kind: "decision", question: String(c.args.question ?? ""), criteria: crit, result: res };
        return { tone: "info", text: `${a.question ? `${a.question}\n` : ""}${decisionText(res)}` };
      }
      case "remember": {
        const kind = a.kind as "profile" | "lesson" | "slang";
        if (c.args.forget === true) {
          const r = removeNote(st.ai_notes, String(a.term || a.text));
          if (!r.removed.length) return { tone: "info", text: `I had nothing saved about “${a.term || a.text}”.` };
          this.store.update((s) => { s.ai_notes = r.notes; });
          return { tone: "ok", text: `Forgot: ${r.removed.map((n) => n.text).join("; ")}.` };
        }
        if (!addNote([], { kind, text: String(a.text), term: String(a.term ?? "x"), source: "model" }).length)
          return { tone: "info", text: "That's only about a particular day, so I used it now and didn't save it as a lasting note." };
        this.store.update((s) => {
          s.ai_notes = addNote(s.ai_notes, { kind, text: String(a.text), term: kind === "slang" ? String(a.term).trim() : undefined,
            meaning: kind === "slang" ? String(a.meaning).trim() : undefined, source: "model", date: fmtDate(now) });
        });
        return { tone: "ok", text: kind === "slang" ? `Got it: “${a.term}” means ${a.meaning}.` : kind === "lesson" ? `Lesson saved: ${a.text}` : `Remembered: ${a.text}` };
      }
      case "plan_work": {
        const items = (c.args.items as { what: string; minutes?: unknown }[]).map((x) => ({ what: x.what, minutes: x.minutes == null ? null : Number(x.minutes) }));
        const override = c.args.override === true || /\b(override|force)\b/i.test(original);
        const r = await this.planWork(items, (a.date as string) ?? null, (a.window as string) ?? null, now, override);
        if (!r.lines.length) return { tone: "warn", text: `I couldn't find free time for that in the next 7 days.${r.notes.length ? ` ${r.notes.join(". ")}.` : ""}` };
        return { tone: r.notes.length ? "warn" : "ok", text: `On your calendar:\n${r.lines.join("\n")}${r.notes.length ? `\n${r.notes.join(". ")}.` : ""}` };
      }
      case "schedule_task": {
        const t = findTask(String(a.task_query));
        if (!t) return { tone: "warn", text: `I couldn't find “${a.task_query}”.` };
        const r = this.scheduleTaskOn(t.id, String(a.date), (a.window as string) ?? null, now);
        return r.placed
          ? { tone: r.short ? "warn" : "ok", text: `${t.title}: ${r.placed} min on ${a.date}${r.short ? `. ${r.short} min didn't fit, so the planner fits it in elsewhere before it's due` : ""}.` }
          : { tone: "warn", text: `No free time on ${a.date}${a.window ? ` ${a.window}` : ""} for ${t.title}.` };
      }
      case "order_blocks": {
        const r = this.orderBlocks(String(a.first), String(a.then), (a.date as string) ?? fmtDate(now), now);
        return { tone: r.ok ? "ok" : "warn", text: r.text };
      }
      case "set_grade_target": {
        if (/\bpiano\b/i.test(String(a.course))) return { tone: "info", text: "Piano isn't part of school-grade planning, so I left it unchanged." };
        const r = this.setGradeTarget(String(a.course), a.target == null ? null : Number(a.target));
        return { tone: r.ok ? "ok" : "warn", text: r.text };
      }
      case "keep_block": {
        const { key, task } = resolveTarget(String(a.target), st.buckets, openTasks(st));
        if (!key && !task) return { tone: "warn", text: `I couldn't find “${a.target}” in your plan.` };
        const hit = (b: Block) => b.status === "planned" && (a.date ? b.date === a.date : parseLocal(b.end) > now)
          && (key ? b.bucket === key && b.kind === "bucket" : b.task_id === task!.id);
        const ids = st.blocks.filter(hit).sort((x, y) => x.start.localeCompare(y.start)).slice(0, a.date ? 9 : 1).map((b) => b.id);
        if (!ids.length) return { tone: "warn", text: `${key ?? task!.title} has no upcoming block to keep${a.date ? ` on ${a.date}` : ""}.` };
        // Locking only pins a block that is already in the plan, so no replan is needed here.
        // Replanning would regenerate every other block and destroy the target of a follow-up
        // move in the same AI turn (e.g. "keep AIME but move research"). Updating plan_key keeps
        // the store's afterMutate hook from replanning for this lock-only change.
        this.store.update((s) => {
          for (const b of s.blocks) if (ids.includes(b.id)) b.locked = true;
          s.meta.plan_key = planKey(s);
        });
        const first = this.state.blocks.find((b) => b.id === ids[0]);
        return { tone: "ok", text: `Kept ${key ?? task!.title}${first ? ` at ${hm12(first.start)} on ${first.date}` : ""}. Everything else can still shift around it.` };
      }
      case "remove_block": {
        const { key, task } = resolveTarget(String(a.target), st.buckets, openTasks(st));
        const date = typeof a.date === "string" ? a.date : null;
        // a clock time, or a name of the student's own, picks out one exact block (or event)
        const pronoun = /^\s*(it|that|this)\s*$/i.test(String(a.target));
        const matches = this.lookUp(String(a.target), date, typeof a.at === "string" ? a.at : null, now);
        const exact = matches[0];
        if (exact && (pronoun || typeof a.at === "string" || exact.type === "event" || customTitle(exact.run[0], st.buckets) !== null || (!key && !task))) {
          // When removing by name on a date without a specific clock time or pronoun,
          // remove every matching block run (e.g. "remove English 1A" removes all English blocks, not just [0]).
          const blockMatches = (!pronoun && typeof a.at !== "string" && exact.type !== "event")
            ? matches.filter((m): m is Extract<typeof m, { type: "block" }> => m.type === "block")
            : [];
          const several = blockMatches.length > 1 && (date !== null || (!key && !task));
          // "the block" or "study" names nothing: only an explicit "all"/"blocks" may remove several
          if (several && GENERIC.test(String(a.target).toLowerCase().trim()) && !/\b(all|both|every|everything|blocks|sessions)\b/i.test(original))
            return { tone: "warn", text: `Which one? ${blockMatches.slice(0, 4).map((m) => `${m.run[0].title} at ${hm12(m.run[0].start)}`).join("; ")}. Nothing was removed; say the name or time, or “remove all blocks”.` };
          const useAllBlocks = several;
          const goneRuns = useAllBlocks ? blockMatches.map((m) => m.run) : (exact.type === "event" ? [] : [exact.run]);
          const gone = exact.type === "event" ? [exact.event] : goneRuns.flat();
          const ids = new Set(gone.map((x) => x.id));
          this.store.update((s) => {
            if (exact.type === "event") s.events = s.events.filter((e) => !ids.has(e.id));
            else {
              s.blocks = s.blocks.filter((b) => !ids.has(b.id));
              for (const r of goneRuns) keepOff(s, r, fmtDate(now));
            }
            this.replanInto(s, now);
          });
          if (useAllBlocks) {
            return { tone: "ok", text: `Removed ${goneRuns.length} matching blocks for “${a.target}”${date ? ` on ${dayLabel(date)}` : ""}. The rest re-planned around them.` };
          }
          return { tone: "ok", text: `Removed ${gone[0].title} at ${hm12(gone[0].start)} on ${dayLabel(gone[0].start.slice(0, 10))}. The rest re-planned around it.` };
        }
        if (!key && !task) return { tone: "warn", text: `I couldn't match “${a.target}” to anything on your calendar, so nothing was removed.` };
        const hit = (b: Block) => b.status === "planned" && parseLocal(b.end) > now
          && (date == null || b.date === date)
          && (key ? b.kind === "bucket" && b.bucket === key : b.task_id === task!.id);
        const doomed = st.blocks.filter(hit).sort((x, y) => x.start.localeCompare(y.start));
        if (!doomed.length) return { tone: "warn", text: `There's no upcoming ${key ?? task!.title} block${date ? ` on ${date}` : ""} to remove.` };
        const target = doomed[0];
        // "remove my AIME on Tuesday" means that day's AIME, not just its first block
        const gone = date ? doomed : [target];
        const ids = new Set(gone.map((b) => b.id));
        this.store.update((s) => {
          s.blocks = s.blocks.filter((b) => !ids.has(b.id));
          keepOff(s, gone, fmtDate(now), date && key ? key : null);
          this.replanInto(s, now);
        });
        const what = gone.length > 1 ? `${gone.length} ${key ?? task!.title} blocks` : `the ${key ?? task!.title} block at ${hm12(target.start)}`;
        return { tone: "ok", text: `Removed ${what} on ${dayLabel(target.date)}. The rest re-planned around it.` };
      }
      case "add_exam": {
        const course = String(a.course).trim();
        const date = String(a.date);
        const start = typeof a.start === "string" && a.start ? a.start : "08:00";
        const endDate = new Date(parseLocal(`${date}T${start}`).getTime() + 2 * 3600000);
        const endDay = fmtDate(endDate);
        const end = endDay === date ? fmtLocal(endDate).slice(11) : "23:59";
        const weight = a.weight == null ? null : Number(a.weight);
        const units = Array.isArray(a.units) ? a.units.map((u) => String(u)).filter(Boolean) : [];
        const title = weight != null ? `${course} exam (${weight}% of grade)` : `${course} exam`;
        this.store.update((s) => {
          s.events.push({ id: uid(), title, kind: "event", start: `${date}T${start}`, end: `${date}T${end}` });
          // An exam is a hard deadline: pull any open work in that course ahead of it.
          // Fuzzy course match: "bio" should pull Biology work, "calc" Calculus, etc.
          const courseHit = (tc: string) => {
            const a = tc.toLowerCase(), b = course.toLowerCase();
            return a === b || a.includes(b) || b.includes(a)
              || (b.length >= 3 && a.startsWith(b)) || (a.length >= 3 && b.startsWith(a));
          };
          for (const t of s.tasks) {
            if (t.status !== "open" || !courseHit(t.course)) continue;
            if (t.due_at && parseLocal(t.due_at) > parseLocal(`${date}T${start}`)) t.preclear_by = `${date}T${start}`;
          }
          this.replanInto(s, now);
        });
        const detail = [weight != null ? `${weight}% of your grade` : null, units.length ? units.join(", ") : null]
          .filter(Boolean).join(" · ");
        return { tone: "ok", text: `Added ${course} exam on ${date} at ${hm12(`${date}T${start}`)}${detail ? ` (${detail})` : ""}. Work in that course now lands before it.` };
      }
      case "save_goal": {
        const text = String(a.text).trim();
        const kind = a.kind === "note" ? "note" as const : "goal" as const;
        const by = typeof a.by === "string" ? a.by : undefined;
        if ((st.goals ?? []).some((g) => g.text.toLowerCase() === text.toLowerCase())) return { tone: "info", text: `Already saved: “${text}”.` };
        this.store.update((s) => { s.goals = [...(s.goals ?? []), { id: uid(), text, kind, ...(by ? { by } : {}), added: fmtDate(now) }].slice(-40); });
        return { tone: "ok", text: `Saved ${kind === "note" ? "that preference" : "your goal"}: “${text}”${by ? ` (by ${by})` : ""}. Planning answers will work toward it.` };
      }
      case "remove_goal": {
        const words = String(a.text).toLowerCase().match(/[a-z0-9]+/g) ?? [];
        const score = (t: string) => words.filter((w) => w.length > 2 && t.toLowerCase().includes(w)).length;
        const best = [...(st.goals ?? [])].sort((x, y) => score(y.text) - score(x.text))[0];
        if (!best || !score(best.text)) return { tone: "warn", text: `I couldn't find a saved goal matching “${a.text}”, so nothing was removed.` };
        this.store.update((s) => { s.goals = (s.goals ?? []).filter((g) => g.id !== best.id); });
        return { tone: "ok", text: `Removed the saved goal “${best.text}”.` };
      }
      case "set_weekly_focus": {
        const focus = String(a.focus).trim();
        this.store.update((s) => { s.rules.weekly_focus = focus; this.replanInto(s, now); });
        return { tone: "ok", text: `This week's focus is “${focus}”. I'll protect time for it first.` };
      }
      case "clear_day": {
        const date = String(a.date);
        const doomed = st.blocks.filter((b) => !b.deleted_at && b.date === date && b.status === "planned" && !isPianoItem(b));
        const pianoIds = new Set(st.blocks.filter((b) => !b.deleted_at && b.date === date && b.status === "planned" && isPianoItem(b)).map((b) => b.id));
        this.store.update((s) => {
          s.blocks = s.blocks.filter((b) => !(!b.deleted_at && b.date === date && b.status === "planned" && !pianoIds.has(b.id)));
          // Always leave the blackout, even with 0 blocks, or the planner refills the day.
          if (!s.events.some((e) => !e.deleted_at && e.kind === "blackout" && e.title === "Day cleared" && e.start === `${date}T00:00`))
            s.events.push({ id: uid(), title: "Day cleared", kind: "blackout", start: `${date}T00:00`, end: `${date}T23:59` });
          this.replanInto(s, now);
        });
        return doomed.length
          ? { tone: "ok", text: `Cleared ${doomed.length} block${doomed.length > 1 ? "s" : ""} on ${date}. The day is free.` }
          : { tone: "ok", text: `Nothing was planned on ${date}; I blocked the day so it stays free.` };
      }
      case "set_priority": {
        const t = findTask(String(a.task_query));
        if (!t) return { tone: "warn", text: `I couldn't find a task matching “${a.task_query}”.` };
        const priority = String(a.priority) as "high" | "normal" | "low";
        this.store.update((s) => {
          const x = s.tasks.find((y) => y.id === t.id)!;
          if (priority === "normal") delete x.priority;
          else x.priority = priority;
          this.replanInto(s, now);
        });
        const why = priority === "high" ? "It'll be pulled forward ahead of other work."
          : priority === "low" ? "It'll yield to everything else." : "It's back to normal priority.";
        return { tone: "ok", text: `${t.title} is now ${priority === "normal" ? "normal" : priority} priority. ${why}` };
      }
      case "explain_plan": {
        const date = typeof a.date === "string" ? a.date : fmtDate(now);
        const dayBlocks = st.blocks.filter((b) => b.date === date && b.status !== "done").sort((x, y) => x.start.localeCompare(y.start)).slice(0, 6);
        const risk = st.meta.at_risk.length;
        const focus = st.rules.weekly_focus;
        const parts: string[] = [];
        if (focus) parts.push(`This week's focus is “${focus}”, so that gets the best slots.`);
        if (dayBlocks.length) {
          parts.push(`On ${date} you have ${dayBlocks.map((b) => `${b.title} (${hm12(b.start)})`).join(", ")}.`);
        } else parts.push(`Nothing is planned on ${date}.`);
        if (risk) parts.push(`${risk} item${risk > 1 ? "s are" : " is"} at risk because there isn't enough free time before the deadline — sleep and buffers are protected, so something has to give.`);
        else parts.push("Everything fits before its deadline with sleep and buffers protected.");
        return { tone: "info", text: parts.join(" ") };
      }
      case "set_estimate": {
        const t = findTask(a.task_query);
        if (!t) return { tone: "warn", text: `I couldn't find “${a.task_query}”.` };
        this.correctEstimate(t.id, Number(a.minutes));
        return { tone: "ok", text: `${t.title}: ${a.minutes} min. The model learned from that.` };
      }
      case "set_load": {
        const t = findTask(a.task_query);
        if (!t) return { tone: "warn", text: `I couldn't find “${a.task_query}”.` };
        this.setTaskLoad(t.id, Number(a.cognitive_load));
        return { tone: "ok", text: `${t.title} is now difficulty ${a.cognitive_load}/5.` };
      }
      case "mark_done": {
        const t = findTask(a.task_query);
        if (!t) return { tone: "warn", text: `I couldn't find “${a.task_query}”.` };
        const slotKey = (b: Block) => `${b.date}T${b.start}`;
        const before = new Map(st.blocks.filter((b) => b.status === "planned" && parseLocal(b.end) > now).map((b) => [slotKey(b), b]));
        this.markDone(t.id);
        // markDone frees the task's future slots and reassigns them on the spot: name what moved in
        const reassigned = this.state.blocks.filter((b) => b.status === "planned" && parseLocal(b.end) > now)
          .filter((b) => { const old = before.get(slotKey(b)); return !old || old.title !== b.title; })
          .map((b) => b.title).filter((x, i, a) => !!x && a.indexOf(x) === i);
        const filled = reassigned.length
          ? ` Its freed time went to ${reassigned.slice(0, 3).join(", ")}${reassigned.length > 3 ? " and more" : ""}.` : "";
        return { tone: "ok", text: `Nice, ${t.title} is done. 🎉${filled}` };
      }
      case "ask_canvas": {
        const q = new URLSearchParams({ what: String(a.what) });
        if (a.course) q.set("course", String(a.course));
        if (a.search) q.set("search", String(a.search));
        try {
          const data = await api<Record<string, unknown>>(`/api/canvas/explore?${q}`);
          const smart = await this.llm.summarize(original, data);
          return { tone: "info", text: smart || summarizeCanvas(String(a.what), data), data };
        } catch (e) {
          return { tone: "warn", text: `Canvas lookup failed: ${String((e as Error).message ?? e)}` };
        }
      }
      case "inspect_knowledge": {
        const data = inspectKnowledge(st, a.topic == null ? null : String(a.topic),
          a.course == null ? null : String(a.course), a.query == null ? null : String(a.query), now);
        const smart = data.records.length ? await this.llm.summarize(original, data, 4000) : "";
        return { tone: data.records.length ? "info" : "warn", text: smart || data.summary, data };
      }
      case "look_up": {
        const query = String(a.query ?? "").trim();
        if (a.source === "mine") {
          // syllabus / class notes / classes / school live in the combined knowledge snapshot
          const mineTopic = a.topic == null ? "" : String(a.topic);
          if (["syllabus", "class_notes", "classes", "school", "teachers"].includes(mineTopic)) {
            const data = inspectKnowledge(st, mineTopic === "teachers" ? "classes" : mineTopic, null, query || original, now);
            const smart = data.records.length ? await this.llm.summarize(original, data, 4000) : "";
            return { tone: data.records.length ? "info" : "warn", text: smart || data.summary, data };
          }
          const data = lookMine(st, a.topic == null ? null : String(a.topic), query || original, now);
          const smart = data.records.length ? await this.llm.summarize(original, data, 4000) : "";
          return { tone: data.records.length ? "info" : "warn", text: smart || data.summary, data };
        }
        const site = String(a.site);
        const name = ({ maa: "the MAA site", usaaio: "the USAAIO site", wikipedia: "Wikipedia" } as Record<string, string>)[site] ?? site;
        // models often guess the wrong year ("AIME 2025"): keep only years the student typed
        const q = site === "wikipedia" ? query : query.replace(/\b(?:19|20)\d\d\b/g, (y) => original.includes(y) ? y : "").replace(/\s+/g, " ").trim();
        try {
          const data = await api<{ results?: { title: string; url: string; text: string }[] } | null>(`/api/lookup?${new URLSearchParams({ q: q || query, site })}`);
          if (!data?.results?.length) return { tone: "warn", text: `I found nothing about “${query}” on ${name}.` };
          const smart = await this.llm.summarize(original, data);
          const sources = [...new Set(data.results.map((r) => r.url))].slice(0, 3).join(" , ");
          return { tone: "info", text: `${smart || data.results.slice(0, 3).map((r) => r.text).join(" ")}\nSource: ${sources}`, data };
        } catch (e) {
          return { tone: "warn", text: `Couldn't look that up on ${name}: ${String((e as Error).message ?? e)}` };
        }
      }
      case "timer": {
        const act = String(a.action);
        if (act === "pause") { this.timerPause(); return { tone: "ok", text: "Paused." }; }
        if (act === "resume") { this.timerResume(); return { tone: "ok", text: "Back to it." }; }
        if (act === "stop") return { tone: "info", text: "Tap Finish in Study Mode to log how it went." };
        const target = a.target ? String(a.target) : "";
        const key = target ? resolveBucket(target, st.buckets) ?? (st.buckets.some((b) => b.key === target) ? target : null) : null;
        const task = !key && target ? findTask(target) : undefined;
        const next = !target ? st.blocks.find((b) => b.status === "planned" && parseLocal(b.end) > now) : undefined;
        this.timerStart({ blockId: next?.id, taskId: task?.id, bucket: key ?? (task ? SCHOOL : undefined) });
        return { tone: "ok", text: `Focus session started: ${key ?? task?.title ?? next?.title ?? "study"}. You've got this.` };
      }
      case "draft_email": {
        const d = this.addDraft({ to: String(a.to), subject: String(a.subject), body: String(a.body), reason: String(a.reason ?? "you asked") });
        return { tone: "info", text: d.to.includes("@") ? `Drafted an email to ${d.to}. Review it in Inbox and press Send when ready.`
          : `Drafted it. I don't know ${a.to}'s address yet; add it in Inbox before sending.` };
      }
      case "check_in": {
        this.checkIn(Number(a.mood));
        const m = Number(a.mood);
        return { tone: "info", text: m <= 2 ? "Thanks for telling me. I lightened today: shorter blocks, more breaks. Deadlines are still covered."
          : m >= 4 ? "Love that. I'll keep the plan moving." : "Got it, keeping things steady." };
      }
      case "delete_task": {
        const task = findTask(String(a.task_query));
        if (!task) return { tone: "warn", text: `I couldn't find a task matching “${a.task_query}”.` };
        const slotKey = (b: Block) => `${b.date}T${b.start}`;
        const before = new Map(st.blocks.filter((b) => b.status === "planned" && parseLocal(b.end) > now).map((b) => [slotKey(b), b]));
        this.store.update((s) => {
          if (task.source === "canvas") for (const t of s.tasks) { if (t.id === task.id) t.status = "dismissed"; } // removed, the next sync would add it again
          else s.tasks = s.tasks.filter((t) => t.id !== task.id);
          s.blocks = s.blocks.filter((b) => !(b.task_id === task.id && b.status === "planned")); // keep "done" history, free only planned time
          this.replanInto(s, now);
        });
        const reassigned = this.state.blocks.filter((b) => b.status === "planned" && parseLocal(b.end) > now)
          .filter((b) => { const old = before.get(slotKey(b)); return !old || old.title !== b.title; })
          .map((b) => b.title).filter((x, i, a) => !!x && a.indexOf(x) === i);
        const filled = reassigned.length
          ? ` Its freed time went to ${reassigned.slice(0, 3).join(", ")}${reassigned.length > 3 ? " and more" : ""}.` : "";
        return { tone: "ok", text: `Deleted “${task.title}” and updated your schedule.${filled}` };
      }
      case "delete_event": {
        const q = String(a.title).toLowerCase().trim();
        const dateFilter = typeof a.date === "string" ? a.date : null;
        const matches = st.events.filter((e) =>
          e.title.toLowerCase().includes(q) && (!dateFilter || e.start.startsWith(dateFilter)));
        if (!matches.length) return { tone: "warn", text: `No event matching “${a.title}” found.` };
        const ids = new Set(matches.map((e) => e.id));
        this.store.update((s) => {
          s.events = s.events.filter((e) => !ids.has(e.id));
          this.replanInto(s, now);
        });
        return { tone: "ok", text: `Removed ${matches.length} event${matches.length > 1 ? "s" : ""} (“${matches[0].title}”) and replanned.` };
      }
      case "edit_task": {
        const said = String(a.task_query), pronoun = /^\s*(it|that|this|the (?:name|block|one))\s*$/i.test(said);
        const task = pronoun ? undefined : findTask(said);
        if (!task) {
          // "change the name" often means the block on the calendar, not an assignment
          if (typeof a.title === "string" && a.title.trim() && this.lookUp(said, null, null, now).length) return this.chatEditBlock({ target: said, title: a.title }, now);
          return { tone: "warn", text: `I couldn't find “${a.task_query}” in your tasks or on your calendar.` };
        }
        let updatedMode: WorkMode | undefined;
        this.store.update((s) => {
          const t = s.tasks.find((x) => x.id === task.id);
          if (!t) return;
          if (typeof a.title === "string" && a.title.trim()) t.title = a.title.trim();
          if (typeof a.course === "string" && a.course.trim()) t.course = a.course.trim();
          if (typeof a.category === "string") {
            t.category = a.category as Task["category"];
            t.task_type = ({ homework: "HW", quiz: "Quiz", test: "Exam", lab: "Lab", project: "Project" } as const)[t.category];
          }
          if (a.work_mode === "homework" || a.work_mode === "classwork") {
            t.work_mode = a.work_mode;
            updatedMode = a.work_mode;
            if (t.work_mode === "classwork") {
              s.blocks = s.blocks.filter((b) => !(b.task_id === t.id && b.status === "planned" && !b.locked && parseLocal(b.end) > now));
            }
          }
          if (typeof a.first_step === "string") t.first_step = a.first_step.trim();
          this.replanInto(s, now);
        });
        const label = a.title ? String(a.title).trim() : task.title;
        if (updatedMode) {
          return { tone: "ok", text: updatedMode === "classwork"
            ? `Marked “${label}” as classwork (done in class, skipped in home study blocks) and updated your schedule.`
            : `Marked “${label}” as homework and updated your schedule.` };
        }
        return { tone: "ok", text: `Updated “${label}”.` };
      }
      case "triage_inbox": {
        const act = String(a.action);
        if (act === "approve_all") {
          // accepts only: email goes out from the Inbox page's own buttons, never from chat
          const n = st.inbox.filter((i) => i.status === "new").length;
          const waiting = st.drafts.filter((d) => d.status === "draft" || d.status === "failed").length;
          this.store.update((s) => { for (const i of s.inbox) if (i.status === "new") i.status = "accepted"; });
          return { tone: n ? "ok" : "info", text: `Accepted ${n} inbox item${n === 1 ? "" : "s"}.${waiting ? ` ${waiting} draft${waiting === 1 ? " is" : "s are"} still waiting; press Send in the Inbox to send.` : ""}` };
        }
        const q = typeof a.query === "string" ? a.query.toLowerCase().trim() : "";
        const targets = st.inbox.filter((i) => i.status === "new" && (!q || `${i.subject} ${i.from} ${i.text}`.toLowerCase().includes(q)));
        if (!targets.length) return { tone: "info", text: "No matching new inbox items." };
        this.store.update((s) => {
          for (const item of targets) {
            const it = s.inbox.find((x) => x.id === item.id);
            if (!it) continue;
            it.status = act === "dismiss" ? "dismissed" : "accepted";
            if (act === "to_task") {
              s.tasks.push({
                id: `inbox-${uid()}`,
                source: "manual",
                course: it.source === "discord" ? "Club" : "Inbox",
                title: it.subject || it.text.slice(0, 60),
                category: "homework",
                task_type: "HW",
                cognitive_load: 3,
                llm_minutes: 30,
                estimated_minutes: 30,
                confidence: 0.7,
                recommended_45m_blocks: [30],
                est_source: "heuristic",
                logged_minutes: 0,
                status: "open",
              });
            }
          }
          if (act === "to_task") this.replanInto(s, now);
        });
        return { tone: "ok", text: `Updated ${targets.length} inbox item${targets.length > 1 ? "s" : ""} (${act}).` };
      }
      case "break_down_goal": {
        const goalText = String(a.goal).trim();
        const course = typeof a.course === "string" && a.course.trim() ? a.course.trim() : "Long-Term Goal";
        const steps = (c.args.steps as Array<{ title: string; due_date: string; minutes?: number; description?: string }>) ?? [];
        const created: Task[] = [];
        this.store.update((s) => {
          const goals = s.goals ?? [];
          if (!goals.some((g) => g.text.toLowerCase() === goalText.toLowerCase())) {
            goals.push({ id: `goal-${uid()}`, text: goalText, kind: "goal", added: fmtDate(now) });
            s.goals = goals;
          }
          for (const step of steps) {
            const mins = Math.max(15, Math.min(240, Math.round((Number(step.minutes) || 45) / 5) * 5));
            const t: Task = {
              id: `milestone-${uid()}`,
              source: "manual",
              course,
              title: step.title.trim(),
              description: step.description?.trim() || `Milestone for: ${goalText}`,
              category: "project",
              task_type: "Project",
              due_at: `${step.due_date}T23:59`,
              cognitive_load: 3,
              llm_minutes: mins,
              estimated_minutes: mins,
              confidence: 0.85,
              recommended_45m_blocks: [mins],
              est_source: "llm",
              logged_minutes: 0,
              status: "open",
            };
            s.tasks.push(t);
            created.push(t);
          }
          this.replanInto(s, now);
        });
        return { tone: "ok", text: `Saved goal “${goalText}” and broke it into ${created.length} scheduled milestone${created.length === 1 ? "" : "s"}.` };
      }
      case "configure_ai": {
        if (c.args.clear_memory) await this.clearChatMemory();
        const cfgPayload: Record<string, unknown> = {};
        const needsExisting = typeof a.add_fallback === "string" || typeof a.remove_fallback === "string";
        let currentFallbacks: string[] = [];
        if (needsExisting) {
          const cur = await api<{ local_llm_fallbacks?: string }>("/api/integrations/config");
          currentFallbacks = String(cur.local_llm_fallbacks ?? "").split(",").map((x) => x.trim()).filter(Boolean);
        }
        if (typeof a.model === "string" && a.model.trim()) cfgPayload.local_llm_model = a.model.trim();
        if (Array.isArray(c.args.fallbacks)) {
          cfgPayload.local_llm_fallbacks = (c.args.fallbacks as string[]).map((x) => String(x).trim()).filter(Boolean).join(", ");
        } else if (needsExisting) {
          if (typeof a.add_fallback === "string" && a.add_fallback.trim()) {
            const m = a.add_fallback.trim();
            if (!currentFallbacks.includes(m)) currentFallbacks.push(m);
          }
          if (typeof a.remove_fallback === "string" && a.remove_fallback.trim()) {
            const q = a.remove_fallback.trim().toLowerCase();
            currentFallbacks = currentFallbacks.filter((m) => !m.toLowerCase().includes(q));
          }
          cfgPayload.local_llm_fallbacks = currentFallbacks.join(", ");
        }
        if (typeof a.auto_route === "string") cfgPayload.local_llm_auto_route = a.auto_route;
        if (c.args.context_length != null) cfgPayload.local_llm_ctx = Number(c.args.context_length);

        if (Object.keys(cfgPayload).length > 0) {
          await api("/api/integrations/config", cfgPayload);
          await this.llm.refreshNativeStatus();
        }
        return { tone: "ok", text: "Updated Relay AI configuration." };
      }
    }
    return { tone: "warn", text: "Unknown command." };
  }
}

export function summarizeCanvas(what: string, data: Record<string, unknown>): string {
  const list = (data[what === "grades" ? "courses" : what] ?? data.courses ?? []) as Record<string, unknown>[];
  if (!Array.isArray(list) || !list.length) return "Nothing found on Canvas for that.";
  if (what === "grades" || what === "courses")
    return list.map((c) => `${c.course}: ${c.current_score ?? "—"}%${c.current_grade ? ` (${c.current_grade})` : ""}`).join(" · ");
  if (what === "assignments")
    return list.slice(0, 6).map((x) => {
      const desc = String(x.description ?? x.directions ?? "").replace(/\s+/g, " ").trim();
      const comments = Array.isArray(x.comments) ? (x.comments as unknown[]).map(String).join("; ") : "";
      const ws = x.worksheet ? ` worksheet: ${String(x.worksheet)}` : x.drive_url ? ` worksheet: ${String(x.drive_url)}` : "";
      return `${x.missing ? "⚠️ " : ""}${x.title}${x.course ? ` [${x.course}]` : ""}${x.due_at ? ` (due ${parseLocal(String(x.due_at)).toLocaleString("en-US", { weekday: "short", hour: "numeric", minute: "2-digit" })})` : ""}` +
        `${desc ? ` — directions: ${desc.slice(0, 300)}` : ""}${comments ? ` — comments: ${comments.slice(0, 200)}` : ""}${ws}`;
    }).join("\n");
  if (what === "announcements") return list.slice(0, 3).map((x) => `${x.course ? `${x.course}: ` : ""}${x.title}: ${String(x.text ?? "").slice(0, 200)}`).join("\n");
  if (what === "syllabus") {
    const first = list[0];
    const body = String(first.syllabus ?? first.syllabus_body ?? "");
    const head = first.course ? `${String(first.course)} syllabus:\n` : "";
    return (head + body).slice(0, 1800);
  }
  if (what === "modules")
    return list.slice(0, 8).map((x) => {
      const items = Array.isArray(x.items) ? (x.items as unknown[]).map(String).join(", ") : "";
      return `${x.course ? `${x.course}: ` : ""}${x.module ?? x.title ?? ""}${items ? ` (${items.slice(0, 200)})` : ""}`;
    }).join("\n");
  return list.slice(0, 6).map((x) => `${x.course ? `${x.course}: ` : ""}${x.module ?? x.title ?? ""}`).join(" · ");
}

export type KnowledgeTopic = "all" | "school" | "classes" | "syllabus" | "homework" | "class_notes" | "graph";

const KNOWLEDGE_TOPICS: KnowledgeTopic[] = ["all", "school", "classes", "syllabus", "homework", "class_notes", "graph"];

/** Read-only tools whose real results should be fed back to the model for a follow-up turn. */
export const READONLY_KNOWLEDGE_TOOLS = new Set<ToolCall["tool"]>(["inspect_knowledge", "ask_canvas", "look_up"]);

/** Does this request also need planning/scheduling/action or multi-source synthesis beyond a plain lookup? */
export function needsKnowledgeFollowUp(text: string): boolean {
  const t = text.toLowerCase();
  // Bare lookup questions ("what is on the biology syllabus?", "what did we cover in
  // class?", "when is the AIME?") are answered by the read itself — no follow-up round.
  const bareLookup = /^\s*(when|what|who|how many|how much|which|where)\b[^?]*\?\s*$/.test(t)
    && !/\b(plan|schedule|study|prepare|finish|prioritize|prioritise|using|based on|then|and (?:plan|schedule|study))\b/.test(t);
  if (bareLookup) return false;
  return /\b(plan|planning|schedule|reschedule|prioritize|prioritise|what should i|how should i|study for|prepare|prep|catch up|get ready|work on|finish|do (?:my|the|all)|organize|organise|roadmap|strategy|advice|synthesi[sz]e|combine|using (?:my|the)|based on|given (?:my|the)|syllabus|class notes?|what we (?:are|were) (?:doing|covering)|current unit)\b/.test(t);
}

const courseMatches = (name: string, course?: string | null): boolean => {
  if (!course) return true;
  const n = name.toLowerCase(), c = course.toLowerCase().trim();
  return !!c && (n.includes(c) || c.includes(n) || n.split(/\s+/).some((w) => w.length >= 3 && c.includes(w)));
};

/**
 * Combined, read-only knowledge snapshot: school schedule/rules, courses with teachers,
 * periods, syllabi and modules, open homework with directions/comments/worksheets,
 * recent class notes + learned concepts, and Study Graph bridges/bottlenecks.
 */
export function inspectKnowledge(state: State, topicArg: string | null | undefined, course: string | null | undefined, query: string | null | undefined, now: Date): { topic: KnowledgeTopic; records: string[]; summary: string } {
  const topic: KnowledgeTopic = (KNOWLEDGE_TOPICS.includes(topicArg as KnowledgeTopic) ? topicArg : topicArg === "teachers" ? "classes" : "all") as KnowledgeTopic;
  const q = (query ?? "").trim().slice(0, 200);
  const r = state.rules;
  // Per-section buckets with quotas, so a long homework list can never starve the
  // class-notes / graph sections out of the summary (verifier K1).
  const sections: Record<string, string[]> = { school: [], classes: [], homework: [], class_notes: [], graph: [] };

  if (topic === "all" || topic === "school") {
    const ends = Object.entries(r.school_end_by_day ?? {}).map(([d, t]) => `${DAY_NAMES[+d]} ${t}`).join(", ");
    const offDays = (r.no_school_dates ?? []).filter((d) => d >= fmtDate(now)).slice(0, 6).join(", ");
    sections.school.push(`School: ${r.school_days.map((d) => DAY_NAMES[d]).join("/")} ${r.school_start}-${r.school_end}${ends ? ` (out ${ends})` : ""}` +
      `${r.commute_min ? `, commute ${r.commute_min}m` : ""}; ${r.block_min}m blocks, ${r.break_min}m breaks, dinner ${r.dinner_start} (${r.dinner_min}m), sleep ${r.sleep_cutoff}` +
      `${r.rest_days?.length ? `; rest days ${r.rest_days.map((d) => DAY_NAMES[d]).join("/")}` : ""}${offDays ? `; no school ${offDays}` : ""}` +
      `${r.day_focus ? `; day focus ${Object.entries(r.day_focus).map(([k, v]) => `${DAY_NAMES[+k]}: ${v}`).join(", ")}` : ""}`);
  }

  if (topic === "all" || topic === "classes" || topic === "syllabus") {
    const ctxs = (state.course_contexts ?? []).filter((c) => courseMatches(c.course, course));
    if (ctxs.length) {
      for (const c of ctxs.slice(0, 6)) {
        const who = [c.teacher, c.period].filter(Boolean).join(", ");
        const bits: string[] = [];
        if (c.current_unit) bits.push(`now: ${c.current_unit}`);
        if (c.modules?.length) bits.push(`modules: ${c.modules.slice(-8).map(moduleText).filter(Boolean).join(", ")}`);
        if (c.announcements?.length) bits.push(`announcement: ${clipText(c.announcements[0], 160)}`);
        if (topic !== "classes" && c.syllabus) bits.push(`syllabus: ${clipText(c.syllabus, topic === "syllabus" ? 1800 : 400)}`);
        sections.classes.push(`${c.course}${who ? ` (${who})` : ""}${bits.length ? ` — ${bits.join("; ")}` : ""}`);
      }
    } else {
      const names = [...new Set([...(state.grades ?? []).map((g) => g.course), ...state.tasks.filter((t) => t.status === "open").map((t) => t.course)].filter(Boolean))]
        .filter((n) => courseMatches(n, course));
      for (const n of names.slice(0, 6)) sections.classes.push(`Class: ${n}`);
      if (!names.length) sections.classes.push("No classes or course contexts saved yet.");
    }
    // Teacher profiles name the teacher behind each class even before Canvas syncs a syllabus.
    if (topic === "classes" || topic === "all") {
      for (const p of (state.teacher_profiles ?? []).filter((p) => courseMatches(p.class_name, course)).slice(0, 3)) {
        const top = Object.entries(p.keywords ?? {}).sort((a, b) => b[1] - a[1]).slice(0, 5).map(([k]) => k);
        sections.classes.push(`Teacher profile: ${p.class_name}${p.teacher ? ` — ${p.teacher}` : ""}${top.length ? `; learned terms: ${top.join(", ")}` : ""} (${p.note_count} class note${p.note_count === 1 ? "" : "s"})`);
      }
    }
  }

  if (topic === "all" || topic === "homework") {
    const open = state.tasks.filter((t) => t.status === "open" && !t.deleted_at && !isPianoItem(t) && courseMatches(t.course, course))
      .sort((a, b) => (a.due_at ?? "9").localeCompare(b.due_at ?? "9"));
    const scoped = q ? open.filter((t) => `${t.course} ${t.title} ${t.description ?? ""}`.toLowerCase().includes(q.toLowerCase())) : open;
    for (const t of (scoped.length ? scoped : open).slice(0, 8)) {
      const bits: string[] = [];
      if (t.description) bits.push(`directions: ${clipText(t.description, 300)}`);
      if (t.comments?.length) bits.push(`comments: ${clipText(t.comments.join("; "), 200)}`);
      const ws = (state.worksheets ?? []).find((w) => w.id === t.worksheet_id);
      if (ws) bits.push(`worksheet: ${ws.title}`);
      else if (t.drive_url) bits.push(`worksheet: ${t.drive_url}`);
      sections.homework.push(`Open ${t.course}: ${t.title}${t.due_at ? `, due ${t.due_at.replace("T", " ")}` : ""}${t.points ? `, ${t.points} pts` : ""}, ~${t.estimated_minutes} min${bits.length ? ` — ${bits.join("; ")}` : ""}`);
    }
    if (!open.length) sections.homework.push("No open homework saved.");
  }

  if (topic === "all" || topic === "class_notes") {
    const notesText = classNotesLines(state, now, 6);
    if (notesText) {
      const keepConcepts = (state.class_note_nodes ?? []).some((n) => courseMatches(n.class_name, course) || courseMatches(n.label, course));
      sections.class_notes.push(...notesText.split("\n").filter((l) =>
        !course || courseMatches(l, course) || (l.startsWith("Learned concepts:") && keepConcepts)));
    }
    else sections.class_notes.push("No recent class notes saved yet.");
  }

  if (topic === "all" || topic === "graph") {
    const sg = studyGraphLines(state, q || course || "", now, 300);
    if (sg) sections.graph.push(sg);
    else if (topic === "graph") sections.graph.push("No Study Graph bottlenecks yet.");
  }

  const records = [...sections.school, ...sections.classes, ...sections.homework, ...sections.class_notes, ...sections.graph];
  // Course contexts are merged per-course in main.ts (good syllabus is preserved when a
  // per-course fetch 403s); here current_unit is the last module BY POSITION when the
  // payload carries positions, else the last listed module.
  const summary = records.length
    ? `Combined knowledge (${topic}${course ? `, ${course}` : ""}):\n${records.map((x) => `• ${x}`).join("\n")}`.slice(0, 9000)
    : `I have no saved ${topic} knowledge that matches.`;
  return { topic, records, summary };
}
