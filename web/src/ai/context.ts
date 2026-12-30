// What the model is given, and how much room it takes. Context is treated as a budget: the lean
// quick view for schedule edits, the long view (goals, weeks ahead, recent progress) for planning.
// What doesn't fit is shortened or left out, oldest and least relevant first.

import type { AIMemoryMessage, ChatDecision, State, StudentGoal } from "../core/types";
import { SCHOOL } from "../core/types";
import { isPianoItem } from "../core/schedule";
import { buildStudyGraph, queryStudyGraph } from "../core/studyGraph";
import { addDays, fmtDate, pad, parseLocal, startOfDay } from "../core/time";
import type { Task } from "../core/types";
import { resolveBucket } from "./heuristics";
import { clipText, undateRelative } from "./memory";

/** Rough token count (about 3.5 characters each); the relay reports the real number afterwards. */
export const estimateTokens = (s: string): number => Math.ceil(s.length / 3.5);
/** ISO weekday names (index 1=Mon..7=Sun, 0 unused) shared by the prompt builders. */
export const DAY_NAMES = ["", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"] as const;
/** Open, non-Piano tasks — the pool every planner prompt draws from. */
export const openTasks = (state: State): Task[] => state.tasks.filter((t) => t.status === "open" && !isPianoItem(t));

export type Depth = "quick" | "long";
export interface Budget { context: number; history: number }
/** Token budgets. Cloud relay (Muse Ember 1.1, 1M ctx) gets generous room so schedules, syllabi,
 *  class notes, and goals stay intact; on-device WebLLM stays compact for its 2048-token window. */
export const BUDGETS: Record<"relay" | "browser", Record<Depth, Budget>> = {
  relay: { quick: { context: 6000, history: 1600 }, long: { context: 10000, history: 2500 } },
  browser: { quick: { context: 700, history: 300 }, long: { context: 900, history: 400 } },
};

/** Lightweight local cosine similarity over word + char-trigram vectors (for RAG retrieval). */
export function vectorScore(query: string, doc: string): number {
  const vec = (s: string) => {
    const m = new Map<string, number>();
    const norm = s.toLowerCase().replace(/[^a-z0-9\s]/g, " ").trim();
    for (const w of norm.split(/\s+/)) {
      if (w.length < 2) continue;
      m.set(w, (m.get(w) ?? 0) + 2);
      for (let i = 0; i <= w.length - 3; i++) {
        const g = w.slice(i, i + 3);
        m.set(g, (m.get(g) ?? 0) + 1);
      }
    }
    return m;
  };
  const a = vec(query), b = vec(doc);
  if (!a.size || !b.size) return 0;
  let dot = 0, na = 0, nb = 0;
  for (const [k, v] of a) { na += v * v; dot += v * (b.get(k) ?? 0); }
  for (const v of b.values()) nb += v * v;
  return dot / (Math.sqrt(na) * Math.sqrt(nb) || 1);
}

/** Messages that need the long view. */
export const isPlanningRequest = (text: string): boolean => {
  const simpleGoalLookup = /^(?:what|which|list|show|tell me|how many|how much)\b/i.test(text)
    && /\b(goals?|targets?)\b/i.test(text)
    && !/\b(plan|roadmap|progress|on track|strategy|advice|should|future|months?|years?|long[- ]term)\b/i.test(text);
  if (simpleGoalLookup) return false;
  return /\b(plan|planning|roadmap|timeline|goals?|on track|progress|prepare|prep|semester|summer|colleges?|applications?|admissions?|career|months?|years?|long[- ]term|explain|compare|financial aid|scholarship|future|guidance|advice|strategy|what should|how can|how am i|schedule|organize|organise|study for|catch up|plan out|work out|set up my|arrange)\b/i.test(text);
};

export interface Section {
  name: string;
  text: string;
  /** higher is kept longer; Infinity is kept longest but still droppable/truncatable under budget pressure */
  keep: number;
  /** a smaller version, tried before leaving the section out */
  short?: () => string;
}
export interface SectionUse { name: string; tokens: number; state: "full" | "shortened" | "left out" }
export interface Fitted { text: string; tokens: number; budget: number; sections: SectionUse[] }

export function fitContext(sections: Section[], budget: number): Fitted {
  const parts = sections.filter((s) => s.text).map((s) => ({ ...s, state: "full" as SectionUse["state"] }));
  const total = () => parts.reduce((n, p) => n + (p.state === "left out" ? 0 : estimateTokens(p.text)), 0);
  // Weakest first. Infinity-keep sections are still shortened/dropped last (never first), so
  // fitContext can honour the budget instead of silently returning over-budget text; callers
  // that need a section to survive pressure should give it a high finite keep (see llmClient).
  const weakest = [...parts].sort((a, b) => a.keep - b.keep);
  for (const p of weakest) {
    if (total() <= budget) break;
    if (p.short) { p.text = p.short(); p.state = "shortened"; }
  }
  // Drop weakest sections, but never the last live one: a lone oversized section is
  // truncated below instead of vanishing (the old safety break stopped there).
  for (const p of weakest) {
    if (total() <= budget) break;
    if (parts.filter((q) => q.state !== "left out").length <= 1) break;
    p.state = "left out";
  }
  // Still over budget (e.g. one huge section): truncate the largest remaining section to fit.
  while (total() > budget) {
    const live = parts.filter((p) => p.state !== "left out" && p.text);
    if (!live.length) break;
    live.sort((a, b) => estimateTokens(b.text) - estimateTokens(a.text));
    const big = live[0];
    const over = total() - budget;
    const keepChars = Math.max(0, big.text.length - Math.ceil(over * 3.5));
    if (keepChars <= 0) { big.state = "left out"; big.text = ""; continue; }
    const beforeLen = big.text.length;
    big.text = big.text.slice(0, keepChars);
    big.state = "shortened";
    if (big.text.length >= beforeLen) { big.state = "left out"; big.text = ""; } // safety: no progress
  }
  return {
    text: parts.filter((p) => p.state !== "left out" && p.text).map((p) => p.text).join("\n"),
    tokens: total(), budget,
    sections: parts.map((p) => ({ name: p.name, tokens: p.state === "left out" ? 0 : estimateTokens(p.text), state: p.state })),
  };
}

/** Recent turns verbatim within the budget; older ones condensed to a line each (compaction). */
export function fitHistory(history: AIMemoryMessage[], budget: number): { recent: AIMemoryMessage[]; earlier: string } {
  let used = 0, from = history.length;
  while (from > 0) {
    const next = estimateTokens(history[from - 1].content);
    if (history.length - from >= 2 && used + next > budget) break;
    used += next;
    from--;
  }
  while (from < history.length && history[from].role !== "user") from++;
  // one long reply must not blow the budget on its own
  const cap = Math.max(400, Math.floor(budget * 3.5 / 2));
  const recent = history.slice(from).map((m) => (m.content.length > cap ? { role: m.role, content: `${m.content.slice(0, cap)} …` } : m));
  const old = history.slice(0, from).filter((m) => m.role === "user").slice(-6)
    .map((m) => `- ${m.content.replace(/\s+/g, " ").slice(0, 110)}`);
  return { recent, earlier: old.length ? `Earlier in this chat the student also said:\n${old.join("\n")}` : "" };
}

export function goalLines(state: State, max = 20, now?: Date): string {
  const left = (by: string) => {
    if (!now) return "";
    const weeks = Math.round((parseLocal(by).getTime() - startOfDay(now).getTime()) / (7 * 864e5));
    return weeks < 0 ? " (date passed)" : weeks === 0 ? " (this week)" : ` (${weeks} week${weeks === 1 ? "" : "s"} left)`;
  };
  return (state.goals ?? []).slice(-max)
    .map((g) => `- ${g.kind === "note" ? "(preference) " : ""}${undateRelative(g.text)}${g.by ? ` — by ${g.by}${left(g.by)}` : ""}${now && g.kind === "goal" ? goalPace(state, g, now) : ""}`).join("\n");
}

/** How the student's logged hours have kept up with a goal since it was saved, using the goal's weekly target. */
export function goalPace(state: State, goal: StudentGoal, now: Date): string {
  const key = resolveBucket(goal.text, state.buckets);
  const bucket = key ? state.buckets.find((b) => b.key === key) : undefined;
  if (!bucket || bucket.key === SCHOOL) return "";
  // Synced/older goals may be missing `added`: without it there is no since-date
  // to pace against, so skip the pace line instead of crashing on Invalid Date.
  if (!goal.added) return "";
  const since = parseLocal(goal.added);
  if (Number.isNaN(since.getTime())) return "";
  const days = (now.getTime() - since.getTime()) / 864e5;
  if (!(days >= 7)) return ""; // too new to judge
  const hours = state.sessions.filter((x) => x.bucket === bucket.key && new Date(x.ended_at) >= since)
    .reduce((n, x) => n + x.actual_min / 60, 0);
  const perWeek = hours / (days / 7);
  const status = bucket.target_hours <= 0 ? "" : perWeek >= bucket.target_hours * 0.9 ? ", on pace"
    : perWeek >= bucket.target_hours * 0.6 ? ", a little behind" : ", behind pace";
  return ` [${bucket.key}: ${hours.toFixed(1)} h since it was saved, ${perWeek.toFixed(1)} h/week vs target ${bucket.target_hours}${status}]`;
}

/** What the server writes as "said" for changes made through an assistant's MCP tools. */
export const MCP_SAID = "asked through the study assistant";

/** Lasting changes the student asked for, newest last, so plans months later still respect them. */
export function decisionLines(state: State, max = 12): string {
  return (state.decisions ?? []).slice(-max)
    .map((d) => `- ${d.date}: ${d.did} (${d.said === MCP_SAID ? MCP_SAID : `they said “${d.said}”`})`).join("\n");
}

const LASTING = new Set(["set_bucket_target", "set_goal_days", "set_schedule", "set_weekly_focus", "set_priority", "set_grade_target"]);
/** Add a chat decision; a newer one about the same thing replaces the older. */
export function recordDecision(list: ChatDecision[] | undefined, call: { tool: string; args: Record<string, unknown> }, did: string, said: string, date: string): ChatDecision[] {
  const out = [...(list ?? [])];
  if (!LASTING.has(call.tool)) return out;
  // what it is about: the goal it names, else which settings it touches
  const about = typeof call.args.bucket === "string" ? call.args.bucket : typeof call.args.course === "string" ? call.args.course
    : Object.keys(call.args).filter((k) => call.args[k] != null).sort().join(",");
  const key = `${call.tool}:${about}`;
  return [...out.filter((d) => d.key !== key), { date, said: said.replace(/\s+/g, " ").slice(0, 120), did: did.slice(0, 160), key }].slice(-40);
}

/** Twelve weeks of logged hours per goal, oldest first, with the direction it's heading. */
export function trendLines(state: State, now: Date, weeks = 12): string {
  const start = addDays(startOfDay(now), -7 * weeks);
  const hours = new Map<string, number[]>();
  let oldest = Infinity;
  for (const s of state.sessions) {
    const at = new Date(s.ended_at);
    if (at < start) continue;
    oldest = Math.min(oldest, at.getTime());
    const w = Math.min(weeks - 1, Math.floor((at.getTime() - start.getTime()) / (7 * 864e5)));
    const row = hours.get(s.bucket) ?? Array<number>(weeks).fill(0);
    row[w] += s.actual_min / 60;
    hours.set(s.bucket, row);
  }
  if (!hours.size) return "";
  // weeks before the first logged session are unknown, not zero
  const first = Math.min(weeks - 1, Math.max(0, Math.floor((oldest - start.getTime()) / (7 * 864e5))));
  return state.buckets.filter((b) => b.key !== SCHOOL && b.target_hours > 0).map((b) => {
    const row = (hours.get(b.key) ?? Array<number>(weeks).fill(0)).slice(first);
    const avg = (xs: number[]) => (xs.length ? xs.reduce((a, x) => a + x, 0) / xs.length : 0);
    const recent = avg(row.slice(-4)), before = avg(row.slice(0, -4));
    const dir = row.length < 6 ? "" : recent > before * 1.2 + 0.25 ? ", rising" : recent < before * 0.8 - 0.25 ? ", falling" : ", steady";
    return `- ${b.key}: ${row.map((x) => x.toFixed(1)).join(" ")} h/week (target ${b.target_hours}, last 4 weeks avg ${recent.toFixed(1)}${dir})`;
  }).join("\n");
}

/** Deadlines and events past the 7 days the plan shows, up to ten weeks out. */
export function aheadLines(state: State, now: Date, max = 25): string {
  const from = addDays(startOfDay(now), 7), to = addDays(from, 63);
  const inRange = (iso: string) => { const d = parseLocal(iso); return d >= from && d < to; };
  const items: [string, string][] = [];
  for (const t of state.tasks) {
    if (t.status === "open" && t.due_at && t.source !== "assistant" && !isPianoItem(t) && inRange(t.due_at)) {
      items.push([t.due_at, `due ${t.course}: ${t.title.slice(0, 60)}`]);
    }
  }
  for (const e of state.events) if (e.kind === "event" && !isPianoItem(e) && inRange(e.start)) items.push([e.start, e.title.slice(0, 60)]);
  return items.sort((a, b) => a[0].localeCompare(b[0])).slice(0, max).map(([at, what]) => `- ${at.slice(0, 10)} ${what}`).join("\n");
}

/** What the student's own sessions show: how long work really takes and when it gets done.
 *  Only with enough sessions to mean something; suggestions for the model, never silent changes. */
export function patternLines(state: State, now: Date, min = 5): string {
  const since = addDays(startOfDay(now), -42);
  const recent = state.sessions.filter((s) => new Date(s.ended_at) >= since && s.actual_min >= 5);
  const out: string[] = [];
  for (const b of state.buckets) {
    const mine = recent.filter((s) => s.bucket === b.key && s.planned_min > 0);
    if (mine.length < min) continue;
    const ratio = mine.reduce((n, s) => n + s.actual_min, 0) / mine.reduce((n, s) => n + s.planned_min, 0);
    if (ratio > 1.2 || ratio < 0.8) out.push(`- ${b.key === SCHOOL ? "Homework" : b.key} sessions take about ${Math.round(ratio * 100)}% of the planned time (${mine.length} sessions)`);
  }
  if (recent.length >= min * 2) {
    const parts = { morning: 0, afternoon: 0, evening: 0 };
    for (const s of recent) { const h = new Date(new Date(s.ended_at).getTime() - s.actual_min * 60000).getHours(); parts[h < 12 ? "morning" : h < 17 ? "afternoon" : "evening"]++; }
    const [part, n] = Object.entries(parts).sort((a, b) => b[1] - a[1])[0];
    if (n / recent.length >= 0.5) out.push(`- ${Math.round(n / recent.length * 100)}% of finished sessions start in the ${part}`);
  }
  return out.join("\n");
}

/** Four weeks of what actually happened, summed up instead of listed. */
export function progressDigest(state: State, now: Date): string {
  const since = addDays(startOfDay(now), -28);
  const done = new Map<string, number>();
  for (const s of state.sessions) {
    if (new Date(s.ended_at) >= since) done.set(s.bucket, (done.get(s.bucket) ?? 0) + s.actual_min);
  }
  const lines = state.buckets.filter((b) => b.key !== SCHOOL && b.target_hours > 0)
    .map((b) => `- ${b.key}: ${((done.get(b.key) ?? 0) / 60).toFixed(1)}h logged in 4 weeks (target ${b.target_hours}h a week)`);
  const events = (state.momentum?.events ?? []).filter((e) => parseLocal(e.at) >= since && e.kind !== "checkin");
  if (events.length) lines.push(`- Planned blocks kept: ${events.filter((e) => e.kind === "hit").length} of ${events.length}`);
  const open = openTasks(state);
  const late = open.filter((t) => t.due_at && parseLocal(t.due_at) < now).length;
  lines.push(`- Open assignments: ${open.length}${late ? ` (${late} past due)` : ""}; week of ${fmtDate(now)}`);
  return lines.join("\n");
}

/** Trailing 7-day browser focus & distraction summary for the AI coach. */
export function browserFocusLines(state: State, now: Date): string {
  const days = state.browser_usage?.days;
  if (!days) return "";

  let studySec = 0;
  let distSec = 0;
  let neutralSec = 0;
  let blocked = 0;
  let bypasses = 0;
  const distByDomain = new Map<string, number>();
  const hourlyDist = Array<number>(24).fill(0);

  for (let i = 0; i < 7; i++) {
    const day = days[fmtDate(addDays(now, -i))];
    if (!day) continue;
    blocked += Math.max(0, Number(day.blocked_attempts) || 0);
    bypasses += Math.max(0, Number(day.bypasses) || 0);

    for (const [domain, stat] of Object.entries(day.by_domain ?? {})) {
      if (!stat) continue;
      const sec = Math.max(0, Number(stat.seconds) || 0);
      if (stat.category === "study" || stat.category === "research" || stat.category === "reference") {
        studySec += sec;
      } else if (stat.category === "distraction") {
        distSec += sec;
        if (sec > 0) distByDomain.set(domain, (distByDomain.get(domain) ?? 0) + sec);
      } else {
        neutralSec += sec;
      }
    }

    for (const [hrKey, rawSec] of Object.entries(day.hourly_dist_sec ?? {})) {
      const hr = Number(hrKey);
      const sec = Math.max(0, Number(rawSec) || 0);
      if (Number.isInteger(hr) && hr >= 0 && hr < 24 && sec > 0) {
        hourlyDist[hr] += sec;
      }
    }
  }

  const totalTrackedMin = (studySec + distSec + neutralSec) / 60;
  if (totalTrackedMin < 1 && blocked === 0) return "";

  const studyMin = Math.round(studySec / 60);
  const distMin = Math.round(distSec / 60);
  const focusDenom = studySec + distSec;
  const focusScore = focusDenom > 0 ? Math.round((studySec / focusDenom) * 100) : null;

  const lines: string[] = [
    `- Tracked focus: ${studyMin}m study/research, ${distMin}m distraction${focusScore !== null ? ` (focus score ${focusScore}%)` : ""}`,
    `- Focus guard: ${blocked} blocked attempt${blocked === 1 ? "" : "s"}, ${bypasses} bypass${bypasses === 1 ? "" : "es"}`,
  ];

  const topDist = [...distByDomain.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, 3);
  if (topDist.length) {
    const fmtM = (sec: number) => (sec >= 30 ? `${Math.round(sec / 60)}m` : "<1m");
    lines.push(`- Top distraction sites: ${topDist.map(([domain, sec]) => `${domain} (${fmtM(sec)})`).join(", ")}`);
  }

  const maxHourSec = Math.max(...hourlyDist);
  if (maxHourSec > 0) {
    const minKeep = maxHourSec >= 60 ? Math.max(60, maxHourSec * 0.35) : 1;
    const peakHours = hourlyDist
      .map((sec, hr) => ({ hr, sec }))
      .filter((x) => x.sec >= minKeep)
      .sort((a, b) => b.sec - a.sec || a.hr - b.hr)
      .slice(0, 3)
      .map((x) => x.hr)
      .sort((a, b) => a - b);
    if (peakHours.length) {
      lines.push(`- Peak distraction hours: ${peakHours.map((h) => `${pad(h)}:00`).join(", ")}`);
    }
  }

  return lines.join("\n");
}

/** A module entry may be a plain string or a Canvas object ({name/title/...}); render either safely. */
export const moduleText = (m: unknown): string =>
  typeof m === "string" ? m
    : m && typeof m === "object" ? String((m as Record<string, unknown>).name ?? (m as Record<string, unknown>).title ?? (m as Record<string, unknown>).text ?? "")
    : m == null ? "" : String(m);

/** School bell schedule plus each class's teacher, period, current unit/modules and a syllabus highlight. */
export function schoolClassLines(state: State, now?: Date, maxCourses = 8, mention = ""): string {
  const r = state.rules;
  const ends = Object.entries(r.school_end_by_day ?? {}).map(([d, t]) => `${DAY_NAMES[+d]} ${t}`).join(", ");
  const offDays = now ? (r.no_school_dates ?? []).filter((d) => d >= fmtDate(now)).slice(0, 6).join(", ") : "";
  const head = `School: ${r.school_days.map((d) => DAY_NAMES[d]).join("/")} ${r.school_start}-${r.school_end}${ends ? ` (out ${ends})` : ""}` +
    `${r.commute_min ? `, commute ${r.commute_min}m` : ""}${offDays ? `; no school ${offDays}` : ""}`;
  const ctxs = state.course_contexts ?? [];
  if (ctxs.length) {
    // Courses the student actually named come first, so a mentioned class is never sliced away.
    const ment = mention.toLowerCase();
    const ordered = ment ? [...ctxs].sort((a, b) =>
      (ment.includes(b.course.toLowerCase()) ? 1 : 0) - (ment.includes(a.course.toLowerCase()) ? 1 : 0)) : ctxs;
    const lines = ordered.slice(0, maxCourses).map((c) => {
      const who = [c.teacher, c.period].filter(Boolean).join(", ");
      const bits: string[] = [];
      if (c.current_unit) bits.push(`now: ${c.current_unit}`);
      if (c.modules?.length) bits.push(`modules: ${c.modules.slice(-4).map(moduleText).filter(Boolean).join(", ")}`);
      if (c.syllabus) bits.push(`syllabus: ${clipText(c.syllabus, 180)}`);
      if (c.announcements?.length) bits.push(`announcement: ${clipText(c.announcements[0], 120)}`);
      return `- ${c.course}${who ? ` (${who})` : ""}${bits.length ? ` — ${bits.join("; ")}` : ""}`;
    });
    return `${head}\nClasses:\n${lines.join("\n")}`;
  }
  // Fall back to the courses we know from grades/tasks so the model still knows the classes.
  const names = [...new Set([
    ...(state.grades ?? []).map((g) => g.course),
    ...state.tasks.filter((t) => t.status === "open").map((t) => t.course),
  ].filter(Boolean))].slice(0, maxCourses);
  if (!names.length) return head;
  return `${head}\nClasses: ${names.join(", ")}`;
}

/** Recent lecture summaries, learned teacher profiles, and the concepts actually covered in class. */
export function classNotesLines(state: State, now?: Date, maxNotes = 5, mention = ""): string {
  const ment = mention.toLowerCase();
  const notes = [...(state.class_notes ?? [])]
    .sort((a, b) => (b.created_at ?? "").localeCompare(a.created_at ?? ""))
    .sort((a, b) => (ment && ment.includes((b.class_name ?? "").toLowerCase()) ? 1 : 0)
      - (ment && ment.includes((a.class_name ?? "").toLowerCase()) ? 1 : 0))
    .slice(0, maxNotes);
  const lines: string[] = [];
  for (const n of notes) {
    const bits: string[] = [];
    if (n.teacher) bits.push(n.teacher);
    if (n.nodes_count != null) bits.push(`${n.nodes_count} concepts`);
    const summary = n.summary ? clipText(n.summary, 200) : "";
    lines.push(`- ${(n.created_at ?? "").slice(0, 10)} ${n.class_name}${bits.length ? ` (${bits.join(", ")})` : ""}${summary ? `: ${summary}` : ""}`);
  }
  const profiles = (state.teacher_profiles ?? []).slice(0, 6);
  for (const p of profiles) {
    const top = Object.entries(p.keywords ?? {}).sort((a, b) => b[1] - a[1]).slice(0, 5).map(([k]) => k);
    if (top.length) lines.push(`- ${p.class_name}${p.teacher ? ` (${p.teacher})` : ""} learned terms: ${top.join(", ")}`);
  }
  const nodes = [...(state.class_note_nodes ?? [])]
    .sort((a, b) => (b.seen_count ?? 0) - (a.seen_count ?? 0) || (b.last_seen_at ?? "").localeCompare(a.last_seen_at ?? ""))
    .slice(0, 12);
  if (nodes.length) lines.push(`Learned concepts: ${nodes.map((n) => n.label).join(", ")}`);
  void now;
  return lines.join("\n");
}

/** Compact GraphRAG summary (weaknesses -> concepts -> worksheets/tasks/sessions) strictly within maxTokens. */
export function studyGraphLines(state: State, query: string, now: Date, maxTokens = 300): string {
  if (maxTokens < 15) return "";
  const hasTasks = (state.tasks ?? []).some((t) => t.status !== "dismissed" && !isPianoItem(t));
  const hasWorksheets = (state.worksheets ?? []).some((w) => !isPianoItem({ title: w.title, course: w.course }));
  const hasGrades = (state.grades ?? []).some((g) => g.score != null && !g.ignore && !isPianoItem({ title: g.course }));
  const hasFlags = (state.flags ?? []).some((f) => f.status !== "dismissed" && !isPianoItem(f));
  const hasProblems = ((state as State & { problems?: unknown[] }).problems ?? []).length > 0;
  const hasCourseContexts = (state.course_contexts ?? []).some((c) => c.course && !isPianoItem({ title: c.course }));
  const hasClassNotes = (state.class_notes ?? []).length > 0 || (state.class_note_nodes ?? []).length > 0;
  const hasSubtimerWeakness = (state.sessions ?? []).some((s) =>
    (s.subtimers ?? []).some((sub) => sub.status === "review" || sub.elapsed_sec >= 720),
  ) || (state.timer?.state !== "idle" && (state.timer?.subtimers ?? []).some((sub) => sub.status === "review" || sub.elapsed_sec >= 720));

  if (!hasTasks && !hasWorksheets && !hasGrades && !hasFlags && !hasProblems && !hasSubtimerWeakness && !hasCourseContexts && !hasClassNotes) {
    return "";
  }

  const graph = buildStudyGraph(state, now);
  if (graph.stats.nodeCount === 0) return "";

  const header = maxTokens >= 90
    ? `Graph (${graph.stats.nodeCount}n/${graph.stats.edgeCount}e, ${graph.stats.weaknessCount}w, ${graph.bridges.length} bridges):`
    : `Graph (${graph.stats.nodeCount}n/${graph.stats.edgeCount}e):`;
  const headerTok = estimateTokens(`${header}\n`);
  const lineBudget = maxTokens - headerTok;

  if (lineBudget < 12) {
    const bare = queryStudyGraph(graph, query, maxTokens);
    return bare.lines.slice(0, 2).join("\n");
  }

  const res = queryStudyGraph(graph, query, lineBudget);
  const picked = res.lines.slice(0, 4);
  while (picked.length > 0 && estimateTokens(`${header}\n${picked.join("\n")}`) > maxTokens) {
    picked.pop();
  }
  if (!picked.length) {
    const bare = queryStudyGraph(graph, query, maxTokens);
    return bare.lines.slice(0, 1).join("\n");
  }
  return `${header}\n${picked.join("\n")}`;
}
