// Canvas sync in the browser. Every request goes through the relay's /api/canvas/proxy
// (no CORS, and the relay can supply its own token from .env so the browser holds none).

import type { Category, CourseContext, Task, WorkMode } from "./types";
import { fmtLocal } from "./time";
import { TASK_TYPE } from "../ai/heuristics";

const detectWorkMode = (title: string): WorkMode | undefined =>
  /\b(classwork|in[- ]?class)\b/i.test(title) ? "classwork"
    : /\b(homework|\bhw\b)\b/i.test(title) ? "homework"
      : undefined;

const RULES: [Category, RegExp][] = [
  ["test", /\b(test|exam|midterm|final|unit assessment|ap practice exam)\b/],
  ["quiz", /\bquiz(zes)?\b/],
  ["lab", /\blab\b/],
  ["project", /\b(project|essay|paper|presentation|dbq|leq|research|draft|portfolio)\b/],
];

export function classify(title: string, description = "", isQuiz = false): Category {
  const t = title.toLowerCase();
  for (const [cat, re] of RULES) if (re.test(t)) return cat;
  if (isQuiz) return "quiz";
  if (/\blab report\b/.test(description.toLowerCase())) return "lab";
  return "homework";
}

const KEEP = new Set(["AP", "IB", "AB", "BC", "II", "III", "US", "STEM"]);

/** "P-BIOLOGY - Q2000XX - NGUYEN - Period 04" -> "Biology"; normal names pass through. */
export function cleanCourse(name: string): string {
  let n = (name || "").trim().replace(/^[A-Z]{1,2}-(?=[A-Z])/, "");
  n = n.split(" - ")[0].trim();
  if (n && n === n.toUpperCase()) {
    n = n.split(/\s+/).map((w) => w.split("/").map((p) =>
      KEEP.has(p) || /\d/.test(p) ? p : p.charAt(0) + p.slice(1).toLowerCase()).join("/")).join(" ");
  }
  return n || name;
}

const titleCaseWord = (w: string): string => {
  if (!w) return w;
  if (KEEP.has(w.toUpperCase()) || /\d/.test(w)) return w;
  if (w === w.toUpperCase() && /[A-Z]/.test(w)) return w.charAt(0) + w.slice(1).toLowerCase();
  return w;
};

/**
 * Split a Canvas course name into course / teacher / period.
 * Handles ESUHSD-style names ("P-BIOLOGY - Q2000XX - NGUYEN - Period 04" ->
 * {course:"Biology", teacher:"Nguyen", period:"Period 04"}) and also
 * parenthesised/bracketed teachers or trailing "Period N" on plain names.
 * When no teacher/period segment is present both are left undefined.
 */
