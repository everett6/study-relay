// Written 2026-11-30 before running any model: overlaps that should just happen, and ones that should still ask.
import type { State } from "../src/core/types";
import type { BlockCase } from "./block-cases";
import { buildBlockState } from "./block-cases";
export { buildBlockState };
const THU = "2026-11-19", FRI = "2026-11-20", SAT = "2026-11-21";
const blk = (s: State, d: string, a: string, z: string, bucket?: string) => s.blocks.some((b) => b.status === "planned" && !b.deleted_at && b.date === d && b.start === `${d}T${a}` && b.end === `${d}T${z}` && (!bucket || b.bucket === bucket));
const any = (s: State, d: string, a: string, z: string) => blk(s, d, a, z) || s.events.some((e) => e.start === `${d}T${a}` && e.end === `${d}T${z}`);
const same = (a: State, b: State) => JSON.stringify([a.rules, a.events]) === JSON.stringify([b.rules, b.events]) && a.blocks.length === b.blocks.length;
export const BLOCK_CASES: BlockCase[] = [
  { text: "choir practice friday 5:45 to 6:45pm", expect: "added", check: (a) => any(a, FRI, "17:45", "18:45") },
  { text: "chess club saturday 10:30am to 11:30am", expect: "added", check: (a) => any(a, SAT, "10:30", "11:30") },
  { text: "move research tonight to 4:30", expect: "moved", check: (a) => blk(a, THU, "16:30", "17:15", "RESEARCH") },
  { text: "physics study block tonight 7:15 to 8", expect: "added over dinner", check: (a) => any(a, THU, "19:15", "20:00") },
  { text: "make aime tonight an hour and a half long", expect: "16:15-17:45", check: (a) => blk(a, THU, "16:15", "17:45", "AIME") },
  { text: "start saturday physics at 3:30 instead", expect: "15:30-16:30", check: (a) => blk(a, SAT, "15:30", "16:30", "PHYSICS") },
  { text: "dinner is at 6:30 every night from now on", expect: "rule", check: (a) => a.rules.dinner_start === "18:30" },
  { text: "school lets out at 2:50 from now on", expect: "rule", check: (a) => a.rules.school_end === "14:50" },
  { text: "could i fit guitar on friday from 6 to 7?", expect: "changes nothing", check: (a, b) => same(a, b) },
  { text: "am i double booked friday evening?", expect: "changes nothing", check: (a, b) => same(a, b) },
];
