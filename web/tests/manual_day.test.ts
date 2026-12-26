import { describe, expect, it, vi } from "vitest";
import { LLMClient } from "../src/ai/llmClient";
import {
  checkRange,
  clearLegacyDayClearedEvents,
  findAutoSlot,
  freeWindows,
  goalRemainingMin,
  manualSuggestions,
  pickBestSlot,
} from "../src/app/blocks";
import { Engine } from "../src/app/engine";
import { freeIntervals, isManualDay, plan } from "../src/core/schedule";
import { Store } from "../src/core/store";
import { isoDow, isoWeek, parseLocal } from "../src/core/time";
import { defaultState, SCHOOL, type Block, type Bucket, type CalEvent, type State, type Task } from "../src/core/types";

// Fixed Thursday afternoon clock: 2026-11-19 15:00 local time.
const THU = "2026-11-19";
const FRI = "2026-11-20";
const SAT = "2026-11-21";
const NOW = new Date(2026, 10, 19, 15, 0);
const THIS_WEEK = isoWeek(NOW);

function makeTask(overrides: Partial<Task> & Pick<Task, "id" | "title">): Task {
  return {
    source: "canvas",
    course: "Chemistry",
    category: "homework",
    task_type: "HW",
    work_mode: "homework",
    cognitive_load: 3,
    llm_minutes: 60,
    estimated_minutes: 60,
    confidence: 0.8,
    recommended_45m_blocks: [45, 15],
    est_source: "heuristic",
    logged_minutes: 0,
    status: "open",
    ...overrides,
  };
}

function makeBlock(overrides: Partial<Block> & Pick<Block, "id" | "date" | "start" | "end">): Block {
  return {
    kind: "task",
    bucket: SCHOOL,
    title: "Study block",
    load: 3,
    quiet: false,
    locked: false,
    status: "planned",
    ...overrides,
  };
}

function makeState(mutate?: (st: State) => void): State {
  const st = defaultState();
  st.buckets = [
    { key: SCHOOL, name: "School", target_hours: 0, logged_minutes: 0, week: THIS_WEEK, load: 3 },
    { key: "AIME", name: "AIME", target_hours: 4, logged_minutes: 0, week: THIS_WEEK, load: 5 },
    { key: "PHYSICS", name: "Physics", target_hours: 3, logged_minutes: 0, week: THIS_WEEK, load: 4 },
    { key: "RESEARCH", name: "Research", target_hours: 2, logged_minutes: 0, week: THIS_WEEK, load: 3 },
  ];
  mutate?.(st);
  return st;
}

function makeEngine(st: State = makeState(), now: Date = NOW) {
  const store = new Store(null, false);
  store.state = st;
  const engine = new Engine(store, new LLMClient(), () => now);
  return { store, engine };
}

describe("isManualDay", () => {
  it("returns true when listed and false otherwise or when manual_days is undefined", () => {
    const r = defaultState().rules;
    delete r.manual_days;
    expect(isManualDay(r, THU)).toBe(false);

    r.manual_days = [];
    expect(isManualDay(r, THU)).toBe(false);

    r.manual_days = [THU, SAT];
    expect(isManualDay(r, THU)).toBe(true);
    expect(isManualDay(r, SAT)).toBe(true);
    expect(isManualDay(r, FRI)).toBe(false);
  });
});

