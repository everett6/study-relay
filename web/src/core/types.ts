// Shared state document. Mirrors server/state.go field-for-field.

import type { DriveFolderItem, WorksheetItem } from "../app/worksheetsApi";

export interface Rules {
  school_days: number[]; // 1=Mon .. 7=Sun
  rest_days?: number[];  // 1=Mon .. 7=Sun kept free of study
  school_start: string;
  school_end: string;
  /** per ISO weekday ("1"=Mon) dismissal overrides, e.g. block days */
  school_end_by_day?: Record<string, string>;
  commute_min?: number;
  after_school_min: number;
  dinner_start: string;
  dinner_min: number;
  sleep_cutoff: string;
  weekend_start: string;
  block_min: number;
  break_min: number;
  min_block_min: number;
  preclear_hours: number;
  event_prep_min: number;
  quiet_weekday: string[];
  quiet_weekend: string[];
  quiet_by_day?: Record<string, string[]>;
  /** ISO weekday ("1"=Mon..7=Sun) standing theme label / split hint (e.g. "AIME & half HW"). */
  day_focus?: Record<string, string>;
  /** weekly goal -> the only weekdays it may be planned on (1=Mon..7=Sun); missing = any day */
  goal_days?: Record<string, number[]>;
  /** weekly goal -> allowed time-of-day windows (morning < 12:00, afternoon 12-17, evening >= 17) */
  goal_windows?: Record<string, ("morning" | "afternoon" | "evening")[]>;
  /** one-off YYYY-MM-DD dates with no school (break, sick day, school closed) */
  no_school_dates?: string[];
  /** the student's own study budget in minutes per day (default: the planner's) */
  daily_study_min?: number;
  /** YYYY-MM-DD -> goals the student removed from that day */
  skip_goal_dates?: Record<string, string[]>;
  /** one-off budgets by YYYY-MM-DD ("less work today") */
  day_caps?: Record<string, number>;
  /** the one thing that matters most this week; the planner protects time for it */
  weekly_focus?: string;
  /** short routines done every day (or on set weekdays): one block of `minutes` on each of those days */
  habits?: Habit[];
  /** YYYY-MM-DD dates where auto-planning of study & habit blocks is paused so the student builds the day manually;
   * real free windows stay open and pinned/done blocks remain. */
  manual_days?: string[];
  class_notes_folder?: string;
  class_notes_save_audio?: boolean;
}

export interface Habit {
  id: string;
  title: string;
  minutes: number;
  /** fixed start time "HH:MM" ("Affecienta 3:00-3:30 every day"); without it the planner picks the time */
  start?: string;
  /** 1=Mon .. 7=Sun; missing or empty = every day except rest days */
  days?: number[];
  /** weekly goal it counts toward */
  bucket?: string;
}

export interface Bucket {
  key: string;
  name: string;
  target_hours: number;
  logged_minutes: number;
  week: string;
  load: number;
}

export type Category = "homework" | "quiz" | "test" | "lab" | "project";
export type TaskType = "HW" | "Quiz" | "Exam" | "Project" | "Lab";
export type WorkMode = "homework" | "classwork";

export interface Task {
  id: string;
  source: string;
  course: string;
  title: string;
  description?: string;
  comments?: string[];
  category: Category;
  task_type: TaskType;
  work_mode?: WorkMode;
  points?: number | null;
  due_at?: string;
  cognitive_load: number;
  llm_minutes: number;
  estimated_minutes: number;
  human_minutes?: number | null;
  confidence: number;
  recommended_45m_blocks: number[];
  est_source: "llm" | "heuristic" | "human";
  /** one short line on why the estimate is what it is (signals from Canvas, or the model's reason) */
  est_why?: string;
  /** a due date the student changed by hand; Canvas sync keeps it */
  due_override?: string;
  logged_minutes: number;
  /** dismissed = deleted Canvas work, kept so the next sync does not add it again */
  status: "open" | "done" | "dismissed";
  preclear_by?: string;
  first_step?: string;
  first_step_done?: boolean;
  /** ordered steps the work was broken into (by the model, or a template offline) */
  steps?: { title: string; minutes: number; load: number; done?: boolean }[];
  /** true when the student marked or phrased this task as needing to be finished today */
  do_today?: boolean;
  /** YYYY-MM-DD the do_today pin was set for; once today passes it, the pin expires (undated tasks) */
  do_today_date?: string;
  /** high = pull work forward, low = yield to everything else; absent = normal */
  priority?: "high" | "normal" | "low";
  /** a spaced review: days it waits; the planner keeps it off earlier days */
  review_gap?: number;
  /** the worksheet this task was assigned from (Google Drive / Study Flow vault) */
  worksheet_id?: string;
  /** direct download URL for the task's worksheet file */
  download_url?: string;
  /** link to the worksheet file in Google Drive */
  drive_url?: string;
  /** name of a linked contributor who assigned this task */
  assigned_by?: string;
  updated_at?: number;
  deleted_at?: number;
}

