/** Self-improving memory for the study assistant, modeled on how Hermes Agent keeps itself useful:
 *  a small, bounded set of notes the assistant curates itself (what it knows about the student,
 *  lessons from being corrected, and the student's own words for things), shown in every prompt.
 *  The app also records lessons on its own when the student corrects it, so a mistake is not
 *  repeated even when the model forgets to write the lesson down. */
import type { AINote, State } from "../core/types";
import { fmtDate } from "../core/time";
import type { ToolCall, ToolName } from "./heuristics";

const CAP: Record<AINote["kind"], number> = { profile: 20, lesson: 24, slang: 60 };

/** Common texting shorthand a student uses. Learned slang (notes) is added on top. */
export const BUILTIN_SLANG: Record<string, string> = {
  tmr: "tomorrow", tmrw: "tomorrow", tmmr: "tomorrow", "2moro": "tomorrow", "2morrow": "tomorrow",
  tn: "tonight", "2nite": "tonight", tonite: "tonight", rn: "right now", hw: "homework", hwk: "homework",
  wk: "week", wknd: "weekend", wkend: "weekend", mon: "Monday", tues: "Tuesday", weds: "Wednesday", thurs: "Thursday",
  hr: "hour", hrs: "hours", min: "minutes", mins: "minutes", sched: "schedule", cal: "calendar", calender: "calendar",
  pls: "please", plz: "please", bc: "because", cuz: "because", "w/": "with", "w/o": "without",
  smth: "something", sth: "something", abt: "about", idk: "I don't know", ngl: "honestly", lmk: "let me know",
  asap: "as soon as possible", rq: "quickly", fr: "really", bio: "biology", chem: "chemistry", calc: "calculus",
  precalc: "precalculus", phys: "physics", eng: "English", apush: "AP US History", ec: "extra credit",
  u: "you", ur: "your", thx: "thanks", ty: "thanks", nvm: "never mind",
};

// local calendar day (toISOString is UTC: an evening note in California would be dated tomorrow)
const today = (now = new Date()) => fmtDate(now);
const uid = () => Math.random().toString(36).slice(2, 10);
const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9/ ]+/g, " ").replace(/\s+/g, " ").trim();

/** Add (or refresh) a note. Same slang term or nearly the same text = one note, with more hits.
 *  Each kind is capped; the least-used, oldest notes go first, so memory stays small and sharp. */
export function addNote(notes: AINote[] | undefined, n: Omit<AINote, "id" | "date" | "hits"> & { date?: string }): AINote[] {
  const list = [...(notes ?? [])];
  const key = n.kind === "slang" ? norm(n.term ?? "") : norm(n.text);
  if (!key || worthless(n)) return list;
  const same = list.find((x) => x.kind === n.kind && (n.kind === "slang" ? norm(x.term ?? "") === key : similar(norm(x.text), key)));
  if (same) {
    Object.assign(same, { text: n.kind === "slang" || n.text.length >= same.text.length ? n.text : same.text, term: n.term ?? same.term, meaning: n.meaning ?? same.meaning, date: n.date ?? today(), hits: (same.hits ?? 1) + 1,
      source: n.source === "model" ? "model" : same.source });
  } else {
    list.push({ ...n, id: uid(), date: n.date ?? today(), hits: 1 });
  }
  const fresh = same?.id ?? list[list.length - 1].id;
  const kinds = list.filter((x) => x.kind === n.kind);
  if (kinds.length > CAP[n.kind]) {
    // auto lessons are rougher than the model's own, so they go first
    const drop = kinds.filter((x) => x.id !== fresh).sort((a, b) => (a.source === "auto" ? 0 : 1) - (b.source === "auto" ? 0 : 1) || (a.hits ?? 1) - (b.hits ?? 1) || a.date.localeCompare(b.date))
      .slice(0, kinds.length - CAP[n.kind]).map((x) => x.id);
    return list.filter((x) => !drop.includes(x.id));
  }
  return list;
}

