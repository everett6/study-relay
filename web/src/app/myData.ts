// Read-only lookup over the student's own saved records, for the Relay AI's look_up tool.
// Everything here is already on this device: no network, no changes.

import { addDays, fmtDate } from "../core/time";
import type { State } from "../core/types";

// Note: syllabus, class_notes, classes, school, and teachers are intercepted by inspectKnowledge in engine.ts.
export const MY_TOPICS = ["grades", "assignments", "exams", "events", "study_time", "worksheets", "inbox", "goals"] as const;
export type MyTopic = typeof MY_TOPICS[number];

const STOP = new Set(["the", "and", "for", "what", "when", "how", "did", "does", "was", "were", "are", "have", "has", "with",
  "this", "that", "from", "into", "much", "many", "show", "tell", "list", "all", "any", "about", "last", "week", "month", "year",
  "my", "mine", "grade", "grades", "assignment", "assignments", "hours", "time", "study", "studied", "exam", "exams", "test", "tests"]);
const words = (q: string) => q.toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length >= 3 && !STOP.has(w));

/** The topic a question is about, when the model didn't name one. */
export function guessTopic(q: string): MyTopic | null {
  const t = q.toLowerCase();
  if (/\b(hours?|minutes?|studied|logged|study time|sessions?)\b/.test(t)) return "study_time";
  if (/\b(grades?|scores?|gpa|percent|average)\b/.test(t)) return "grades";
  if (/\b(exams?|tests?|quiz(zes)?|midterms?|finals?)\b/.test(t)) return "exams";
  if (/\b(events?|practice|meeting|banquet|concert|appointment)\b/.test(t)) return "events";
  if (/\b(worksheets?|workbooks?)\b/.test(t)) return "worksheets";
  if (/\b(inbox|emails?|messages?|discord)\b/.test(t)) return "inbox";
  if (/\b(goals?|preferences?)\b/.test(t)) return "goals";
  if (/\b(assignments?|homework|hw|tasks?|due|missing|finished|turned in)\b/.test(t)) return "assignments";
  return null;
}

/** Items whose text shares a word with the query; all of them when nothing matches. */
function pick<T>(items: T[], text: (x: T) => string, q: string): T[] {
  const ws = words(q);
  if (!ws.length) return items;
  const hit = items.filter((x) => { const s = text(x).toLowerCase(); return ws.some((w) => s.includes(w)); });
  return hit.length ? hit : items;
}

const day = (s?: string) => (s ?? "").slice(0, 10);

