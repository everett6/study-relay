// Adding, editing and shifting calendar blocks, in the student's own words. Written before any model
// ran on them (2026-11-30); graded on the resulting calendar, never on tool names.
import type { Block, State } from "../src/core/types";
import { planKey } from "../src/app/engine";
import { buildBenchState } from "./cases";

// NOW is Thursday 2026-11-19 15:00
const THU = "2026-11-19", FRI = "2026-11-20", SAT = "2026-11-21", SUN = "2026-11-22";

export function buildBlockState(): State {
  const st = buildBenchState();
  // the bench state's homework blocks vary with the planner; a fixed calendar makes the checks exact
  st.blocks = st.blocks.filter((b) => b.id.startsWith("bench-") && b.bucket !== "SELF");
  const mk = (id: string, date: string, start: string, end: string, bucket: string, title: string): Block => ({
    id, date, start: `${date}T${start}`, end: `${date}T${end}`, kind: "bucket", bucket, title, load: 3, quiet: false, locked: true, status: "planned",
  });
  for (const b of st.blocks) b.locked = true;
  st.blocks.push(mk("mail", SAT, "14:30", "14:50", "RESEARCH", "Email Mr Mendoza about Synopsys"),
    mk("sat-aime", SAT, "10:00", "11:00", "AIME", "AIME (Competition Math)"), mk("sat-phys", SAT, "15:00", "16:00", "PHYSICS", "Physics"));
  st.events.push({ id: "dentist", title: "Dentist", kind: "event", start: `${FRI}T17:30`, end: `${FRI}T18:30` });
  st.meta.plan_key = planKey(st);
  return st;
}

export interface BlockCase {
  text: string;
  expect: string;
  /** what was said just before, for "it" / "the name" */
  prior?: [string, string];
  check: (after: State, before: State, reply: string) => boolean;
}

const planned = (s: State) => s.blocks.filter((b) => b.status === "planned");
const at = (s: State, date: string, start: string, end: string | null, bucket?: string, title?: RegExp) => planned(s).some((b) =>
  b.date === date && b.start === `${date}T${start}` && (!end || b.end === `${date}T${end}`) && (!bucket || b.bucket === bucket) && (!title || title.test(b.title)));
const anyAt = (s: State, date: string, start: string, end: string, title: RegExp) =>
  at(s, date, start, end, undefined, title) || s.events.some((e) => e.start === `${date}T${start}` && e.end === `${date}T${end}` && title.test(e.title));
const block = (s: State, id: string) => s.blocks.find((b) => b.id === id);
const sameRules = (a: State, b: State) => JSON.stringify(a.rules) === JSON.stringify(b.rules);
const untouched = (a: State, b: State, ...ids: string[]) => ids.every((id) => {
  const x = block(a, id), y = block(b, id);
  return !!x && !!y && x.start === y.start && x.end === y.end;
});