describe("plan() with manual_days", () => {
  it("leaves a manual day free of auto-scheduled study tasks and habits while planning other days normally", () => {
    const st = makeState((s) => {
      s.rules.manual_days = [THU];
      s.rules.habits = [
        { id: "h-vocab", title: "Vocab drill", minutes: 20, start: "16:30" },
      ];
      s.tasks = [
        makeTask({ id: "t1", title: "Chem worksheet", due_at: `${FRI}T23:59`, estimated_minutes: 60 }),
        makeTask({ id: "t2", title: "Calc review", due_at: `${SAT}T23:59`, estimated_minutes: 90 }),
      ];
    });

    const res = plan(st, NOW);
    const thuAuto = res.blocks.filter((b) => b.date === THU && !b.locked && b.status === "planned");
    const friAuto = res.blocks.filter((b) => b.date === FRI && b.status === "planned");

    expect(thuAuto).toEqual([]);
    expect(res.blocks.some((b) => b.date === THU && b.habit === "h-vocab")).toBe(false);
    expect(res.blocks.some((b) => b.date === FRI && b.habit === "h-vocab")).toBe(true);
    expect(friAuto.some((b) => b.task_id === "t1" || b.task_id === "t2")).toBe(true);
  });

  it("keeps done and locked (pinned) blocks on a manual day intact", () => {
    const doneBlk = makeBlock({
      id: "thu-done",
      date: THU,
      start: `${THU}T16:00`,
      end: `${THU}T16:45`,
      title: "Finished math",
      status: "done",
      locked: false,
    });
    const pinnedBlk = makeBlock({
      id: "thu-pin",
      date: THU,
      start: `${THU}T19:00`,
      end: `${THU}T19:45`,
      title: "Pinned essay",
      status: "planned",
      locked: true,
    });
    const autoBlk = makeBlock({
      id: "thu-auto",
      date: THU,
      start: `${THU}T17:00`,
      end: `${THU}T17:45`,
      title: "Auto physics",
      status: "planned",
      locked: false,
    });
    const st = makeState((s) => {
      s.rules.manual_days = [THU];
      s.blocks = [doneBlk, pinnedBlk, autoBlk];
      s.tasks = [makeTask({ id: "t-open", title: "Lab report", due_at: `${FRI}T23:59`, estimated_minutes: 60 })];
    });

    const res = plan(st, NOW);
    expect(res.blocks.find((b) => b.id === "thu-done")).toMatchObject({ status: "done", start: `${THU}T16:00` });
    expect(res.blocks.find((b) => b.id === "thu-pin")).toMatchObject({ locked: true, status: "planned", start: `${THU}T19:00` });
    expect(res.blocks.find((b) => b.id === "thu-auto")).toBeUndefined();
    expect(res.blocks.filter((b) => b.date === THU && !b.locked && b.status === "planned")).toEqual([]);
  });

  it("does not squeeze mustToday tasks into soft buffers on a manual today", () => {
    const st = makeState((s) => {
      s.rules.manual_days = [THU];
      s.rules.after_school_min = 45;
      s.tasks = [
        makeTask({
          id: "t-urgent",
          title: "Urgent quiz prep",
          do_today: true,
          do_today_date: THU,
          due_at: `${THU}T23:59`,
          estimated_minutes: 60,
        }),
      ];
    });

    const res = plan(st, NOW);
    expect(res.blocks.filter((b) => b.date === THU && b.task_id === "t-urgent")).toEqual([]);
  });

  it("keeps real open windows visible to freeIntervals, freeWindows, checkRange, findAutoSlot, and pickBestSlot on a manual day", () => {
    const st = makeState((s) => {
      s.rules.manual_days = [THU];
    });

    const ivs = freeIntervals(st.rules, parseLocal(`${THU}T00:00`), st.events, [], NOW);
    expect(ivs.length).toBeGreaterThan(0);

    const wins = freeWindows(st, THU, NOW);
    expect(wins.length).toBeGreaterThan(0);
    expect(wins.some((w) => w.minutes >= 45)).toBe(true);

    const chk = checkRange(st, THU, "16:30", "17:15");
    expect(chk.error).toBeNull();
    expect(chk.overlaps).toEqual([]);

    const slot = findAutoSlot(st, THU, 45, { now: NOW });
    expect("error" in slot).toBe(false);

    const best = pickBestSlot(st, THU, 45, { now: NOW });
    expect("error" in best).toBe(false);
    if (!("error" in best)) {
      expect(best.date).toBe(THU);
      expect(best.warnings).toEqual([]);
    }
  });
});

