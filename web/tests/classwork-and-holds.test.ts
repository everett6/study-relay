import { describe, expect, it } from "vitest";
import { checkRange } from "../src/app/blocks";
import { Engine } from "../src/app/engine";
import { LLMClient, planLines, relevantTasks } from "../src/ai/llmClient";
import { classworkProb, rankClasswork } from "../src/core/matrix";
import { isHiddenHold, freeIntervals, plan, validateBlock } from "../src/core/schedule";
import { parseLocal } from "../src/core/time";
import { Store } from "../src/core/store";
import { defaultState, SCHOOL, type Block, type Task } from "../src/core/types";

const NOW = new Date(2026, 11, 5, 10, 0); // Sat Dec 5 2026, 10 AM
const task = (id: string, over: Partial<Task> = {}): Task => ({
  id,
  source: "manual",
  course: "English 1A",
  title: id,
  category: "homework",
  task_type: "HW",
  due_at: "2026-12-08T23:59",
  cognitive_load: 3,
  llm_minutes: 60,
  estimated_minutes: 60,
  human_minutes: null,
  confidence: 0.6,
  recommended_45m_blocks: [45, 15],
  est_source: "heuristic",
  logged_minutes: 0,
  status: "open",
  ...over,
});

describe("classwork vs homework probability & matrix", () => {
  it("scores in-class / poem / school-hours work higher than AIME homework and exams", () => {
    const r = defaultState().rules;
    const poem = task("poem", {
      course: "English 1A",
      title: "I am Poem — draft, revise, and rehearse",
      category: "project",
      task_type: "Project",
      due_at: "2026-12-14T11:00",
    });
    const aimeHw = task("aime", {
      course: "AIME",
      title: "AIME Class Homework",
      due_at: "2026-12-09T18:00",
    });
    const finalExam = task("exam", {
      course: "Precalculus/AP",
      title: "Final exam review",
      category: "test",
      task_type: "Exam",
      due_at: "2026-12-16T23:59",
    });
    const pPoem = classworkProb(poem, r);
    const pAime = classworkProb(aimeHw, r);
    const pExam = classworkProb(finalExam, r);
    expect(pPoem.prob).toBeGreaterThan(0.7);
    expect(pAime.prob).toBeLessThan(0.2);
    expect(pExam.prob).toBeLessThan(0.2);

    const ranked = rankClasswork({ tasks: [aimeHw, finalExam, poem], grades: [], flags: [], rules: r }, NOW);
    expect(ranked[0].task.id).toBe("poem");
    expect(["check-class", "skip-home"]).toContain(ranked[0].quad);
  });

  it("skips confirmed classwork in planner, flags, and toggles cleanly via engine and chat", async () => {
    const st = defaultState();
    st.buckets = [];
    const poem = task("poem", {
      course: "English 1A",
      title: "I am Poem — draft, revise, and rehearse",
      due_at: "2026-12-06T23:59",
      estimated_minutes: 120,
    });
    st.tasks = [poem];
    const before = plan(st, NOW, { newId: () => "b1" });
    expect(before.blocks.some((b) => b.task_id === "poem")).toBe(true);

    const store = new Store(null, false);
    store.state = st;
    const engine = new Engine(store, new LLMClient(), () => NOW);
    engine.replan();
    expect(store.state.blocks.some((b) => b.task_id === "poem")).toBe(true);

    const reply = await engine.run("the I am Poem is classwork");
    expect(reply.map((x) => x.text).join(" ")).toMatch(/classwork/i);
    expect(store.state.tasks[0].work_mode).toBe("classwork");
    expect(store.state.blocks.some((b) => b.task_id === "poem")).toBe(false);
    expect(store.state.meta.at_risk?.some((a) => a.task_id === "poem")).toBe(false);
    expect(relevantTasks(store.state, "what about my poem", NOW)).toContain("Classwork");
  });

  it("applyClassworkThreshold selects tasks by probability cutoff", () => {
    const store = new Store(null, false);
    const st = defaultState();
    st.buckets = [];
    st.tasks = [
      task("cw", { course: "English 1A", title: "In-class Socratic Seminar Activity", due_at: "2026-12-08T11:30", estimated_minutes: 30 }),
      task("hw", { course: "Precalculus/AP", title: "Chapter 8 Homework #1-20", due_at: "2026-12-08T23:59", estimated_minutes: 45 }),
    ];
    store.state = st;
    const engine = new Engine(store, new LLMClient(), () => NOW);
    const res = engine.applyClassworkThreshold(0.6, true);
    expect(res).toEqual({ classwork: 1, homework: 1 });
    expect(store.state.tasks.find((t) => t.id === "cw")?.work_mode).toBe("classwork");
    expect(store.state.tasks.find((t) => t.id === "hw")?.work_mode).toBe("homework");
    expect(store.state.blocks.some((b) => b.task_id === "cw")).toBe(false);
  });
});

