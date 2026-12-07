import { describe, expect, it } from "vitest";
import { Store } from "../src/core/store";
import { defaultState, SCHOOL, type Task } from "../src/core/types";
import { buildDefaultSubtimers, Engine, ensureThinkAcademyWeeklyHomework } from "../src/app/engine";
import { LLMClient } from "../src/ai/llmClient";

function makeTask(over: Partial<Task> = {}): Task {
  return {
    id: "t1",
    source: "manual",
    course: "AIME",
    title: "Think Academy Week 1",
    category: "homework",
    task_type: "HW",
    due_at: "2026-12-09T17:30",
    cognitive_load: 5,
    llm_minutes: 90,
    estimated_minutes: 90,
    confidence: 0.9,
    recommended_45m_blocks: [45, 45],
    est_source: "human",
    logged_minutes: 0,
    status: "open",
    ...over,
  };
}

function setup(start = new Date(2026, 11, 6, 15, 0, 0)) {
  let now = new Date(start.getTime());
  const store = new Store(null, false);
  store.state = defaultState();
  const engine = new Engine(store, new LLMClient(), () => new Date(now.getTime()));
  const advance = (sec: number) => {
    now = new Date(now.getTime() + sec * 1000);
  };
  return { store, engine, advance, getNow: () => new Date(now.getTime()) };
}

describe("buildDefaultSubtimers", () => {
  it("creates one subtimer per task step (capped at 32 chars)", () => {
    let i = 0;
    const task = makeTask({
      steps: [
        { title: "Read problem statement and draw diagram carefully", minutes: 15, load: 4 },
        { title: "Solve part B", minutes: 30, load: 5 },
      ],
    });
    const subs = buildDefaultSubtimers(task.title, "AIME", task, () => `s${++i}`);
    expect(subs.map((s) => s.label)).toEqual([
      "Read problem statement and draw ",
      "Solve part B",
    ]);
    expect(subs.every((s) => s.state === "idle" && s.elapsed_sec === 0 && s.status === "open")).toBe(true);
  });

  it("parses #a-#b problem ranges and N problems counts between 1 and 15", () => {
    const range = buildDefaultSubtimers("Problems #6–#10", "AIME");
    expect(range.map((s) => s.label)).toEqual(["#6", "#7", "#8", "#9", "#10"]);

    const count = buildDefaultSubtimers("8 problems worksheet", SCHOOL);
    expect(count.map((s) => s.label)).toEqual(["#1", "#2", "#3", "#4", "#5", "#6", "#7", "#8"]);

    const outOfRange = buildDefaultSubtimers("20 problems drill", "AIME");
    expect(outOfRange.map((s) => s.label)).toEqual(["#1", "#2", "#3", "#4", "#5"]);
  });

  it("defaults to 5 subtimers (#1..#5) for both AIME and general sessions", () => {
    expect(buildDefaultSubtimers("AIME", "AIME").map((s) => s.label)).toEqual(["#1", "#2", "#3", "#4", "#5"]);
    expect(buildDefaultSubtimers("USAAIO Day 5", "USAAIO").map((s) => s.label)).toEqual(["#1", "#2", "#3", "#4", "#5"]);
  });
});

