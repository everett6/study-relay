import { describe, expect, it } from "vitest";
import { buildBlockState } from "../bench/block-cases";
import { NOW } from "../bench/cases";
import { parseBlockEdit } from "../src/ai/blockWords";
import { ruleParse } from "../src/ai/heuristics";
import { LLMClient } from "../src/ai/llmClient";
import { repairCalls } from "../src/ai/memory";
import { Engine } from "../src/app/engine";
import { checkRange, describeWork, shiftPlan, parsePairingToken } from "../src/app/blocks";
import { fmtLocal, parseLocal } from "../src/core/time";
import { Store, type Transport } from "../src/core/store";
import type { State } from "../src/core/types";

const THU = "2026-11-19", FRI = "2026-11-20", SAT = "2026-11-21", SUN = "2026-11-22";
function make(state: State = buildBlockState()) {
  const store = new Store(null, false);
  store.state = state;
  return { store, engine: new Engine(store, new LLMClient(), () => NOW) };
}
const block = (s: State, id: string) => s.blocks.find((b) => b.id === id);
const B = buildBlockState().buckets;

describe("adding and editing by hand", () => {
  it("adds a study block with the student's own name, pinned, on several days", () => {
    const { store, engine } = make();
    expect(engine.addBlock({ kind: "study", title: "Mock AIME #2", goal: "AIME", dates: [SAT, SUN], start: "16:00", end: "17:00" })).toBeNull();
    const mine = store.state.blocks.filter((b) => b.title === "Mock AIME #2");
    expect(mine.map((b) => [b.date, b.bucket, b.locked])).toEqual([[SAT, "AIME", true], [SUN, "AIME", true]]);
    engine.replan();
    expect(store.state.blocks.filter((b) => b.title === "Mock AIME #2")).toHaveLength(2);
  });
  it("keeps the block's time through an edit and a re-plan", () => {
    const { store, engine } = make();
    expect(engine.editBlock("sat-phys", { start: "16:00", end: "17:30", title: "Physics lab writeup" })).toBeNull();
    engine.replan();
    expect(block(store.state, "sat-phys")).toMatchObject({ start: `${SAT}T16:00`, end: `${SAT}T17:30`, title: "Physics lab writeup", locked: true });
  });
  it("refuses a backwards range and names overlaps", () => {
    const st = buildBlockState();
    expect(checkRange(st, SAT, "10:00", "09:00").error).toMatch(/after the start/);
    expect(checkRange(st, SAT, "10:30", "11:30").overlaps.join()).toMatch(/AIME/);
    expect(checkRange(st, SAT, "10:00", "11:00", new Set(["sat-aime"])).overlaps).toEqual([]);
  });
  it("'mock test' is not the Calculus unit test", () => {
    expect(describeWork(buildBlockState(), "mock test").task_id).toBeUndefined();
  });
});

describe("undo", () => {
  it("takes back the edit and keeps study time logged since", () => {
    const { store, engine } = make();
    engine.editBlock("sat-phys", { start: "16:00", end: "17:00" });
    const id = engine.lastManual;
    store.update((s) => {
      s.sessions.push({ id: "s1", bucket: "AIME", planned_min: 45, actual_min: 45, ended_at: NOW.toISOString() } as State["sessions"][number]);
      s.buckets.find((b) => b.key === "AIME")!.logged_minutes += 45;
    });
    const logged = store.state.buckets.find((b) => b.key === "AIME")!.logged_minutes;
    expect(engine.undoManual(id)).toBeTruthy();
    expect(block(store.state, "sat-phys")!.start).toBe(`${SAT}T15:00`);
    expect(store.state.sessions.some((x) => x.id === "s1")).toBe(true);
    expect(store.state.buckets.find((b) => b.key === "AIME")!.logged_minutes).toBe(logged);
  });
  it("is a stack: two edits undo one at a time", () => {
    const { store, engine } = make();
    engine.editBlock("sat-phys", { start: "16:00", end: "17:00" });
    engine.editBlock("sat-phys", { title: "Renamed" });
    engine.undoLast();
    expect(block(store.state, "sat-phys")).toMatchObject({ title: "Physics", start: `${SAT}T16:00` });
    engine.undoLast();
    expect(block(store.state, "sat-phys")!.start).toBe(`${SAT}T15:00`);
    expect(engine.undoLast()).toBeNull();
  });
  it("skipping a slot can be undone", () => {
    const { store, engine } = make();
    engine.removeBlock("sat-phys");
    expect(block(store.state, "sat-phys")).toBeUndefined();
    engine.undoLast();
    expect(block(store.state, "sat-phys")).toBeTruthy();
    expect(store.state.events.some((e) => e.title === "Skipped block")).toBe(false);
  });
});