export function removeNote(notes: AINote[] | undefined, words: string): { notes: AINote[]; removed: AINote[] } {
  const w = norm(words);
  const has = (hay: string, needle: string) => !!needle && ` ${hay} `.includes(` ${needle} `);
  const hit = (x: AINote) => !!w && (norm(x.term ?? "") === w || (w.length >= 3 && has(norm(x.text), w)) || (w.length > 6 && has(w, norm(x.text))));
  const list = notes ?? [];
  return { notes: list.filter((x) => !hit(x)), removed: list.filter(hit) };
}

function similar(a: string, b: string): boolean {
  if (a === b) return true;
  const [s, l] = a.length <= b.length ? [a, b] : [b, a];
  if (l.includes(s) && s.length >= 0.7 * l.length) return true;
  const A = new Set(a.split(" ").filter((x) => x.length > 2)), B = new Set(b.split(" ").filter((x) => x.length > 2));
  if (!A.size || !B.size) return false;
  let both = 0; for (const x of A) if (B.has(x)) both++;
  return both / Math.min(A.size, B.size) >= 0.8;
}

/** The student's words -> plain words, for the built-in rules (the model gets the glossary instead). */
export function expandSlang(text: string, notes?: AINote[]): string {
  const map: Record<string, string> = { ...BUILTIN_SLANG };
  for (const n of notes ?? []) if (n.kind === "slang" && n.term && n.meaning) map[norm(n.term)] = n.meaning;
  // multi-word terms first, then single words (only whole words; "u" never inside "unit")
  const terms = Object.keys(map).sort((a, b) => b.length - a.length);
  let out = text;
  for (const t of terms) {
    const esc = t.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");
    out = out.replace(new RegExp(`(^|[^\\w/])${esc}(?![\\w/])`, "gi"), (_m, pre: string) => `${pre}${map[t]}`);
  }
  return out;
}

/** What the assistant knows, for the prompt. Small on purpose (it is in every request). */
/** "tomorrow (2026-11-27)" keeps only "tomorrow": the saved date goes stale the next day. */
export const undateRelative = (s: string): string =>
  s.replace(/\b(today|tonight|tomorrow|this week)\s*\(\d{4}-\d{2}-\d{2}\)/gi, "$1");

/** "Today (2026-11-27) is a Friday; 2026-11-28 is Saturday": the calendar's job, never a memory. */
export function isDateFact(text: string): boolean {
  const rest = text.toLowerCase().replace(/\d{4}-\d{2}-\d{2}|\b\d{1,2}(st|nd|rd|th)?\b/g, " ")
    .replace(/\b(today|tonight|tomorrow|yesterday|now|current(ly)?|date|day|time|the|is|was|will be|an?|it|it's|its|and|of|on|falls|this|week|student'?s?|(mon|tues|wednes|thurs|fri|satur|sun)day|jan(uary)?|feb(ruary)?|mar(ch)?|apr(il)?|may|june?|july?|aug(ust)?|sep(tember)?|oct(ober)?|nov(ember)?|dec(ember)?)\b/g, " ");
  return /\d|\b(mon|tues|wednes|thurs|fri|satur|sun)day\b/i.test(text) && !/[a-z]/.test(rest);
}

/** "Wants AIME moved to 5 today" is a request, not something to know about the student for good. */
export function isOneTime(text: string): boolean {
  return /\b(today|tonight|tomorrow|this (morning|afternoon|evening|weekend|week)|right now)\b/i.test(text)
    && !/\b(every|each|always|usually|never|daily|from now on|whenever|most|due|exam|test|deadline)\b/i.test(text);
}
const worthless = (n: { kind: AINote["kind"]; text: string }): boolean => n.kind !== "slang" && (isDateFact(n.text) || (n.kind === "profile" && isOneTime(n.text)));

/** A note pinned to a day that has passed ("Today (2026-11-20) is a Friday") misleads later chats. */
export function isStaleNote(text: string, now?: Date): boolean {
  if (!now) return false;
  const today = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;
  const dates = text.match(/\d{4}-\d{2}-\d{2}/g) ?? [];
  return dates.length > 0 && /\b(today|tonight|tomorrow|is a (mon|tues|wednes|thurs|fri|satur|sun)day)\b/i.test(text)
    && dates.every((d) => d < today);
}