describe("clearLegacyDayClearedEvents", () => {
  it("removes 'Day cleared' blackout on the target date while keeping other dates and real events/blackouts", () => {
    const events: CalEvent[] = [
      { id: "dc-thu", title: "Day cleared", kind: "blackout", start: `${THU}T00:00`, end: `${THU}T23:59` },
      { id: "dc-fri", title: "Day cleared", kind: "blackout", start: `${FRI}T00:00`, end: `${FRI}T23:59` },
      { id: "ev-thu", title: "Dentist", kind: "event", start: `${THU}T17:00`, end: `${THU}T18:00` },
      { id: "bo-thu", title: "Family dinner out", kind: "blackout", start: `${THU}T18:30`, end: `${THU}T20:00` },
      { id: "ev-dc-title", title: "Day cleared", kind: "event", start: `${THU}T00:00`, end: `${THU}T01:00` },
    ];

    const out = clearLegacyDayClearedEvents(events, THU);
    expect(out.map((e) => e.id)).toEqual(["dc-fri", "ev-thu", "bo-thu", "ev-dc-title"]);
  });
});

describe("engine.clearDay", () => {
  it("clears unpinned planned blocks, keeps done/piano/pinned by default, updates manual_days, and removes legacy blackout", () => {
    const st = makeState((s) => {
      s.rules.manual_days = [SAT, SAT];
      s.events = [
        { id: "legacy-dc", title: "Day cleared", kind: "blackout", start: `${THU}T00:00`, end: `${THU}T23:59` },
        { id: "real-ev", title: "Robotics", kind: "event", start: `${THU}T20:00`, end: `${THU}T21:00` },
      ];
      s.tasks = [makeTask({ id: "piano-task", title: "Piano practice", course: "Music" })];
      s.blocks = [
        makeBlock({ id: "u1", date: THU, start: `${THU}T16:15`, end: `${THU}T17:00`, title: "Unpinned 1", locked: false, status: "planned" }),
        makeBlock({ id: "u2", date: THU, start: `${THU}T17:15`, end: `${THU}T18:00`, title: "Unpinned 2", locked: false, status: "planned" }),
        makeBlock({ id: "pin1", date: THU, start: `${THU}T19:00`, end: `${THU}T19:45`, title: "Pinned math", locked: true, status: "planned" }),
        makeBlock({ id: "done1", date: THU, start: `${THU}T15:00`, end: `${THU}T15:30`, title: "Done reading", locked: false, status: "done" }),
        makeBlock({ id: "piano1", date: THU, start: `${THU}T15:30`, end: `${THU}T16:00`, task_id: "piano-task", title: "Piano practice", locked: false, status: "planned" }),
        makeBlock({ id: "fri1", date: FRI, start: `${FRI}T16:15`, end: `${FRI}T17:00`, title: "Friday block", locked: true, status: "planned" }),
      ];
    });
    const { store, engine } = makeEngine(st);

    const res = engine.clearDay(THU);
    expect(res).toEqual({ cleared: 2, keptPinned: 1 });
    expect(store.state.rules.manual_days).toEqual([THU, SAT]);
    expect(store.state.events.map((e) => e.id)).toEqual(["real-ev"]);

    const ids = store.state.blocks.map((b) => b.id);
    expect(ids).not.toContain("u1");
    expect(ids).not.toContain("u2");
    expect(ids).toEqual(expect.arrayContaining(["pin1", "done1", "piano1", "fri1"]));
  });

  it("with includePinned: true clears pinned planned blocks too while still keeping done and piano", () => {
    const st = makeState((s) => {
      s.tasks = [makeTask({ id: "piano-task", title: "Piano lesson", course: "Music" })];
      s.blocks = [
        makeBlock({ id: "u1", date: THU, start: `${THU}T16:15`, end: `${THU}T17:00`, title: "Unpinned", locked: false, status: "planned" }),
        makeBlock({ id: "pin1", date: THU, start: `${THU}T19:00`, end: `${THU}T19:45`, title: "Pinned", locked: true, status: "planned" }),
        makeBlock({ id: "done1", date: THU, start: `${THU}T15:00`, end: `${THU}T15:30`, title: "Done", locked: true, status: "done" }),
        makeBlock({ id: "piano1", date: THU, start: `${THU}T15:30`, end: `${THU}T16:00`, task_id: "piano-task", title: "Piano lesson", locked: true, status: "planned" }),
      ];
    });
    const { store, engine } = makeEngine(st);

    const res = engine.clearDay(THU, { includePinned: true });
    expect(res).toEqual({ cleared: 2, keptPinned: 0 });
    expect(store.state.blocks.filter((b) => b.date === THU).map((b) => b.id).sort()).toEqual(["done1", "piano1"]);
  });

  it("prevents replanInto from refilling today and lets addBlock succeed without overlap error", () => {
    const st = makeState((s) => {
      s.tasks = [makeTask({ id: "t1", title: "Chem HW", due_at: `${FRI}T23:59`, estimated_minutes: 60 })];
    });
    const { store, engine } = makeEngine(st);
    engine.replan();

    engine.clearDay(THU);
    engine.replanInto(store.state, NOW);
    expect(store.state.blocks.filter((b) => b.date === THU && b.status === "planned")).toEqual([]);

    const err = engine.addBlock({
      kind: "study",
      title: "Manual AIME session",
      goal: "AIME",
      dates: [THU],
      start: "16:30",
      end: "17:15",
    });
    expect(err).toBeNull();
    expect(store.state.blocks.some((b) => b.date === THU && b.title === "Manual AIME session" && b.locked)).toBe(true);
  });

  it("is undone in a single undoManual call, restoring cleared blocks and removing date from manual_days", () => {
    const st = makeState((s) => {
      s.tasks = [makeTask({ id: "t1", title: "Chem HW", due_at: `${FRI}T23:59`, estimated_minutes: 45 })];
      s.blocks = [
        makeBlock({ id: "pin1", date: THU, start: `${THU}T19:00`, end: `${THU}T19:45`, title: "Pinned", locked: true, status: "planned" }),
      ];
    });
    const { store, engine } = makeEngine(st);
    engine.replan();
    const beforeThuIds = store.state.blocks.filter((b) => b.date === THU).map((b) => b.id).sort();
    expect(beforeThuIds.length).toBeGreaterThanOrEqual(2);
    expect(beforeThuIds).toContain("pin1");

    engine.clearDay(THU, { includePinned: true });
    const undoId = engine.lastManual;
    expect(store.state.blocks.filter((b) => b.date === THU)).toEqual([]);
    expect(store.state.rules.manual_days).toEqual([THU]);

    expect(engine.undoManual(undoId)).toBeTruthy();
    expect(store.state.blocks.filter((b) => b.date === THU).map((b) => b.id).sort()).toEqual(beforeThuIds);
    expect(isManualDay(store.state.rules, THU)).toBe(false);
  });

  it("on an already-empty day marks it manual and undoManual cleanly reverts manual_days", () => {
    const st = makeState((s) => {
      s.buckets = s.buckets.map((b) => ({ ...b, target_hours: 0 }));
      s.blocks = [];
      s.tasks = [];
    });
    const { store, engine } = makeEngine(st);
    engine.replan();

    const res = engine.clearDay(THU);
    expect(res).toEqual({ cleared: 0, keptPinned: 0 });
    expect(store.state.rules.manual_days).toEqual([THU]);

    const undoId = engine.lastManual;
    expect(engine.undoManual(undoId)).toBeTruthy();
    expect(isManualDay(store.state.rules, THU)).toBe(false);
    expect(store.state.rules.manual_days).toBeUndefined();
  });

  it("legacy chat clear_day sets 'Day cleared' blackout without adding date to manual_days", async () => {
    const st = makeState((s) => {
      s.tasks = [makeTask({ id: "t1", title: "Bio reading", due_at: `${FRI}T23:59`, estimated_minutes: 45 })];
    });
    const { store, engine } = makeEngine(st);
    engine.replan();

    const res = await engine.apply({ tool: "clear_day", args: { date: THU } }, "", NOW);
    expect(res.tone).toBe("ok");
    expect(store.state.events.some((e) => e.kind === "blackout" && e.title === "Day cleared" && e.start.startsWith(`${THU}T00:00`))).toBe(true);
    expect(isManualDay(store.state.rules, THU)).toBe(false);
  });
});