describe("sync conflict", () => {
  it("a 409 replays the edit on top of the other device's change", async () => {
    let version = 1, doc = buildBlockState();
    const t: Transport = {
      async get() { return { version, state: structuredClone(doc) }; },
      async put(base, state) {
        if (base !== version) return { ok: false, version, state: structuredClone(doc) };
        doc = structuredClone(state); version++;
        return { ok: true, version };
      },
    };
    const store = new Store(t, false);
    await store.load();
    const engine = new Engine(store, new LLMClient(), () => NOW);
    doc.events.push({ id: "other", title: "From phone", kind: "event", start: `${SUN}T18:00`, end: `${SUN}T18:30` });
    version++;
    expect(engine.editBlock("sat-phys", { start: "16:30", end: "17:30" })).toBeNull();
    expect(engine.addBlock({ kind: "busy", title: "Guitar", dates: [SUN], start: "16:00", end: "16:30" })).toBeNull();
    await store.flush();
    expect(doc.blocks.filter((b) => b.date === SAT && b.start === `${SAT}T16:30` && b.bucket === "PHYSICS")).toHaveLength(1);
    expect(doc.events.map((e) => e.title)).toEqual(expect.arrayContaining(["From phone", "Guitar"]));
  });
});

describe("the five failures from the saved chats (no model)", () => {
  const say = async (text: string, prior?: [string, string]) => {
    const st = buildBlockState();
    if (prior) st.ai_memory = [{ role: "user", content: prior[0] }, { role: "assistant", content: prior[1] }];
    const { store, engine } = make(st);
    const rules = JSON.stringify(st.rules);
    const replies = (await engine.run(text)).map((r) => r.text).join(" ");
    return { s: store.state, replies, rulesKept: JSON.stringify(store.state.rules) === rules };
  };
  it("a task for a goal keeps its own words as the title", async () => {
    const { s } = await say("add the task email mr mendoza about the Synopsys form onto sunday weekly");
    expect(s.blocks.find((b) => b.date === SUN && /email mr mendoza/i.test(b.title))).toBeTruthy();
  });
  it("rename finds the block the last answer was about", async () => {
    const { s, replies } = await say("change the name to Ask Mr A about the form", ["add email", "Done. [What actually happened: On your calendar: Sat 2:30 PM–2:50 PM · Email Mr Mendoza about Synopsys]"]);
    expect(block(s, "mail")!.title).toBe("Ask Mr A about the form");
    expect(replies).toMatch(/Ask Mr A about the form/);
  });
  it("moving a day moves that day only, in order, and leaves the start free", async () => {
    const { s, rulesKept } = await say("woke up late saturday, move the schedule back to 9:45, override");
    expect(rulesKept).toBe(true);
    const day = s.blocks.filter((b) => b.date === SAT && b.status === "planned").sort((a, b) => a.start.localeCompare(b.start));
    expect(day[0]).toMatchObject({ start: `${SAT}T09:45`, bucket: "USAAIO" });
    expect(day.filter((b) => ["bench-usaaio", "sat-aime", "mail", "sat-phys"].includes(b.id)).map((b) => b.id)).toEqual(["bench-usaaio", "sat-aime", "mail", "sat-phys"]);
  });
  it("adding something that already exists just schedules it", async () => {
    const { s, replies } = await say("add the stoichiometry quiz to saturday");
    expect(replies).not.toMatch(/\?$/);
    const t = s.tasks.find((x) => /stoich/i.test(x.title))!;
    expect(s.blocks.some((b) => b.task_id === t.id && b.date === SAT)).toBe(true);
  });
});

