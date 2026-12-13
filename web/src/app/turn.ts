// Checking one chat turn: which calls can be tried on a copy, what a try changed, and whether the
// AI's words match what really happened. No side effects here; the engine does the running.

import { hm12, parseLocal, fmtDate, addDays } from "../core/time";
import { SCHOOL, type Block, type State } from "../core/types";
import type { ToolCall, ToolName } from "../ai/heuristics";
import { PERMANENT } from "../ai/memory";
import { customTitle } from "../core/schedule";

/** Calls that only edit the saved plan. Timers, Canvas, email, the inbox and AI settings reach
 *  outside it, so they are never run twice. */
const TRIABLE = new Set<ToolName>(["add_event", "preclear_task", "cancel_study", "set_bucket_target", "move_block", "add_block",
  "edit_block", "shift_day", "plan_work", "schedule_task", "order_blocks", "set_grade_target", "set_schedule", "block_time", "set_due",
  "set_workload", "focus_day", "days_off", "set_goal_days", "add_task", "keep_block", "remove_block", "set_estimate", "set_load",
  "mark_done", "add_exam", "set_weekly_focus", "clear_day", "set_priority", "save_goal", "remove_goal", "delete_task", "delete_event",
  "edit_task", "set_habit", "remember"]);
export const canTry = (calls: ToolCall[]): boolean => calls.length > 0 && calls.every((c) => TRIABLE.has(c.tool));

export interface Outcome { tone?: string; text: string }
/** A warning that still put something on the calendar is a success with a note. */
export const failed = (r: Outcome): boolean => r.tone === "warn" && !/^On your calendar:/.test(r.text);

/** Is the second try better? It must not "succeed" by quietly leaving out the part that failed. */
export function betterTry(first: Outcome[], second: Outcome[]): boolean {
  const bad = (rs: Outcome[]) => rs.filter(failed).length, ok = (rs: Outcome[]) => rs.length - bad(rs);
  return ok(second) > ok(first) ? bad(second) <= bad(first) : ok(second) === ok(first) && bad(second) < bad(first) && second.length >= first.length;
}

const name = (b: Block, st: State): string => customTitle(b, st.buckets) ?? (b.kind === "bucket" && b.bucket !== SCHOOL ? b.bucket : b.title.split(": ").slice(1).join(": ") || b.title);
const when = (b: Block): string => `${parseLocal(b.start).toLocaleDateString("en-US", { weekday: "short" })} ${hm12(b.start)}–${hm12(b.end)}`;

/** What happened to blocks the student placed or pinned (the planner's own reshuffling doesn't count). */
export function keptChanges(before: State, after: State): string[] {
  const live = (st: State) => new Map(st.blocks.filter((b) => b.status === "planned" && !b.deleted_at).map((b) => [b.id, b]));
  const a = live(before), z = live(after);
  const out: [string, string][] = [];
  for (const [id, b] of a) {
    const n = z.get(id);
    if (!n && b.locked) out.push([b.start, `${name(b, before)}: ${when(b)} → removed`]);
    else if (n && n.locked && (n.start !== b.start || n.end !== b.end)) out.push([b.start, `${name(b, before)}: ${when(b)} → ${when(n)}`]);
  }
  for (const [id, n] of z) if (!a.has(id) && n.locked) out.push([n.start, `${name(n, after)}: added ${when(n)}`]);
  return out.sort((x, y) => x[0].localeCompare(y[0])).map((x) => x[1]);
}

export const BIG = 6;
/** The question to ask before a change that is large or hard to notice, or null to just do it. */
export function previewOf(text: string, calls: ToolCall[], before: State, after: State): string | null {
  const why: string[] = [];
  const kept = keptChanges(before, after);
  for (const c of calls) {
    if (c.tool === "clear_day") {
      const date = String(c.args.date), gone = before.blocks.filter((b) => b.date === date && b.status === "planned" && !b.deleted_at);
      if (gone.length) why.push(`Clear ${parseLocal(`${date}T00:00`).toLocaleDateString("en-US", { weekday: "long", month: "short", day: "numeric" })} (${gone.length} block${gone.length > 1 ? "s" : ""}: ${[...new Set(gone.map((b) => name(b, before)))].slice(0, 4).join(", ")})`);
    }
    if (c.tool === "set_schedule" && !PERMANENT.test(text)) {
      const keys = Object.keys(c.args).filter((k) => c.args[k] != null && !namesSetting(text, k) && JSON.stringify((before.rules as unknown as Record<string, unknown>)[k]) !== JSON.stringify((after.rules as unknown as Record<string, unknown>)[k]));
      const show = (st: State, k: string) => { const v = (st.rules as unknown as Record<string, unknown>)[k]; return Array.isArray(v) ? v.join(", ") || "none" : typeof v === "object" ? JSON.stringify(v) : String(v ?? "not set"); };
      if (keys.length) why.push(`Change every week from now on: ${keys.map((k) => `${k.replace(/_/g, " ")} ${show(before, k)} → ${show(after, k)}`).join("; ")}`);
    }
  }
  if (kept.length > BIG) why.push(`Change ${kept.length} blocks you placed:\n${kept.slice(0, 8).map((k) => `• ${k}`).join("\n")}${kept.length > 8 ? `\n• and ${kept.length - 8} more` : ""}`);
  return why.length ? `${why.join("\n")}\nApply this?` : null;
}