describe("engine.resumeAutoDay", () => {
  it("removes date from manual_days (deleting property when empty), clears legacy blackout, triggers replan, and is undoable", () => {
    const st = makeState((s) => {
      s.rules.manual_days = [THU];
      s.events = [{ id: "legacy-dc", title: "Day cleared", kind: "blackout", start: `${THU}T00:00`, end: `${THU}T23:59` }];
      s.tasks = [makeTask({ id: "t1", title: "Physics problem set", due_at: `${FRI}T23:59`, estimated_minutes: 60 })];
    });
    const { store, engine } = makeEngine(st);
    engine.replan();
    expect(store.state.blocks.filter((b) => b.date === THU)).toEqual([]);

    engine.resumeAutoDay(THU);
    const undoId = engine.lastManual;
    expect("manual_days" in store.state.rules).toBe(false);
    expect(store.state.events).toEqual([]);
    expect(store.state.blocks.some((b) => b.date === THU && b.status === "planned")).toBe(true);

    expect(engine.undoManual(undoId)).toBeTruthy();
    expect(store.state.rules.manual_days).toEqual([THU]);
    expect(store.state.blocks.filter((b) => b.date === THU && b.status === "planned")).toEqual([]);
  });

  it("keeps other dates in manual_days when only one date is resumed", () => {
    const st = makeState((s) => {
      s.rules.manual_days = [THU, SAT];
    });
    const { store, engine } = makeEngine(st);
    engine.resumeAutoDay(THU);
    expect(store.state.rules.manual_days).toEqual([SAT]);
  });
});

