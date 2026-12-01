import { describe, expect, it } from "vitest";
import { Store } from "../src/core/store";
import { defaultState, type Block } from "../src/core/types";
import { Engine } from "../src/app/engine";
import { LLMClient } from "../src/ai/llmClient";
import { parseCommon, ruleParse, tidy, validateCalls } from "../src/ai/heuristics";
import { mergeTasks, mockESUHSD } from "../src/core/canvas";
import { plan } from "../src/core/schedule";

const NOW = new Date(2026, 10, 19, 15, 0); // Thu Nov 19, 3 PM
const B = defaultState().buckets;
const mins = (b: Block) => (Date.parse(b.end) - Date.parse(b.start)) / 60000;

/** An engine whose model always fails the way the daily limit does. */
function offline() {
  const store = new Store(null, false);
  store.state = defaultState();
  const llm = new LLMClient();
  (llm as unknown as { engine: unknown }).engine = { chat: async () => { throw new Error("The free AI model is out of requests for today. It resets today at 4:00 PM."); } };
  (llm as unknown as { status: unknown }).status = { state: "ready" };
  const engine = new Engine(store, llm, () => NOW);
  store.update((st) => { st.tasks = mockESUHSD(NOW).map((t) => ({ ...t, estimated_minutes: t.estimated_minutes || 45 })); });
  engine.replan();
  return { store, engine };
}
const planned = (s: Store, date: string) => s.state.blocks.filter((b) => b.date === date && b.status === "planned");

describe("common requests without any model", () => {
  const one = (text: string) => parseCommon(text, NOW, B).map((c) => [c.tool, c.args]);
  it("fixes typos but leaves the SAT alone", () => {
    expect(tidy("phyics tmrw, im free thurs and sat")).toBe("physics tomorrow, i'm free thursday and saturday");
    expect(tidy("i sat the SAT practice")).toBe("i sat the sat practice");
  });
  it("reads the student's own kind of messages", () => {
    expect(one("There isn't school today reassign my schedyle")).toEqual([["days_off", { dates: ["2026-11-19"], away: false }]]);
    expect(one("no school this week, I am going skiing on Thursday, Friday, and Saturday")).toEqual([
      ["days_off", { dates: ["2026-11-19", "2026-11-20"], away: false }],
      ["days_off", { dates: ["2026-11-19", "2026-11-20", "2026-11-21"], away: true, title: "Skiing" }]]);
    expect(one("i have lunch at 1:00-1:45 everyday this week")[0]).toEqual(["block_time",
      { title: "Lunch", start: "13:00", end: "13:45", dates: ["2026-11-19", "2026-11-20", "2026-11-21", "2026-11-22"] }]);
    expect(one("gimme a break from 5 to 6 today")).toEqual([["block_time", { title: "Break", start: "17:00", end: "18:00", dates: ["2026-11-19"] }]]);
    expect(one("today is a phyics day")).toEqual([["focus_day", { bucket: "PHYSICS", date: "2026-11-19" }]]);
    expect(one("im so tired give me less work today")).toEqual([["set_workload", { level: "lighter", date: "2026-11-19" }]]);
    expect(one("make my workload heavier this week")).toEqual([["set_workload", { level: "heavier", date: null }]]);
    expect(one("i want to sleep at 10 from now on")).toEqual([["set_schedule", { sleep_cutoff: "22:00" }]]);
    expect(one("cant do anything after 8 on friday")).toEqual([["cancel_study", { date: "2026-11-20", after: "20:00" }]]);
    expect(one("pls dont put any studying on sunday")).toEqual([["clear_day", { date: "2026-11-22" }]]);
    expect(one("the mitosis storyboard is due friday now")).toEqual([["set_due", { task_query: "mitosis storyboard", date: "2026-11-20", time: null }]]);
    expect(one("im done w the bio study guide")).toEqual([["mark_done", { task_query: "bio study guide" }]]);
    expect(one("move my act stuff to the weekend")).toEqual([["move_block", { target: "ACT", to_date: "2026-11-21", window: "morning" }]]);
    expect(one("undo that")).toEqual([["undo_last", {}]]);
    expect(one("i have dentist tmrw 4-5pm")).toEqual([["add_event", { title: "Dentist", date: "2026-11-20", start: "16:00", end: "17:00" }]]);
    expect(one("i have a chem test next tuesday")).toEqual([["add_exam", { course: "Chem", date: "2026-11-24", start: null }]]);
  });
  it("doesn't wipe a day when told not to move things", () => {
    expect(one("don't move my work on sunday")).toEqual([]);
    expect(one("dont touch my study on friday")).toEqual([]);
    expect(one("no studying on sundays")).toEqual([["set_schedule", { rest_days: [7] }]]);
  });
  it("leaves questions and remarks alone", () => {
    for (const text of ["is there no school tomorrow?", "why do i have more work today", "i have more work than i can handle",
      "i have less work than usual", "what happens if i go skiing friday", "my workload is insane", "how was lunch at 1-2"]) {
      expect(one(text), text).toEqual([]);
    }
    expect(one("can you give me less work today?").map((c) => c[0])).toEqual(["set_workload"]);
    expect(one("add blocks and make sure the workload will be increased").map((c) => c[0])).toEqual(["set_workload"]);
    expect(one("i need more studying this week").map((c) => c[0])).toEqual(["set_workload"]);
  });
  it("every rule produces a call the app accepts", () => {
    for (const text of ["no school tomorrow", "lunch is at 1-1:45", "today is a physics day", "less work today", "undo", "bed at 11"]) {
      const calls = ruleParse(text, NOW, B);
      expect(validateCalls(calls), text).toHaveLength(calls.length);
      expect(calls.length, text).toBeGreaterThan(0);
    }
  });
});