/** Words that name a routine setting. A student who says "school ends 2:45" means the routine; one who
 *  says "move the schedule to 9:45" may not, so that gets a question first. */
const NAMED: [RegExp, RegExp][] = [
  [/^school_|^commute|^after_school/, /\b(school|class(es)?|dismiss\w*|get(s)? out|commute|after school)\b/i],
  [/^dinner/, /\b(dinner|eat)\b/i], [/^sleep/, /\b(sleep|bed|bedtime|lights out)\b/i],
  [/^block_min|^min_block/, /\b(block|session)s?\b.*\b(min|minutes?|long|length|hours?|shorter|longer)\b|\b(min|minutes?|long|length|shorter|longer)\b.*\b(block|session)s?\b/i],
  [/^break/, /\bbreaks?\b/i], [/^rest_days/, /\b(rest|off|no (study|studying|work))\b/i],
  [/^weekend_start/, /\bweekends?\b/i], [/^quiet|^study/, /\b(quiet|study (time|window|hours)|no study|studying)\b/i],
];
const namesSetting = (text: string, key: string): boolean => NAMED.some(([k, said]) => k.test(key) && said.test(text));

const CLOCK = /\b(\d{1,2}):(\d{2})\s*([ap])\.?m?\b\.?|\b(\d{1,2}):(\d{2})\b|\b(\d{1,2})\s*([ap])\.?m\b/gi;
/** Minutes since midnight a text may mean; a bare "9:45" can be morning or evening. */
export function clockMinutes(text: string): number[][] {
  return [...text.matchAll(CLOCK)].map((m) => {
    const h = Number(m[1] ?? m[4] ?? m[6]), min = Number(m[2] ?? m[5] ?? 0), ap = (m[3] ?? m[7] ?? "").toLowerCase();
    if (h > 23 || min > 59) return [];
    if (ap) return [((h % 12) + (ap === "p" ? 12 : 0)) * 60 + min];
    return h < 12 ? [h * 60 + min, (h + 12) * 60 + min] : h === 12 ? [720 + min, min] : [h * 60 + min];
  }).filter((x) => x.length);
}

const SAYS_DONE = /\b(moved|shifted|pushed|rescheduled|added|scheduled|put|placed|set|changed|updated|renamed|booked|now (starts?|runs?|ends?|begins?)|is now|are now)\b/i;
/** Times the reply says it set that appear nowhere: not on the calendar, in the rules, in what
 *  happened, or in the student's own words. */
export function inventedTimes(reply: string, outcomes: Outcome[], said: string, st: State, now: Date): string[] {
  const known = new Set<number>();
  const take = (t: string) => { for (const opts of clockMinutes(t)) for (const o of opts) known.add(o); };
  const bare = (t: string) => { for (const m of t.matchAll(/\b(\d{1,2})\b/g)) { const h = Number(m[1]); if (h <= 23) { known.add(h * 60); known.add(((h + 12) % 24) * 60); } } };
  take(said); bare(said);
  for (const o of outcomes) take(o.text);
  const from = fmtDate(now), to = fmtDate(addDays(now, 14));
  for (const x of [...st.blocks, ...st.events]) {
    if (x.deleted_at || x.end.slice(0, 10) < from || x.start.slice(0, 10) > to) continue;
    take(`${x.start.slice(11, 16)} ${x.end.slice(11, 16)}`);
    known.add(Number(x.start.slice(11, 13)) * 60 + Number(x.start.slice(14, 16)));
    known.add(Number(x.end.slice(11, 13)) * 60 + Number(x.end.slice(14, 16)));
  }
  take(JSON.stringify(st.rules));
  // Task due times (e.g. 11:59 PM) and durations like 1:30 are real: never flag them as invented.
  for (const task of st.tasks ?? []) {
    if (task.due_at) take(task.due_at.slice(11, 16));
    const mins = task.human_minutes ?? task.estimated_minutes;
    if (mins != null && Number.isFinite(mins)) take(`${Math.floor(mins / 60)}:${String(Math.round(mins % 60)).padStart(2, "0")}`);
  }
  const out: string[] = [];
  for (const sentence of reply.split(/(?<=[!?\n]|\.(?=\s))\s*/)) {
    if (!SAYS_DONE.test(sentence) || /\?\s*$|\b(want me to|should i|i can|would you like|if you want|you could|try|suggest)\b/i.test(sentence)) continue;
    for (const opts of clockMinutes(sentence)) {
      if (opts.some((o) => known.has(o))) continue;
      // A duration ("1:30 of work") or a due time echoed from a task is not an invented clock time.
      const raw = sentence.match(/\d{1,2}:\d{2}/)?.[0] ?? "";
      if (/\b(\d+\s*(?:h|hr|hour|min|minute)|duration|of work|work for|long)\b/i.test(sentence) && raw) continue;
      out.push(hm12(`${from}T${String(Math.floor(opts[0] / 60)).padStart(2, "0")}:${String(opts[0] % 60).padStart(2, "0")}`));
    }
  }
  return [...new Set(out)];
}