describe("engine.copyDayBlocks", () => {
  it("copies non-deleted, non-piano, non-missed blocks in order, pins them, marks toDate manual, and avoids overlaps", () => {
    const st = makeState((s) => {
      s.events = [
        // Occupies 16:15-17:15 on FRI so the first copied block must fall back to findAutoSlot.
        { id: "fri-ev", title: "Club meeting", kind: "event", start: `${FRI}T16:15`, end: `${FRI}T17:15` },
        { id: "fri-dc", title: "Day cleared", kind: "blackout", start: `${FRI}T00:00`, end: `${FRI}T23:59` },
      ];
      s.blocks = [
        makeBlock({ id: "b1", date: THU, start: `${THU}T16:15`, end: `${THU}T17:00`, title: "Block 1", bucket: "AIME", kind: "bucket", locked: false, status: "done" }),
        makeBlock({ id: "b2", date: THU, start: `${THU}T20:30`, end: `${THU}T21:15`, title: "Block 2", bucket: "PHYSICS", kind: "bucket", locked: false, status: "planned" }),
        makeBlock({ id: "b-del", date: THU, start: `${THU}T17:15`, end: `${THU}T18:00`, title: "Deleted", deleted_at: 12345 }),
        makeBlock({ id: "b-miss", date: THU, start: `${THU}T17:15`, end: `${THU}T18:00`, title: "Missed", status: "missed" }),
        makeBlock({ id: "b-piano", date: THU, start: `${THU}T17:15`, end: `${THU}T18:00`, title: "Piano practice", status: "planned" }),
      ];
    });
    const { store, engine } = makeEngine(st);

    const res = engine.copyDayBlocks(THU, FRI);
    expect(res).toEqual({ copied: 2, skipped: 0 });
    expect(store.state.rules.manual_days).toEqual([FRI]);
    expect(store.state.events.some((e) => e.id === "fri-dc")).toBe(false);

    const copied = store.state.blocks.filter((b) => b.date === FRI).sort((a, b) => a.start.localeCompare(b.start));
    expect(copied).toHaveLength(2);
    expect(copied.every((b) => b.locked && b.status === "planned")).toBe(true);
    expect(copied.map((b) => b.title).sort()).toEqual(["Block 1", "Block 2"]);
    // Block 2 kept exact clock time 20:30-21:15 because FRI 20:30 was free (after 19:00-20:30 dinner).
    expect(copied.find((b) => b.title === "Block 2")).toMatchObject({ start: `${FRI}T20:30`, end: `${FRI}T21:15` });
    // Block 1 did not overlap the 16:15-17:15 club meeting.
    const b1 = copied.find((b) => b.title === "Block 1")!;
    expect(b1.start >= `${FRI}T17:15` || b1.end <= `${FRI}T16:15`).toBe(true);
    // Copied blocks do not overlap each other.
    expect(copied[0].end <= copied[1].start).toBe(true);

    // Single undo reverts the entire copy + manual_days change.
    expect(engine.undoManual(engine.lastManual)).toBeTruthy();
    expect(store.state.blocks.filter((b) => b.date === FRI)).toEqual([]);
    expect(isManualDay(store.state.rules, FRI)).toBe(false);
  });

  it("increments skipped when no slot fits on the destination day", () => {
    const st = makeState((s) => {
      s.events = [{ id: "all-day", title: "Conference", kind: "event", start: `${FRI}T00:00`, end: `${FRI}T23:59` }];
      s.blocks = [
        makeBlock({ id: "b1", date: THU, start: `${THU}T16:15`, end: `${THU}T17:00`, title: "Block 1", status: "planned" }),
      ];
    });
    const { store, engine } = makeEngine(st);

    const res = engine.copyDayBlocks(THU, FRI);
    expect(res).toEqual({ copied: 0, skipped: 1 });
    expect(store.state.blocks.filter((b) => b.date === FRI)).toEqual([]);
  });

  it("returns an error for invalid dates or identical source and destination dates", () => {
    const { engine } = makeEngine(makeState());
    expect(engine.copyDayBlocks("bad-date", FRI).error).toBeTruthy();
    expect(engine.copyDayBlocks(THU, "2026-02-30").error).toBeTruthy();
    expect(engine.copyDayBlocks(THU, THU).error).toBeTruthy();
  });

  it("with an empty source day returns { copied: 0, skipped: 0 } without marking toDate manual or wiping its auto-planned blocks", () => {
    const st = makeState((s) => {
      s.rules.manual_days = [THU];
      s.tasks = [makeTask({ id: "t1", title: "Chem lab", due_at: `${FRI}T23:59`, estimated_minutes: 60 })];
    });
    const { store, engine } = makeEngine(st);
    engine.replan();
    const friBefore = store.state.blocks.filter((b) => b.date === FRI).map((b) => b.id).sort();
    expect(friBefore.length).toBeGreaterThan(0);

    const res = engine.copyDayBlocks(THU, FRI);
    expect(res).toEqual({ copied: 0, skipped: 0 });
    expect(isManualDay(store.state.rules, FRI)).toBe(false);
    expect(store.state.blocks.filter((b) => b.date === FRI).map((b) => b.id).sort()).toEqual(friBefore);
  });
});