export interface CalEvent {
  id: string;
  title: string;
  kind: "event" | "blackout";
  start: string;
  end: string;
  updated_at?: number;
  deleted_at?: number;
}

export interface Block {
  id: string;
  date: string;
  start: string;
  end: string;
  kind: "task" | "bucket";
  task_id?: string;
  /** the routine (Rules.habits) this block is for */
  habit?: string;
  bucket: string;
  title: string;
  load: number;
  quiet: boolean;
  locked: boolean;
  status: "planned" | "done" | "missed";
  updated_at?: number;
  deleted_at?: number;
}

export type SubtimerStatus = "open" | "solved" | "review";

export interface Subtimer {
  id: string;
  label: string;
  state: "idle" | "running" | "paused" | "done";
  elapsed_sec: number;
  started_at?: string;
  status?: SubtimerStatus;
}

export interface Timer {
  state: "idle" | "running" | "paused";
  bucket?: string;
  task_id?: string;
  block_id?: string;
  planned_min?: number;
  started_at?: string; // RFC3339
  elapsed_sec: number;
  next_action?: string;
  subtimers?: Subtimer[];
  active_subtimer_id?: string;
}

export interface Session {
  id: string;
  bucket: string;
  task_id?: string;
  planned_min: number;
  actual_min: number;
  energy: string;
  outcome: string;
  confidence?: 1 | 2 | 3;
  note?: string;
  ended_at: string;
  subtimers?: Subtimer[];
  active_subtimer_id?: string;
}

export interface Feedback {
  kind: "correction" | "session";
  task_id?: string;
  bucket?: string;
  task_type: string;
  course?: string;
  ai_minutes: number;
  real_minutes: number;
  energy?: string;
  at: string;
}

export interface AtRisk {
  task_id: string;
  title: string;
  minutes: number;
  reason: string;
}

export interface Meta {
  needs_replan: boolean;
  at_risk: AtRisk[];
  /** fingerprint of the planner inputs the current plan was built from */
  plan_key?: string;
  last_canvas_sync?: string;
  /** timestamp of the last successful Drive sync (mirrors server/state.go Meta.LastDriveSync) */
  last_drive_sync?: string;
  /** id of the browser's last save (see Store.flush) */
  put_id?: string;
  updated_by: string;
  updated_at: string;
}

/** One problem-log entry (mirrors server/state.go ProblemLog). */
export interface ProblemLog {
  id: string;
  bucket: string;
  topic: string;
  attempted: number;
  solved: number;
  error_type?: string;
  at: string;
}

/**
 * One named contributor link (mirrors server/state.go LinkedAccount).
 * `token_hash` is persisted server-side and stripped from API responses;
 * the browser only ever sees it inside a synced state document.
 */
export interface LinkedAccount {
  id: string;
  name: string;
  role?: string;
  token_hash?: string;
  can_add_tasks: boolean;
  can_add_events: boolean;
  can_view_schedule: boolean;
  auto_schedule: boolean;
  default_course?: string;
  created_at: string;
  last_used_at?: string;
  revoked?: boolean;
}

export interface CfCStep {
  t: number; // epoch ms
  x: number[];
  y?: number; // log pace ratio target
  key?: string;
}

export interface CfCSnapshot {
  hidden: number;
  backbone: number;
  params: number[];
  m: number[];
  v: number[];
  step: number;
  updates: number;
  last_loss: number | null;
  history: CfCStep[];
}

export interface InboxItem {
  id: string;
  source: "discord" | "email" | "screenshot" | "canvas" | "thought" | "linked";
  external_id: string;
  from: string;
  subject: string;
  text: string;
  url?: string;
  received_at: string;
  tags: string[];
  status: "new" | "accepted" | "dismissed";
}

export interface Draft {
  id: string;
  to: string;
  subject: string;
  body: string;
  reason: string;
  status: "draft" | "sent" | "failed";
  created_at: string;
  sent_at?: string;
  error?: string;
  inbox_id?: string;
}

/** One hit/miss/check-in observation feeding the adaptive baseline. */
export interface MomentumEvent {
  at: string; // local ISO
  kind: "hit" | "miss" | "partial" | "checkin";
  minutes?: number;
  energy?: "low" | "med" | "high";
  mood?: number; // 1..5 from the optional check-in
  key?: string; // block id (dedupe)
}

export type Mode = "thriving" | "steady" | "stretched" | "overloaded";