export function memoryText(notes: AINote[] | undefined, now?: Date): string {
  const list = (notes ?? []).filter((x) => !isStaleNote(x.text, now) && !worthless(x));
  const pick = (k: AINote["kind"], n: number) => list.filter((x) => x.kind === k)
    .sort((a, b) => (b.hits ?? 1) - (a.hits ?? 1) || b.date.localeCompare(a.date)).slice(0, n);
  const profile = pick("profile", 12).map((x) => `- ${undateRelative(x.text)}`);
  // the app's own lessons are rough transcripts of a bad turn: the newest few, after the ones worded well
  const all = pick("lesson", CAP.lesson);
  const lessons = [...all.filter((x) => x.source !== "auto").slice(0, 10), ...all.filter((x) => x.source === "auto").slice(0, 4)].map((x) => `- ${undateRelative(x.text)}`);
  const slang = pick("slang", 40).map((x) => `${x.term} = ${x.meaning}`);
  return [
    profile.length ? `About this student (your own notes):\n${profile.join("\n")}` : "",
    lessons.length ? `Lessons from past mistakes (the student corrected you; never repeat these):\n${lessons.join("\n")}` : "",
    slang.length ? `The student's words (slang, nicknames, spellings): ${slang.join("; ")}` : "",
  ].filter(Boolean).join("\n\n");
}

// ------------------------------------------------------------------ corrections

