// Strict OpenAI-compatible function-calling tool schemas for Meta Muse Ember 1.1.
// Muse Ember 1.1 requires `strict: true` + `additionalProperties: false` + every
// property listed in `required` (optional args use nullable types) to prevent
// malformed/duplicated argument keys.

import type { ToolName } from "./heuristics";

type SchemaProp = Record<string, unknown>;

export interface OpenAIToolDef {
  type: "function";
  function: {
    name: ToolName;
    description: string;
    strict: true;
    parameters: {
      type: "object";
      properties: Record<string, SchemaProp>;
      required: string[];
      additionalProperties: false;
    };
  };
}

const str = (description?: string): SchemaProp => (description ? { type: "string", description } : { type: "string" });
const strN = (description?: string): SchemaProp => (description ? { type: ["string", "null"], description } : { type: ["string", "null"] });
const int = (description?: string): SchemaProp => (description ? { type: "integer", description } : { type: "integer" });
const intN = (description?: string): SchemaProp => (description ? { type: ["integer", "null"], description } : { type: ["integer", "null"] });
const num = (description?: string): SchemaProp => (description ? { type: "number", description } : { type: "number" });
const numN = (description?: string): SchemaProp => (description ? { type: ["number", "null"], description } : { type: ["number", "null"] });
const bool = (description?: string): SchemaProp => (description ? { type: "boolean", description } : { type: "boolean" });
const boolN = (description?: string): SchemaProp => (description ? { type: ["boolean", "null"], description } : { type: ["boolean", "null"] });
const en = (values: string[], description?: string): SchemaProp => (description ? { type: "string", enum: values, description } : { type: "string", enum: values });
const enN = (values: string[], description?: string): SchemaProp => (description ? { type: ["string", "null"], enum: [...values, null], description } : { type: ["string", "null"], enum: [...values, null] });
const arr = (items: SchemaProp, description?: string): SchemaProp => (description ? { type: "array", items, description } : { type: "array", items });
const arrN = (items: SchemaProp, description?: string): SchemaProp => (description ? { type: ["array", "null"], items, description } : { type: ["array", "null"], items });
const obj = (properties: Record<string, SchemaProp>, description?: string): SchemaProp => ({
  type: "object",
  properties,
  required: Object.keys(properties),
  additionalProperties: false,
  ...(description ? { description } : {}),
});
const objN = (properties: Record<string, SchemaProp>, description?: string): SchemaProp => ({
  type: ["object", "null"],
  properties,
  required: Object.keys(properties),
  additionalProperties: false,
  ...(description ? { description } : {}),
});

const WEEKDAY_MAP = (item: SchemaProp) => objN({ "1": item, "2": item, "3": item, "4": item, "5": item, "6": item, "7": item });
const BUCKETS = ["AIME", "USAAIO", "RESEARCH", "ACT", "PHYSICS"];
const WINDOWS = ["morning", "afternoon", "evening"];

function fn(name: ToolName, description: string, properties: Record<string, SchemaProp> = {}): OpenAIToolDef {
  return {
    type: "function",
    function: {
      name,
      description,
      strict: true,
      parameters: {
        type: "object",
        properties,
        required: Object.keys(properties),
        additionalProperties: false,
      },
    },
  };
}

