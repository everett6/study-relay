import { describe, expect, it } from "vitest";
import { clockTimes, isSmallModel, pm, smallPlan, type AskJSON } from "../src/ai/smallModel";
import { matchTasks, parseCommon } from "../src/ai/heuristics";
import { Store } from "../src/core/store";
import { defaultState } from "../src/core/types";
import { Engine } from "../src/app/engine";
import { LLMClient, nativeLabel } from "../src/ai/llmClient";
import { mockESUHSD } from "../src/core/canvas";

const now = new Date("2026-11-30T15:00"); // a Monday
const state = defaultState();
/** A model that picks `actions`, then answers each with the next canned field object. */
const fake = (actions: string[], ...fields: object[]): AskJSON => async (system) => (system.startsWith("You label") ? { actions } : fields.shift() ?? null);

describe("small-model planner", () => {
  it("only treats small models as small", () => {
    expect(isSmallModel("lfm3-1.7b")).toBe(true);
    expect(isSmallModel("Qwen2.5-1.5B-Instruct")).toBe(true);
    expect(isSmallModel("baidu/ernie-5.5-flash-preview:free")).toBe(false);
    expect(isSmallModel("nvidia/nemotron-3-ultra-550b-a55b:free")).toBe(false);
  });
  it("reads times as a student means them", () => {
    expect(pm("05:00")).toBe("17:00");
    expect(pm("10:00", true)).toBe("22:00");
    expect(clockTimes("snack 4 to 4:30pm")).toEqual(["04:00", "16:30"]);
    expect(clockTimes("30 minute blocks for 2 hours")).toEqual([]);
  });
  it("takes the clock time from the message, not the model", async () => {
    const plan = await smallPlan(fake(["bedtime"], { time: "23:59" }), "lights out at 11 from now on", state, now);
    expect(plan.calls).toEqual([{ tool: "set_schedule", args: { sleep_cutoff: "23:00" } }]);
  });
  it("lets a supported action through when an unsupported one is picked first", async () => {
    const goal = state.buckets.find((b) => b.key === "AIME") ? "AIME" : state.buckets[0].key;
    const plan = await smallPlan(fake(["goal_days", "focus_day"], { goal, day: "friday" }), `make wednesday all about ${goal}`, state, now);
    expect(plan.calls).toEqual([{ tool: "focus_day", args: { bucket: goal, date: "2026-12-02" } }]);
  });
  it("changes nothing when the pick isn't supported by the words", async () => {
    const plan = await smallPlan(fake(["clear_day"], { day: "friday" }), "friday was great", state, now);
    expect(plan).toEqual({ calls: [], rejected: 0, question: false });
  });
  it("treats a question as a question", async () => {
    const plan = await smallPlan(fake(["question"]), "what do i have tomorrow?", state, now);
    expect(plan).toEqual({ calls: [], rejected: 0, question: true });
  });
});

describe("offline rules for everyday wording", () => {
  const parse = (t: string) => parseCommon(t, now, state.buckets);
  it("keeps a range free", () => {
    expect(parse("keep 6:30 to 7 free tomorrow for a snack")).toEqual([
      { tool: "block_time", args: { title: "Snack", start: "18:30", end: "19:00", dates: ["2026-12-01"] } }]);
  });
  it("changes one weekday's dismissal", () => {
    expect(parse("on wednesdays i get out at 1:30")).toEqual([{ tool: "set_schedule", args: { school_end_by_day: { "3": "13:30" } } }]);
    expect(parse("today i get out at 1:30")).toEqual([]);
  });
  it("names an event after the thing, not the sentence", () => {
    expect(parse("theres a robotics meeting thursday from 4 to 6")).toEqual([
      { tool: "add_event", args: { title: "Robotics meeting", date: "2026-12-03", start: "16:00", end: "18:00" } }]);
  });
  it("limits a goal to weekdays", () => {
    expect(parse("only do act on saturdays")).toEqual([{ tool: "set_goal_days", args: { bucket: "ACT", days: [6] } }]);
    expect(parse("i don't only want act on saturdays")).toEqual([]);
  });
  it("hears an extension as a new due date", () => {
    expect(parse("the mitosis storyboard got extended to thursday")).toEqual([
      { tool: "set_due", args: { task_query: "mitosis storyboard", date: "2026-12-03", time: null } }]);
  });
  it("matches a title written with a space", () => {
    const base = { category: "homework" as const, status: "open" as const, course: "Biology" };
    const tasks = [{ ...base, title: "Study Guide Questions" }, { ...base, title: "Story Board Mitosis" }];
    expect(matchTasks("the biology storyboard", tasks)[0].title).toBe("Story Board Mitosis");
  });
});