export interface Momentum {
  events: MomentumEvent[];
  fast: number; // EWMA hit rate, last few blocks
  slow: number; // EWMA hit rate, personal baseline
  energy: number; // 0..1
  mood: number | null; // 0..1
  mode: Mode;
  since: string; // when the mode last changed
}

/** Work that is hurting a grade: past due and never turned in, or graded 0. */
export interface WorkFlag {
  id: string;            // canvas assignment id
  course: string;
  title: string;
  kind: "missing" | "zero";
  points: number;
  score: number | null;
  due_at?: string;
  url?: string;
  /** Canvas still accepts a submission (not locked) */
  can_submit: boolean;
  status: "open" | "planned" | "dismissed";
  task_id?: string;
  seen: string;          // last sync that still saw it
}

/** One Canvas course grade plus a daily history (newest last) so the planner can see trends. */
export interface CourseGrade {
  course: string;
  score: number | null;
  grade: string | null;
  /** the student's goal for this course (percent); default 93 */
  target?: number | null;
  /** true = leave this course out of focus planning (e.g. PE) */
  ignore?: boolean;
  history: { date: string; score: number }[];
  updated: string;
}

export interface AIMemoryMessage {
  role: "user" | "assistant";
  content: string;
}

/** A lasting change the student asked for in chat, kept so later plans respect it. */
export interface ChatDecision { date: string; said: string; did: string; key?: string }

export interface StudentGoal {
  id: string;
  text: string;
  kind: "goal" | "note";
  by?: string;   // YYYY-MM-DD
  added: string; // YYYY-MM-DD
}

export type FocusMode = "study_blocks" | "strict_study" | "always" | "off";
export type DomainCategory = "study" | "research" | "reference" | "distraction" | "neutral";

export interface BrowserFocusConfig {
  mode: FocusMode;
  blocklist: string[];
  allowlist: string[];
  block_yt_shorts: boolean;
  block_youtube_all: boolean;
  updated_at?: string;
}

export interface DomainUsageStat {
  category: DomainCategory;
  seconds: number;
  visits: number;
  blocked: number;
}

export interface BrowserBypassLog {
  at: string;
  domain: string;
  reason: string;
  min: number;
  browser?: string;
}

export interface BrowserUsageDay {
  date: string;
  by_domain: Record<string, DomainUsageStat>;
  hourly_study_sec?: Record<string, number>;
  hourly_dist_sec?: Record<string, number>;
  blocked_attempts: number;
  bypasses: number;
  bypass_logs?: BrowserBypassLog[];
}

export interface BrowserUsage {
  config: BrowserFocusConfig;
  days: Record<string, BrowserUsageDay>;
}

export interface DomainInsightItem {
  domain: string;
  minutes: number;
  category?: DomainCategory;
  blocked?: number;
}

export interface BrowserInsights {
  today_study_min: number;
  today_distraction_min: number;
  today_neutral_min: number;
  today_focus_score: number | null;
  week_study_min: number;
  week_distraction_min: number;
  week_focus_score: number | null;
  blocked_today: number;
  blocked_week: number;
  bypasses_today: number;
  bypasses_week: number;
  top_study_domains: DomainInsightItem[];
  top_distraction_domains: DomainInsightItem[];
  peak_focus_hours: number[];
  peak_distraction_hours: number[];
  hourly_study_min: number[];
  hourly_distraction_min: number[];
  insights: string[];
}

/** One persistent concept node distilled from class-note transcripts (mirrors server/state.go ClassNoteNode). */
export interface ClassNoteNode {
  id: string;
  class_name: string;
  label: string;
  detail?: string;
  kind?: "concept" | "term" | "procedure" | "example";
  subject?: string;
  source?: "graph" | "transcript" | "distill" | "manual" | "server";
  seen_count?: number;
  last_seen_at?: string;
  updated_at?: number;
}

/** Syllabus / current-unit snapshot for one Canvas course (mirrors server/state.go CourseContext). */
export interface CourseContext {
  course: string;
  course_id?: string;
  teacher?: string;
  period?: string;
  syllabus?: string;
  current_unit?: string;
  modules?: string[];
  announcements?: string[];
  updated_at?: string;
}

/** Lightweight vocal signature learned per teacher/class (mirrors server VoiceSignature). */
export interface VoiceSignature {
  centroid_hz: number;
  zcr: number;
  energy: number;
  samples: number;
}

/** Slowly-learned profile for one teacher/class pair (mirrors server TeacherClassProfile). */
export interface TeacherClassProfile {
  class_name: string;
  teacher?: string;
  subject?: string;
  keywords: Record<string, number>;
  hours: number[];
  weekdays: number[];
  voice?: VoiceSignature;
  note_count: number;
  confirmed_count?: number;
  updated_at: string;
}

