import { describe, expect, it } from "vitest";
import { dedupeFixed, planLines, plannerSystem, relevantTasks, todaySoFar, contextSections } from "../src/ai/llmClient";
import { intendedTools } from "../src/ai/heuristics";
import { addNote, isDateFact, isOneTime, isStaleNote, memoryText, undateRelative } from "../src/ai/memory";
import { patternLines } from "../src/ai/context";
import { trendLines, vectorScore } from "../src/ai/context";
import { defaultState } from "../src/core/types";
import type { AINote, Block, Task } from "../src/core/types";

const NOW = new Date(2026, 10, 27, 15, 0); // Fri 27 Nov, 3 PM
const at = (h: number, m = 0) => new Date(2026, 10, 27, h, m);

describe("cleaner AI context", () => {
  it("shows a fixed item entered twice only once", () => {
    const out = dedupeFixed([
      { s: at(9), e: at(10), title: "Spanish Class" }, { s: at(9), e: at(10), title: "Spanish Class" },
      { s: at(12), e: at(13, 30), title: "Lunch Break" }, { s: at(12), e: at(12, 45), title: "Lunch" },
      { s: at(15), e: at(15, 30), title: "Affecient" }, { s: at(15), e: at(15, 30), title: "Affecienta ACT Vocab" },
      { s: at(16), e: at(17), title: "House chores" },
    ]);
    expect(out.map((x) => x.title)).toEqual(["Spanish Class", "Lunch Break", "Affecienta ACT Vocab", "House chores"]);
  });

  it("keeps different items that only share a time", () => {
    const out = dedupeFixed([{ s: at(9), e: at(10), title: "Spanish Class" }, { s: at(9), e: at(10), title: "Dentist" }]);
    expect(out).toHaveLength(2);
  });

  it("drops notes pinned to a past day and strips stale dates from relative words", () => {
    expect(isStaleNote("Today (2026-11-20) is a Friday", NOW)).toBe(true);
    expect(isStaleNote("Today (2026-11-27) is a Friday", NOW)).toBe(false);
    expect(isStaleNote("AP exam on 2026-05-15", NOW)).toBe(false); // a real date, not a relative one
    expect(undateRelative("put them on tomorrow (2026-11-27) please")).toBe("put them on tomorrow please");
    const notes: AINote[] = [
      { id: "a", kind: "profile", text: "Today (2026-11-20) is a Friday", date: "2026-11-20", source: "model" },
      { id: "b", kind: "profile", text: "Wakes at 7:30", date: "2026-11-20", source: "model" },
    ];
    const txt = memoryText(notes, NOW);
    expect(txt).toContain("Wakes at 7:30");
    expect(txt).not.toContain("2026-11-20");
  });

  it("never keeps date facts or one-time requests as notes", () => {
    expect(isDateFact("Today (2026-11-27) is a Friday; 2026-11-28 is Saturday.")).toBe(true);
    for (const t of ["AP exam on 2026-05-15", "Do 100 sit-ups and 30 push-ups every day before sleep", "Has piano on Fridays", "Wakes at 7:30", "Friday is the hardest day"]) expect(isDateFact(t)).toBe(false);
    expect(isOneTime("Wants AIME moved to 5 tonight")).toBe(true);
    expect(isOneTime("Prefers a light load every day, even today")).toBe(false);
    const add = (text: string) => addNote([], { kind: "profile", text, source: "model" }).length;
    expect([add("Today (2026-11-27) is a Friday"), add("Move physics to 4 today"), add("Focuses best in the evening")]).toEqual([0, 0, 1]);
    expect(memoryText([{ id: "a", kind: "profile", text: "Today (2026-11-27) is a Friday", date: "2026-11-27", source: "model" }], NOW)).toBe("");
  });

  it("shows exact free gaps, and shortens only the days the message isn't about", () => {
    const st = defaultState();
    st.blocks = [];
    expect(planLines(st, NOW, 2)).toMatch(/open: \d\d:\d\d-\d\d:\d\d/);
    const short = planLines(st, NOW, 4, new Set(["2026-11-27"])).split("\n");
    expect(short).toHaveLength(4);
    expect(short[0]).toMatch(/FIXED/);
    expect(short[3]).not.toMatch(/FIXED/);
    expect(short[3]).toMatch(/open/);
  });

  it("learns how long work takes only from enough sessions", () => {
    const st = defaultState();
    const s = (i: number) => ({ id: `${i}`, bucket: "AIME", planned_min: 45, actual_min: 65, energy: "med", outcome: "done", ended_at: new Date(NOW.getTime() - i * 864e5).toISOString() });
    st.sessions = [1, 2].map(s);
    expect(patternLines(st, NOW)).toBe("");
    st.sessions = [1, 2, 3, 4, 5, 6].map(s);
    expect(patternLines(st, NOW)).toMatch(/AIME sessions take about 144%/);
  });

  it("reports what happened today and what is still open", () => {
    const st = defaultState();
    const blk = (id: string, s: string, e: string, status: Block["status"], bucket = "AIME"): Block =>
      ({ id, date: "2026-11-27", start: `2026-11-27T${s}`, end: `2026-11-27T${e}`, kind: "bucket", bucket, title: bucket, load: 3, quiet: false, locked: false, status });
    st.blocks = [blk("1", "09:00", "09:45", "done", "ACT"), blk("2", "10:00", "10:45", "planned"), blk("3", "16:00", "17:00", "planned", "PHYSICS")];
    const so = todaySoFar(st, NOW);
    expect(so).toContain("done ACT");
    expect(so).toContain("10:00 AIME");
    expect(so).not.toContain("PHYSICS");
    const plan = planLines(st, NOW, 1);
    expect(plan).toMatch(/^Today Fri \[1h study left, ~\d/);
  });

  it("marks the tasks a message is about and adds points, priority and progress", () => {
    const st = defaultState();
    const t = (id: string, title: string, extra: Partial<Task> = {}): Task => ({
      id, course: "Biology", title, status: "open", due_at: "2026-11-30T23:59", estimated_minutes: 60, cognitive_load: 3, source: "canvas", ...extra,
    } as Task);
    st.tasks = [t("1", "Mitosis storyboard", { points: 20, priority: "high", logged_minutes: 15 }), t("2", "Lab report")];
    const out = relevantTasks(st, "how long is the mitosis storyboard", NOW);
    const line = out.split("\n").find((l) => l.includes("Mitosis"))!;
    expect(line).toContain("(asked about)");
    expect(line).toContain("high priority");
    expect(line).toContain("20 pts");
    expect(line).toContain("(15m done)");
    expect(out.split("\n").find((l) => l.includes("Lab report"))).not.toContain("(asked about)");
  });

  it("trend shows numbers when every session is from today", () => {
    const st = defaultState();
    st.buckets = [{ key: "AIME", name: "AIME", target_hours: 2, logged_minutes: 60 } as never];
    st.sessions = [{ bucket: "AIME", actual_min: 60, ended_at: at(14).toISOString() } as never];
    expect(trendLines(st, NOW)).toMatch(/AIME: 1\.0 h\/week/);
  });

  it("has no separate duplicate lessons section", () => {
    expect(contextSections(defaultState(), "hi", NOW, false).some((s) => s.name === "AI lessons")).toBe(false);
  });

  it("uses vectorScore to retrieve typo/fuzzy-matched tasks even with low cap", () => {
    const st = defaultState();
    const mk = (id: string, course: string, title: string, due: string): Task => ({
      id, course, title, status: "open", due_at: due, estimated_minutes: 30, cognitive_load: 3, source: "canvas",
    } as Task);
    st.tasks = [
      mk("1", "English 1A", "Essay Draft", "2026-11-28T23:59"),
      mk("2", "Precalculus", "8.4 Homework", "2026-11-29T23:59"),
      mk("3", "AP Macro", "Krugman Macroeconomics Units 5-6", "2026-12-10T23:59"),
    ];
    expect(vectorScore("macroeconmics review", "AP Macro Krugman Macroeconomics Units 5-6")).toBeGreaterThan(0.2);
    const out = relevantTasks(st, "add macroeconmics review", NOW, 2);
    expect(out).toContain("Macroeconomics");
  });

  it("filters plannerSystem tools per message and keeps set_schedule gated on follow-ups", () => {
    const st = defaultState();
    const sys = plannerSystem(st, "do it on the weekly board");
    expect(sys).toContain("plan_work(");
    expect(sys).toContain("move_block(");
    expect(sys).not.toContain("set_schedule(");
    expect(sys).not.toContain("draft_email(");
    expect(intendedTools("The student answered: do it on the weekly board").has("set_schedule")).toBe(false);
    expect(intendedTools("change dinner to 7:30pm").has("set_schedule")).toBe(true);
  });
});
