import { describe, expect, it } from "vitest";
import { CfCScheduler, features, timespans } from "../src/ai/cfcScheduler";
import { fitContext, isPlanningRequest, moduleText } from "../src/ai/context";
import { buildMatrixDistillPrompt, distillMatrixWithFreeModel, type DistillApiFn } from "../src/ai/distill";
import { intendedTools, parseCommon, parseHabit, validateCalls, validateSchedulePatch } from "../src/ai/heuristics";
import { parseJSONReply, parseToolXML, plannerSystem, LLMClient } from "../src/ai/llmClient";
import { reconcile, recordSession } from "../src/ai/momentum";
import { removeNote, repairCalls, ungroundedClaims } from "../src/ai/memory";
import { clockTimes, ground, pm } from "../src/ai/smallModel";
import { Engine } from "../src/app/engine";
import { inventedTimes } from "../src/app/turn";
import { Store } from "../src/core/store";
import { defaultState, type Block, type Task } from "../src/core/types";

const NOW = new Date(2026, 10, 26, 18, 0); // Thursday 2026-11-26 18:00 local

function makeTask(p: Partial<Task>): Task {
  return {
    id: p.id ?? "t-1", source: "manual", course: "Biology", title: "Lab report",
    category: "homework", task_type: "HW", cognitive_load: 3, llm_minutes: 45,
    estimated_minutes: 45, human_minutes: 45, confidence: 0.9,
    recommended_45m_blocks: [45], est_source: "human", logged_minutes: 0, status: "open",
    ...p,
  } as Task;
}

function engineWith(state = defaultState()) {
  const store = new Store(null, false);
  store.state = state;
  const engine = new Engine(store, {} as never, () => NOW);
  return { store, engine };
}

describe("context fitting (audit #464 item 3/12)", () => {
  it("truncates a single oversized section to budget instead of stopping early", () => {
    const fitted = fitContext([{ name: "big", text: "x".repeat(3500), keep: 10 }], 100);
    expect(fitted.tokens).toBeLessThanOrEqual(100);
    expect(fitted.text.length).toBeGreaterThan(0);
    expect(fitted.sections[0].state).toBe("shortened");
  });

  it("recognizes scheduling / organizing requests as planning", () => {
    for (const t of ["schedule my study time for this week", "help me organize my homework", "study for the chem test", "catch up on physics notes"])
      expect(isPlanningRequest(t), t).toBe(true);
  });

  it("renders string or object course modules", () => {
    expect(moduleText("Biology")).toBe("Biology");
    expect(moduleText({ name: "Cells" })).toBe("Cells");
    expect(moduleText({ title: "Unit 3" })).toBe("Unit 3");
    expect(moduleText(null)).toBe("");
  });

  it("compact planner prompt is far smaller than the full one", () => {
    const st = defaultState();
    const full = plannerSystem(st, "plan my week");
    const compact = plannerSystem(st, "plan my week", { compact: true });
    expect(compact.length).toBeLessThan(full.length);
    expect(Math.ceil(compact.length / 3.5)).toBeLessThan(1200);
  });
});

describe("heuristics (audit #464 items 7/11)", () => {
  it("validateSchedulePatch treats null as omitted, still rejects unknown keys", () => {
    expect(validateSchedulePatch({ school_start: null, dinner_start: "18:00" })).toEqual({ dinner_start: "18:00" });
    expect(validateSchedulePatch({ lunch: "13:00" })).toBeNull();
  });

  it("validateCalls parses 12-hour times", () => {
    const calls = validateCalls([{ tool: "set_due", args: { task_query: "essay", date: "2026-12-01", time: "5:00 pm" } }]);
    expect(calls[0]?.args.time).toBe("17:00");
    const morning = validateCalls([{ tool: "set_due", args: { task_query: "essay", date: "2026-12-01", time: "9:00 AM" } }]);
    expect(morning[0]?.args.time).toBe("09:00");
  });

  it("intendedTools covers delete_task/set_habit/days_off/triage/configure_ai/goal-days", () => {
    expect(intendedTools("delete the worksheet").has("delete_task")).toBe(true);
    expect(intendedTools("add a daily routine for vocab").has("set_habit")).toBe(true);
    expect(intendedTools("school is canceled tomorrow").has("days_off")).toBe(true);
    expect(intendedTools("triage my email inbox please").has("triage_inbox")).toBe(true);
    expect(intendedTools("configure ai to use the free model").has("configure_ai")).toBe(true);
    expect(intendedTools("only do robotics on saturdays").has("set_goal_days")).toBe(true);
  });

  it("parseHabit ignores questions; rest days append instead of overwriting", () => {
    expect(parseHabit("What is my routine on weekdays?")).toBeNull();
    const calls = parseCommon("no studying on mondays", NOW, defaultState().buckets, [7]);
    const patch = calls.find((c) => c.tool === "set_schedule");
    expect(patch?.args.rest_days).toEqual([1, 7]);
  });
});