const CORRECTION = /^(no+|nope|nah|wrong|stop)\b|\b(dumb|dumbass|stupid|idiot|useless|wtf|what the (hell|fuck)|are you (dumb|stupid|serious)|i (said|told you|asked)|not what i|that'?s not|thats not|you didn'?t|u didn'?t|you did not|didn'?t (do|add|put|save)|why (did|would) (you|u)|still (not|didn'?t|wrong)|again\?|ffs|bruh)\b/i;

/** The student is telling the assistant it got the last turn wrong. */
export function isCorrection(text: string): boolean {
  const t = text.trim();
  if (/^(no+|nah|nope)[\s,.!]*(thanks?|thank you|ty|problem|worries|need|that'?s (all|it|fine|good))\b/i.test(t)) return false;
  return CORRECTION.test(t);
}

/** A lesson the app writes itself from a correction (the model is asked to write a better one). */
export function autoLesson(prevAsk: string, prevDid: string, correction: string): string {
  const clip = (s: string, n: number) => s.replace(/\s+/g, " ").trim().slice(0, n);
  return `Asked "${clip(prevAsk, 140)}", you did: ${clip(prevDid, 140) || "nothing"}. The student said that was wrong: "${clip(correction, 160)}".`;
}

// ------------------------------------------------------------------ grounding

/** What a reply claims was done, and which tools would have done it. */
const CLAIMS: { label: string; said: RegExp; tools: ToolName[] }[] = [
  { label: "saved it to memory", said: /\b(saved|stored|noted|added|put|wrote)\b[^.!?\n]{0,40}\b(memory|remember|notes?)\b|\bi'?ll remember\b|\b(remembered|noted)\b(?!\s+that you)/i,
    tools: ["remember", "save_goal", "set_goal_days", "set_habit", "set_schedule", "set_grade_target", "add_exam", "set_priority", "add_task", "break_down_goal", "mark_done"] },
  { label: "put it on the calendar", said: /\b(put|placed|added|scheduled|booked|slotted|blocked)\b[^.!?\n]{0,60}\b(calendar|schedule|tomorrow|tonight|today|monday|tuesday|wednesday|thursday|friday|saturday|sunday|block|session)\b/i,
    tools: ["plan_work", "schedule_task", "move_block", "add_event", "block_time", "set_habit", "focus_day", "add_exam", "preclear_task", "order_blocks", "keep_block", "add_block", "edit_block", "shift_day", "add_task", "break_down_goal", "mark_done", "set_priority"] },
  { label: "set it up every day", said: /\b(every ?day|daily|each day)\b[^.!?\n]{0,30}\b(added|set|now|scheduled|saved)\b|\b(added|set|scheduled|saved)\b[^.!?\n]{0,50}\b(every ?day|daily|each day)\b/i,
    tools: ["set_habit", "block_time", "set_goal_days", "set_schedule", "set_workload"] },
  { label: "kept a goal out of a time of day", said: /\b(keep|kept|no|out of|away from|not)\b[^.!?\n]{0,30}\b(morning|afternoon|evening|early slots?)\b/i,
    tools: ["set_goal_days", "remember", "save_goal", "move_block", "edit_block", "set_schedule", "cancel_study", "block_time", "clear_day", "plan_work"] },
  { label: "removed it", said: /\b(removed|deleted|dropped|cleared|cancel+ed|took (it )?off)\b/i,
    tools: ["remove_block", "delete_task", "delete_event", "clear_day", "cancel_study", "days_off", "set_habit", "remember", "remove_goal", "triage_inbox", "set_schedule", "add_exam", "set_priority", "add_task", "break_down_goal", "mark_done"] },
  { label: "moved it", said: /\b(moved|shifted|pushed (it|them|back|everything|your)|rescheduled|bumped)\b/i,
    tools: ["move_block", "edit_block", "shift_day", "order_blocks", "block_time", "add_event", "set_due", "set_schedule", "plan_work", "schedule_task", "focus_day", "days_off", "preclear_task", "set_goal_days", "set_habit", "cancel_study", "remove_block", "clear_day", "undo_last", "add_block", "delete_event", "add_exam", "set_priority", "add_task", "break_down_goal", "mark_done"] },
  { label: "renamed it", said: /\b(renamed|changed (the|its|that) (name|title)|(is|it'?s) now (called|named))\b/i, tools: ["edit_block", "edit_task", "undo_last"] },
];

/** Claims in the reply that no call backs up ("Saved to memory" with no memory call). A reply that
 *  only offers or asks ("want me to…?", "I can…") claims nothing. */
export function ungroundedClaims(reply: string, tools: string[]): string[] {
  const out: string[] = [];
  for (const sentence of reply.split(/(?<=[.!?\n])\s+/)) {
    if (/\?\s*$|\b(want me to|should i|i can|i could|would you like|if you want|let me know)\b/i.test(sentence)) continue;
    for (const c of CLAIMS) {
      if (c.said.test(sentence) && !c.tools.some((t) => tools.includes(t)) && !out.includes(c.label)) out.push(c.label);
    }
  }
  return out;
}

// ------------------------------------------------------------------ call repair

const DAY_WORD = /\b(today|tonight|tomorrow|tmr|tmrw|this (morning|afternoon|evening)|on (mon|tue|wed|thu|fri|sat|sun)[a-z]*|(mon|tues?|wed(nes)?|thu(rs)?|fri|sat(ur)?|sun)(day)?|\d{4}-\d{2}-\d{2}|calend[ae]r|block|session)\b(?!\s+schedule\b)|\bweekly schedule\b/i;
const splitRepairClauses = (text: string): string[] => text.split(/[;,]|\.\s+|\s+and\s+|\s+then\s+/i).map((s) => s.trim()).filter(Boolean);
const WEEKLY_WORD = /\b(per week|a week|each week|every week|weekly (goal|target|hours)|hours? (a|per) week|target)\b/i;

/** Fix the model's most common wrong turn before it runs: a weekly-hours goal used for a session on
 *  a day ("add a 2 hr AIME block tomorrow" -> set_bucket_target). That belongs on the calendar. */
export function repairCalls(text: string, calls: ToolCall[], now: Date, state: Pick<State, "buckets">): { calls: ToolCall[]; fixed: string[] } {
  const fixed: string[] = [];
  calls = calls.map((c) => oneDayOnly(text, c, now, fixed));
  const goals = calls.filter((c) => c.tool === "set_bucket_target");
  // A weekly-hours goal is only wrong when THIS goal's clause has a day but no weekly-hours
  // wording; another clause mentioning "per week" must not shield a dated misroute (and vice versa).
  const goalClauses = splitRepairClauses(text);
  const misrouted = goals.some((c) => {
    const b = String(c.args.bucket ?? "").toLowerCase();
    const clause = goalClauses.find((cl) => !b || cl.toLowerCase().includes(b)) ?? text;
    return DAY_WORD.test(clause) && !WEEKLY_WORD.test(clause) && !/\bweekly schedule\b/i.test(clause);
  });
  if (!goals.length || !misrouted) return { calls, fixed };
  const date = dayFrom(text, now);
  const items = goals.map((c) => {
    const key = String(c.args.bucket).toUpperCase();
    const name = state.buckets.find((b) => b.key === key)?.key ?? key;
    return { what: name, minutes: Math.max(15, Math.min(240, Math.round(Number(c.args.hours) * 60) || 60)) };
  });
  fixed.push(`a weekly-hours goal for ${items.map((i) => i.what).join(" and ")} became calendar blocks${date ? ` on ${date}` : ""}`);
  const rest = calls.filter((c) => c.tool !== "set_bucket_target");
  const existing = rest.find((c) => c.tool === "plan_work");
  if (existing) {
    (existing.args.items as { what: string; minutes: number | null }[]).push(...items);
    return { calls: rest, fixed };
  }
  return { calls: [...rest, { tool: "plan_work", args: { items, date, window: null } }], fixed };
}

export const PERMANENT = /\b(every|each|always|from now on|usually|permanent(ly)?|routine|weekdays|weekends?|(mon|tues|wednes|thurs|fri|satur|sun)days)\b/i;
/** "I woke up late, move the schedule to 9:45" is about one day: it must never become the student's
 *  permanent weekend start (or study window). It moves that day's blocks instead. */
function oneDayOnly(text: string, c: ToolCall, now: Date, fixed: string[]): ToolCall {
  if (c.tool !== "set_schedule" || PERMANENT.test(text)) return c;
  const keys = Object.keys(c.args).filter((k) => c.args[k] != null);
  const start = [c.args.weekend_start].find((v): v is string => typeof v === "string");
  if (!start || keys.some((k) => !/^(weekend_start|quiet_weekend|quiet_weekday|quiet_by_day)$/.test(k))) return c;
  const date = dayFrom(text, now);
  if (!date && !/\b(move|shift|push|start|begin|late|woke|wake|everything|schedule)\b/i.test(text)) return c;
  fixed.push(`a permanent start time became a one-day move${date ? ` on ${date}` : ""}`);
  return { tool: "shift_day", args: { date, start, override: /\boverride\b/i.test(text) } };
}

/** Whole weekday words only ("sat", "saturday", "thurs") — never "satire" or "satisfied". */
export const WEEKDAY_RE = /\b(sun|mon|tue|wed|thu|fri|sat)(?:day|s|nesday|sday|rsday|rs|r|urday|iday)?s?\b/;
function dayFrom(text: string, now: Date): string | null {
  const t = text.toLowerCase();
  const d = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const iso = (x: Date) => `${x.getFullYear()}-${String(x.getMonth() + 1).padStart(2, "0")}-${String(x.getDate()).padStart(2, "0")}`;
  const m = t.match(/\d{4}-\d{2}-\d{2}/);
  if (m) return m[0];
  if (/\b(tomorrow|tmr|tmrw|tom+or+ow)\b/.test(t)) { d.setDate(d.getDate() + 1); return iso(d); }
  if (/\b(today|tonight|this (morning|afternoon|evening))\b/.test(t)) return iso(d);
  const names = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];
  const w = t.match(WEEKDAY_RE);
  if (w) { const add = (names.indexOf(w[1]) - d.getDay() + 7) % 7; d.setDate(d.getDate() + add); return iso(d); }
  return null;
}