describe("shifting a day", () => {
  it("flows around an event, and never past sleep without permission", () => {
    const st = buildBlockState();
    st.events.push({ id: "e", title: "Call", kind: "event", start: `${SAT}T10:00`, end: `${SAT}T10:30` });
    const p = shiftPlan(st, SAT, { shift: 45 }, NOW);
    const aime = p.moves.find((m) => m.id === "sat-aime")!, usa = p.moves.find((m) => m.id === "bench-usaaio")!;
    expect(usa.start >= `${SAT}T10:30`).toBe(true);
    expect(aime.start >= usa.end).toBe(true);
    expect(shiftPlan(st, SAT, { shift: 10 * 60 }, NOW).blocked).toBeTruthy();
  });
});

describe("DST day-end (shiftPlan override) and pairing tokens", () => {
  it("spring-forward day: a 23:30 block is not falsely rejected past midnight", () => {
    // 2026-03-08 is spring-forward in America/Los_Angeles (2am -> 3am, a 23h day).
    // Old limit day+1439min lands at 00:59 local next day... on fall-back it lands
    // at 22:59 same day, falsely rejecting 23:30. The 23:59 wall-clock limit is exact.
    const st = buildBlockState();
    const day = "2026-03-08";
    const now = parseLocal(`${day}T08:00`);
    st.blocks = st.blocks.filter((b) => b.date <= day);
    st.blocks.push({ id: "late", date: day, start: `${day}T23:00`, end: `${day}T23:30`, kind: "bucket", bucket: "PHYSICS", title: "Late physics", load: 3, quiet: false, locked: false, status: "planned" });
    const p = shiftPlan(st, day, { shift: 0, override: true }, now);
    expect(p.blocked).toBeNull();
    expect(p.moves.some((m) => m.id === "late")).toBe(true);
    // Sanity: the limit itself is 23:59 wall-clock on both DST transition days.
    for (const d of ["2026-03-08", "2026-11-01"]) {
      expect(fmtLocal(parseLocal(`${d}T23:59`)).slice(11)).toBe("23:59");
    }
    // Fall-back day (25h): shifting a 23:00-23:30 block by +20m must also fit.
    const fb = "2026-11-01";
    const st2 = buildBlockState();
    st2.blocks = [{ id: "late2", date: fb, start: `${fb}T23:00`, end: `${fb}T23:30`, kind: "bucket", bucket: "PHYSICS", title: "Late", load: 3, quiet: false, locked: false, status: "planned" }];
    const p2 = shiftPlan(st2, fb, { shift: 20, override: true }, parseLocal(`${fb}T08:00`));
    expect(p2.blocked).toBeNull();
    expect(p2.moves.find((m) => m.id === "late2")?.end).toBe(`${fb}T23:50`);
  });
  it("parsePairingToken accepts custom token chars but rejects whitespace/#/& noise", () => {
    expect(parsePairingToken("Ab3._~+/=-xYz9")).toBe("Ab3._~+/=-xYz9");
    expect(parsePairingToken("https://relay.example/#pair=Ab3._~+/=-xYz9")).toBe("Ab3._~+/=-xYz9");
    expect(parsePairingToken("https://relay.example/?pair=Ab3._~+/=-xYz9")).toBe("Ab3._~+/=-xYz9");
    expect(parsePairingToken("has space token")).toBeNull();
    expect(parsePairingToken("abc#defghijk")).toBeNull();
    expect(parsePairingToken("abc&defghijk")).toBeNull();
    expect(parsePairingToken("short")).toBeNull();
  });

  it("parsePairingToken decodes percent-encoded fragments and trims trailing sentence punctuation", () => {
    // Percent-encoded fragment (e.g. copied from a URL bar that escaped the token).
    expect(parsePairingToken("https://relay.example/#pair=Ab3%2BxYz9")).toBe("Ab3+xYz9");
    expect(parsePairingToken("https://relay.example/#pair=Ab3._~%2F%3D-xYz9")).toBe("Ab3._~/=-xYz9");
    // Trailing sentence punctuation from chat messages must not join the token.
    expect(parsePairingToken("https://relay.example/#pair=Ab3._~+/=-xYz9.")).toBe("Ab3._~+/=-xYz9");
    expect(parsePairingToken("https://relay.example/#pair=Ab3._~+/=-xYz9?!;:,")).toBe("Ab3._~+/=-xYz9");
    expect(parsePairingToken("Ab3._~+/=-xYz9.")).toBe("Ab3._~+/=-xYz9");
    // A malformed escape must not throw — it fails closed instead.
    expect(parsePairingToken("https://relay.example/#pair=Ab3%zz-xYz9")).toBeNull();
    // Punctuation-only stripping never eats interior token characters.
    expect(parsePairingToken("https://relay.example/#pair=Ab3..xYz9")).toBe("Ab3..xYz9");
  });
});