export interface State {
  goals?: StudentGoal[];
  decisions?: ChatDecision[];
  rules: Rules;
  buckets: Bucket[];
  tasks: Task[];
  events: CalEvent[];
  blocks: Block[];
  timer: Timer;
  sessions: Session[];
  feedback: Feedback[];
  cfc?: CfCSnapshot | null;
  momentum?: Momentum | null;
  inbox: InboxItem[];
  drafts: Draft[];
  meta: Meta;
  grades?: CourseGrade[];
  flags?: WorkFlag[];
  ai_memory?: AIMemoryMessage[];
  /** what the assistant has learned about this student: profile facts, lessons from corrections, their slang */
  ai_notes?: AINote[];
  /** USAAIO 10-week plan progress: done session numbers (see core/tracks.ts) */
  usaaio?: { done: number[]; updated_at?: number };
  /** Progress for the other built-in session tracks (PHYSICS, AIME), see core/tracks.ts */
  tracks?: Record<string, { done: number[]; updated_at?: number }>;
  /** Worksheets synced with the relay's Google Drive vault (see app/worksheetsApi.ts) */
  worksheets?: WorksheetItem[];
  /** Connected Drive folders for the worksheet tracks */
  drive_folders?: DriveFolderItem[];
  /** Focus extension rules and domain-only usage stats synced from browser extensions */
  browser_usage?: BrowserUsage;
  /** Recent class notes transcripts synced via the relay */
  class_notes?: { id: string; class_name: string; file_name: string; url?: string; summary?: string; created_at: string; chars: number; seconds?: number; teacher?: string; nodes_count?: number; classification_confidence?: number; auto_sent?: boolean; distilled_at?: string }[];
  /** Persistent concept nodes distilled from class lectures; primes Whisper and feeds the Study Graph. */
  class_note_nodes?: ClassNoteNode[];
  /** Syllabus, teacher, period, current unit and modules per Canvas course. */
  course_contexts?: CourseContext[];
  /** Slowly learned teacher/class profiles (keywords, hours, voice) for classifying class audio. */
  teacher_profiles?: TeacherClassProfile[];
  /** Problem-log entries (attempted/solved by bucket+topic; mirrors server/state.go Problems). */
  problems?: ProblemLog[];
  /** Named contributor links (mirrors server/state.go LinkedAccounts). */
  linked_accounts?: LinkedAccount[];
}

export const SCHOOL = "SCHOOL";

export function defaultState(): State {
  return {
    rules: {
      school_days: [1, 2, 3, 4, 5], school_start: "08:30", school_end: "15:30",
      after_school_min: 45, dinner_start: "19:00", dinner_min: 90, sleep_cutoff: "22:30",
      weekend_start: "09:00", block_min: 45, break_min: 10, min_block_min: 20,
      preclear_hours: 48, event_prep_min: 30,
      quiet_weekday: ["16:15-18:30"], quiet_weekend: ["09:00-12:00", "14:00-17:00"],
    },
    buckets: [
      { key: "AIME", name: "AIME (Competition Math)", target_hours: 6, logged_minutes: 0, week: "", load: 5 },
      { key: "USAAIO", name: "USAAIO (AI Olympiad)", target_hours: 5, logged_minutes: 0, week: "", load: 5 },
      { key: "RESEARCH", name: "ISEF / Synopsys Research", target_hours: 6, logged_minutes: 0, week: "", load: 5 },
      { key: "ACT", name: "ACT Prep", target_hours: 3, logged_minutes: 0, week: "", load: 4 },
      { key: "PHYSICS", name: "Physics / Extra STEM", target_hours: 3, logged_minutes: 0, week: "", load: 3 },
      { key: SCHOOL, name: "Tier 1 School", target_hours: 0, logged_minutes: 0, week: "", load: 3 },
    ],
    tasks: [], events: [], blocks: [], sessions: [], feedback: [],
    timer: { state: "idle", elapsed_sec: 0 },
    cfc: null, momentum: null, inbox: [], drafts: [],
    meta: { needs_replan: true, at_risk: [], updated_by: "browser", updated_at: "" },
  };
}

/** One thing the assistant learned (Hermes-style self-curated memory). Kept small and shown in every prompt. */
export interface AINote {
  id: string;
  kind: "profile" | "lesson" | "slang";
  text: string;
  /** slang only: the word the student uses and what it means */
  term?: string;
  meaning?: string;
  date: string;
  /** model = the assistant chose to remember it; auto = recorded from a correction */
  source: "model" | "auto";
  /** how many times it was confirmed or used; low-use notes are dropped first */
  hits?: number;
}