/** Build strict OpenAI tool definitions for the requested tool names. */
export function buildStrictTools(keys?: ToolName[]): OpenAIToolDef[] {
  const all: Record<ToolName, OpenAIToolDef> = {
    plan_work: fn("plan_work",
      "Schedule one or more pieces of study work or homework as timed blocks on a day (no exact clock time needed; planner picks times from free gaps).",
      {
        items: arr(obj({ what: str("Goal key, class/course, or assignment name"), minutes: intN("Optional duration in minutes") }), "One item per piece of work"),
        date: strN("YYYY-MM-DD (null = today)"),
        window: enN(WINDOWS, "Preferred time of day"),
        override: boolN("true when explicitly overriding recommendations or existing blocks"),
      }),
    add_block: fn("add_block",
      "Add a block at an EXACT clock time given by the student (e.g. '4-5:30 tomorrow'). Use plan_work if no clock time was given.",
      {
        what: str("Goal key, assignment words, or block name"),
        dates: arr(str("YYYY-MM-DD")),
        start: str("HH:MM 24h"),
        end: str("HH:MM 24h"),
        kind: en(["study", "busy", "event"]),
      }),
    edit_block: fn("edit_block",
      "Modify an existing calendar block or event. Give only the fields being changed (null for unchanged fields).",
      {
        target: str("Goal key, assignment words, or block/event name"),
        date: strN("YYYY-MM-DD of current block"),
        at: strN("HH:MM inside the current block to disambiguate duplicates"),
        to_date: strN("New YYYY-MM-DD"),
        start: strN("New HH:MM"),
        end: strN("New HH:MM"),
        minutes: intN("New duration in minutes"),
        add_minutes: intN("Delta minutes (negative to shorten)"),
        shift_minutes: intN("Shift later by minutes (negative = earlier)"),
        title: strN("New display title"),
        goal: strN("Goal key to switch to"),
      }),
    move_block: fn("move_block",
      "Move an existing calendar block to another day or time window.",
      {
        target: str("Goal key or task words"),
        from_date: strN("Current YYYY-MM-DD"),
        to_date: str("Target YYYY-MM-DD"),
        window: enN(WINDOWS),
        start: strN("Exact HH:MM only if explicitly stated"),
        override: boolN("true when overriding recommendations/blocks"),
      }),
    remove_block: fn("remove_block",
      "Remove matching study block(s) from the calendar. Omit `at` to remove all matching blocks on that date/course.",
      {
        target: str("Goal key, course name, or block title"),
        date: strN("YYYY-MM-DD"),
        at: strN("Exact HH:MM only when removing one specific occurrence"),
      }),
    shift_day: fn("shift_day",
      "Shift every remaining study block on ONE day together (same order & lengths). Never use set_schedule for a one-day shift.",
      {
        date: strN("YYYY-MM-DD (null = today)"),
        start: strN("New HH:MM for first study block"),
        shift_minutes: intN("Minutes to push later (negative = earlier)"),
        override: boolN("true only if asked to override conflicts"),
      }),
    order_blocks: fn("order_blocks",
      "Reorder two blocks on a day so `first` comes before `then`.",
      { first: str(), then: str(), date: strN("YYYY-MM-DD") }),
    keep_block: fn("keep_block",
      "Pin/lock a block where it is so re-planning will not move it.",
      { target: str(), date: strN("YYYY-MM-DD") }),
    clear_day: fn("clear_day",
      "Remove every planned study block on a single day.",
      { date: str("YYYY-MM-DD") }),
    cancel_study: fn("cancel_study",
      "Cancel study blocks on a day (optionally after a specific time) until sleep cutoff.",
      { date: str("YYYY-MM-DD"), after: strN("HH:MM") }),
    schedule_task: fn("schedule_task",
      "Put all remaining work for one open assignment on a specific day.",
      { task_query: str(), date: str("YYYY-MM-DD"), window: enN(WINDOWS) }),
    add_event: fn("add_event",
      "Add a fixed appointment/event (banquet, practice, dentist, meeting). End defaults to 2h after start if null.",
      { title: str(), date: str("YYYY-MM-DD"), start: str("HH:MM"), end: strN("HH:MM") }),
    delete_event: fn("delete_event",
      "Delete/cancel a calendar event or blackout.",
      { title: str(), date: strN("YYYY-MM-DD") }),
    block_time: fn("block_time",
      "Protect time from studying (lunch, meals, breaks, chores) across one or more dates.",
      { title: str(), start: str("HH:MM"), end: str("HH:MM"), dates: arr(str("YYYY-MM-DD")) }),
    days_off: fn("days_off",
      "Mark one-off days with no school (break, sick day, holiday). Set away=true for trips with no studying.",
      { dates: arr(str("YYYY-MM-DD")), away: bool(), title: strN() }),
    preclear_task: fn("preclear_task",
      "Force an assignment to finish before a cutoff time on a date.",
      { task_query: str(), date: str("YYYY-MM-DD"), before: str("HH:MM") }),
    add_task: fn("add_task",
      "Save a dated task or long-range milestone (use College Planning for college milestones).",
      {
        title: str(),
        due_date: str("YYYY-MM-DD"),
        description: strN(),
        estimated_minutes: intN(),
        course: strN(),
        work_mode: enN(["homework", "classwork"]),
      }),
    edit_task: fn("edit_task",
      "Update an existing task's title, course, category, work_mode, or first step.",
      {
        task_query: str(),
        title: strN(),
        course: strN(),
        category: enN(["homework", "quiz", "test", "lab", "project"]),
        work_mode: enN(["homework", "classwork"]),
        first_step: strN(),
      }),
    delete_task: fn("delete_task",
      "Delete a task and its planned blocks.",
      { task_query: str() }),
    mark_done: fn("mark_done",
      "Mark an assignment done and free its planned slots.",
      { task_query: str() }),
    set_due: fn("set_due",
      "Update an assignment's due date/time.",
      { task_query: str(), date: str("YYYY-MM-DD"), time: strN("HH:MM") }),
    set_estimate: fn("set_estimate",
      "Set a task's estimated duration in minutes.",
      { task_query: str(), minutes: int() }),
    set_load: fn("set_load",
      "Set a task's cognitive load (1=routine .. 5=hard thinking).",
      { task_query: str(), cognitive_load: int("1 to 5") }),
    set_priority: fn("set_priority",
      "Set a task's priority (high, normal, or low).",
      { task_query: str(), priority: en(["high", "normal", "low"]) }),
    set_habit: fn("set_habit",
      "Create or remove a recurring weekly habit/routine (e.g. 'Chinese vocab 15 min every day').",
      {
        title: str(),
        minutes: int(),
        days: arrN(int("1=Mon..7=Sun"), "null = every day"),
        bucket: enN(BUCKETS),
        start: strN("HH:MM if fixed time"),
        remove: boolN(),
      }),
    set_bucket_target: fn("set_bucket_target",
      "Change a weekly goal's target hours per week (no specific day).",
      { bucket: en(BUCKETS), hours: num() }),
    set_goal_days: fn("set_goal_days",
      "Restrict which weekdays or time-of-day windows a weekly goal may be scheduled every week.",
      {
        bucket: en(BUCKETS),
        days: arrN(int("1=Mon..7=Sun")),
        windows: arrN(en(WINDOWS)),
      }),
    focus_day: fn("focus_day",
      "Make a specific day focused on one goal.",
      { bucket: en(BUCKETS), date: str("YYYY-MM-DD") }),
    set_weekly_focus: fn("set_weekly_focus",
      "Set the primary focus theme for this week.",
      { focus: str() }),
    set_workload: fn("set_workload",
      "Adjust study workload (lighter/normal/heavier) for one day or every day.",
      { level: en(["lighter", "normal", "heavier"]), date: strN("YYYY-MM-DD or null for every day"), daily_minutes: intN() }),
    set_grade_target: fn("set_grade_target",
      "Set a target grade percentage for a class (A=93, A-=90, B+=87).",
      { course: str(), target: numN() }),
    add_exam: fn("add_exam",
      "Add a graded exam/test so the planner ramps study before it.",
      { course: str(), date: str("YYYY-MM-DD"), start: strN("HH:MM"), weight: numN("Percent of grade"), units: arrN(str()) }),
    set_schedule: fn("set_schedule",
      "Change recurring weekly schedule rules ONLY when explicitly requested. Pass null for unchanged fields.",
      {
        school_days: arrN(int("1=Mon..7=Sun")),
        school_start: strN("HH:MM"),
        school_end: strN("HH:MM"),
        school_end_by_day: WEEKDAY_MAP(strN("HH:MM")),
        commute_min: intN(),
        after_school_min: intN(),
        dinner_start: strN("HH:MM"),
        dinner_min: intN(),
        sleep_cutoff: strN("HH:MM"),
        weekend_start: strN("HH:MM"),
        block_min: intN(),
        break_min: intN(),
        min_block_min: intN(),
        preclear_hours: intN(),
        event_prep_min: intN(),
        rest_days: arrN(int("1=Mon..7=Sun")),
        quiet_weekday: arrN(str()),
        quiet_weekend: arrN(str()),
        quiet_by_day: WEEKDAY_MAP(arrN(str())),
      }),
    save_goal: fn("save_goal",
      "Save a long-range goal or lasting student preference.",
      { text: str(), kind: en(["goal", "note"]), by: strN("YYYY-MM-DD") }),
    remove_goal: fn("remove_goal",
      "Remove a saved goal or preference matching words from it.",
      { text: str() }),
    break_down_goal: fn("break_down_goal",
      "Save a long-term goal and break it into sequenced milestone tasks.",
      {
        goal: str(),
        course: strN(),
        steps: arr(obj({ title: str(), due_date: str("YYYY-MM-DD"), minutes: intN(), description: strN() })),
      }),
    remember: fn("remember",
      "Store or forget a fact, lesson, or slang definition in long-term memory.",
      { kind: en(["profile", "lesson", "slang"]), text: str(), term: strN(), meaning: strN(), forget: boolN() }),
    prioritize: fn("prioritize",
      "Rank open tasks with the urgency/importance and effort/impact priority matrix (read-only).",
      { limit: intN() }),
    decision_matrix: fn("decision_matrix",
      "Compute a weighted decision matrix for comparing 2-6 options (read-only).",
      {
        question: str(),
        options: arr(str()),
        criteria: arr(obj({ name: str(), weight: num("1-5"), lower_better: boolN() })),
        scores: arr(arr(num("0-10"))),
      }),
    explain_plan: fn("explain_plan",
      "Explain why the schedule looks the way it does for a day (read-only).",
      { date: strN("YYYY-MM-DD") }),
    ask_user: fn("ask_user",
      "Ask the student ONE clarifying question with 2-4 options when genuinely ambiguous. Emit no other calls in the same turn.",
      { question: str(), options: arr(str()) }),
    ask_canvas: fn("ask_canvas",
      "Read live Canvas data (grades, assignments, announcements, modules, syllabus).",
      { what: en(["grades", "assignments", "announcements", "modules", "syllabus"]), course: strN(), search: strN() }),
    inspect_knowledge: fn("inspect_knowledge",
      "Read-only combined lookup across school schedule, classes, syllabus, homework, class notes, and Study Graph. Call FIRST when planning homework or answering multi-source questions.",
      { topic: en(["all", "school", "classes", "syllabus", "homework", "class_notes", "graph"]), course: strN(), query: strN() }),
    look_up: fn("look_up",
      "Read-only lookup from saved records (mine) or trusted web sites (maa, usaaio, wikipedia).",
      {
        source: en(["web", "mine"]),
        query: str(),
        site: enN(["maa", "usaaio", "wikipedia"]),
        topic: enN(["grades", "assignments", "exams", "events", "study_time", "worksheets", "inbox", "goals", "syllabus", "class_notes", "classes", "school"]),
      }),
    timer: fn("timer",
      "Start, pause, resume, or stop the focus timer.",
      { action: en(["start", "pause", "resume", "stop"]), target: strN() }),
    draft_email: fn("draft_email",
      "Create an email draft for the student to review (never sends).",
      { to: str(), subject: str(), body: str(), reason: str() }),
    check_in: fn("check_in",
      "Record the student's mood check-in (1 rough .. 5 great).",
      { mood: int("1 to 5") }),
    triage_inbox: fn("triage_inbox",
      "Manage inbox items (approve_all, accept, dismiss, to_task). Never sends email.",
      { action: en(["approve_all", "accept", "dismiss", "to_task"]), query: strN() }),
    undo_last: fn("undo_last", "Undo the previous chat change."),
    configure_ai: fn("configure_ai",
      "Edit Relay AI model, fallback pool, auto-route mode, context length, or clear chat memory.",
      {
        model: strN(),
        add_fallback: strN(),
        remove_fallback: strN(),
        fallbacks: arrN(str()),
        auto_route: enN(["auto", "fallback", "pinned"]),
        context_length: intN(),
        clear_memory: boolN(),
      }),
  };

  const selected = keys ?? (Object.keys(all) as ToolName[]);
  return selected.filter((k) => all[k]).map((k) => all[k]);
}

/** Strip null properties produced by OpenAI strict-mode schemas before passing to validateCalls. */
export function stripNullArgs(args: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(args)) {
    if (v === null || v === undefined) continue;
    if (Array.isArray(v)) {
      out[k] = v.map((item) => (item && typeof item === "object" && !Array.isArray(item) ? stripNullArgs(item as Record<string, unknown>) : item));
    } else if (typeof v === "object") {
      const nested = stripNullArgs(v as Record<string, unknown>);
      if (Object.keys(nested).length > 0) out[k] = nested;
    } else {
      out[k] = v;
    }
  }
  return out;
}
