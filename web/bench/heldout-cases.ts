// Second set, written after the rules were rewritten and before they ever saw it (2026-11-30).
// Nobody tunes to these: they say how the parser does on wording it wasn't built around.
import type { State } from "../src/core/types";
import type { BlockCase } from "./block-cases";

const THU = "2026-11-19", FRI = "2026-11-20", SAT = "2026-11-21", SUN = "2026-11-22";
const at = (s: State, d: string, a: string, z: string, bucket?: string, title?: RegExp) => s.blocks.some((b) => b.status === "planned" && b.date === d && b.start === `${d}T${a}` && b.end === `${d}T${z}` && (!bucket || b.bucket === bucket) && (!title || title.test(b.title)));
const ev = (s: State, d: string, a: string, z: string, title?: RegExp) => s.events.some((e) => e.start === `${d}T${a}` && e.end === `${d}T${z}` && (!title || title.test(e.title)));
const any = (s: State, d: string, a: string, z: string, title: RegExp) => at(s, d, a, z, undefined, title) || ev(s, d, a, z, title);
const same = (a: State, b: State) => JSON.stringify([a.rules, a.events]) === JSON.stringify([b.rules, b.events]);

export const HELDOUT: BlockCase[] = [
  { text: "could you slot in college essay from 2 til 3:30 on sunday", expect: "Sun 14:00-15:30", check: (a) => any(a, SUN, "14:00", "15:30", /college essay/i) },
  { text: "orchestra rehearsal friday 7pm-9pm", expect: "Fri 19:00-21:00", check: (a) => any(a, FRI, "19:00", "21:00", /orchestra/i) },
  { text: "physics saturday should be 3:30 to 4:30", expect: "Sat PHYSICS 15:30-16:30", check: (a) => at(a, SAT, "15:30", "16:30", "PHYSICS") },
  { text: "cut research down to 25 minutes tonight", expect: "Thu RESEARCH 17:10-17:35", check: (a) => at(a, THU, "17:10", "17:35", "RESEARCH") },
  { text: "ACT tomorrow can start 20 minutes earlier", expect: "Fri ACT 15:55-16:40", check: (a) => at(a, FRI, "15:55", "16:40", "ACT") },
  { text: "reschedule dentist for saturday at 1", expect: "Dentist Sat 13:00-14:00", check: (a) => ev(a, SAT, "13:00", "14:00", /dentist/i) },
  { text: "bring saturday's aime forward 30 mins", expect: "Sat AIME 9:30-10:30", check: (a) => at(a, SAT, "09:30", "10:30", "AIME") },
  { text: "slept in, slide everything on saturday an hour later", expect: "Sat USAAIO 10:00", check: (a, b) => JSON.stringify(a.rules) === JSON.stringify(b.rules) && at(a, SAT, "10:00", "10:45", "USAAIO") },
  { text: "call the dentist appointment braces checkup", expect: "renamed", check: (a) => ev(a, FRI, "17:30", "18:30", /braces checkup/i) },
  { text: "get rid of the block at 10 on saturday", expect: "Sat AIME gone", check: (a) => !a.blocks.some((b) => b.id === "sat-aime") && a.blocks.some((b) => b.id === "sat-phys") },
  { text: "make friday's 4:15 block physics instead", expect: "Fri PHYSICS 16:15", check: (a) => at(a, FRI, "16:15", "17:00", "PHYSICS") },
  { text: "AIME 45 more minutes tonight", expect: "Thu AIME ends 17:45", check: (a) => a.blocks.some((b) => b.date === THU && b.bucket === "AIME" && b.start === `${THU}T16:15` && b.end === `${THU}T17:45`) },
  { text: "am i busy friday at 6?", expect: "nothing changes", check: (a, b) => same(a, b) && a.blocks.length === b.blocks.length },
  { text: "i did 30 more minutes of physics than planned", expect: "no calendar edit", check: (a, b) => same(a, b) && at(a, SAT, "15:00", "16:00", "PHYSICS") },
  { text: "read chapters 4-6 for english by friday", expect: "no block at 4-6", check: (a) => !a.blocks.some((b) => b.start.endsWith("T16:00") && b.end.endsWith("T18:00")) },
];