describe("hidden removed/skipped slot holds (aesthetic removal)", () => {
  it("ignores Removed block, Skipped block, and Late start in UI/validation/planLines while keeping slots open for re-adding", () => {
    const st = defaultState();
    st.buckets = [];
    const day = "2026-12-05";
    st.events = [
      { id: "cut-1", title: "Removed block", kind: "blackout", start: `${day}T15:00`, end: `${day}T15:45` },
      { id: "skip-1", title: "Skipped block", kind: "blackout", start: `${day}T16:00`, end: `${day}T16:35` },
      { id: "late-1", title: "Late start", kind: "blackout", start: `${day}T08:00`, end: `${day}T09:30` },
      { id: "phys-1", title: "Physics Class", kind: "blackout", start: `${day}T17:00`, end: `${day}T18:00` },
    ];
    expect(isHiddenHold(st.events[0])).toBe(true);
    expect(isHiddenHold(st.events[1])).toBe(true);
    expect(isHiddenHold(st.events[2])).toBe(true);
    expect(isHiddenHold(st.events[3])).toBe(false);

    expect(validateBlock(st.rules, st.events, `${day}T15:00`, `${day}T15:45`)).toBeNull();
    expect(checkRange(st, day, "15:00", "15:45").overlaps).toEqual([]);
    expect(checkRange(st, day, "17:00", "17:45").overlaps).toEqual(["Physics Class"]);

    const lines = planLines(st, NOW, 1);
    expect(lines).not.toContain("Removed block");
    expect(lines).not.toContain("Skipped block");
    expect(lines).not.toContain("Late start");
    expect(lines).toContain("Physics Class");

    const store = new Store(null, false);
    store.state = st;
    const engine = new Engine(store, new LLMClient(), () => NOW);
    expect(engine.previewMoveConflict("missing", day, "15:00")).toBeNull();
    expect(engine.addBlock({ kind: "study", title: "AIME Practice", dates: [day], start: "15:00", end: "15:45" })).toBeNull();
    expect(store.state.events.some((e) => e.id === "cut-1")).toBe(false);

    // Legacy Removed/Skipped holds must NOT eat freeIntervals (real classes like Physics stay blocked)
    const free = freeIntervals(st.rules, parseLocal(`${day}T00:00`), [
      { id: "cut-2", title: "Removed block", kind: "blackout", start: `${day}T15:00`, end: `${day}T15:45` },
      { id: "skip-2", title: "Skipped block", kind: "blackout", start: `${day}T16:00`, end: `${day}T16:35` },
      { id: "phys-2", title: "Physics Class", kind: "blackout", start: `${day}T17:00`, end: `${day}T18:00` },
    ], []);
    expect(free.some((iv) => iv.s <= parseLocal(`${day}T15:00`) && iv.e >= parseLocal(`${day}T16:45`))).toBe(true);
    expect(free.some((iv) => iv.s < parseLocal(`${day}T18:00`) && iv.e > parseLocal(`${day}T17:00`))).toBe(false);
  });

  it("removeBlock/remove_block leave freed slots open and plan_work can override dinner while protecting Spanish/ThinkAcademy", async () => {
    const sun = new Date(2026, 11, 6, 13, 0); // Sun Dec 6 2026, 1:00 PM
    const st = defaultState();
    st.buckets = st.buckets.filter((b) => b.key === "AIME" || b.key === "USAAIO" || b.key === "PHYSICS").map((b) => ({ ...b, target_hours: 0 }));
    st.events = [
      { id: "span", title: "Spanish Class", kind: "blackout", start: "2026-12-06T10:30", end: "2026-12-06T11:30" },
      { id: "ta", title: "ThinkAcademy Class", kind: "blackout", start: "2026-12-09T17:30", end: "2026-12-09T21:30" },
    ];
    st.blocks = [
      { id: "b1", date: "2026-12-06", start: "2026-12-06T13:00", end: "2026-12-06T18:45", kind: "task", bucket: SCHOOL, title: "Pinned Afternoon", load: 3, quiet: false, locked: true, status: "planned" },
      { id: "b2", date: "2026-12-06", start: "2026-12-06T20:00", end: "2026-12-06T22:00", kind: "task", bucket: SCHOOL, title: "Pinned Late", load: 3, quiet: false, locked: true, status: "planned" },
    ];
    const store = new Store(null, false);
    store.state = st;
    const engine = new Engine(store, new LLMClient(), () => sun);

    // Removing b2 must not inject any "Removed block" / "Skipped block" hold
    engine.removeBlock("b2");
    expect(store.state.events.some((e) => /removed block|skipped block/i.test(e.title))).toBe(false);

    // Re-pin 20:00-22:00 so ONLY dinner (19:00-20:00) is open on Sunday; explicit plan_work can override dinner recommendation
    store.update((s) => {
      s.blocks.push({ id: "b2b", date: "2026-12-06", start: "2026-12-06T20:00", end: "2026-12-06T22:00", kind: "task", bucket: SCHOOL, title: "Pinned Late", load: 3, quiet: false, locked: true, status: "planned" });
    });
    const res = await engine.apply({ tool: "plan_work", args: { items: [{ what: "AIME", minutes: 45 }], date: "2026-12-06", override: true } }, "override and put AIME today", sun);
    expect(res.text).toMatch(/On your calendar:/);
    expect(res.text).toMatch(/6:55 PM–7:40 PM/);
    expect(res.text).toMatch(/recommendation/i);

    // move_block without explicit window searches evening too when afternoon is full
    store.update((s) => {
      s.blocks = s.blocks.filter((b) => b.id !== "b2b");
      s.blocks.push({ id: "mon-phy", date: "2026-12-07", start: "2026-12-07T16:00", end: "2026-12-07T16:45", kind: "bucket", bucket: "PHYSICS", title: "Physics / Extra STEM", load: 3, quiet: false, locked: true, status: "planned" });
    });
    const moveRes = await engine.apply({ tool: "move_block", args: { target: "PHYSICS", from_date: "2026-12-07", to_date: "2026-12-06" } }, "move physics to Sunday", sun);
    expect(moveRes).toEqual({ tone: "ok", text: expect.stringMatching(/8:00 PM|8:30 PM|20:/) });

    // Hard events like ThinkAcademy on Wed 17:30-21:30 must NEVER be overridden
    const wedRes = await engine.apply({ tool: "plan_work", args: { items: [{ what: "USAAIO", minutes: 60 }], date: "2026-12-09", window: "evening", override: true } }, "override put USAAIO Wed evening", sun);
    const wedUsaaio = store.state.blocks.filter((b) => b.date === "2026-12-09" && b.bucket === "USAAIO" && b.start < "2026-12-09T21:30" && b.end > "2026-12-09T17:30");
    expect(wedUsaaio).toEqual([]);
    void wedRes;
  });
});