describe("one-day guard", () => {
  const fix = (text: string, args: Record<string, unknown>) => repairCalls(text, [{ tool: "set_schedule", args }], NOW, { buckets: B }).calls[0];
  it("turns a one-day start into shift_day", () => {
    expect(fix("move the schedule back to 9:45 saturday override", { weekend_start: "09:45" })).toMatchObject({ tool: "shift_day", args: { date: SAT, start: "09:45", override: true } });
    expect(fix("just woke up, move everything to 9:45", { weekend_start: "09:45" }).tool).toBe("shift_day");
  });
  it("leaves real routine changes alone", () => {
    expect(fix("start my weekends at 9:45 from now on", { weekend_start: "09:45" }).tool).toBe("set_schedule");
    expect(fix("school ends at 2:45 on mondays", { school_end_by_day: { 1: "14:45" } }).tool).toBe("set_schedule");
    expect(fix("no school friday", { school_days: [1, 2, 3, 4] }).tool).toBe("set_schedule");
  });
});

describe("words", () => {
  const p = (t: string) => parseBlockEdit(t, NOW, B);
  it.each(["what time is aime?", "do i have time for physics saturday?", "i read pages 10-12 yesterday", "aime every day 4-5", "lunch 12-1 tomorrow", "move dinner to 7:30", "school ends at 2:45 on mondays", "don't move aime tonight"])("is not a block edit: %s", (t) => expect(p(t)).toBeNull());
  it("SAT the test stays a test", () => expect(JSON.stringify(ruleParse("add SAT prep 4-5 friday", NOW, B))).toContain("SAT prep"));
  it("an edit never becomes a new event of that name", () => {
    expect(ruleParse("reschedule dentist for saturday at 1", NOW, B).map((c) => c.tool)).toEqual(["edit_block"]);
  });
  it("8 and 9 on a school night are evening, on a weekend morning", () => {
    expect(p("add aime 8-9 tomorrow")![0].args).toMatchObject({ start: "20:00", end: "21:00", dates: [FRI] });
    expect(p("add aime 8-9 saturday")![0].args).toMatchObject({ start: "08:00", end: "09:00", dates: [SAT] });
    expect(p("move aime tonight to 8")![0].args).toMatchObject({ start: "20:00", date: THU });
  });
});

describe("removing by vague words", () => {
  it("asks instead of clearing the day, unless told all", async () => {
    const { store, engine } = make();
    const day = store.state.blocks.filter((b) => b.status === "planned").map((b) => b.date).sort().at(-1)!;
    const count = () => store.state.blocks.filter((b) => b.date === day && b.status === "planned").length;
    const before = count();
    const r = await engine.apply({ tool: "remove_block", args: { target: "the block", date: day } }, "remove the block", NOW);
    expect(r.text).toContain("Which one?");
    expect(count()).toBe(before);
    const ids = store.state.blocks.filter((b) => b.date === day && b.status === "planned").map((b) => b.id);
    const all = await engine.apply({ tool: "remove_block", args: { target: "study", date: day } }, "remove all study blocks", NOW);
    expect(all.text).toContain("Removed");
    expect(store.state.blocks.filter((b) => ids.includes(b.id))).toEqual([]); // the re-plan may add new ones
  });
});
