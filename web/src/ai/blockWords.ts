// "Move AIME to 5:30", "push everything back 30 min", "add guitar 6-7 tomorrow", "call it X":
// calendar edits in everyday words, read without any AI model.

import type { Bucket } from "../core/types";
import { fmtDate, parseLocal } from "../core/time";
import { parseDate, resolveBucket, TASK_WORDS, tidy, type ToolCall } from "./heuristics";

const DAYS = "monday|tuesday|wednesday|thursday|friday|saturday|sunday";
const DAY = String.raw`\b(?:on |this |next )?(?:today|tonight|tomorrow|${DAYS})\b|\b\d{4}-\d{2}-\d{2}\b|\bthis (?:morning|afternoon|evening)\b`;
const CLOCK = String.raw`(\d{1,2})(?::(\d{2}))?\s*(am|pm)?`;
const NOT_LEN = String.raw`(?!\s*(?:-\s*)?(?:min|hour|hr|h\b|m\b|%|days?\b|weeks?\b))`;
const LEN = String.raw`(\d+(?:\.\d+)?|half an|an?)\s*-?\s*(minutes?|mins?|min|m|hours?|hrs?|hr|h)\b`;
const RANGE = String.raw`(?:\bfrom )?\b${CLOCK}\s*(?:-|–|to|until|till)\s*${CLOCK}${NOT_LEN}(?![\d:])`;
/** parts of the routine: they're settings, not blocks */
const ROUTINE = /\b(dinner|school|class(?:es)?|sleep|bed(?:time)?|lunch|breakfast|curfew|cut-?off|breaks?|commute|chores|shower)\b/;
const RECURRING = new RegExp(String.raw`\b(every|each|daily|always|usually|from now on|weekdays|weekends|permanent(?:ly)?|routine|per week|a week|(?:${DAYS})s)\b`);
const VERB = "add|move|push|shift|make|delete|remove|rename|call|change|switch|extend|shorten|keep|start|end|put|schedule|cancel|drop";

interface Ctx { now: Date; buckets: Pick<Bucket, "key" | "name">[] }