/** Compact records for one topic (or a short overview), plus a plain summary for when no model can answer. */
export function lookMine(state: State, topic: string | null, query: string, now: Date): { topic: string; records: string[]; summary: string } {
  const tp = (MY_TOPICS as readonly string[]).includes(topic ?? "") ? topic as MyTopic : guessTopic(query);
  const today = fmtDate(now);
  const lines = (): string[] => {
    switch (tp) {
      case "grades":
        return pick((state.grades ?? []).filter((g) => !g.ignore), (g) => g.course, query).map((g) =>
          `${g.course}: ${g.score ?? "?"}%${g.grade ? ` (${g.grade})` : ""}${g.target ? `, goal ${g.target}%` : ""}, updated ${day(g.updated)}` +
          (g.history.length ? `; history ${g.history.slice(-8).map((h) => `${day(h.date)} ${h.score}%`).join(", ")}` : ""));
      case "exams":
      case "assignments": {
        const exam = tp === "exams";
        const tasks = state.tasks.filter((t) => !t.deleted_at && t.status !== "dismissed" && (!exam || t.category === "test" || t.category === "quiz"));
        const flags = exam ? [] : (state.flags ?? []).filter((f) => f.status !== "dismissed")
          .map((f) => `${f.course}: ${f.title} — ${f.kind === "zero" ? `scored 0/${f.points}` : "missing"}${f.due_at ? `, was due ${day(f.due_at)}` : ""}`);
        const rows = pick(tasks, (t) => `${t.title} ${t.course}`, query)
          .sort((a, b) => (b.due_at ?? "").localeCompare(a.due_at ?? ""))
          .slice(0, 40)
          .map((t) => `${t.course}: ${t.title} — ${t.status === "done" ? "done" : (t.due_at ?? "") < today && t.due_at ? "open, past due" : "open"}` +
            `${t.due_at ? `, due ${t.due_at.replace("T", " ")}` : ""}${t.points ? `, ${t.points} pts` : ""}, ~${t.estimated_minutes} min${t.category !== "homework" ? `, ${t.category}` : ""}`);
        return [...pick(flags, (f) => f, query).slice(0, 10), ...rows];
      }
      case "events":
        return pick(state.events.filter((e) => !e.deleted_at), (e) => e.title, query)
          .sort((a, b) => a.start.localeCompare(b.start))
          .filter((e) => day(e.start) >= fmtDate(addDays(now, -30)))
          .slice(0, 30)
          .map((e) => `${e.title}: ${e.start.replace("T", " ")}–${e.end.slice(11, 16)}${e.kind === "blackout" ? " (protected time)" : ""}`);
      case "study_time": {
        const sum = (since: string, bucket: string) => state.sessions
          .filter((s) => s.bucket === bucket && day(s.ended_at) >= since).reduce((n, s) => n + (s.actual_min || 0), 0);
        const week = fmtDate(addDays(now, -6)), month = fmtDate(addDays(now, -29));
        const buckets = [...new Set([...state.buckets.map((b) => b.key), ...state.sessions.map((s) => s.bucket)])];
        const recent = pick(state.sessions, (s) => `${s.bucket} ${s.note ?? ""}`, query).slice(-10)
          .map((s) => `session ${day(s.ended_at)} ${s.bucket}: ${s.actual_min} of ${s.planned_min} min planned${s.note ? `, note: ${s.note}` : ""}`);
        return [...pick(buckets, (b) => b, query).map((b) =>
          `${b}: ${sum(week, b)} min in the last 7 days, ${sum(month, b)} min in the last 30 days, ${sum("", b)} min in total`), ...recent];
      }
      case "worksheets":
        return pick(state.worksheets ?? [], (w) => `${w.title} ${w.track ?? ""} ${w.course ?? ""}`, query).slice(0, 30)
          .map((w) => `${w.title}${w.track ? ` (${w.track})` : ""}: ${w.format ?? "file"}, ${w.sync_status ?? "local"}${w.assigned_task_id ? ", assigned as a task" : ""}`);
      case "inbox":
        return pick(state.inbox.filter((i) => i.status !== "dismissed"), (i) => `${i.from} ${i.subject} ${i.text}`, query)
          .sort((a, b) => b.received_at.localeCompare(a.received_at)).slice(0, 15)
          .map((i) => `${day(i.received_at)} ${i.source} from ${i.from}: ${i.subject} — ${i.text.replace(/\s+/g, " ").slice(0, 200)} (${i.status})`);
      case "goals":
        return (state.goals ?? []).map((g) => `${g.kind}: ${g.text}${g.by ? ` (by ${g.by})` : ""}`);
      default:
        return [
          ...(state.grades ?? []).filter((g) => !g.ignore).map((g) => `grade ${g.course}: ${g.score ?? "?"}%`),
          ...pick(state.tasks.filter((t) => t.status === "open" && !t.deleted_at), (t) => `${t.title} ${t.course}`, query).slice(0, 10)
            .map((t) => `open ${t.course}: ${t.title}${t.due_at ? `, due ${t.due_at.replace("T", " ")}` : ""}`),
          ...(state.goals ?? []).map((g) => `goal: ${g.text}`),
        ];
    }
  };
  const records = lines();
  const name = tp ?? "overview";
  const summary = records.length ? `From your saved ${name.replace("_", " ")}:\n${records.slice(0, 8).map((r) => `• ${r}`).join("\n")}`
    : `I have no saved ${name.replace("_", " ")} that match.`;
  return { topic: name, records, summary };
}