describe("Engine subtimer orchestration", () => {
  it("initializes subtimers on timerStart with #1 running", () => {
    const { store, engine, getNow } = setup();
    engine.timerStart({ bucket: "AIME", minutes: 45 });
    const t = store.state.timer;
    expect(t.state).toBe("running");
    expect(t.subtimers).toHaveLength(5);
    expect(t.active_subtimer_id).toBe(t.subtimers![0].id);
    expect(t.subtimers![0]).toMatchObject({
      label: "#1",
      state: "running",
      elapsed_sec: 0,
      started_at: getNow().toISOString(),
      status: "open",
    });
    expect(t.subtimers!.slice(1).every((s) => s.state === "idle")).toBe(true);
  });

  it("enforces mutual exclusion on subtimerSelect and accumulates elapsed time", () => {
    const { store, engine, advance } = setup();
    engine.timerStart({ bucket: "AIME" });
    const subs = store.state.timer.subtimers!;
    const id1 = subs[0].id;
    const id3 = subs[2].id;

    advance(90);
    engine.subtimerSelect(id3);

    const updated = store.state.timer.subtimers!;
    expect(store.state.timer.active_subtimer_id).toBe(id3);
    expect(updated[0]).toMatchObject({ id: id1, state: "paused", elapsed_sec: 90 });
    expect(updated[0].started_at).toBeUndefined();
    expect(updated[2].state).toBe("running");
    expect(updated[2].started_at).toBeDefined();

    advance(45);
    expect(engine.subtimerElapsed(updated[2])).toBe(45);
    expect(updated.filter((s) => s.state === "running")).toHaveLength(1);
  });

  it("preserves subtimer elapsed time across timerPause and timerResume", () => {
    const { store, engine, advance } = setup();
    engine.timerStart({ bucket: "PHYSICS" });
    const id2 = store.state.timer.subtimers![1].id;

    advance(30);
    engine.subtimerSelect(id2);
    advance(120);

    engine.timerPause();
    expect(store.state.timer.state).toBe("paused");
    expect(store.state.timer.subtimers![1]).toMatchObject({ state: "paused", elapsed_sec: 120 });
    expect(store.state.timer.subtimers![1].started_at).toBeUndefined();

    // Time passing while paused must not inflate subtimer
    advance(600);
    expect(engine.subtimerElapsed(store.state.timer.subtimers![1])).toBe(120);

    engine.timerResume();
    expect(store.state.timer.state).toBe("running");
    expect(store.state.timer.active_subtimer_id).toBe(id2);
    expect(store.state.timer.subtimers![1].state).toBe("running");
    advance(15);
    expect(engine.subtimerElapsed(store.state.timer.subtimers![1])).toBe(135);
  });

  it("resumes main timer when subtimerToggle starts a subtimer while paused", () => {
    const { store, engine, advance } = setup();
    engine.timerStart({ bucket: "AIME" });
    const id1 = store.state.timer.subtimers![0].id;
    const id2 = store.state.timer.subtimers![1].id;

    advance(25);
    engine.timerPause();
    expect(store.state.timer.state).toBe("paused");

    engine.subtimerToggle(id2);
    expect(store.state.timer.state).toBe("running");
    expect(store.state.timer.active_subtimer_id).toBe(id2);
    expect(store.state.timer.subtimers![1].state).toBe("running");

    advance(10);
    engine.subtimerToggle(id2);
    expect(store.state.timer.subtimers![1]).toMatchObject({ state: "paused", elapsed_sec: 10 });
    expect(store.state.timer.subtimers![0].elapsed_sec).toBe(25);
    void id1;
  });

  it("subtimerNext marks current solved/review and starts the next non-done problem", () => {
    const { store, engine, advance } = setup();
    engine.timerStart({ bucket: "AIME" });
    const subs = store.state.timer.subtimers!;

    advance(60);
    engine.subtimerNext("solved");
    expect(subs[0]).toMatchObject({ state: "done", status: "solved", elapsed_sec: 60 });
    expect(subs[0].started_at).toBeUndefined();
    expect(store.state.timer.active_subtimer_id).toBe(subs[1].id);
    expect(subs[1].state).toBe("running");

    advance(40);
    engine.subtimerNext("review");
    expect(subs[1]).toMatchObject({ state: "done", status: "review", elapsed_sec: 40 });
    expect(store.state.timer.active_subtimer_id).toBe(subs[2].id);

    // Finish remaining 3..5; when all done, stay on last without auto-adding
    engine.subtimerNext("solved");
    engine.subtimerNext("solved");
    engine.subtimerNext("solved");
    expect(store.state.timer.subtimers).toHaveLength(5);
    expect(store.state.timer.active_subtimer_id).toBe(subs[4].id);
    expect(subs[4].state).toBe("done");
  });

  it("supports subtimerMark, subtimerRename, subtimerAdd, and subtimerReset", () => {
    const { store, engine, advance } = setup();
    engine.timerStart({ bucket: "AIME" });
    const first = store.state.timer.subtimers![0];

    // Mark done via next, then reopen via subtimerMark("open")
    advance(50);
    engine.subtimerNext("solved");
    expect(first.state).toBe("done");
    engine.subtimerMark(first.id, "open");
    expect(first).toMatchObject({ status: "open", state: "paused" });

    // Rename: trims & caps at 40 chars; blank falls back to #N
    engine.subtimerRename(first.id, "  CRT Remainder #1   with a super long suffix exceeding forty chars ");
    expect(first.label).toBe("CRT Remainder #1   with a super long suf");
    expect(first.label.length).toBe(40);
    engine.subtimerRename(first.id, "   ");
    expect(first.label).toBe("#1");

    // Add subtimer #6 and start it
    const addedId = engine.subtimerAdd();
    expect(store.state.timer.subtimers).toHaveLength(6);
    const added = store.state.timer.subtimers!.find((s) => s.id === addedId)!;
    expect(added.label).toBe("#6");
    expect(added.state).toBe("running");
    expect(store.state.timer.active_subtimer_id).toBe(addedId);

    // Reset running subtimer: zeroes elapsed, resets status, restarts started_at
    advance(75);
    engine.subtimerMark(addedId, "review");
    engine.subtimerReset(addedId);
    expect(added).toMatchObject({ elapsed_sec: 0, status: "open", state: "running" });
    expect(added.started_at).toBeDefined();
  });

  it("finishSession freezes all subtimers and saves splits onto the pushed Session", () => {
    const { store, engine, advance } = setup();
    engine.timerStart({ bucket: "AIME", minutes: 45 });
    const subs = store.state.timer.subtimers!;

    advance(120);
    engine.subtimerNext("solved");
    advance(180);
    engine.subtimerMark(subs[1].id, "review");
    engine.finishSession({ energy: "high", outcome: "done", confidence: 2, note: "Good pace" });

    expect(store.state.timer).toEqual({ state: "idle", elapsed_sec: 0 });
    const lastSession = store.state.sessions[store.state.sessions.length - 1];
    expect(lastSession.actual_min).toBe(5);
    expect(lastSession.subtimers).toHaveLength(5);
    expect(lastSession.subtimers![0]).toMatchObject({ label: "#1", state: "done", status: "solved", elapsed_sec: 120 });
    expect(lastSession.subtimers![1]).toMatchObject({ label: "#2", state: "paused", status: "review", elapsed_sec: 180 });
    expect(lastSession.subtimers!.every((s) => s.started_at === undefined && s.state !== "running")).toBe(true);
  });
});

