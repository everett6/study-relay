import { describe, expect, it } from "vitest";
import { findAutoSlot, freeWindows } from "../src/app/blocks";
import { Engine } from "../src/app/engine";
import { LLMClient } from "../src/ai/llmClient";
import { isDoTodayTask, plan } from "../src/core/schedule";
import { Store } from "../src/core/store";
import { fmtDate, parseLocal } from "../src/core/time";
import { defaultState, type Task } from "../src/core/types";

let seq = 0;
const nextId = () => `br-${++seq}`;

function makeTask(p: Partial<Task>): Task {
  return {
    id: p.id ?? `t-${++seq}`,
    source: "manual",
    course: "AP Physics C",
    title: "Problem set",
    category: "homework",
    task_type: "HW",
    cognitive_load: 3,
    llm_minutes: 0,
    estimated_minutes: 0,
    human_minutes: null,
    confidence: 0,
    recommended_45m_blocks: [],
    est_source: "heuristic",
    logged_minutes: 0,
    status: "open",
    ...p,
  };
}

describe("Board auto-estimate, do-today scheduling, auto-slot & Mon-Sun rotation", () => {
  it("auto-estimates and schedules immediately when adding a task, and detects today phrasing", () => {
    const now = new Date(2026, 11, 7, 15, 45); // Mon Dec 7 2026, 15:45
    const store = new Store(null, false);
    store.state = defaultState();
    const engine = new Engine(store, new LLMClient(), () => now);

    const task = makeTask({
      id: "task-today-phrase",
      title: "Physics lab writeup - need to do it today",
      course: "AP Physics C",
      due_at: "2026-12-10T23:59",
    });

    expect(isDoTodayTask(task, now)).toBe(true);
    engine.addTasks([task]);

    const saved = store.state.tasks.find((t) => t.id === "task-today-phrase")!;
    expect(saved.estimated_minutes).toBeGreaterThan(0);
    expect(saved.do_today).toBe(true);

    const blocks = store.state.blocks.filter((b) => b.task_id === "task-today-phrase");
    expect(blocks.length).toBeGreaterThan(0);
    for (const b of blocks) {
      expect(b.date).toBe("2026-12-07");
    }
  });

  it("squeezes do_today tasks into soft buffers when today is full but never into dinner, school, events or sleep", () => {
    const now = new Date(2026, 11, 7, 16, 0); // Mon Dec 7 2026, 16:00 (after-school buffer 15:30-16:15, dinner 19:00-20:30, sleep 22:30)
    const st = defaultState();
    for (const b of st.buckets) b.target_hours = 0;
    // Occupy the entire normal evening window except dinner & sleep
    st.blocks.push(
      {
        id: "lock-1",
        date: "2026-12-07",
        start: "2026-12-07T16:15",
        end: "2026-12-07T19:00",
        kind: "task",
        bucket: "SCHOOL",
        title: "Locked afternoon work",
        load: 3,
        quiet: true,
        locked: true,
        status: "planned",
      },
      {
        id: "lock-2",
        date: "2026-12-07",
        start: "2026-12-07T20:30",
        end: "2026-12-07T22:30",
        kind: "task",
        bucket: "SCHOOL",
        title: "Locked night work",
        load: 3,
        quiet: false,
        locked: true,
        status: "planned",
      },
    );
    st.tasks.push(
      makeTask({
        id: "must-today",
        title: "English reading check",
        course: "AP English",
        do_today: true,
        estimated_minutes: 30,
        human_minutes: 30,
      }),
    );

    const res = plan(st, now, { newId: nextId });
    const today = res.blocks.filter((b) => b.task_id === "must-today" && b.date === "2026-12-07");
    // Dinner (19:00-20:30) stays protected even when today is full; the only soft gap left is
    // the 15-min after-school buffer, so the rest is flagged at risk instead of eating dinner.
    for (const b of today) expect(b.end <= "2026-12-07T19:00" || b.start >= "2026-12-07T20:30").toBe(true);
    expect(today.every((b) => b.start >= "2026-12-07T16:00" && b.end <= "2026-12-07T16:15")).toBe(true);
  });

  it("auto-places a block by duration via findAutoSlot & engine.addAutoBlock without start/end", () => {
    const now = new Date(2026, 11, 8, 15, 30); // Tue Dec 8 2026, 15:30
    const st = defaultState();
    for (const b of st.buckets) b.target_hours = 0;
    st.events.push({
      id: "ev-afternoon",
      kind: "event",
      title: "Club meeting",
      start: "2026-12-08T16:15",
      end: "2026-12-08T17:15",
    });

    const slot = findAutoSlot(st, "2026-12-08", 45, { goal: "PHYSICS", now });
    expect("error" in slot).toBe(false);
    if (!("error" in slot)) {
      // Event 16:15-17:15 (+30m prep = 15:45-16:15), dinner 19:00-20:30 -> best free gap starts at 17:15
      expect(slot.start).toBe("17:15");
      expect(slot.end).toBe("18:00");
    }

    const store = new Store(null, false);
    store.state = st;
    const engine = new Engine(store, new LLMClient(), () => now);
    const err = engine.addAutoBlock({ kind: "study", goal: "PHYSICS", dates: ["2026-12-08"], durationMin: 45 });
    expect(err).toBeNull();
    const added = store.state.blocks.find((b) => b.bucket === "PHYSICS" && b.locked);
    expect(added).toBeTruthy();
    expect(added!.start).toBe("2026-12-08T17:15");
    expect(added!.end).toBe("2026-12-08T18:00");

    const wins = freeWindows(store.state, "2026-12-08", now);
    expect(wins.length).toBeGreaterThan(0);
    expect(wins[0].start).toBe("18:00");
    expect(wins[0].minutes).toBeGreaterThanOrEqual(45);
  });

  it("applies Mon-Sun rotation: Thursday shares Physics & Synopsys Project, Friday=AIME Review, Saturday=Synopsys Project, Sunday=AIME+half HW", () => {
    const now = new Date(2026, 11, 7, 14, 0); // Mon Dec 7 2026 -> horizon Dec 7..13 (Mon..Sun)
    const st = defaultState();
    st.rules.goal_days = {
      USAAIO: [1],
      PHYSICS: [2, 4],
      RESEARCH: [4, 6],
      AIME: [3, 5, 7],
    };
    st.rules.day_focus = {
      "1": "USAAIO + finish Think Academy AIME HW",
      "2": "Physics",
      "3": "Think Academy AIME Class",
      "4": "Physics & Project",
      "5": "AIME Review",
      "6": "Synopsys Project",
      "7": "AIME & half HW",
    };
    for (const b of st.buckets) {
      if (b.key === "ACT") b.target_hours = 0;
      if (b.key === "USAAIO") b.target_hours = 2;
      if (b.key === "PHYSICS") b.target_hours = 2;
      if (b.key === "RESEARCH") b.target_hours = 3;
      if (b.key === "AIME") b.target_hours = 4.5;
    }
    // Big non-urgent homework due Sunday evening so it spreads Thu-Sun while reserving Friday AIME Review & half Sunday AIME!
    st.tasks.push(
      makeTask({
        id: "huge-hw",
        title: "Long History Essay Draft",
        course: "AP US History",
        due_at: fmtDate(parseLocal("2026-12-13T23:59")) + "T23:59",
        estimated_minutes: 300,
        human_minutes: 300,
      }),
    );

    const res = plan(st, now, { newId: nextId });
    const bucketsOn = (date: string, key: string) => res.blocks.filter((b) => b.date === date && b.bucket === key);

    // Mon Dec 7: USAAIO
    expect(bucketsOn("2026-12-07", "USAAIO").length).toBeGreaterThan(0);
    // Tue Dec 8: Physics
    expect(bucketsOn("2026-12-08", "PHYSICS").length).toBeGreaterThan(0);
    // Thu Dec 10: Both PHYSICS and RESEARCH (titled "Synopsys Project")
    expect(bucketsOn("2026-12-10", "PHYSICS").length).toBeGreaterThan(0);
    const thuResearch = bucketsOn("2026-12-10", "RESEARCH");
    expect(thuResearch.length).toBeGreaterThan(0);
    expect(thuResearch[0].title).toBe("Synopsys Project");
    // Fri Dec 11: AIME titled "AIME Review"
    const friAime = bucketsOn("2026-12-11", "AIME");
    expect(friAime.length).toBeGreaterThan(0);
    expect(friAime[0].title).toBe("AIME Review");
    // Sat Dec 12: RESEARCH titled "Synopsys Project"
    const satResearch = bucketsOn("2026-12-12", "RESEARCH");
    expect(satResearch.length).toBeGreaterThan(0);
    expect(satResearch[0].title).toBe("Synopsys Project");
    // Sun Dec 13: has BOTH AIME and homework
    expect(bucketsOn("2026-12-13", "AIME").length).toBeGreaterThan(0);
    expect(res.blocks.filter((b) => b.date === "2026-12-13" && b.task_id === "huge-hw").length).toBeGreaterThan(0);
  });
});