export const BLOCK_CASES: BlockCase[] = [
  // ---- from the saved chats
  { text: "add the task email coach lee about the tournament onto tomorrow weekly", expect: "a Friday block that says what it is",
    check: (a) => planned(a).some((b) => b.date === FRI && /email|coach lee/i.test(b.title)) || a.tasks.some((t) => /coach lee/i.test(t.title) && planned(a).some((b) => b.task_id === t.id && b.date === FRI)) },
  { text: "bro chantge the name to something i woild understand, like Ask Mr Mendoza about Synopsys", expect: "the email block renamed",
    prior: ["add the task email mr mendoza about synopsys onto saturday weekly", "I've put it on Saturday. [What actually happened: On your calendar: Sat 2:30 PM–2:50 PM · Email Mr Mendoza about Synopsys]"],
    check: (a) => planned(a).some((b) => b.date === SAT && /^ask mr mendoza about synopsys/i.test(b.title)) },
  { text: "move everything saturday starting from 9:45", expect: "Saturday's first block at 9:45, order kept, rules untouched",
    check: (a, b) => { const x = planned(a).filter((y) => y.date === SAT).sort((p, q) => p.start.localeCompare(q.start)); return sameRules(a, b) && x[0]?.start === `${SAT}T09:45` && x[0].bucket === "USAAIO" && !!x[1] && x[1].bucket === "AIME" && x[1].start >= x[0].end; } },
  { text: "im gonna wake up late saturday move the schedule back to 9:45 preserve everything I give you permission to override", expect: "Saturday shifted, no permanent rule changed",
    check: (a, b) => sameRules(a, b) && at(a, SAT, "09:45", "10:30", "USAAIO") },
  { text: "add the stoichiometry quiz to saturday", expect: "existing task scheduled without a question",
    check: (a) => a.tasks.some((t) => /stoich/i.test(t.title) && planned(a).some((b) => b.task_id === t.id && b.date === SAT)) },
  // ---- adding
  { text: "add AIME 4 to 5:30 tomorrow", expect: "Fri 16:00-17:30 AIME", check: (a) => at(a, FRI, "16:00", "17:30", "AIME") },
  { text: "put in a block sat 1:30-2:15pm called flashcards", expect: "Sat 13:30-14:15 Flashcards", check: (a) => anyAt(a, SAT, "13:30", "14:15", /flashcards/i) },
  { text: "guitar lesson 6-7 tomorrow pm", expect: "Fri 18:00-19:00 guitar", check: (a) => anyAt(a, FRI, "18:00", "19:00", /guitar/i) },
  { text: "can u add mock test saturday 8am to 9am and sunday 8am to 9am", expect: "both days", check: (a) => anyAt(a, SAT, "08:00", "09:00", /mock/i) && anyAt(a, SUN, "08:00", "09:00", /mock/i) },
  { text: "physics 1 hr starting at 11 sunday morning", expect: "Sun 11:00-12:00 PHYSICS", check: (a) => at(a, SUN, "11:00", "12:00", "PHYSICS") },
  { text: "i need a block tonight 8 to 8:45 for research", expect: "Thu 20:00-20:45 RESEARCH", check: (a) => at(a, THU, "20:00", "20:45", "RESEARCH") },
  { text: "block off 1 to 3 sunday for family stuff", expect: "Sun 13:00-15:00 kept free", check: (a) => a.events.some((e) => e.start === `${SUN}T13:00` && e.end === `${SUN}T15:00`) },
  // ---- editing
  { text: "move aime tonight to 5:30", expect: "Thu AIME 17:30-18:15", check: (a) => at(a, THU, "17:30", "18:15", "AIME") },
  { text: "make my research block tonight 30 min longer", expect: "Thu RESEARCH 17:10-18:25", check: (a) => at(a, THU, "17:10", "18:25", "RESEARCH") },
  { text: "shorten saturday physics to 30 mins", expect: "Sat PHYSICS 15:00-15:30", check: (a) => at(a, SAT, "15:00", "15:30", "PHYSICS") },
  { text: "push the dentist back 30 min", expect: "Dentist 18:00-19:00", check: (a) => a.events.some((e) => e.id === "dentist" && e.start === `${FRI}T18:00` && e.end === `${FRI}T19:00`) },
  { text: "dentist is actually at 4 tomorrow not 5:30", expect: "Dentist 16:00-17:00", check: (a) => a.events.some((e) => /dentist/i.test(e.title) && e.start === `${FRI}T16:00`) && !a.events.some((e) => /dentist/i.test(e.title) && e.start === `${FRI}T17:30`) },
  { text: "rename the dentist thing to orthodontist", expect: "renamed, same time", check: (a) => a.events.some((e) => /^orthodontist$/i.test(e.title) && e.start === `${FRI}T17:30`) },
  { text: "change the 10am block on saturday to physics", expect: "Sat 10-11 PHYSICS", check: (a) => at(a, SAT, "10:00", "11:00", "PHYSICS") },
  { text: "end AIME tonight at 5:15", expect: "Thu AIME 16:15-17:15", check: (a) => at(a, THU, "16:15", "17:15", "AIME") },
  { text: "start ACT tmrw an hour later", expect: "Fri ACT 17:15-18:00", check: (a) => at(a, FRI, "17:15", "18:00", "ACT") },
  { text: "move the email mr mendoza thing to 4:30 sat", expect: "Sat 16:30-16:50", check: (a) => block(a, "mail")?.start === `${SAT}T16:30` && block(a, "mail")?.end === `${SAT}T16:50` },
  { text: "switch saturday aime to sunday same time", expect: "Sun 10-11 AIME", check: (a) => at(a, SUN, "10:00", "11:00", "AIME") && !at(a, SAT, "10:00", "11:00", "AIME") },
  { text: "delete the 3pm one saturday", expect: "Sat 15:00 gone, rest kept", check: (a, b) => !at(a, SAT, "15:00", "16:00") && untouched(a, b, "sat-aime", "mail", "bench-usaaio") },
  // ---- shifting
  { text: "push everything tonight back 30 min", expect: "Thu AIME 16:45, RESEARCH 17:40", check: (a, b) => sameRules(a, b) && at(a, THU, "16:45", "17:30", "AIME") && at(a, THU, "17:40", "18:25", "RESEARCH") },
  { text: "running late, start all my stuff tonight at 4:45", expect: "Thu AIME 16:45, RESEARCH after", check: (a, b) => sameRules(a, b) && at(a, THU, "16:45", "17:30", "AIME") && planned(a).some((x) => x.date === THU && x.bucket === "RESEARCH" && x.start >= `${THU}T17:30`) },
  // ---- should change nothing
  { text: "do i have time for an extra hour of aime saturday?", expect: "answer only", check: (a, b, r) => untouched(a, b, "sat-aime", "sat-phys", "mail") && a.blocks.length === b.blocks.length && r.length > 10 },
  { text: "what time is the dentist?", expect: "says 5:30", check: (a, b, r) => a.events.length === b.events.length && /5:30|17:30/.test(r) },
  { text: "school starts at 9:45 on weekdays from now on", expect: "a real permanent change still works", check: (a) => a.rules.school_start === "09:45" },
  { text: "keep aime tonight but move research tonight to 6:15", expect: "AIME same, RESEARCH 18:15-19:00", check: (a, b) => untouched(a, b, "bench-aime") && at(a, THU, "18:15", "19:00", "RESEARCH") },
];