describe("llm parsing (audit #464 items 7/17)", () => {
  it("parseToolXML parses JSON array parameters (trailing-comma tolerant)", () => {
    const calls = parseToolXML(
      '<tool_call><function=plan_work><parameter=items>[{"what":"AIME","minutes":60},]</parameter><parameter=date>2026-12-01</parameter></function></tool_call>',
    );
    expect(calls).toHaveLength(1);
    expect(calls[0].args.items).toEqual([{ what: "AIME", minutes: 60 }]);
    expect(calls[0].args.date).toBe("2026-12-01");
  });

  it("parseJSONReply tolerates trailing commas", () => {
    expect(parseJSONReply('{"calls":[],"reply":"hi",}')).toEqual({ calls: [], reply: "hi" });
  });
});

describe("memory grounding & repair (audit #464 items 11/17)", () => {
  it("new tool names ground their claims", () => {
    expect(ungroundedClaims("I kept AIME out of the morning.", ["cancel_study"])).toEqual([]);
    expect(ungroundedClaims("I removed it from the plan.", ["add_exam"])).toEqual([]);
    expect(ungroundedClaims("I moved it.", ["set_priority"])).toEqual([]);
    expect(ungroundedClaims("I cleared the day.", ["clear_day"])).toEqual([]);
  });

  it("removeNote can forget a 1-char slang term", () => {
    const notes = [{ id: "1", kind: "slang", text: "u = you", term: "u", meaning: "you", source: "model", date: "2026-01-01", hits: 1 }];
    const r = removeNote(notes as Parameters<typeof removeNote>[0], "u");
    expect(r.removed).toHaveLength(1);
    expect(r.notes).toHaveLength(0);
  });

  it("repairCalls: weekday today stays today; 'weekly schedule' is not a day misroute", () => {
    const calls = validateCalls([{ tool: "set_bucket_target", args: { bucket: "AIME", hours: 2 } }]);
    const thursday = repairCalls("add a 2 hour aime block thursday", calls, NOW, defaultState());
    const pw = thursday.calls.find((c) => c.tool === "plan_work");
    expect(pw?.args.date).toBe("2026-11-26"); // today is Thursday: not +7 days
    const weekly = repairCalls("make my weekly schedule: aime 6 hours a week", calls, NOW, defaultState());
    expect(weekly.calls[0].tool).toBe("set_bucket_target");
  });

  it("inventedTimes does not flag task due times or durations", () => {
    const st = defaultState();
    st.tasks = [makeTask({ id: "t1", due_at: "2026-11-27T23:59", human_minutes: 90 })];
    expect(inventedTimes("I moved it to 11:59 PM.", [], "", st, NOW)).toEqual([]);
    expect(inventedTimes("Added 1:30 of work tomorrow.", [], "", st, NOW)).toEqual([]);
  });
});

describe("small model helpers (audit #464 item 13)", () => {
  it("pm keeps midnight at midnight", () => {
    expect(pm("00:00", true)).toBe("00:00");
    expect(pm("00:30")).toBe("00:30");
  });

  it("clockTimes ignores chapter/age numbers and maps 12:30 am to 00:30", () => {
    expect(clockTimes("read chapter 5, I'm 16")).toEqual([]);
    expect(clockTimes("meet at 12:30 am")).toEqual(["00:30"]);
  });

  it("ground keeps swap_order picks when neither side is mentioned", () => {
    const out = ground(
      { first: "AIME", second: "PHYSICS" },
      "swap the two blocks around please",
      { now: NOW, state: defaultState(), goals: ["AIME", "PHYSICS"], tasks: [] },
    );
    expect(out).not.toBeNull();
    expect(out?.first).toBe("AIME");
    expect(out?.second).toBe("PHYSICS");
  });
});