function app(ask: AskJSON) {
  const store = new Store(null, false);
  store.state = defaultState();
  const llm = new LLMClient();
  let asked = 0;
  (llm as unknown as { engine: unknown }).engine = { chat: async (req: { messages: { content: string }[] }) => {
    asked++;
    return JSON.stringify(await ask(req.messages[0].content, "", {}, 0));
  } };
  (llm as unknown as { status: unknown }).status = { state: "ready", model: "lfm3-1.7b" };
  const engine = new Engine(store, llm, () => now);
  store.update((st) => { st.tasks = mockESUHSD(now).map((t) => ({ ...t, estimated_minutes: t.estimated_minutes || 45 })); });
  engine.replan();
  return { store, engine, calls: () => asked };
}

describe("routing and removal", () => {
  it("doesn't call the model when the rules cover the whole message", async () => {
    const a = app(fake(["question"]));
    await a.engine.run("no studying after 8 tonight");
    expect(a.calls()).toBe(0);
  });
  it("removes every block of a goal on the named day and keeps it off", async () => {
    const a = app(fake(["remove"]));
    const target = a.store.state.blocks.find((b) => b.kind === "bucket" && b.date > "2026-11-30")!;
    const on = () => a.store.state.blocks.filter((b) => b.date === target.date && b.bucket === target.bucket && b.status === "planned");
    await a.engine.apply({ tool: "remove_block", args: { target: target.bucket!, date: target.date } }, "remove it", now);
    expect(on()).toEqual([]);
    a.engine.replan();
    expect(on()).toEqual([]);
  });
});

describe("remarks that must change nothing, even when the model picks an action", () => {
  it.each([
    ["clear_day", "i cleared my desk"], ["test", "my test last week went badly"], ["no_school", "school was fun today"],
    ["no_school", "my friend is sick today"], ["trip", "my brother is going on a trip"], ["workload", "i'm so busy lately"],
    ["workload", "i have more homework than my friends"], ["workload", "i feel like i never have time"],
  ])("%s: %s", async (action, text) => {
    const plan = await smallPlan(fake([action], { day: "monday", days: ["monday"], level: "lighter", subject: "test", title: "x" }), text, state, now);
    expect(plan.calls).toEqual([]);
  });
});

describe("the relay's model label", () => {
  it("says when the home computer is off", () => {
    expect(nativeLabel({ model: "lfm3-1.7b", context_window: 16384, url: "http://127.0.0.1:11500/v1" }).text).toBe("This computer: lfm3-1.7b (16K ctx)");
    expect(nativeLabel({ model: "baidu/x:free", url: "https://openrouter.ai/api/v1", cloud: true, fallback: true }).text)
      .toBe("OpenRouter: baidu/x:free (home computer is off)");
  });
});

describe("bare-hour PM boundary (audit round 5)", () => {
  it("treats a bare 7 as evening, matching heuristics parseTime parity", () => {
    expect(pm("07:00")).toBe("19:00");
    expect(pm("7:30")).toBe("19:30");
    expect(pm("05:00")).toBe("17:00");
    expect(pm("08:00")).toBe("08:00"); // 8+ stays AM outside a bedtime context
    expect(pm("10:00", true)).toBe("22:00"); // bedtime keeps 8-11 PM
    expect(pm("00:30")).toBe("00:30"); // midnight is midnight
  });
});