describe("new actions", () => {
  it("lunch is protected, and says the AI was unavailable", async () => {
    const { store, engine } = offline();
    const out = await engine.run("i have lunch at 1:00-1:45 everyday this week");
    expect(out[0].text).toMatch(/resets today at 4:00 PM.*built-in rules/);
    expect(out.some((o) => o.tone === "ok" && /Lunch is protected/.test(o.text))).toBe(true);
    for (const d of ["2026-11-21", "2026-11-22"]) {
      expect(planned(store, d).some((b) => b.start < `${d}T13:45` && b.end > `${d}T13:00`)).toBe(false);
    }
    await engine.run("lunch is at 12-12:45 every day this week"); // a new time replaces the old one
    expect(store.state.events.filter((e) => e.title === "Lunch" && e.start.startsWith("2026-11-21")).map((e) => e.start)).toEqual(["2026-11-21T12:00"]);
  });

  it("says so, and changes nothing, when it can't understand without the AI", async () => {
    const { store, engine } = offline();
    const before = JSON.stringify(store.state.blocks);
    const out = await engine.run("could you rearrange things so it feels nicer");
    expect(out).toHaveLength(1);
    expect(out[0].tone).toBe("warn");
    expect(out[0].text).toMatch(/out of requests.*nothing was changed/);
    expect(JSON.stringify(store.state.blocks)).toBe(before);
  });

  it("less work today, then undo it from chat", async () => {
    const { store, engine } = offline();
    const total = () => planned(store, "2026-11-21").reduce((a, b) => a + mins(b), 0);
    const before = total();
    await engine.apply({ tool: "set_workload", args: { level: "lighter", date: "2026-11-21" } }, "", NOW);
    expect(store.state.rules.day_caps).toEqual({ "2026-11-21": 90 });
    expect(total()).toBeLessThan(before);
    await engine.run("less work today");
    expect(store.state.rules.day_caps?.["2026-11-19"]).toBe(90);
    const out = await engine.run("undo that");
    expect(out[0].text).toMatch(/Undid/);
    expect(store.state.rules.day_caps?.["2026-11-19"]).toBeUndefined();
    expect((await engine.run("undo that"))[0].tone).toBe("warn");
  });

  it("more work every day plans more", async () => {
    const { store, engine } = offline();
    const week = () => store.state.blocks.filter((b) => b.status === "planned" && b.date < "2026-11-26").reduce((a, b) => a + mins(b), 0);
    const before = week();
    await engine.run("make my workload heavier this week");
    expect(store.state.rules.daily_study_min).toBe(210);
    expect(week()).toBeGreaterThan(before);
  });

  it("a focus day pins that goal's blocks", async () => {
    const { store, engine } = offline();
    await engine.run("saturday is a physics day");
    const physics = planned(store, "2026-11-21").filter((b) => b.bucket === "PHYSICS" && b.locked);
    expect(physics.reduce((a, b) => a + mins(b), 0)).toBeGreaterThanOrEqual(90);
  });

  it("a moved due date survives the next Canvas sync", async () => {
    const { store, engine } = offline();
    const t = store.state.tasks[0];
    await engine.apply({ tool: "set_due", args: { task_query: t.title, date: "2026-11-27", time: null } }, "", NOW);
    const moved = store.state.tasks.find((x) => x.id === t.id)!;
    expect(moved.due_at).toBe("2026-11-27T23:59");
    const synced = mergeTasks(store.state.tasks, [{ ...t, due_at: "2026-11-20T23:59" }]).tasks.find((x) => x.id === t.id)!;
    expect(synced.due_at).toBe("2026-11-27T23:59");
  });

  it("reads an early-morning lunch from a model as the afternoon", () => {
    const [c] = validateCalls([{ tool: "block_time", args: { title: "Lunch", start: "1:00", end: "1:45", dates: ["2026-11-20"] } }]);
    expect([c.args.start, c.args.end]).toEqual(["13:00", "13:45"]);
  });
});

it("a light day pushes work that isn't due that day to other days", () => {
  const st = defaultState();
  st.tasks = [{ ...mockESUHSD(NOW)[0], id: "far", due_at: "2026-11-20T23:59", estimated_minutes: 180, status: "open" }];
  const run = (caps?: Record<string, number>) => {
    st.rules.day_caps = caps;
    return plan(st, NOW, { newId: (() => { let i = 0; return () => `n${i++}`; })() }).blocks
      .filter((b) => b.task_id === "far" && b.date === "2026-11-19").reduce((a, b) => a + mins(b), 0);
  };
  const usual = run();
  const light = run({ "2026-11-19": 45 });
  expect(light).toBeLessThan(usual);
  expect(light).toBeLessThanOrEqual(45);
});