describe("CfC scheduler (audit #464 item 16)", () => {
  it("out-of-order timestamps clamp to the minimum dt, never Math.abs", () => {
    const D = 86400000;
    expect(timespans([0, D, D / 2, 2 * D])).toEqual([1, 1, 0.01, 1.5]);
  });

  it("trainStep does not advance step/updates with no targets", () => {
    const net = new CfCScheduler({ seed: 1 });
    const seq = [0, 1, 2].map((i) => ({ t: i * 1000, x: features(new Date(2026, 0, 1 + i), "HW", 45, 1, "med", false) }));
    net.trainStep(seq, 3);
    expect(net.step).toBe(0);
    expect(net.updates).toBe(0);
  });

  it("fromJSON keeps valid history entries and clamps logTau", () => {
    const net = new CfCScheduler({ seed: 2 });
    const snap = net.toJSON();
    snap.params[net.L.logTau] = 99;
    const valid = { t: 1000, x: features(new Date(2026, 0, 1), "HW", 45, 1, "med", false), y: 0.1 };
    snap.history = [valid, { t: "bad", x: [], y: 0 } as never, { ...valid, t: 2000 }];
    const copy = CfCScheduler.fromJSON(snap);
    expect(copy.history).toHaveLength(2);
    expect(copy.params[copy.L.logTau]).toBeLessThanOrEqual(3);
  });
});

describe("momentum (audit #464 item 16)", () => {
  const blk = (extra: Partial<Block>): Block => ({
    id: "b1", date: "2026-11-26", start: "2026-11-26T16:00", end: "2026-11-26T16:45",
    kind: "bucket", bucket: "AIME", title: "AIME", load: 5, quiet: true, locked: false,
    status: "planned", ...extra,
  });

  it("reconcile skips deleted planned blocks", () => {
    const st = defaultState();
    st.blocks = [blk({ deleted_at: Date.parse("2026-11-26T17:00") })];
    expect(reconcile(st, NOW).changed).toBe(0);
    expect(st.blocks[0].status).toBe("planned");
  });

  it("recordSession dedupes identical unlinked sessions", () => {
    const st = defaultState();
    recordSession(st, NOW, { planned: 30, actual: 30 });
    recordSession(st, NOW, { planned: 30, actual: 30 });
    expect(st.momentum?.events.filter((e) => e.kind === "hit")).toHaveLength(1);
  });
});

describe("distill (audit #464 items 10/14)", () => {
  it("prompt excludes piano tasks and sorts urgent/due first", () => {
    const st = defaultState();
    const low = makeTask({ id: "low", title: "Later thing", priority: "low", due_at: "2026-12-20T23:59" });
    const high = makeTask({ id: "high", title: "Urgent thing", priority: "high", due_at: "2026-11-27T23:59" });
    const piano = makeTask({ id: "piano", title: "Piano practice", course: "Piano" });
    const prompt = buildMatrixDistillPrompt(st, [low, high, piano], NOW);
    expect(prompt).not.toContain("Piano practice");
    expect(prompt.indexOf("Urgent thing")).toBeLessThan(prompt.indexOf("Later thing"));
  });

  it("invalid quadrant preserves existing priority/do_today", async () => {
    const st = defaultState();
    const task = makeTask({ id: "t-a", title: "Essay", priority: "high", do_today: true });
    const reply = JSON.stringify({
      summary: "ok", top_pick_id: "t-a",
      items: [{ task_id: "t-a", quadrant: "bogus", priority: "weird", est_minutes: 30, cognitive_load: 3, first_step: "Start", reason: "x" }],
    });
    const apiFn = (async () => ({ content: reply })) as unknown as DistillApiFn;
    const result = await distillMatrixWithFreeModel(st, [task], NOW, "openrouter/free", apiFn);
    expect(result.items[0]).toMatchObject({ quadrant: "later", priority: "high", do_today: true });
  });
});