export function parseCourseTeacherPeriod(name: string): { course: string; teacher?: string; period?: string } {
  const raw = (name || "").trim();
  const course = cleanCourse(raw);
  if (!raw) return { course };
  let teacher: string | undefined;
  let period: string | undefined;
  const periodMatch = raw.match(/\b(period\s*\d+)\b/i);
  if (periodMatch) {
    const num = periodMatch[1].match(/\d+/)?.[0] ?? "";
    period = `Period ${num}`;
  }
  // Parenthesised / bracketed teacher: "Biology (Nguyen)" / "Biology [Nguyen]"
  const bracket = raw.match(/[\[(]([A-Za-z][A-Za-z .'-]{1,30})[\])]/);
  if (bracket && !/period/i.test(bracket[1])) teacher = bracket[1].trim();
  if (!teacher) {
    // Segmented form: drop the course segment, the code segment, and a trailing Period segment;
    // the remaining all-caps word(s) are the teacher ("NGUYEN" -> "Nguyen").
    const parts = raw.split(" - ").map((p) => p.trim()).filter(Boolean);
    if (parts.length >= 3) {
      const rest = parts.slice(1).filter((p) => !/^period\b/i.test(p));
      // rest[0] is usually the section code (Q2000XX / S8100XP); a teacher follows it.
      const cand = rest.find((p) => !/^[A-Z]{1,3}\d/i.test(p) && !/^\d+$/.test(p) && /[A-Za-z]{2,}/.test(p));
      if (cand) teacher = cand.split(/\s+/).map(titleCaseWord).join(" ");
    }
  }
  if (!teacher) {
    // Trailing teacher on a plain name: "Biology - Nguyen" (only when the tail looks like a name, not a code/period)
    const parts = raw.split(" - ").map((p) => p.trim()).filter(Boolean);
    if (parts.length === 2 && !/^period\b/i.test(parts[1]) && !/^[A-Z]{1,3}\d/i.test(parts[1]) && /^[A-Z][A-Za-z.'-]+$/.test(parts[1])) {
      teacher = titleCaseWord(parts[1]);
    }
  }
  return { course, ...(teacher ? { teacher } : {}), ...(period ? { period } : {}) };
}

export function stripHtml(html: string): string {
  return (html || "").replace(/<(script|style)[\s\S]*?<\/\1>/gi, " ").replace(/<br\s*\/?>|<\/p>|<\/li>/gi, "\n")
    .replace(/<[^>]+>/g, " ").replace(/&nbsp;/g, " ").replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/[ \t]+/g, " ").replace(/\s*\n\s*/g, "\n").trim();
}

interface RawCourse {
  id: number | string; name: string;
  syllabus_body?: string | null;
  enrollments?: { type?: string; computed_current_score?: number | null; computed_current_grade?: string | null }[];
}
export interface GradeIn { course: string; score: number | null; grade: string | null }

/** Current score per course from a courses list fetched with include[]=total_scores. */
export function parseGrades(courses: RawCourse[]): GradeIn[] {
  return courses.map((c) => {
    const e = c.enrollments?.find((x) => !x.type || x.type === "student") ?? c.enrollments?.[0];
    return { course: cleanCourse(c.name), score: e?.computed_current_score ?? null, grade: e?.computed_current_grade ?? null };
  }).filter((g) => g.course);
}

export interface FlagIn { id: string; course: string; title: string; kind: "missing" | "zero"; points: number; score: number | null; due_at?: string; url?: string; can_submit: boolean }

/** Past-due missing work that hurts the grade (no redo assignments). */
export function parseFlags(course: RawCourse, list: RawAssignment[], now: Date): FlagIn[] {
  const name = cleanCourse(course.name);
  const out: FlagIn[] = [];
  for (const a of list) {
    const pts = a.points_possible ?? 0;
    const sub = a.submission;
    if (pts <= 0 || sub?.excused) continue;
    const due = a.due_at ? new Date(a.due_at) : null;
    const pastDue = !!due && due.getTime() < now.getTime();
    const types = (a.submission_types ?? []).filter((t) => t !== "none" && t !== "on_paper" && t !== "not_graded" && t !== "external_tool");
    const neverIn = pastDue && types.length > 0 && !sub?.submitted_at && (!sub || sub.workflow_state === "unsubmitted") && sub?.score == null;
    if (!sub?.missing && !neverIn) continue;
    out.push({ id: `canvas-${a.id}`, course: name, title: a.name.trim(), kind: "missing", points: pts,
      score: sub?.score ?? null, due_at: due ? fmtLocal(due) : undefined, url: a.html_url, can_submit: !a.locked_for_user });
  }
  return out;
}

/** Just the grades (one request). */
export async function fetchGrades(f: Fetcher): Promise<GradeIn[]> {
  return parseGrades(await getAll<RawCourse>(f, "/api/v1/courses?enrollment_state=active&include[]=total_scores&per_page=50"));
}
interface RawAssignment {
  id: number | string; name: string; description?: string | null; due_at?: string | null;
  points_possible?: number | null; submission_types?: string[]; is_quiz_assignment?: boolean;
  html_url?: string; locked_for_user?: boolean;
  submission?: {
    workflow_state?: string; submitted_at?: string | null; score?: number | null; missing?: boolean; excused?: boolean; late?: boolean;
    submission_comments?: { author_name?: string; comment?: string }[];
  } | null;
}

const isSubmitted = (a: RawAssignment): boolean =>
  !!a.submission && (!!a.submission.submitted_at || ["submitted", "graded", "pending_review"].includes(a.submission.workflow_state ?? ""));

/** Convert Canvas assignments into open tasks (submitted ones are dropped). */
export function parseAssignments(course: RawCourse, list: RawAssignment[], now: Date): Task[] {
  const courseName = cleanCourse(course.name);
  const out: Task[] = [];
  for (const a of list) {
    const sub = a.submission;
    if (isSubmitted(a)) continue;
    const due = a.due_at ? new Date(a.due_at) : null;
    if (due && due.getTime() < now.getTime() - 3 * 86400000) continue; // long past
    const subTypes = (a.submission_types ?? []).filter((x) => x && x !== "none" && x !== "not_graded").map((x) => x.replace(/^online_/, "").replace(/_/g, " "));
    const desc = (stripHtml(a.description ?? "").slice(0, 2000) + (subTypes.length ? `\nSubmit: ${subTypes.join(", ")}` : "")).trim();
    const comments = (sub?.submission_comments ?? [])
      .map((c) => {
        const txt = stripHtml(c.comment ?? "");
        return txt ? (c.author_name ? `${c.author_name}: ${txt}` : txt) : "";
      })
      .filter(Boolean)
      .slice(-10);
    const cat = classify(a.name, desc, !!a.is_quiz_assignment || (a.submission_types ?? []).includes("online_quiz"));
    const work_mode = detectWorkMode(a.name);
    out.push({
      id: `canvas-${a.id}`, source: "canvas", course: courseName, title: a.name.trim(), description: desc,
      comments: comments.length ? comments : undefined,
      category: cat, task_type: TASK_TYPE[cat], ...(work_mode ? { work_mode } : {}), points: a.points_possible ?? null,
      due_at: due ? fmtLocal(due) : undefined, cognitive_load: 3, llm_minutes: 0, estimated_minutes: 0,
      human_minutes: null, confidence: 0, recommended_45m_blocks: [], est_source: "heuristic",
      logged_minutes: 0, status: "open",
    });
  }
  return out;
}

/** Offset (ms) of `tz` from UTC at the given wall-clock fields, via Intl (no tz database needed). */
function tzOffsetMs(tz: string, y: number, mo: number, d: number, h: number, mi: number, s: number): number | null {
  try {
    const asUTC = Date.UTC(y, mo - 1, d, h, mi, s);
    const parts = new Intl.DateTimeFormat("en-US", { timeZone: tz, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit" })
      .formatToParts(new Date(asUTC));
    const get = (t: string) => Number(parts.find((p) => p.type === t)?.value ?? NaN);
    const wallAsUTC = Date.UTC(get("year"), get("month") - 1, get("day"), get("hour"), get("minute"), get("second"));
    return Number.isFinite(wallAsUTC) ? wallAsUTC - asUTC : null;
  } catch { return null; }
}

/** FNV-1a (two seeds) over the full UID: short, stable, and sensitive to the whole string. */
function icsHash(s: string): string {
  let h1 = 0x811c9dc5, h2 = 0x01000193;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 0x01000193) >>> 0;
    h2 = Math.imul(h2 ^ (c + i), 0x85ebca6b) >>> 0;
  }
  return `${h1.toString(16).padStart(8, "0")}${h2.toString(16).padStart(8, "0")}`;
}

/** Minimal VEVENT parser for the Canvas calendar feed (assignments show up as all-day or timed events). */
export function parseICS(text: string, now: Date): Task[] {
  const unfolded = text.replace(/\r?\n[ \t]/g, "");
  const out: Task[] = [];
  for (const ev of unfolded.split("BEGIN:VEVENT").slice(1)) {
    const get = (k: string) => ev.match(new RegExp(`^${k}(?:;[^:]*)?:(.*)$`, "m"))?.[1]?.trim() ?? "";
    const summary = get("SUMMARY").replace(/\\,/g, ",").replace(/\\n/g, " ");
    const dt = get("DTSTART");
    if (!summary || !dt) continue;
    const m = dt.match(/^(\d{4})(\d{2})(\d{2})(?:T(\d{2})(\d{2})(\d{2})(Z)?)?/);
    if (!m) continue;
    // DTSTART may carry ;TZID=Area/City: the wall-clock fields are in that zone, not local.
    // Resolve the zone's UTC offset with Intl and convert to an absolute instant.
    const tzid = ev.match(/^DTSTART;[^:\r\n]*TZID=([^;:\r\n]+)/im)?.[1]?.trim();
    let due: Date;
    if (m[4] === undefined) due = new Date(+m[1], +m[2] - 1, +m[3], 23, 59);
    else if (m[7]) due = new Date(Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5]));
    else if (tzid) {
      const off = tzOffsetMs(tzid, +m[1], +m[2], +m[3], +m[4], +m[5], +m[6]);
      due = off != null
        ? new Date(Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]) - off)
        : new Date(+m[1], +m[2] - 1, +m[3], +m[4], +m[5]);
    } else due = new Date(+m[1], +m[2] - 1, +m[3], +m[4], +m[5]);
    if (due.getTime() < now.getTime() - 86400000) continue;
    const cm = summary.match(/^(.*)\s\[(.+)\]$/); // "Lab 4 [AP Physics C]"
    const title = cm ? cm[1] : summary, course = cm ? cleanCourse(cm[2]) : "";
    const desc = get("DESCRIPTION").replace(/\\n/g, "\n").replace(/\\,/g, ",").slice(0, 1200);
    const cat = classify(title, desc);
    const work_mode = detectWorkMode(title);
    const uid = get("UID") || `${title}-${dt}`;
    out.push({
      // Hash the FULL uid: truncating the raw uid made distinct events whose
      // UIDs share a long prefix collide into one task id.
      id: `ics-${uid.replace(/[^\w-]/g, "").slice(0, 12)}-${icsHash(uid)}`, source: "canvas", course, title, description: desc,
      category: cat, task_type: TASK_TYPE[cat], ...(work_mode ? { work_mode } : {}), due_at: fmtLocal(due), cognitive_load: 3, llm_minutes: 0,
      estimated_minutes: 0, human_minutes: null, confidence: 0, recommended_45m_blocks: [], est_source: "heuristic",
      logged_minutes: 0, status: "open",
    });
  }
  return out;
}

export type Fetcher = (body: Record<string, string>) => Promise<{ status: number; json: unknown; text: string; next: string | null }>;

export function proxyFetcher(base = "", token?: string): Fetcher {
  return async (body) => {
    const headers: Record<string, string> = { "Content-Type": "application/json" };
    const relay = localStorage.getItem("relay_token");
    if (relay) headers["X-Relay-Token"] = relay;
    if (token) headers.Authorization = `Bearer ${token}`;
    const r = await fetch(`${base}/api/canvas/proxy`, { method: "POST", headers, credentials: "same-origin", body: JSON.stringify(body) });
    const text = await r.text();
    let json: unknown = null;
    try { json = JSON.parse(text); } catch { /* ICS or error page */ }
    return { status: r.status, json, text, next: r.headers.get("X-Canvas-Next") };
  };
}

async function getAll<T>(f: Fetcher, path: string, maxPages = 5): Promise<T[]> {
  const out: T[] = [];
  let req: Record<string, string> = { path };
  for (let i = 0; i < maxPages; i++) {
    const r = await f(req);
    if (r.status === 401 || r.status === 403) throw new Error("Canvas rejected the token (401/403)");
    if (r.status >= 400) throw new Error(`Canvas error ${r.status}`);
    if (Array.isArray(r.json)) out.push(...(r.json as T[]));
    if (!r.next) break;
    req = { url: r.next };
  }
  return out;
}

/** Pull active courses and their upcoming assignments. */
export async function syncCanvas(f: Fetcher, now: Date): Promise<{ tasks: Task[]; courses: string[]; grades: GradeIn[]; flags: FlagIn[] | null; submitted: string[]; fetchedCourses: string[]; courseContexts: CourseContext[] }> {
  const courses = await getAll<RawCourse>(f, "/api/v1/courses?enrollment_state=active&include[]=total_scores&per_page=50");
  const tasks: Task[] = [];
  const submitted: string[] = []; // task ids already turned in
  const fetchedCourses: string[] = []; // courses whose assignment list was actually read (authoritative)
  const noteSubmitted = (list: RawAssignment[]) => { for (const a of list) if (isSubmitted(a)) submitted.push(`canvas-${a.id}`); };
  for (const c of courses) {
    let list: RawAssignment[];
    try {
      // Newest-due first so a page cap can't push Nov/Dec work out behind Aug/Sep assignments.
      list = await getAll<RawAssignment>(f,
        `/api/v1/courses/${c.id}/assignments?include[]=submission&include[]=submission_comments&order_by=-due_at&bucket=future&per_page=50`, 3);
    } catch {
      continue; // per-course failure: not authoritative — never substitute [] as if Canvas returned nothing
    }
    fetchedCourses.push(cleanCourse(c.name));
    tasks.push(...parseAssignments(c, list, now));
    noteSubmitted(list);
  }
  // If every active course failed, this sync read nothing: fail loudly instead of
  // letting callers treat an empty task list as "Canvas has no work".
  if (courses.length > 0 && fetchedCourses.length === 0) throw new Error("Canvas assignments unavailable for every course");
  // past work, for zeros and missing assignments (one or two pages per class).
  // A single course failing (e.g. 403) must not discard flags already gathered:
  // continue and mark the result partial instead of breaking out of the loop.
  let flags: FlagIn[] | null = [];
  let flagsPartial = false;
  const seenIds = new Set(tasks.map((t) => t.id));
  for (const c of courses) {
    const past = await getAll<RawAssignment>(f, `/api/v1/courses/${c.id}/assignments?include[]=submission&include[]=submission_comments&bucket=past&order_by=-due_at&per_page=50`, 2)
      .catch(() => null);
    if (!past) { flagsPartial = true; continue; }
    flags.push(...parseFlags(c, past, now));
    noteSubmitted(past);
    // Recent (<3d) unsubmitted past work still belongs in `tasks` (parseAssignments drops
    // anything older): otherwise fetchedCourses would wrongly dismiss overdue tasks.
    // Dedupe against the future-bucket tasks already collected for this course.
    for (const t of parseAssignments(c, past, now)) if (!seenIds.has(t.id)) { tasks.push(t); seenIds.add(t.id); }
  }
  if (flagsPartial) flags = null; // couldn't read everything: keep the saved list as is
  // Best-effort syllabus/modules snapshot: a 403/404 here must never fail the assignment sync.
  const courseContexts = await syncCourseContexts(f, courses, now).catch(() => [] as CourseContext[]);
  return { tasks, courses: courses.map((c) => cleanCourse(c.name)), grades: parseGrades(courses), flags, submitted, fetchedCourses, courseContexts };
}

interface RawModule { name?: string; position?: number; items?: { title?: string }[] }

/**
 * Syllabus + current/recent modules per course, clipped concisely (syllabus <= 1800 chars,
 * up to 8 modules). Best-effort per course: endpoints that 403/404 simply leave that
 * field empty instead of failing the whole sync.
 */
export async function syncCourseContexts(f: Fetcher, courses: RawCourse[], now: Date): Promise<CourseContext[]> {
  const updated_at = fmtLocal(now);
  const out: CourseContext[] = [];
  for (const c of courses) {
    const { course, teacher, period } = parseCourseTeacherPeriod(c.name);
    if (!course) continue;
    const ctx: CourseContext = { course, course_id: String(c.id), updated_at,
      ...(teacher ? { teacher } : {}), ...(period ? { period } : {}) };
    // Syllabus: reuse the courses payload when it already carries syllabus_body, else fetch it.
    try {
      let body = c.syllabus_body;
      if (body == null) {
        const r = await f({ path: `/api/v1/courses/${c.id}?include[]=syllabus_body` });
        if (r.status < 400 && r.json && typeof r.json === "object") body = (r.json as RawCourse).syllabus_body;
      }
      const syllabus = body ? stripHtml(body).replace(/\s+/g, " ").trim().slice(0, 1800) : "";
      if (syllabus) ctx.syllabus = syllabus;
    } catch { /* best-effort */ }
    // Modules: current/recent names only.
    try {
      const mods = await getAll<RawModule>(f, `/api/v1/courses/${c.id}/modules?per_page=50`, 2).catch(() => [] as RawModule[]);
      const ordered = mods.every((m) => typeof m.position === "number")
        ? [...mods].sort((a, b) => (a.position ?? 0) - (b.position ?? 0)) : mods;
      const names = ordered.map((m) => (m.name ?? "").trim()).filter(Boolean);
      if (names.length) {
        ctx.modules = names.slice(-8);
        ctx.current_unit = names[names.length - 1];
      }
    } catch { /* best-effort */ }
    out.push(ctx);
  }
  return out;
}

export async function syncICS(f: Fetcher, icsUrl: string, now: Date): Promise<Task[]> {
  const r = await f({ ics_url: icsUrl });
  if (r.status >= 400) throw new Error(`calendar feed error ${r.status}`);
  return parseICS(r.text, now);
}

/** Realistic ESUHSD-style payload for demos and tests ("Sync mock" button). */
export function mockESUHSD(now: Date): Task[] {
  const at = (days: number, h: number, m = 59) => {
    const d = new Date(now); d.setDate(d.getDate() + days); d.setHours(h, m, 0, 0); return d.toISOString();
  };
  const courses: RawCourse[] = [
    { id: 101, name: "P-AP PHYSICS C MECH - S8100XP - RAMIREZ - Period 02" },
    { id: 102, name: "P-AP CALCULUS BC - M4700XP - KUANG - Period 03" },
    { id: 103, name: "P-AMERICAN LITERATURE H - E1300XH - PATEL - Period 05" },
    { id: 104, name: "P-CHEMISTRY H - S7300XH - NGUYEN - Period 06" },
  ];
  const raw: [number, RawAssignment][] = [
    [101, { id: 9001, name: "Problem Set 7: Rotational Dynamics", description: "<p>Problems 1-14, show free-body diagrams.</p>", due_at: at(1, 23), points_possible: 20 }],
    [101, { id: 9002, name: "Lab 4: Moment of Inertia", description: "<p>Full lab report with error analysis and uncertainty.</p>", due_at: at(4, 23), points_possible: 40 }],
    [102, { id: 9003, name: "HW 6.3 Integration by Parts", description: "<p>6.3 #1-29 odd</p>", due_at: at(1, 8, 30), points_possible: 10 }],
    [102, { id: 9004, name: "Unit 6 Test", description: "<p>Integration techniques. Calculator inactive.</p>", due_at: at(5, 8, 30), points_possible: 100 }],
    [103, { id: 9005, name: "Gatsby Chapter 5 Reading + Annotations", description: "<p>Read pp. 84-100 and annotate.</p>", due_at: at(2, 23), points_possible: 15 }],
    [103, { id: 9006, name: "Essay Draft: The American Dream", description: "<p>1000-1200 words, MLA format.</p>", due_at: at(7, 23), points_possible: 50 }],
    [104, { id: 9007, name: "Stoichiometry Quiz", description: "", due_at: at(3, 9), points_possible: 25, is_quiz_assignment: true }],
  ];
  return courses.flatMap((c) => parseAssignments(c, raw.filter(([id]) => id === c.id).map(([, a]) => a), now));
}

/** Merge freshly synced tasks into the existing list, keeping human edits and progress, and close what was turned in.
 *  `fetchedCourses`, when given, is the set of courses whose assignment list was successfully read this sync:
 *  only for those courses may a vanished Canvas assignment be treated as gone. */
export function mergeTasks(existing: Task[], incoming: Task[], submitted: string[] = [], fetchedCourses?: string[]): { tasks: Task[]; added: number } {
  const byId = new Map(existing.map((t) => [t.id, t]));
  // One-time migration for the #529 #11 ICS id change: a stored task with the
  // OLD truncated id (`ics-<first 40 uid chars>`) whose incoming counterpart
  // (same source/course/title/due) carries the new hashed id is adopted under
  // the new id instead of orphaning + duplicating on the next sync.
  for (const t of incoming) {
    if (!t.id.startsWith("ics-") || byId.has(t.id)) continue;
    const legacy = existing.find((x) => x.id.startsWith("ics-") && byId.has(x.id) && x.source === t.source && x.course === t.course && x.title === t.title && x.due_at === t.due_at && !incoming.some((y) => y.id === x.id));
    if (legacy) { byId.delete(legacy.id); byId.set(t.id, { ...legacy, id: t.id }); }
  }
  const submittedSet = new Set(submitted);
  let added = 0;
  for (const t of incoming) {
    const old = byId.get(t.id);
    // Local tombstones win: a dismissed/deleted Canvas task must not be resurrected by a sync.
    if (old && (old.status === "dismissed" || old.deleted_at != null)) continue;
    if (!old) { byId.set(t.id, t); added++; continue; }
    byId.set(t.id, { ...old, title: t.title, course: t.course, description: t.description, comments: t.comments ?? old.comments, due_at: old.due_override ?? t.due_at,
      points: t.points, category: old.est_source === "human" ? old.category : t.category, work_mode: old.work_mode ?? t.work_mode });
      // Never reopen a locally-"done" task merely because Canvas hasn't marked it submitted:
      // paper / in-class / manual-done work may never gain a submitted_at, and reopening it
      // every sync resurrects finished work. Only an explicit unsubmit (not modelled here)
      // or the student reopening it by hand changes "done" back to "open".
  }
  for (const id of submitted) {
    const t = byId.get(id);
    if (t && t.status === "open" && t.deleted_at == null) byId.set(id, { ...t, status: "done" });
  }
  // Assignments Canvas no longer returns (deleted there, or now submitted/long-past and filtered out)
  // are marked dismissed so they stop being planned — but only for courses we actually fetched.
  if (fetchedCourses) {
    const fetched = new Set(fetchedCourses);
    const seen = new Set(incoming.map((t) => t.id));
    for (const t of [...byId.values()]) {
      if (t.source !== "canvas" || t.status !== "open" || t.deleted_at != null) continue;
      if (!fetched.has(t.course)) continue;
      if (seen.has(t.id) || submittedSet.has(t.id)) continue;
      byId.set(t.id, { ...t, status: "dismissed" });
    }
  }
  return { tasks: [...byId.values()], added };
}