/** The whole message as calendar edits. Null = not that kind of request. */
export function parseBlockEdit(text: string, now: Date, buckets: Pick<Bucket, "key" | "name">[]): ToolCall[] | null {
  const c: Ctx = { now, buckets };
  const t = plain(text);
  if (/^(what|when|why|how|is|are|does|do|did|should|am|will|which|who|don't|do not|never)\b/.test(t) || (/\?$/.test(text.trim()) && !/^\W*(?:\w+ )?(can|could|would|will) (you|u|we)\b/i.test(text))) return null;
  if (RECURRING.test(t.replace(/\b(preserve|keep) every\w*/g, ""))) return null;
  const parts = t.split(new RegExp(String.raw`\s*(?:;|,? but |,? and then |, then )\s*|,? and (?=(?:${VERB})\b)`)).filter(Boolean);
  if (parts.length > 1 && parts.length <= 6) {
    const calls = parts.map((p) => parseOne(plain(p), text, c) ?? keep(p, c));
    if (calls.every((x) => x)) return calls.flat() as ToolCall[];
    if (/\b(but|keep)\b/.test(t)) return null;
  }
  return parseOne(t, text, c);
}

function plain(text: string): string {
  let t = tidy(text).replace(/[.!?]+$/, "");
  // SAT the test is written in capitals or with prep/score; otherwise "sat" is the day
  if (!/\bSAT\b/.test(text)) t = t.replace(/\bsat\b(?! (?:prep|test|practice|exam|score|math|reading))/g, "saturday");
  return t.replace(/\bsun\b/g, "sunday").replace(/\btn\b/g, "tonight")
    .replace(/^(?:(?:please|pls|can|could|would|will|you|u|ok|okay|bro|yo|hey|so|just|actually|also|no|nah|i need to|i want to|i have to|i'd like to|let'?s)[,\s]+)+/, "")
    .replace(/(?:[,\s]+(?:please|pls|thanks|thx|for me|instead))+$/, "").trim();
}

function keep(p: string, c: Ctx): ToolCall[] | null {
  const m = p.match(/^(?:keep|leave|don't (?:move|touch)) (.+)$/);
  return m ? [{ tool: "keep_block", args: { target: target(m[1], c), date: days(m[1], c)[0] ?? null } }] : null;
}

const days = (x: string, c: Ctx): string[] => [...new Set([...x.matchAll(new RegExp(DAY, "g"))].map((d) => parseDate(d[0], c.now)).filter((d): d is string => !!d))].sort();
const toMin = (n: string, u: string) => Math.round((n === "half an" ? 0.5 : /^an?$/.test(n) ? 1 : Number(n)) * (/^h/.test(u) ? 60 : 1));

/** What's left of a phrase once days, times and filler are gone. */
function nameIn(x: string): string {
  return x.replace(new RegExp(DAY, "g"), " ")
    .replace(/\b(?:and|on|for|at|from|my|the|a|an|new|called|named|i|need|want|block|blocks|session|study|calendar|weekly|to|in|of|starting|beginning|starts?|morning|afternoon|evening|night|same time|long)\b/g, " ")
    .replace(/[^\w\s/&'#.-]/g, " ").replace(/\s+/g, " ").trim();
}
/** Which block or event a phrase points at. */
function target(x: string, c: Ctx): string {
  if (/^(?:it|that|this|the (?:block|one))$/.test(x.trim())) return "it";
  const n = nameIn(x).replace(/\b(?:thing|one|stuff|event|appointment)\b/g, " ").replace(/\s+/g, " ").trim();
  if (TASK_WORDS.test(n)) return n;
  return (n.split(" ").length <= 2 ? resolveBucket(n, c.buckets) : null) ?? (n || "block");
}

interface When { morning: boolean; night: boolean; weekend: boolean }
const when = (t: string, date: string | null): When => ({
  morning: /\bmorning\b/.test(t), night: /\b(tonight|night|evening)\b/.test(t),
  weekend: !!date && [0, 6].includes(parseLocal(`${date}T00:00`).getDay()),
});
/** A clock time as a student says it: 1-7 is the afternoon, 8 and 9 on a school day are the evening. */
function clock(h: string, m: string | undefined, mer: string | undefined, w: When): string | null {
  let H = Number(h);
  const M = Number(m ?? 0);
  if (H > 23 || M > 59 || (mer && (H > 12 || H < 1))) return null;
  if (mer) H = (H % 12) + (mer === "pm" ? 12 : 0);
  else if (H > 0 && H < 12 && !w.morning && (H <= 7 || w.night || (H <= 9 && !w.weekend))) H += 12;
  return `${String(H).padStart(2, "0")}:${String(M).padStart(2, "0")}`;
}
function span(m: RegExpMatchArray, w: When): [string, string] | null {
  const e = clock(m[4], m[5], m[6], w);
  let s = clock(m[1], m[2], m[3] ?? m[6], w);
  if (s && e && s >= e && !m[3]) s = clock(m[1], m[2], "am", w);
  return s && e && s < e ? [s, e] : null;
}
const plus = (hm: string, min: number): string | null => {
  const v = Number(hm.slice(0, 2)) * 60 + Number(hm.slice(3)) + min;
  return v < 24 * 60 ? `${String(Math.floor(v / 60)).padStart(2, "0")}:${String(v % 60).padStart(2, "0")}` : null;
};
/** The student's own capitals for words found in the lower-cased text. */
const asWritten = (what: string, raw: string): string =>
  raw.match(new RegExp(what.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/ /g, "\\s+"), "i"))?.[0] ?? what;

const WHOLE_DAY = String.raw`(?:everything|all(?: of)? my (?:stuff|blocks|work|study(?:ing)?|things)|all (?:the |my )?(?:blocks|stuff)|(?:the|my|today's|tonight's)(?: whole| entire)? (?:schedule|day|plan|calendar|night|evening|morning))`;

function parseOne(t: string, raw: string, c: Ctx): ToolCall[] | null {
  let m: RegExpMatchArray | null;
  const one = (x: string) => days(x, c)[0] ?? null;

  // ---- rename
  const newName = (from: RegExp): string => {
    const said = (raw.trim().replace(/[.!?]+$/, "").match(from)?.[1] ?? "").trim();
    return (said.match(/^something\b.*?\b(?:like|such as)\s+(.+)$/i)?.[1] ?? said).replace(/^["“']|["”']$/g, "").slice(0, 80);
  };
  if ((m = t.match(/^(?:ch\w{2,5}e|rename|edit|update|fix) (?:the |its |it's )?name(?: of (?:my |the )?(.+?))? to .+$/))) {
    const title = newName(/\bname\b.*?\bto\s+(.+)$/i);
    if (title) return [{ tool: "edit_block", args: { target: m[1] ? target(m[1], c) : "it", date: m[1] ? one(m[1]) : null, title } }];
  }
  if ((m = t.match(/^(?:rename|call) (it|that|this) (?:to |as )?.+$/))) {
    const title = newName(/\b(?:rename|call)\s+(?:it|that|this)\s+(?:to\s+|as\s+)?(.+)$/i);
    if (title) return [{ tool: "edit_block", args: { target: "it", date: null, title } }];
  }
  if ((m = t.match(/^rename (?:my |the )?(.+?) (?:to|as) .+$/)) && !TASK_WORDS.test(m[1])) {
    const title = newName(/\brename\s+.+?\s+(?:to|as)\s+(.+)$/i);
    if (title) return [{ tool: "edit_block", args: { target: target(m[1], c), date: one(m[1]), title } }];
  }

  // ---- the whole day at once
  if ((m = t.match(new RegExp(String.raw`\b(move|push|shift|slide|start|begin|delay|bump)\b(?: back)? ${WHOLE_DAY}\b(.*)$`))) && !ROUTINE.test(m[2])) {
    const rest = m[2], date = one(t), dl = rest.match(new RegExp(LEN));
    const override = /\b(override|no matter what|over ?ride)\b/.test(t);
    if (dl) {
      const n = toMin(dl[1], dl[2]), early = /\b(earlier|forward|sooner|up)\b/.test(rest);
      return [{ tool: "shift_day", args: { date, shift_minutes: early ? -n : n, override } }];
    }
    const at = rest.match(new RegExp(String.raw`\b(?:to|at|from|starting|until|till)(?: at| from)? ${CLOCK}\b${NOT_LEN}`));
    const s = at && clock(at[1], at[2], at[3], when(t, date));
    if (s) return [{ tool: "shift_day", args: { date, start: s, override } }];
    return null;
  }

  if (ROUTINE.test(t) && !/\b(block|session)s?\b/.test(t)) return null;

  // ---- take one exact block off
  if ((m = t.match(/^(?:delete|remove|drop|cancel|take out|get rid of) (.+)$/)) && !/\b(after|before|everything|all|rest)\b/.test(m[1])) {
    const at = m[1].match(new RegExp(String.raw`\b(?:at )?${CLOCK}\b${NOT_LEN}`));
    if (!at || !/\b(one|block|session|thing)\b|\bat \d/.test(m[1])) return null;
    const date = one(m[1]), hm = clock(at[1], at[2], at[3], when(t, date));
    return hm ? [{ tool: "remove_block", args: { target: target(m[1].replace(at[0], " "), c), date, at: hm } }] : null;
  }

  // ---- "dentist is actually at 4 tomorrow, not 5:30"
  if ((m = t.match(new RegExp(String.raw`^(?:my |the )?(.+?) (?:is|got|was|has been)\b(.*?)\b(?:at|to|from) (${CLOCK}.*)$`))) && /\b(actually|now|moved|not|really|changed)\b/.test(m[2] + m[3]) && m[1].split(" ").length <= 5) {
    const tail = m[3].replace(/,? ?\b(?:not|instead of)\b.*$/, ""), date = one(t), w = when(t, date), r = tail.match(new RegExp(RANGE));
    const s = r ? span(r, w) : clock(m[4], m[5], m[6], w);
    if (!s) return null;
    return [{ tool: "edit_block", args: { target: target(m[1], c), date, ...(Array.isArray(s) ? { start: s[0], end: s[1] } : { start: s }) } }];
  }

  // ---- longer, shorter, later, earlier
  const MORE = "longer|shorter|later|earlier|back|forward";
  const step = t.match(new RegExp(String.raw`\b(?:by )?${LEN} (${MORE})\b`)) ?? t.match(new RegExp(String.raw`\b(?:${MORE}) (?:by )?${LEN}`)) ?? t.match(new RegExp(String.raw`^(?:extend|lengthen|shorten|push|delay|shift|move)\b.*?\bby ${LEN}`));
  const verb = t.match(/^(make|extend|lengthen|shorten|move|push|shift|start|begin|delay|bump|cut)\b/)?.[1] ?? "";
  if (step && !/\bestimate\b/.test(t) && (verb || t.split(" ").length <= 9)) {
    const how = t.match(new RegExp(`\\b(${MORE})\\b`))?.[1] ?? "";
    const n = toMin(step[1], step[2]);
    const size = /longer|shorter/.test(how) || /extend|lengthen|shorten|cut/.test(verb);
    const less = /shorter|earlier|forward/.test(how) || /shorten|cut/.test(verb);
    const lead = verb && step[0].startsWith(verb) ? step[0].replace(new RegExp(String.raw`^\w+|\b(?:by )?${LEN}`, "g"), " ") : "";
    const rest = `${t.replace(step[0], ` ${lead} `).replace(new RegExp(`^${verb || "(?!)"}\\b`), " ")}`.replace(new RegExp(`\\b(?:${MORE})\\b`, "g"), " ");
    return [{ tool: "edit_block", args: { target: target(rest, c), date: one(rest), [size ? "add_minutes" : "shift_minutes"]: less ? -n : n } }];
  }
  if ((m = t.match(new RegExp(String.raw`^(?:shorten|extend|lengthen|make|cut|set|change) (?:my |the )?(.+?) (?:down )?(?:to |be )?${LEN}(?: long)?(.*)$`))) && !/\b(estimate|target|goal|week|take)\b/.test(t) && !new RegExp(RANGE).test(t)) {
    const minutes = toMin(m[2], m[3]);
    if (minutes >= 5) return [{ tool: "edit_block", args: { target: target(m[1], c), date: one(t), minutes } }];
  }

  // ---- start or end at a time
  if ((m = t.match(new RegExp(String.raw`^(end|stop|start|begin) (?:my |the )?(.+?) at ${CLOCK}\b(.*)$`))) && !/\b(study(?:ing)?|work(?:ing)?|timer|focus|pomodoro)\b/.test(m[2])) {
    const date = one(m[2] + m[6]), hm = clock(m[3], m[4], m[5], when(t, date));
    return hm ? [{ tool: "edit_block", args: { target: target(m[2], c), date, [/end|stop/.test(m[1]) ? "end" : "start"]: hm } }] : null;
  }

  // ---- move or change
  if ((m = t.match(/^(move|shift|push|reschedule|change|switch|make|turn) (?:my |the )?(.+?) (?:to|into|from|for) (.+)$/))) {
    const [, v, lhs, rhs] = m, moving = /^(move|shift|push|reschedule|change|switch)$/.test(v);
    if (TASK_WORDS.test(lhs) && !/^(move|shift|push|reschedule)$/.test(v)) return null;
    const to = days(rhs, c)[0] ?? null, from = one(lhs);
    const at = lhs.match(new RegExp(String.raw`\b(?:at )?${CLOCK}(?=\s|$)${NOT_LEN}`));
    const atHm = at ? clock(at[1], at[2], at[3], when(lhs, from)) : null;
    const base = { target: target(at ? lhs.replace(at[0], " ") : lhs, c), date: from, ...(atHm ? { at: atHm } : {}) };
    const w = when(t, to ?? from), r = rhs.match(new RegExp(RANGE));
    if (r) { const s = span(r, w); return s ? [{ tool: "edit_block", args: { ...base, to_date: to, start: s[0], end: s[1] } }] : null; }
    const bare = rhs.replace(new RegExp(DAY, "g"), " ").replace(/\s+/g, " ").trim();
    const only = bare.match(new RegExp(String.raw`^(?:at )?${CLOCK}(?=\s|$)${NOT_LEN}`));
    if (only && moving) { const s = clock(only[1], only[2], only[3], w); return s ? [{ tool: "edit_block", args: { ...base, to_date: to, start: s } }] : null; }
    if (to && moving && /\bsame time\b/.test(rhs)) return [{ tool: "edit_block", args: { ...base, to_date: to } }];
    const goal = /^(change|switch|make|turn)$/.test(v) && !to && bare.split(" ").length <= 3 ? resolveBucket(nameIn(bare), c.buckets) : null;
    if (goal && (atHm || from || /\b(block|session|it|that)\b/.test(lhs))) return [{ tool: "edit_block", args: { ...base, goal } }];
    return null;
  }

  return addWith(t, raw, c);
}

const ADD = /^(?:(?:i )?(?:need|want)|add|create|put(?: in| down)?|make|schedule|block(?: off| out)?|new block|set up|plan|throw in)\b/;
const NOT_A_BLOCK = /\b(no|not|don't|free|open|due|homework for|pages?|chapters?|problems?|questions?|sections?|pg|ch|hours? (?:of|a)|busy|test|exam|i have|there's|i've)\b|#/;

/** "add a block 4-5 for AIME tomorrow", "guitar 6-7 friday", "physics 1 hr starting at 11 sunday". */
function addWith(t: string, raw: string, c: Ctx): ToolCall[] | null {
  const said = ADD.test(t);
  const verbBusy = /^block (?:off|out)\b/.test(t) || /\b(unavailable)\b/.test(t);
  const body = t.replace(ADD, " ").replace(/^\s*(?:a|an|the|my)\s/, " ");
  const all = days(t, c);
  if (!said && (!all.length || NOT_A_BLOCK.test(t) || /^(?:i|we|my|the|do|finish|work|study)\b/.test(t))) return null;
  const make = (what: string, dates: string[], start: string, end: string): ToolCall => ({ tool: "add_block", args: {
    what: what ? asWritten(what, raw) : verbBusy ? "Busy" : "Study", dates: dates.length ? dates : [fmtDate(c.now)], start, end,
    kind: verbBusy || /\bbusy\b/.test(t) ? "busy" : /\b(event|appointment|meeting|practice (?:game|match)|lesson|game|party|concert|dentist|doctor)\b/.test(t) ? "event" : "study" } });
  const ranges = [...body.matchAll(new RegExp(RANGE, "g"))];
  if (ranges.length) {
    // one piece per range; a piece without its own name or day uses the first one's
    const pieces = ranges.length > 1 ? body.split(/\s*,\s*(?:and )?|\s+and\s+/) : [body];
    if (ranges.length > 1 && pieces.some((p) => [...p.matchAll(new RegExp(RANGE, "g"))].length !== 1)) return null;
    const out: ToolCall[] = [];
    let last = "";
    for (const p of pieces) {
      const own = days(p, c), dates = own.length ? own : all, w = when(p, dates[0] ?? null), r = p.match(new RegExp(RANGE))!;
      const s = span(r, { ...w, night: w.night || /\bpm\b/.test(p.replace(r[0], "")) });
      if (!s) return null;
      last = nameIn(p.replace(r[0], " ").replace(/\b[ap]m\b/g, " ").replace(/\b(?:busy|event)\b/g, " ")) || last;
      if (!said && (!last || last.split(" ").length > 5)) return null;
      const twin = out.find((x) => x.args.start === s[0] && x.args.end === s[1] && String(x.args.what).toLowerCase() === last);
      if (twin) twin.args.dates = [...new Set([...(twin.args.dates as string[]), ...dates])].sort();
      else out.push(make(last, dates, s[0], s[1]));
    }
    return out;
  }
  const len = body.match(new RegExp(LEN)), at = body.match(new RegExp(String.raw`\b(?:at|from|starting(?: at)?) ${CLOCK}\b${NOT_LEN}`));
  if (len && at) {
    const s = clock(at[1], at[2], at[3], when(t, all[0] ?? null)), e = s && plus(s, toMin(len[1], len[2]));
    if (s && e) return [make(nameIn(body.replace(len[0], " ").replace(at[0], " ")), all, s, e)];
  }
  // "add X to saturday": the planner picks the time
  const m = t.match(new RegExp(String.raw`^(?:add|put|schedule|throw|squeeze)(?: in)? (?:the |a |an |my )?(?:task )?(.+?) (on|onto|to|for|into) (?:my |the )?(?:calendar |schedule )?(?:for |on )?(${DAY})(?: weekly| calendar| schedule| board| plan)*$`));
  if (m && !/\d/.test(m[1]) && !/,| and /.test(m[1])
    && !/\b(event|appointment|meeting|party|game|deadline|milestone|everything|day off|break|rest|hours?|block|session|time|stuff|some|more|less)\b/.test(m[1])
    && (!/\b(test|exam|quiz|midterm|final)\b/.test(m[1]) || /^(?:to|onto)$/.test(m[2]))) {
    const date = parseDate(m[3], c.now);
    if (date) return [{ tool: "plan_work", args: { items: [{ what: asWritten(m[1], raw), minutes: null }], date, window: /tonight|evening/.test(m[3]) ? "evening" : null } }];
  }
  return null;
}