describe("ensureThinkAcademyWeeklyHomework", () => {
  it("creates weekly Think Academy homework when class event is within 7 days and leaves existing open tasks untouched", () => {
    const st = defaultState();
    const sun = new Date(2026, 11, 6, 13, 0); // Sun Dec 6, 2026
    st.events.push({
      id: "ta-wed",
      title: "ThinkAcademy Class",
      kind: "blackout",
      start: "2026-12-09T17:30",
      end: "2026-12-09T21:30",
    });

    expect(ensureThinkAcademyWeeklyHomework(st, sun)).toBe(true);
    const created = st.tasks.find((t) => t.course === "AIME");
    expect(created).toMatchObject({
      course: "AIME",
      title: "Think Academy AIME Homework (10 problems: 2×5 spaced)",
      estimated_minutes: 90,
      priority: "high",
      due_at: "2026-12-09T17:30",
      status: "open",
    });

    // Idempotent when already present
    expect(ensureThinkAcademyWeeklyHomework(st, sun)).toBe(false);
    expect(st.tasks).toHaveLength(1);

    // Leaves an existing open AIME Class Homework untouched
    const st2 = defaultState();
    st2.events.push(st.events[0]);
    st2.tasks.push(makeTask({ id: "custom-aime", title: "AIME Class Homework", estimated_minutes: 75 }));
    expect(ensureThinkAcademyWeeklyHomework(st2, sun)).toBe(false);
    expect(st2.tasks).toHaveLength(1);
    expect(st2.tasks[0].estimated_minutes).toBe(75);
  });

  it("rolls over to next week's ThinkAcademy class and triggers cleanly via afterSync", () => {
    const st = defaultState();
    st.events.push(
      { id: "ta-1", title: "ThinkAcademy Class", kind: "blackout", start: "2026-12-09T17:30", end: "2026-12-09T21:30" },
      { id: "ta-2", title: "ThinkAcademy Class", kind: "blackout", start: "2026-12-16T17:30", end: "2026-12-16T21:30" },
    );

    // On Dec 6, creates W50 task (Dec 9), not W51 (Dec 16 is 10 days away)
    let now = new Date(2026, 11, 6, 13, 0);
    const store = new Store(null, false);
    store.state = st;
    const engine = new Engine(store, new LLMClient(), () => now);
    engine.afterSync();
    expect(store.state.tasks.map((t) => t.due_at)).toEqual(["2026-12-09T17:30"]);

    // Mark Dec 9 task done and advance to Dec 10 -> rolls over and creates Dec 16 task
    store.state.tasks[0].status = "done";
    now = new Date(2026, 11, 10, 16, 0);
    engine.afterSync();
    expect(store.state.tasks.map((t) => [t.due_at, t.status])).toEqual([
      ["2026-12-09T17:30", "done"],
      ["2026-12-16T17:30", "open"],
    ]);
  });
});