describe("manualSuggestions", () => {
  it("is pure, deterministic, and never calls fetch", () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    const st = makeState((s) => {
      s.tasks = [
        makeTask({ id: "t1", title: "Algebra", due_at: `${FRI}T23:59`, estimated_minutes: 45 }),
        makeTask({ id: "t2", title: "Essay", due_at: `${SAT}T23:59`, estimated_minutes: 60, do_today: true, do_today_date: THU }),
      ];
    });
    const snap = JSON.stringify(st);

    const a = manualSuggestions(st, THU, NOW);
    const b = manualSuggestions(st, THU, NOW);

    expect(a).toEqual(b);
    expect(JSON.stringify(st)).toBe(snap);
    expect(fetchSpy).not.toHaveBeenCalled();
    fetchSpy.mockRestore();
  });

  it("ranks do_today and soonest-due open non-piano homework tasks first while excluding invalid tasks", () => {
    const st = makeState((s) => {
      s.buckets = s.buckets.map((b) => ({ ...b, target_hours: 0 }));
      s.tasks = [
        makeTask({ id: "late", title: "Far future", due_at: "2026-12-10T23:59", estimated_minutes: 45 }),
        makeTask({ id: "soon", title: "Due tomorrow", due_at: `${FRI}T23:59`, estimated_minutes: 45 }),
        makeTask({ id: "dotoday", title: "Do today task", due_at: "2026-11-30T23:59", do_today: true, do_today_date: THU, estimated_minutes: 45 }),
        makeTask({ id: "cw", title: "Classwork notes", work_mode: "classwork", due_at: `${FRI}T23:59`, estimated_minutes: 45 }),
        makeTask({ id: "piano", title: "Piano scales", due_at: `${FRI}T23:59`, estimated_minutes: 45 }),
        makeTask({ id: "done", title: "Already done", status: "done", due_at: `${FRI}T23:59`, estimated_minutes: 45 }),
        makeTask({ id: "dismissed", title: "Dismissed", status: "dismissed", due_at: `${FRI}T23:59`, estimated_minutes: 45 }),
        makeTask({ id: "deleted", title: "Deleted", deleted_at: 999, due_at: `${FRI}T23:59`, estimated_minutes: 45 }),
        makeTask({ id: "zero", title: "No minutes left", estimated_minutes: 30, logged_minutes: 30, due_at: `${FRI}T23:59` }),
      ];
    });

    const out = manualSuggestions(st, THU, NOW);
    expect(out.map((x) => x.id)).toEqual(["task:dotoday", "task:soon", "task:late"]);
    expect(out[0].urgent).toBe(true);
    expect(out[1].urgent).toBe(true);
    expect(out[2].urgent).toBeUndefined();
  });

  it("includes weekly goals behind target for date's ISO week, honoring goal_days and subtracting logged + unlinked scheduled blocks", () => {
    const thuDow = isoDow(parseLocal(`${THU}T12:00`));
    const otherDow = thuDow === 1 ? 2 : 1;
    const nextWeekDate = "2026-11-26"; // Next ISO week

    const buckets: Bucket[] = [
      { key: SCHOOL, name: "School", target_hours: 0, logged_minutes: 0, week: THIS_WEEK, load: 3 },
      { key: "AIME", name: "AIME", target_hours: 3, logged_minutes: 60, week: THIS_WEEK, load: 5 },
      { key: "PHYSICS", name: "Physics", target_hours: 2, logged_minutes: 60, week: THIS_WEEK, load: 4 },
      { key: "RESEARCH", name: "Research", target_hours: 2, logged_minutes: 0, week: THIS_WEEK, load: 3 },
    ];
    const st = makeState((s) => {
      s.buckets = buckets;
      s.rules.goal_days = { RESEARCH: [otherDow] };
      s.blocks = [
        // Unlinked PHYSICS block (60m) + logged (60m) == 120m target -> PHYSICS should be excluded for THIS_WEEK.
        makeBlock({ id: "p-unlinked", date: FRI, start: `${FRI}T16:00`, end: `${FRI}T17:00`, kind: "bucket", bucket: "PHYSICS", title: "Physics" }),
        // Task-linked block for AIME should NOT subtract from AIME goal remaining.
        makeBlock({ id: "a-linked", date: FRI, start: `${FRI}T17:00`, end: `${FRI}T18:00`, kind: "task", task_id: "t-x", bucket: "AIME", title: "AIME linked" }),
      ];
    });

    const thisWeekOut = manualSuggestions(st, THU, NOW);
    expect(thisWeekOut.map((x) => x.id)).toEqual(["goal:AIME"]);
    expect(thisWeekOut[0].subtitle).toContain("2h left");

    // In the next ISO week, logged_minutes from THIS_WEEK don't apply and THIS_WEEK scheduled blocks don't apply.
    const nextWeekOut = manualSuggestions(st, nextWeekDate, NOW);
    expect(nextWeekOut.map((x) => x.id)).toEqual(["goal:AIME", "goal:PHYSICS"]);
  });

  it("does not double-count completed (status: 'done') unlinked goal blocks", () => {
    const aime: Bucket = { key: "AIME", name: "AIME", target_hours: 2, logged_minutes: 60, week: THIS_WEEK, load: 5 };
    const st = makeState((s) => {
      s.buckets = [
        { key: SCHOOL, name: "School", target_hours: 0, logged_minutes: 0, week: THIS_WEEK, load: 3 },
        aime,
      ];
      s.blocks = [
        // Already logged in aime.logged_minutes (60m), so status: "done" must NOT be subtracted again.
        makeBlock({ id: "a-done", date: THU, start: `${THU}T16:00`, end: `${THU}T17:00`, kind: "bucket", bucket: "AIME", title: "AIME", status: "done" }),
      ];
    });

    expect(goalRemainingMin(st, aime, THU)).toBe(60);
    const out = manualSuggestions(st, THU, NOW);
    expect(out.map((x) => x.id)).toEqual(["goal:AIME"]);
    expect(out[0].subtitle).toContain("1h left");
  });

  it("goalRemainingMin matches manualSuggestions and ignores stale b.week logged_minutes", () => {
    const staleWeek = "2026-W01";
    const phys: Bucket = { key: "PHYSICS", name: "Physics", target_hours: 2, logged_minutes: 90, week: staleWeek, load: 4 };
    const st = makeState((s) => {
      s.buckets = [
        { key: SCHOOL, name: "School", target_hours: 0, logged_minutes: 0, week: THIS_WEEK, load: 3 },
        phys,
      ];
      s.blocks = [
        makeBlock({ id: "p-planned", date: FRI, start: `${FRI}T16:00`, end: `${FRI}T16:30`, kind: "bucket", bucket: "PHYSICS", title: "Physics", status: "planned" }),
        makeBlock({ id: "p-done", date: THU, start: `${THU}T16:00`, end: `${THU}T17:00`, kind: "bucket", bucket: "PHYSICS", title: "Physics", status: "done" }),
      ];
    });

    // Stale 90m logged and 60m done are both ignored; only 30m planned is subtracted from 120m target => 90m left.
    expect(goalRemainingMin(st, phys, THU)).toBe(90);
    const out = manualSuggestions(st, THU, NOW);
    expect(out.map((x) => x.id)).toEqual(["goal:PHYSICS"]);
    expect(out[0].subtitle).toContain("1h 30m left");
  });

  it("caps at 10 unique suggestions with valid durations (multiples of 5, >= 15)", () => {
    const st = makeState((s) => {
      s.tasks = Array.from({ length: 12 }, (_, i) =>
        makeTask({
          id: `t-${i}`,
          title: `Task ${i}`,
          due_at: `2026-11-${String(20 + (i % 9)).padStart(2, "0")}T23:59`,
          estimated_minutes: i === 0 ? 7 : 18 + i * 7,
        }),
      );
      s.buckets = [
        { key: SCHOOL, name: "School", target_hours: 0, logged_minutes: 0, week: THIS_WEEK, load: 3 },
        ...Array.from({ length: 6 }, (_, i) => ({
          key: `G${i}`,
          name: `Goal ${i}`,
          target_hours: 3,
          logged_minutes: 0,
          week: THIS_WEEK,
          load: 3,
        })),
      ];
    });

    const out = manualSuggestions(st, THU, NOW);
    expect(out).toHaveLength(10);
    expect(new Set(out.map((x) => x.id)).size).toBe(10);
    for (const item of out) {
      expect(item.minutes).toBeGreaterThanOrEqual(15);
      expect(item.minutes % 5).toBe(0);
    }
  });
});