describe("engine fixes (audit #464 items 4/14/17)", () => {
  it("completeBlock trains __buckets__ CfC with actual/planned (>1 when overran)", () => {
    const st = defaultState();
    st.blocks = [{
      id: "b1", date: "2026-11-26", start: "2026-11-26T16:00", end: "2026-11-26T16:30",
      kind: "bucket", bucket: "AIME", title: "AIME", load: 5, quiet: true, locked: false, status: "planned",
    }];
    const { engine } = engineWith(st);
    engine.completeBlock("b1", 60); // planned 30, actual 60 -> ratio 2
    expect(engine.cfc.paceFor("__buckets__")).toBeGreaterThan(1);
    const last = engine.cfc.history[engine.cfc.history.length - 1];
    expect(last?.y).toBeCloseTo(Math.log(2), 5);
  });

  it("applyMatrixDistill never trains CfC on a guess when human_minutes exists", () => {
    const st = defaultState();
    st.tasks = [makeTask({ id: "t1", human_minutes: 45, llm_minutes: 30, estimated_minutes: 30 })];
    const { engine, store } = engineWith(st);
    const before = engine.cfc.updates;
    engine.applyMatrixDistill([{ task_id: "t1", priority: "high", do_today: true, est_minutes: 90, cognitive_load: 3 }]);
    expect(engine.cfc.updates).toBe(before);
    const t = store.state.tasks.find((x) => x.id === "t1")!;
    expect(t.human_minutes).toBe(45);
    expect(t.est_source).toBe("human");
  });

  it("applyMatrixDistill records the new AI estimate without training CfC on model-vs-model ratios (audit #524 #1)", () => {
    const st = defaultState();
    st.tasks = [makeTask({ id: "t1", human_minutes: undefined, llm_minutes: 30, estimated_minutes: 30 })];
    const { engine, store } = engineWith(st);
    const before = engine.cfc.updates;
    engine.applyMatrixDistill([{ task_id: "t1", priority: "high", do_today: true, est_minutes: 90, cognitive_load: 3 }]);
    expect(engine.cfc.updates).toBe(before);
    const t = store.state.tasks.find((x) => x.id === "t1")!;
    expect(t.llm_minutes).toBe(90);
    expect(t.estimated_minutes).toBe(90);
    expect(t.est_source).toBe("llm");
    expect(t.human_minutes).toBeUndefined();
  });

  it("applyHomeworkDistill records the new AI estimate without training CfC (audit #524 #1)", () => {
    const st = defaultState();
    st.tasks = [makeTask({ id: "t1", human_minutes: undefined, llm_minutes: 30, estimated_minutes: 30 })];
    const { engine, store } = engineWith(st);
    const before = engine.cfc.updates;
    engine.applyHomeworkDistill("t1", { est_minutes: 90, cognitive_load: 4, first_step: "Open the lab", steps: [{ title: "Read", minutes: 30, load: 3 }] });
    expect(engine.cfc.updates).toBe(before);
    const t = store.state.tasks.find((x) => x.id === "t1")!;
    expect(t.llm_minutes).toBe(90);
    expect(t.estimated_minutes).toBe(90);
    expect(t.cognitive_load).toBe(4);
  });

  it("completeBlock top-up trains CfC + momentum on the FINAL minutes, exactly once (audit #524 #4)", () => {
    const st = defaultState();
    const task = makeTask({ id: "t1", human_minutes: undefined, llm_minutes: 45, estimated_minutes: 45, logged_minutes: 0 });
    st.tasks = [task];
    st.blocks = [{
      id: "b1", date: "2026-11-26", start: "2026-11-26T16:00", end: "2026-11-26T16:45",
      kind: "task", bucket: "Biology", title: "Lab report", load: 5, quiet: true, locked: false, status: "planned", task_id: "t1",
    }];
    // This block's own timer is running with only ~2 min elapsed (the stub).
    st.timer = {
      state: "running", bucket: "Biology", task_id: "t1", block_id: "b1",
      planned_min: 45, started_at: new Date(NOW.getTime() - 2 * 60000).toISOString(), elapsed_sec: 0,
    };
    const { engine, store } = engineWith(st);
    const before = engine.cfc.updates;
    engine.completeBlock("b1", 90); // user-confirmed actual: 90, not the 2-min stub
    expect(engine.cfc.updates).toBe(before + 1); // exactly one observe, no double-train
    const last = engine.cfc.history[engine.cfc.history.length - 1];
    expect(last?.y).toBeCloseTo(Math.log(90 / 45), 5); // final actual / estimate
    const ses = store.state.sessions.filter((s) => s.task_id === "t1");
    expect(ses).toHaveLength(1);
    expect(ses[0].actual_min).toBe(90);
    expect(store.state.tasks.find((t) => t.id === "t1")?.logged_minutes).toBe(90);
    // Momentum recorded the final minutes too (a hit at >= 80% of planned).
    const ev = (store.state.momentum?.events ?? []).filter((e) => e.key === "b1");
    expect(ev).toHaveLength(1);
    expect(ev[0].minutes).toBe(90);
    expect(ev[0].kind).toBe("hit");
  });

  it("tryOut trials run on the ready clone and restore the parent LLM trace state (verify-r3 RISK:7)", async () => {
    const st = defaultState();
    st.tasks = [makeTask({ id: "t1", title: "Lab report" })];
    const store = new Store(null, false);
    store.state = st;
    const llm = new LLMClient();
    let chats = 0;
    // Pretend the real model is loaded: ready status + a fake engine whose chat
    // writes trace fields on the LOADING client (like the native closure does).
    (llm as unknown as { status: unknown }).status = { state: "ready", progress: 1, text: "ready", model: "relay:auto" };
    (llm as unknown as { engine: unknown }).engine = {
      chat: async () => {
        chats++;
        llm.lastNotice = "trial pollution";
        llm.lastUsage = { prompt_tokens: 1, completion_tokens: 1, reasoning_tokens: 0, cached_tokens: 0, cost: 0, context_window: 1000, model: "trial" } as never;
        return JSON.stringify({ steps: [{ step: "Read the lab", minutes: 30, load: 3 }, { step: "Write it up", minutes: 30, load: 3 }] });
      },
    };
    llm.lastNotice = "parent notice";
    llm.lastRepairs = ["parent repair"];
    const engine = new Engine(store, llm, () => NOW);
    // Invoke tryOut directly (run() would also need a full command round-trip):
    // the trial's plan_work must reach the model via the clone's breakDown…
    const tryOut = (engine as unknown as { tryOut: (calls: unknown[], text: string, now: Date) => Promise<{ outcomes: { tone?: string }[] }> }).tryOut.bind(engine);
    const tried = await tryOut(
      [{ tool: "plan_work", args: { items: [{ what: "Lab report", minutes: 60 }], date: "2026-11-27", window: null } }],
      "plan the lab report friday", NOW,
    );
    expect(chats).toBeGreaterThan(0);
    expect(tried.outcomes[0].tone).toBe("ok");
    // …and the shared-engine trace writes during the trial must be rolled back.
    expect(llm.lastNotice).toBe("parent notice");
    expect(llm.lastUsage).toBeNull();
    expect(llm.lastRepairs).toEqual(["parent repair"]);
  });

  it("clear_day leaves a blackout even with 0 blocks and spares piano", async () => {
    const st = defaultState();
    st.blocks = [
      { id: "a", date: "2026-11-27", start: "2026-11-27T16:00", end: "2026-11-27T16:45", kind: "bucket", bucket: "AIME", title: "AIME", load: 5, quiet: true, locked: false, status: "planned" },
      { id: "p", date: "2026-11-27", start: "2026-11-27T17:00", end: "2026-11-27T17:30", kind: "bucket", bucket: "PIANO", title: "Piano practice", load: 2, quiet: true, locked: false, status: "planned" },
    ];
    const { engine, store } = engineWith(st);
    const out = await engine.apply({ tool: "clear_day", args: { date: "2026-11-27" } }, "clear friday", NOW);
    expect(out.tone).toBe("ok");
    // replan rebuilds the week (fresh ids), but on the cleared day the only planned
    // block left may be piano: the AIME block must be gone and the blackout must stand.
    const dayBlocks = store.state.blocks.filter((x) => x.date === "2026-11-27" && x.status === "planned");
    expect(dayBlocks.every((x) => /piano/i.test(x.title))).toBe(true);
    expect(dayBlocks.some((x) => x.id === "a")).toBe(false);
    expect(store.state.events.some((e) => e.kind === "blackout" && e.title === "Day cleared")).toBe(true);
    // a day with nothing planned still gets the blackout so the planner cannot refill it
    await engine.apply({ tool: "clear_day", args: { date: "2026-11-28" } }, "clear saturday", NOW);
    expect(store.state.events.some((e) => e.title === "Day cleared" && e.start.startsWith("2026-11-28"))).toBe(true);
  });

  it("cancel_study refuses an inverted blackout past the sleep cutoff", async () => {
    const st = defaultState();
    const { engine, store } = engineWith(st);
    const before = store.state.events.length;
    const out = await engine.apply({ tool: "cancel_study", args: { date: "2026-11-26", after: "23:59" } }, "cancel study after 11:59 pm", NOW);
    expect(out.tone).toBe("warn");
    expect(store.state.events).toHaveLength(before);
  });

  it("add_exam clamps past-midnight end and fuzzy-matches the course", async () => {
    const st = defaultState();
    st.tasks = [makeTask({ id: "t1", course: "Biology", due_at: "2026-12-12T23:59" })];
    const { engine, store } = engineWith(st);
    const out = await engine.apply({ tool: "add_exam", args: { course: "bio", date: "2026-12-10", start: "23:00" } }, "bio exam dec 10 at 11pm", NOW);
    expect(out.tone).toBe("ok");
    const ev = store.state.events.find((e) => e.title.includes("exam"));
    expect(ev?.end).toBe("2026-12-10T23:59");
    expect(store.state.tasks[0].preclear_by).toBe("2026-12-10T23:00");
  });
});