describe("done/deleted tasks free future slots on the spot", () => {
  const PM = new Date(2026, 11, 5, 15, 0); // Sat Dec 5 2026, 3 PM
  const blk = (id: string, over: Partial<Block> = {}): Block => ({
    id, date: "2026-12-05", start: "2026-12-05T15:00", end: "2026-12-05T16:00", kind: "task",
    bucket: SCHOOL, title: id, load: 3, quiet: false, locked: false, status: "planned", ...over,
  });
  // `poem` holds the early evening (one locked slot, one not) plus a finished morning block;
  // `physics` is the next open task waiting for time.
  const setup = () => {
    const st = defaultState();
    st.buckets = [];
    st.rules = { ...st.rules, quiet_weekend: [], quiet_weekday: [] };
    st.tasks = [
      task("poem", { title: "Poem", due_at: "2026-12-06T23:59", estimated_minutes: 60 }),
      task("physics", { title: "Physics worksheet", course: "Precalculus/AP", due_at: "2026-12-07T23:59", estimated_minutes: 60 }),
    ];
    st.blocks = [
      blk("past-done", { task_id: "poem", title: "English 1A: Poem", start: "2026-12-05T09:00", end: "2026-12-05T09:30", status: "done" }),
      blk("future-locked", { task_id: "poem", title: "English 1A: Poem", start: "2026-12-05T15:00", end: "2026-12-05T16:00", locked: true }),
      blk("future-open", { task_id: "poem", title: "English 1A: Poem", start: "2026-12-05T16:15", end: "2026-12-05T17:00" }),
    ];
    const store = new Store(null, false);
    store.state = st;
    return { store, engine: new Engine(store, new LLMClient(), () => PM) };
  };

  it("engine.markDone frees future planned slots (even locked ones) and reassigns them, keeping done history", () => {
    const { store, engine } = setup();
    engine.markDone("poem");
    const blocks = store.state.blocks;
    expect(blocks.some((b) => b.id === "past-done" && b.status === "done")).toBe(true);
    expect(blocks.some((b) => b.task_id === "poem" && b.status === "planned")).toBe(false);
    const reassigned = blocks.filter((b) => b.task_id === "physics" && b.status === "planned" && parseLocal(b.end) > PM);
    expect(reassigned.length).toBeGreaterThan(0);
    expect(reassigned.some((b) => b.start === "2026-12-05T15:00")).toBe(true); // took the freed locked slot
  });

  it("chat mark_done frees future slots on the spot and names what moved in", async () => {
    const { store, engine } = setup();
    const reply = await engine.apply({ tool: "mark_done", args: { task_query: "poem" } }, "mark the poem as done", PM);
    expect(reply.text).toMatch(/done/i);
    const blocks = store.state.blocks;
    expect(blocks.some((b) => b.task_id === "poem" && b.status === "planned")).toBe(false);
    expect(blocks.some((b) => b.task_id === "physics" && b.status === "planned" && b.start === "2026-12-05T15:00")).toBe(true);
    expect(reply.text).toMatch(/Physics/i); // the freed slot was filled on the spot
  });

  it("chat delete_task drops only planned blocks (done history kept) and reassigns freed time", async () => {
    const { store, engine } = setup();
    const reply = await engine.apply({ tool: "delete_task", args: { task_query: "poem" } }, "delete the poem assignment", PM);
    expect(reply.text).toMatch(/deleted/i);
    const blocks = store.state.blocks;
    expect(blocks.some((b) => b.id === "past-done" && b.status === "done")).toBe(true);
    expect(blocks.some((b) => b.task_id === "poem" && b.status === "planned")).toBe(false);
    expect(blocks.some((b) => b.task_id === "physics" && b.status === "planned" && b.start === "2026-12-05T15:00")).toBe(true);
  });

  it("setTaskWorkMode and applyClassworkThreshold free even locked slots on the spot", () => {
    // marking a pinned task classwork hands its locked slot to the next open task
    const a = setup();
    a.engine.setTaskWorkMode("poem", "classwork");
    const ab = a.store.state.blocks;
    expect(ab.some((b) => b.task_id === "poem" && b.status === "planned")).toBe(false);
    expect(ab.some((b) => b.task_id === "physics" && b.status === "planned" && b.start === "2026-12-05T15:00")).toBe(true);

    // the probability-matrix path frees the pinned slot the same way
    const { store, engine } = setup();
    store.state.tasks = [
      task("cw", { title: "In-class Socratic Seminar Activity", due_at: "2026-12-08T11:30", estimated_minutes: 30 }),
      task("physics", { title: "Physics worksheet", course: "Precalculus/AP", due_at: "2026-12-07T23:59", estimated_minutes: 60 }),
    ];
    store.state.blocks = [blk("pinned-cw", { task_id: "cw", title: "English 1A: In-class Socratic Seminar Activity", locked: true })];
    const res = engine.applyClassworkThreshold(0.6, true);
    expect(res).toEqual({ classwork: 1, homework: 1 });
    const blocks = store.state.blocks;
    expect(blocks.some((b) => b.task_id === "cw" && b.status === "planned")).toBe(false);
    expect(blocks.some((b) => b.task_id === "physics" && b.status === "planned" && b.start === "2026-12-05T15:00")).toBe(true);
  });
});
