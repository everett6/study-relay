// Regression tests for the planner/sync audit fixes (fix-planner-sync):
// time parsing, store put_sent/offline handling, canvas merge/sync, schedule
// in-progress crediting + Tier-2 windows + dinner, blocks/planWork slots,
// matrix/grades/undo filtering.
import { afterEach, describe, expect, it } from "vitest";
import { parseLocal, fmtLocal, fmtDate } from "../src/core/time";
import { Store, kvGet, kvSet, type Transport } from "../src/core/store";
import { mergeTasks, parseICS, syncCanvas, type Fetcher } from "../src/core/canvas";
import { dinnerStart, isDoTodayTask, plan, splitChunks, validateBlock } from "../src/core/schedule";
import { nextFreeSlotForBlock, findAutoSlot } from "../src/app/blocks";
import { Engine, planKey } from "../src/app/engine";
import { LLMClient } from "../src/ai/llmClient";
import { schedulePieces } from "../src/app/planWork";
import { rankClasswork, rankTasksWithOptions, taskSignals } from "../src/core/matrix";
import { gradeTrend, matchCourse, recordGrades, subjectFocus } from "../src/core/grades";
import { undoInto } from "../src/core/undo";
import { buildStudyGraph, computeBottlenecks, type StudyGraph, type StudyNode } from "../src/core/studyGraph";
import { defaultState, type State, type Task } from "../src/core/types";

const task = (p: Partial<Task>): Task => ({
  id: p.id ?? "t1", source: "manual", course: "Math", title: "HW", category: "homework",
  task_type: "HW", cognitive_load: 3, llm_minutes: 45, estimated_minutes: 45, confidence: 0.5,
  recommended_45m_blocks: [], est_source: "heuristic", logged_minutes: 0, status: "open", ...p,
} as Task);

describe("time.parseLocal zone handling", () => {
  it("treats trailing Z as an absolute instant, not local wall-clock", () => {
    // 2026-11-19T07:59Z is 2026-11-18 23:59 in America/Los_Angeles (PST, UTC-8).
    const d = parseLocal("2026-11-19T07:59:00Z");
    expect(fmtLocal(d)).toBe("2026-11-18T23:59");
  });
  it("treats ±HH:MM offsets as absolute instants", () => {
    expect(fmtLocal(parseLocal("2026-11-19T07:59:00+02:00"))).toBe("2026-11-18T21:59");
    expect(fmtLocal(parseLocal("2026-11-19T07:59:00-08:00"))).toBe("2026-11-19T07:59");
  });
  it("still parses plain local strings as wall-clock", () => {
    expect(fmtLocal(parseLocal("2026-11-19T07:59"))).toBe("2026-11-19T07:59");
  });
});

describe("canvas merge/sync", () => {
  it("never reopens a locally-done task just because Canvas hasn't marked it submitted", () => {
    const done = task({ id: "canvas-1", source: "canvas", status: "done" });
    const incoming = task({ id: "canvas-1", source: "canvas", status: "open" });
    const r = mergeTasks([done], [incoming], []);
    expect(r.tasks[0].status).toBe("done");
  });
  it("still closes open tasks Canvas reports submitted", () => {
    const open = task({ id: "canvas-2", source: "canvas", status: "open" });
    const r = mergeTasks([open], [], ["canvas-2"]);
    expect(r.tasks[0].status).toBe("done");
  });
  it("syncCanvas continues past a single-course past-bucket failure and throws when every course fails", async () => {
    const courses = [{ id: 1, name: "Math" }, { id: 2, name: "Biology" }];
    const f: Fetcher = async (body) => {
      const path = body.path ?? "";
      if (path.startsWith("/api/v1/courses?")) return { status: 200, json: courses, text: "", next: null };
      if (path.includes("/courses/1/assignments") && path.includes("bucket=past")) return { status: 403, json: null, text: "", next: null };
      if (path.includes("/assignments")) return { status: 200, json: [{ id: path.includes("/courses/1/") ? 9 : 10, name: "HW", due_at: "2026-12-01T07:59:00Z" }], text: "", next: null };
      return { status: 404, json: null, text: "", next: null };
    };
    const r = await syncCanvas(f, new Date(2026, 10, 19, 15, 0));
    expect(r.flags).toBeNull(); // partial read: keep saved flags rather than trusting a partial list
    expect(r.tasks.map((t) => t.id).sort()).toEqual(["canvas-10", "canvas-9"]); // deduped across buckets

    const dead: Fetcher = async (body) => {
      const path = body.path ?? "";
      if (path.startsWith("/api/v1/courses?")) return { status: 200, json: courses, text: "", next: null };
      return { status: 403, json: null, text: "", next: null };
    };
    await expect(syncCanvas(dead, new Date(2026, 10, 19, 15, 0))).rejects.toThrow(/every course/);
  });
  it("parseICS honors DTSTART;TZID via Intl", () => {
    const ics = [
      "BEGIN:VCALENDAR", "BEGIN:VEVENT", "UID:tz1",
      "DTSTART;TZID=America/New_York:20261120T090000",
      "SUMMARY:Quiz [Math]", "END:VEVENT", "END:VCALENDAR",
    ].join("\r\n");
    const t = parseICS(ics, new Date(2026, 10, 19, 15, 0));
    expect(t).toHaveLength(1);
    // 09:00 in New York (EST, UTC-5) is 06:00 in Los Angeles (PST, UTC-8).
    expect(t[0].due_at).toBe("2026-11-20T06:00");
  });
});

describe("schedule fixes", () => {
  it("engine stamps do_today_date on pin and clears it on unpin; yesterday's pin expires on rollover unless due today", () => {
    let now = parseLocal("2026-12-07T09:00");
    const st = defaultState();
    st.tasks = [task({ id: "pin1", title: "Pin me" }), task({ id: "due1", title: "Due today", due_at: "2026-12-08T23:59" })];
    const store = new Store(null, false);
    store.state = st;
    const engine = new Engine(store, new LLMClient(), () => now);
    engine.setTaskDoToday("pin1", true);
    const pinned = store.state.tasks.find((t) => t.id === "pin1")!;
    expect(pinned.do_today).toBe(true);
    expect(pinned.do_today_date).toBe("2026-12-07");
    // Rollover: yesterday's pin no longer counts (undated task)...
    now = parseLocal("2026-12-08T09:00");
    expect(isDoTodayTask(pinned, now)).toBe(false);
    // ...unless the task is due today.
    expect(isDoTodayTask(task({ id: "due1", do_today: true, do_today_date: "2026-12-07", due_at: "2026-12-08T23:59" }), now)).toBe(true);
    // planKey distinguishes pin dates (a rollover replan is triggered).
    const a = defaultState(); a.tasks = [task({ id: "x", do_today: true, do_today_date: "2026-12-07" })];
    const b = defaultState(); b.tasks = [task({ id: "x", do_today: true, do_today_date: "2026-12-08" })];
    expect(planKey(a)).not.toBe(planKey(b));
    // Unpin clears the date; quadrant/batch/distill paths stamp too.
    engine.setTaskDoToday("pin1", false);
    expect(store.state.tasks.find((t) => t.id === "pin1")!.do_today_date).toBeUndefined();
    engine.moveTaskToQuadrant("pin1", "do");
    expect(store.state.tasks.find((t) => t.id === "pin1")!.do_today_date).toBe("2026-12-08");
    engine.moveTaskToQuadrant("pin1", "later");
    expect(store.state.tasks.find((t) => t.id === "pin1")!.do_today_date).toBeUndefined();
    engine.batchUpdateTasks(["pin1"], { do_today: true });
    expect(store.state.tasks.find((t) => t.id === "pin1")!.do_today_date).toBe("2026-12-08");
    engine.applyMatrixDistill([{ task_id: "pin1", priority: "high", do_today: true, est_minutes: 45, cognitive_load: 3 }]);
    expect(store.state.tasks.find((t) => t.id === "pin1")!.do_today_date).toBe("2026-12-08");
    engine.applyMatrixDistill([{ task_id: "pin1", priority: "low", do_today: false, est_minutes: 45, cognitive_load: 3 }]);
    expect(store.state.tasks.find((t) => t.id === "pin1")!.do_today_date).toBeUndefined();
    // addTasks stamps an auto-detected do-today pin.
    engine.addTasks([task({ id: "new1", title: "Need to do this today" })]);
    expect(store.state.tasks.find((t) => t.id === "new1")!.do_today_date).toBe("2026-12-08");
    // clearUndo drops the stack (sign-out).
    expect(engine.lastManual).toBeGreaterThan(0);
    engine.clearUndo();
    expect(engine.lastManual).toBe(0);
    expect(engine.undoLast()).toBeNull();
  });
  it("isDoTodayTask expires a dated pin after its day, for undated and future-due tasks", () => {
    const now = new Date(2026, 11, 8, 12, 0); // Dec 8
    expect(isDoTodayTask(task({ do_today: true, do_today_date: "2026-12-07" }), now)).toBe(false);
    expect(isDoTodayTask(task({ do_today: true, do_today_date: "2026-12-08" }), now)).toBe(true);
    expect(isDoTodayTask(task({ do_today: true, do_today_date: "2026-12-07", due_at: "2026-12-20T23:59" }), now)).toBe(false);
    expect(isDoTodayTask(task({ do_today: true }), now)).toBe(true); // legacy undated pin still counts
  });
  it("credits an in-progress block so its task is not double-scheduled", () => {
    const now = parseLocal("2026-12-07T10:00"); // Mon 10:00
    const st = defaultState();
    st.buckets = st.buckets.map((b) => ({ ...b, target_hours: 0 }));
    const t = task({ id: "hw1", estimated_minutes: 90, due_at: "2026-12-07T23:59" });
    st.tasks = [t];
    // A locked block already running 09:30-10:30 (60 min, 30 remaining).
    st.blocks = [{ id: "run", date: "2026-12-07", start: "2026-12-07T09:30", end: "2026-12-07T10:30", kind: "task", task_id: "hw1", bucket: "SCHOOL", title: "Math: HW", load: 3, quiet: false, locked: true, status: "planned" }];
    const got = plan(st, now).blocks.filter((b) => b.task_id === "hw1" && b.id !== "run");
    const plannedMin = got.reduce((a, b) => a + (parseLocal(b.end).getTime() - parseLocal(b.start).getTime()) / 60000, 0);
    // 90 total - 30 remaining in progress = 60 to plan; without credit months it would plan 90.
    expect(plannedMin).toBeLessThanOrEqual(60);
  });
  it("dinnerStart shifts around an evening event (and its prep), unless the event is a meal", () => {
    const day = parseLocal("2026-12-07T00:00");
    const r = defaultState().rules; // dinner 19:00 + 90, prep 30
    const game = [{ id: "g", title: "Basketball game", kind: "event" as const, start: "2026-12-07T19:30", end: "2026-12-07T21:00" }];
    const dn = dinnerStart(r, day, game);
    // Busy run incl. prep = 19:00-21:00. Before it needs 90 min ending by 19:00 but not before
    // 16:00 -> 17:30-19:00 would touch prep at 19:00 exactly (allowed: hits uses strict <).
    // After it: 21:00+90=22:30 <= sleep cutoff. Either way dinner must NOT overlap 19:00-21:00.
    expect(dn === 17 * 60 + 30 || dn === 21 * 60).toBe(true);
    const banquet = [{ id: "b", title: "Team banquet dinner", kind: "event" as const, start: "2026-12-07T19:00", end: "2026-12-07T20:30" }];
    expect(dinnerStart(r, day, banquet)).toBe(19 * 60); // the banquet IS dinner: stays put
  });
  it("quietRanges tolerates empty/malformed entries without NaN", () => {
    const now = parseLocal("2026-12-07T09:00");
    const st = defaultState();
    st.rules.quiet_weekday = ["", "garbage", "16:15-18:30"];
    const got = plan(st, now);
    expect(got.blocks.every((b) => Number.isFinite(parseLocal(b.start).getTime()))).toBe(true);
  });
});

describe("blocks/planWork slots", () => {
  it("findAutoSlot honors minStartHHMM", () => {
    const now = parseLocal("2026-12-05T08:00"); // Sat
    const st = defaultState();
    const slot = findAutoSlot(st, "2026-12-05", 45, { now, minStartHHMM: "18:00" });
    expect("error" in slot).toBe(false);
    if (!("error" in slot)) expect(slot.start >= "18:00").toBe(true);
  });
  it("nextFreeSlotForBlock finds a later same-day slot and skips rest days", () => {
    const now = parseLocal("2026-12-07T08:00"); // Mon Dec 7
    const st = defaultState();
    st.rules.rest_days = [2]; // Tuesday rest
    st.blocks = [{ id: "b1", date: "2026-12-07", start: "2026-12-07T16:00", end: "2026-12-07T16:45", kind: "bucket", bucket: "PHYSICS", title: "Physics", load: 3, quiet: false, locked: true, status: "planned" }];
    const moved = nextFreeSlotForBlock(st, "b1", now);
    expect("error" in moved).toBe(false);
    if (!("error" in moved)) {
      expect(moved.date).toBe("2026-12-07"); // later same day, not next week
      expect(moved.start > "16:00").toBe(true);
    }
  });
  it("planWork keeps dinner protected on a soft-buffer placement", () => {
    const now = parseLocal("2026-12-06T13:00"); // Sun 13:00
    const st = defaultState();
    st.blocks = [
      { id: "p1", date: "2026-12-06", start: "2026-12-06T13:00", end: "2026-12-06T18:45", kind: "bucket", bucket: "SCHOOL", title: "Pinned", load: 3, quiet: false, locked: true, status: "planned" },
      { id: "p2", date: "2026-12-06", start: "2026-12-06T20:30", end: "2026-12-06T22:30", kind: "bucket", bucket: "SCHOOL", title: "Pinned late", load: 3, quiet: false, locked: true, status: "planned" },
    ];
    let n = 0;
    const plan1 = schedulePieces(st, [{ title: "AIME", minutes: 45, load: 5, bucket: "AIME" }], [], { date: "2026-12-06", override: false }, now, () => `x${++n}`);
    // Only dinner (19:00-20:30) is open on Sunday: without override it must not land there.
    expect(plan1.blocks.every((b) => b.date !== "2026-12-06" || !(b.start < "2026-12-06T20:30" && b.end > "2026-12-06T19:00"))).toBe(true);
  });
});

describe("matrix/grades/undo", () => {
  it("rankTasksWithOptions drops deleted and piano tasks; flags match by id too", () => {
    const now = parseLocal("2026-12-08T12:00");
    const st = defaultState();
    st.tasks = [
      task({ id: "keep" }),
      task({ id: "gone", deleted_at: 1 }),
      task({ id: "piano1", course: "Piano", title: "Piano practice" }),
    ];
    st.flags = [{ id: "keep", course: "Math", title: "HW", kind: "missing", points: 10, score: null, can_submit: true, status: "open", seen: "" }];
    const ranked = rankTasksWithOptions(st, now);
    expect(ranked.map((r) => r.task.id)).toEqual(["keep"]);
    expect(taskSignals(st.tasks[0], st, now).importance).toBeGreaterThan(0.5); // flagged via f.id === t.id
    expect(rankClasswork({ ...st, rules: st.rules }, now).map((r) => r.task.id)).toEqual(["keep"]);
  });
  it("gradeTrend requires a baseline inside the 21d window", () => {
    const now = parseLocal("2026-12-08T12:00");
    const ancient = { course: "Math", score: 80, grade: null, history: [{ date: "2026-01-01", score: 95 }, { date: "2026-12-08", score: 80 }], updated: "" };
    expect(gradeTrend(ancient, now)).toBeNull();
    const recent = { ...ancient, history: [{ date: "2026-11-25", score: 90 }, { date: "2026-12-08", score: 80 }] };
    expect(gradeTrend(recent, now)).toBe(-10);
  });
  it("recordGrades matches courses loosely", () => {
    const now = parseLocal("2026-12-08T12:00");
    const out = recordGrades([{ course: "Precalculus/AP", score: 90, grade: "A", history: [], updated: "" }],
      [{ course: "precalculus", score: 91, grade: "A", }], now);
    expect(out).toHaveLength(1);
    expect(out[0].score).toBe(91);
  });
  it("undoInto ignores tombstoned settled blocks when restoring", () => {
    const now = 1_700_000_000_000;
    const before = defaultState();
    before.blocks = [{ id: "old", date: "2026-12-07", start: "2026-12-07T16:00", end: "2026-12-07T16:45", kind: "bucket", bucket: "SCHOOL", title: "HW", load: 3, quiet: false, locked: false, status: "planned" }];
    const after = structuredClone(before); after.blocks = [];
    const st = structuredClone(after);
    // A tombstoned done block overlapping the old slot must not block the restore.
    st.blocks = [{ id: "dead", date: "2026-12-07", start: "2026-12-07T16:00", end: "2026-12-07T16:45", kind: "bucket", bucket: "SCHOOL", title: "HW", load: 3, quiet: false, locked: false, status: "done", deleted_at: 5 }];
    undoInto(st, before, after, now);
    expect(st.blocks.some((b) => b.id === "old")).toBe(true);
  });
});

describe("store put_sent / clearLocalSession", () => {
  function relayWithLostResponse() {
    let version = 1;
    let doc: State = defaultState();
    let dropNextResponse = false;
    const t: Transport = {
      async get() { return { version, state: structuredClone(doc) }; },
      async put(base, state) {
        if (base !== version) return { ok: false, version, state: structuredClone(doc) };
        doc = structuredClone(state); version++;
        if (dropNextResponse) { dropNextResponse = false; throw new Error("network down"); }
        return { ok: true, version };
      },
    };
    return { t, get doc() { return doc; }, dropNext() { dropNextResponse = true; } };
  }

  it("never drops an edit made while a put() was in flight (put_sent)", async () => {
    const r = relayWithLostResponse();
    const store = new Store(r.t, false);
    await store.load();
    r.dropNext();
    store.update((s) => { s.buckets[0].target_hours = 11; }); // edit #1: put in flight, response lost
    await store.flush();
    store.update((s) => { s.buckets[1].target_hours = 12; }); // edit #2 queued after
    await store.pull(); // server echoes v+1 carrying only edit #1 (put_sent=1)
    await store.flush();
    expect(r.doc.buckets[0].target_hours).toBe(11);
    expect(r.doc.buckets[1].target_hours).toBe(12); // edit #2 survived the rebase
  });

  it("clearLocalSession resets to the blank default and notifies", async () => {
    const store = new Store(null, false);
    store.update((s) => { s.buckets[0].target_hours = 42; });
    let seen = 0;
    store.subscribe(() => { seen++; });
    await store.clearLocalSession();
    expect(store.state.buckets[0].target_hours).toBe(defaultState().buckets[0].target_hours);
    expect(store.version).toBe(0);
    expect(store.offline).toBeNull();
    expect(seen).toBeGreaterThan(0);
    expect(fmtDate(new Date())).toBeTruthy();
  });

  it("pull() retries queued edits on a same-version poll and never sticks on syncing", async () => {
    let version = 1;
    let doc: State = defaultState();
    let down = true;
    const t: Transport = {
      async get() { return { version, state: structuredClone(doc) }; },
      async put(base, state) {
        if (down) throw new Error("down");
        if (base !== version) return { ok: false, version, state: structuredClone(doc) };
        doc = structuredClone(state); version++;
        return { ok: true, version };
      },
    };
    const store = new Store(t, false);
    await store.load();
    store.update((s) => { s.buckets[0].target_hours = 13; });
    await store.flush();
    expect(store.status).toBe("offline");
    down = false;
    await store.pull(); // same server version, but pending edits exist: must flush, not early-return
    expect(doc.buckets[0].target_hours).toBe(13);
    expect(store.status).toBe("synced");
  });
});

// ---------------------------------------------------------------------------
// Audit #529 findings #1-#14 regression tests (imp-web-core)
// ---------------------------------------------------------------------------

describe("audit #529 #3 splitChunks never inflates a sliver", () => {
  it("returns the remainder itself below one block instead of padding to minBlock", () => {
    expect(splitChunks(5, 45, 20)).toEqual([5]);
    expect(splitChunks(10, 45, 20)).toEqual([10]);
    expect(splitChunks(19, 45, 20)).toEqual([19]);
    expect(splitChunks(20, 45, 20)).toEqual([20]);
    // total minutes are conserved in every shape
    for (const m of [1, 7, 44, 45, 50, 90, 100, 137]) {
      expect(splitChunks(m, 45, 20).reduce((a, b) => a + b, 0)).toBe(m);
    }
  });
});

describe("audit #529 #13 validateBlock rejects rest days", () => {
  it("rejects a block on a rest day but allows the same time on a normal day", () => {
    const r = { ...defaultState().rules, rest_days: [6] }; // Saturday rest
    // 2026-12-05 is a Saturday; 2026-12-07 is a Monday
    expect(validateBlock(r, [], "2026-12-05T10:00", "2026-12-05T10:45")).toMatch(/rest day/i);
    expect(validateBlock(r, [], "2026-12-07T16:30", "2026-12-07T17:15")).toBeNull();
  });
});

describe("audit #529 #14 habit blocks honor a skip of their bucket", () => {
  it("skipping the habit's bucket for a day suppresses its block that day", () => {
    const mk = (skip?: Record<string, string[]>) => {
      const st = defaultState();
      st.buckets = st.buckets.map((b) => ({ ...b, target_hours: 0 }));
      st.rules.habits = [{ id: "hb1", title: "Routine", minutes: 30, bucket: "PHYSICS" }];
      st.rules.skip_goal_dates = skip;
      return st;
    };
    const now = parseLocal("2026-12-07T08:00"); // Monday
    const withSkip = plan(mk({ "2026-12-07": ["PHYSICS"] }), now).blocks.filter((b) => b.habit === "hb1" && b.date === "2026-12-07");
    expect(withSkip).toHaveLength(0);
    const without = plan(mk(undefined), now).blocks.filter((b) => b.habit === "hb1" && b.date === "2026-12-07");
    expect(without).toHaveLength(1);
  });
});

describe("audit #529 #4 canvas comments survive a comment-less sync", () => {
  it("mergeTasks preserves stored comments when the incoming copy has none", () => {
    const old = task({ id: "canvas-1", source: "canvas", comments: ["Teacher: redo Q3"] });
    const incoming = task({ id: "canvas-1", source: "canvas" }); // comments undefined (e.g. past bucket)
    const r = mergeTasks([old], [incoming], []);
    expect(r.tasks[0].comments).toEqual(["Teacher: redo Q3"]);
    // ...but fresh comments still replace the stored ones
    const fresh = task({ id: "canvas-1", source: "canvas", comments: ["Teacher: nice"] });
    expect(mergeTasks([old], [fresh], []).tasks[0].comments).toEqual(["Teacher: nice"]);
  });
  it("syncCanvas asks for submission_comments on the past bucket too", async () => {
    const paths: string[] = [];
    const f: Fetcher = async (body) => {
      const path = body.path ?? "";
      paths.push(path);
      if (path.startsWith("/api/v1/courses?")) return { status: 200, json: [{ id: 1, name: "Math" }], text: "", next: null };
      return { status: 200, json: [], text: "", next: null };
    };
    await syncCanvas(f, new Date(2026, 10, 19, 15, 0));
    const past = paths.find((x) => x.includes("bucket=past"));
    expect(past).toBeTruthy();
    expect(past).toContain("include[]=submission_comments");
  });
});

describe("audit #529 #11 parseICS hashes the full UID", () => {
  it("UIDs sharing a >40-char prefix produce distinct task ids", () => {
    const prefix = "a".repeat(60);
    const mk = (uid: string, title: string) => ["BEGIN:VEVENT", `UID:${uid}`, "DTSTART:20261210T090000", `SUMMARY:${title}`, "END:VEVENT"].join("\r\n");
    const ics = `BEGIN:VCALENDAR\r\n${mk(`${prefix}-one`, "First")}\r\n${mk(`${prefix}-two`, "Second")}\r\nEND:VCALENDAR`;
    const t = parseICS(ics, new Date(2026, 11, 1, 12, 0));
    expect(t).toHaveLength(2);
    expect(t[0].id).not.toBe(t[1].id);
    // stable across parses (same UID -> same id)
    expect(parseICS(ics, new Date(2026, 11, 1, 12, 0))[0].id).toBe(t[0].id);
  });
});

describe("audit #529 #7/#10 grades preserve score and match safely", () => {
  const now = parseLocal("2026-12-08T12:00");
  it("a null Canvas score keeps the last known score (focus does not vanish)", () => {
    let g = recordGrades(undefined, [{ course: "Chemistry H", score: 84, grade: "B" }], now);
    g = recordGrades(g, [{ course: "Chemistry H", score: null, grade: null }], parseLocal("2026-12-09T12:00"));
    expect(g[0].score).toBe(84);
    expect(subjectFocus({ grades: g }, now).map((f) => f.course)).toContain("Chemistry H");
    // a genuinely new course with only a null score still starts null
    const fresh = recordGrades(undefined, [{ course: "Biology", score: null, grade: null }], now);
    expect(fresh[0].score).toBeNull();
  });
  it("matchCourse ignores empty/short norms instead of matching everything", () => {
    const list = [{ course: "!!!" }, { course: "AP Physics" }, { course: "Chemistry H" }];
    // punctuation-only entry must not absorb every course
    expect(matchCourse(list, "Biology")?.course).toBeUndefined();
    expect(matchCourse(list, "AP Physics")?.course).toBe("AP Physics");
    // 2-letter prefix must not first-match an unrelated course
    expect(matchCourse([{ course: "Apple Studies" }, { course: "Biology" }], "AP")?.course).toBeUndefined();
    // legitimate loose matches still work
    expect(matchCourse([{ course: "Precalculus/AP" }], "precalculus")?.course).toBe("Precalculus/AP");
    expect(matchCourse([{ course: "Chemistry H" }], "chem")?.course).toBe("Chemistry H");
  });
});

describe("audit #529 #5/#12 studyGraph families and recent sessions", () => {
  const now = parseLocal("2026-12-08T12:00");
  // subjectFamily is private: observe it through alias edges between subject
  // nodes (same family -> alias edge) built from two courses.
  const aliasBetween = (a: string, b: string): boolean => {
    const st = defaultState();
    st.grades = [
      { course: a, score: 80, grade: null, target: 93, history: [], updated: "" },
      { course: b, score: 80, grade: null, target: 93, history: [], updated: "" },
    ];
    const g = buildStudyGraph(st, now);
    const sa = g.nodes.find((n) => n.kind === "subject" && n.label === a);
    const sb = g.nodes.find((n) => n.kind === "subject" && n.label === b);
    if (!sa || !sb) return false;
    // same-family subject nodes get a "belongs_to" alias edge (step 10 in buildStudyGraph)
    return g.edges.some((e) => e.relation === "belongs_to" && ((e.source === sa.id && e.target === sb.id) || (e.source === sb.id && e.target === sa.id)));
  };
  it("physics/calculus/computer-science families match their long forms", () => {
    expect(aliasBetween("AP Physics 1", "PHYSICS")).toBe(true);
    expect(aliasBetween("AP Calculus BC", "Precalculus")).toBe(true);
    expect(aliasBetween("Computer Science", "CS")).toBe(true);
  });
  it("lookalikes stay out of the families", () => {
    expect(aliasBetween("Physical Ed", "PHYSICS")).toBe(false);
    expect(aliasBetween("Company Law", "CS")).toBe(false);
  });
  it("recentSessions drops corrupt ended_at instead of treating it as forever-recent", () => {
    const st = defaultState();
    st.buckets = st.buckets.map((b) => ({ ...b, target_hours: 0 }));
    const recent = fmtLocal(now);
    st.sessions = [
      { id: "bad", bucket: "PHYSICS", planned_min: 30, actual_min: 30, energy: "", outcome: "", confidence: 1, ended_at: "not-a-date" },
      { id: "good", bucket: "PHYSICS", planned_min: 30, actual_min: 30, energy: "", outcome: "", confidence: 1, ended_at: recent },
    ];
    const g = buildStudyGraph(st, now);
    expect(g.nodes.some((n) => n.id === "session:logged:good")).toBe(true);
    expect(g.nodes.some((n) => n.id === "session:logged:bad")).toBe(false);
  });
});

describe("audit #529 #9 computeBottlenecks counts distinct tasks, compares uniformly", () => {
  const node = (p: Partial<StudyNode>): StudyNode => ({ id: "n", label: "n", kind: "concept", weight: 1, ...p } as StudyNode);
  it("one task reached via two weaknesses counts once", () => {
    const subj = node({ id: "s1", kind: "subject", label: "Physics" });
    const w1 = node({ id: "w1", kind: "weakness", label: "w1" });
    const w2 = node({ id: "w2", kind: "weakness", label: "w2" });
    const t1 = node({ id: "t1", kind: "task", label: "Task 1", weight: 2, meta: { status: "open" } });
    const e = (source: string, target: string) => ({ source, target, relation: "practices" as const, confidence: "EXTRACTED" as const, score: 0.9 });
    const edges = [e("s1", "w1"), e("s1", "w2"), e("w1", "t1"), e("w2", "t1")];
    const adj = new Map<string, { edge: StudyGraph["edges"][number]; other: StudyNode }[]>();
    const byId = new Map([subj, w1, w2, t1].map((n) => [n.id, n]));
    for (const ed of edges) {
      (adj.get(ed.source) ?? adj.set(ed.source, []).get(ed.source)!).push({ edge: ed, other: byId.get(ed.target)! });
      (adj.get(ed.target) ?? adj.set(ed.target, []).get(ed.target)!).push({ edge: ed, other: byId.get(ed.source)! });
    }
    const graph = { nodes: [subj, w1, w2, t1], edges, adj, stats: {} as StudyGraph["stats"], bridges: [] } as StudyGraph;
    const [b] = computeBottlenecks(graph);
    expect(b.node.id).toBe("s1");
    expect(b.openTaskCount).toBe(1); // was 2 (counted once per weakness)
    expect(b.actionTask?.id).toBe("t1");
  });
});

describe("audit #529 #6 planWork goal windows survive the soft-buffer fallback", () => {
  // Sunday Dec 6 2026, 13:00. The whole study day is pinned except dinner
  // (19:00-20:30) and a soft snack buffer (15:30-16:15). An evening-only goal
  // must not land in the afternoon snack via the requested-day fallback.
  const setup = () => {
    const now = parseLocal("2026-12-06T13:00"); // Sun
    const st = defaultState();
    st.rules.goal_windows = { AIME: ["evening"] };
    st.blocks = [
      { id: "p1", date: "2026-12-06", start: "2026-12-06T13:00", end: "2026-12-06T15:30", kind: "bucket", bucket: "SCHOOL", title: "Pinned", load: 3, quiet: false, locked: true, status: "planned" },
      { id: "p2", date: "2026-12-06", start: "2026-12-06T16:15", end: "2026-12-06T19:00", kind: "bucket", bucket: "SCHOOL", title: "Pinned 2", load: 3, quiet: false, locked: true, status: "planned" },
      { id: "p3", date: "2026-12-06", start: "2026-12-06T20:30", end: "2026-12-06T22:30", kind: "bucket", bucket: "SCHOOL", title: "Pinned late", load: 3, quiet: false, locked: true, status: "planned" },
    ];
    return { st, now };
  };
  it("without override the evening-only goal stays out of the afternoon soft buffer", () => {
    const { st, now } = setup();
    let n = 0;
    const out = schedulePieces(st, [{ title: "AIME", minutes: 45, load: 5, bucket: "AIME" }], [], { date: "2026-12-06", override: false }, now, () => `y${++n}`);
    const onDay = out.blocks.filter((b) => b.date === "2026-12-06");
    // soft snack buffer 15:30-16:15 is afternoon: must not be used
    expect(onDay.every((b) => !(b.start < "2026-12-06T16:15" && b.end > "2026-12-06T15:30"))).toBe(true);
  });
  it("with override the goal window may be dropped (explicit user override)", () => {
    const { st, now } = setup();
    let n = 0;
    const out = schedulePieces(st, [{ title: "AIME", minutes: 45, load: 5, bucket: "AIME" }], [], { date: "2026-12-06", override: true }, now, () => `z${++n}`);
    expect(out.blocks.some((b) => b.date === "2026-12-06")).toBe(true);
  });
});

describe("audit #529 #8 nextFreeSlotForBlock never offers past slots", () => {
  it("an overdue block scans from today and rejects slots at/before now", () => {
    const now = parseLocal("2026-12-07T17:00"); // Mon 17:00
    const st = defaultState();
    st.blocks = [{ id: "old", date: "2026-12-04", start: "2026-12-04T16:00", end: "2026-12-04T16:45", kind: "bucket", bucket: "PHYSICS", title: "Physics", load: 3, quiet: false, locked: true, status: "planned" }];
    const moved = nextFreeSlotForBlock(st, "old", now);
    expect("error" in moved).toBe(false);
    if ("error" in moved) return;
    expect(moved.date >= "2026-12-07").toBe(true); // never a past date
    if (moved.date === "2026-12-07") expect(moved.start > "17:00").toBe(true); // never at/before now
  });
  it("a block earlier today still moves to a later slot today (existing behavior kept)", () => {
    const now = parseLocal("2026-12-07T08:00");
    const st = defaultState();
    st.blocks = [{ id: "b1", date: "2026-12-07", start: "2026-12-07T16:00", end: "2026-12-07T16:45", kind: "bucket", bucket: "PHYSICS", title: "Physics", load: 3, quiet: false, locked: true, status: "planned" }];
    const moved = nextFreeSlotForBlock(st, "b1", now);
    expect("error" in moved).toBe(false);
    if (!("error" in moved)) {
      expect(moved.date).toBe("2026-12-07");
      expect(moved.start > "16:00").toBe(true);
    }
  });
});

describe("audit #529 #2 clearLocalSession stops in-flight work resurrecting the doc", () => {
  it("a flush completing after clear does not re-persist or adopt the server version", async () => {
    let version = 1;
    let doc: State = defaultState();
    let releasePut: ((v: { ok: true; version: number }) => void) | null = null;
    const t: Transport = {
      async get() { return { version, state: structuredClone(doc) }; },
      put(_base, state) {
        doc = structuredClone(state);
        return new Promise<{ ok: true; version: number }>((res) => { releasePut = res; });
      },
    };
    const store = new Store(t, false);
    await store.load();
    store.update((s) => { s.buckets[0].target_hours = 99; }); // starts a flush whose put hangs
    await store.clearLocalSession();
    expect(store.version).toBe(0);
    releasePut!({ ok: true, version: 2 }); // the in-flight put finally lands
    await new Promise((r) => setTimeout(r, 10));
    expect(store.version).toBe(0); // not adopted
    expect(store.state.buckets[0].target_hours).toBe(defaultState().buckets[0].target_hours);
    // pull stays inert until load() re-arms (sign-in flow)
    expect(await store.pull()).toBe(false);
    await store.load();
    store.update((s) => { s.buckets[0].target_hours = 7; });
    // let the new put resolve
    await new Promise((r) => setTimeout(r, 10));
    (releasePut as ((v: { ok: true; version: number }) => void) | null)?.({ ok: true, version: 3 });
    await store.flush();
    expect(store.version).toBe(3);
  });
  it("clearLocalSession stops polling", async () => {
    const store = new Store(null, false);
    await store.load();
    store.startPolling(100000);
    await store.clearLocalSession();
    const timer = (store as unknown as { timer: unknown }).timer;
    expect(timer).toBeNull();
  });
});

describe("broken IDB cache never blocks sync (relay is source of truth)", () => {
  const g = globalThis as unknown as Record<string, unknown>;
  afterEach(() => { delete g.indexedDB; });

  it("kvGet is fail-soft when indexedDB exists but is unusable; clean no-op when absent", async () => {
    delete g.indexedDB;
    await expect(kvGet("doc")).resolves.toBeUndefined();
    await expect(kvSet("doc", 1)).resolves.toBeUndefined();
    g.indexedDB = { open: () => { throw new Error("blocked"); } };
    // Fail-soft: a blocked/private-mode IDB reads as "nothing cached", never throws.
    await expect(kvGet("doc")).resolves.toBeUndefined();
  });

  it("load() still pulls from the relay when IDB is unavailable, and clears stale auth errors", async () => {
    g.indexedDB = { open: () => { throw new Error("blocked"); } };
    let gets = 0;
    const t: Transport = {
      async get() { gets++; return { version: 9, state: defaultState() }; },
      async put() { return { ok: true as const, version: 10 }; },
    };
    const store = new Store(t, true);
    store.lastError = "RelayError: sync 401"; // stale boot-time auth error
    await store.load();
    expect(gets).toBeGreaterThan(0); // load pulled despite the broken cache
    expect(store.version).toBe(9);
    expect(store.status).toBe("synced");
    expect(store.lastError).toBe(""); // successful pull cleared the stale 401
    // Up-to-date poll also clears a stale error (the new-device login bug).
    store.lastError = "RelayError: sync 401";
    expect(await store.pull()).toBe(false); // same version: nothing changed
    expect(store.lastError).toBe("");
    // Edits still work with a broken cache (persist fails soft, sync continues).
    store.update((s) => { s.buckets[0].target_hours = 3; });
    await store.flush();
    expect(store.state.buckets[0].target_hours).toBe(3);
  });

  it("load() still pulls when the IDB open request hangs forever (no callbacks)", async () => {
    // A wedged/blocked IDB whose open request never fires must not wedge
    // load() before pull(): the 3s timeout fails soft to "no cache".
    // Fresh module so the cached dbPromise from earlier tests can't mask it.
    const { vi } = await import("vitest");
    vi.resetModules();
    const fresh = await import("../src/core/store");
    g.indexedDB = { open: () => ({}) };
    const t: Transport = {
      async get() { return { version: 7, state: defaultState() }; },
      async put() { return { ok: true as const, version: 8 }; },
    };
    const store = new fresh.Store(t, true);
    const started = Date.now();
    await store.load();
    const elapsed = Date.now() - started;
    expect(elapsed).toBeGreaterThanOrEqual(2500); // the timeout really engaged
    expect(elapsed).toBeLessThan(9000); // two sequential kvGets, each timed out
    expect(store.version).toBe(7);
    expect(store.status).toBe("synced");
  }, 15000);
});

describe("verify-r3-web residuals (BUG:2/3, RISK:5, GAP:9/10)", () => {
  it("BUG:2 load() is idempotent — a second load does not duplicate restored pending", async () => {
    const store = new Store(null, false);
    await store.load();
    await store.load();
    store.update((s) => { s.buckets[0].target_hours = 5; });
    expect(store.state.buckets[0].target_hours).toBe(5);
    expect(store.version).toBe(0); // no transport: nothing adopted spuriously
  });
  it("BUG:3 update()/replace() are inert while detached (after clear, before load)", async () => {
    const store = new Store(null, false);
    await store.load();
    await store.clearLocalSession();
    store.update((s) => { s.buckets[0].target_hours = 77; });
    expect(store.state.buckets[0].target_hours).toBe(defaultState().buckets[0].target_hours);
    store.replace({ ...defaultState(), buckets: defaultState().buckets.map((b, i) => i === 0 ? { ...b, target_hours: 88 } : b) });
    expect(store.state.buckets[0].target_hours).toBe(defaultState().buckets[0].target_hours);
    await store.load(); // re-arms
    store.update((s) => { s.buckets[0].target_hours = 9; });
    expect(store.state.buckets[0].target_hours).toBe(9);
  });
  it("GAP:9 mergeTasks adopts a legacy truncated ICS id under the new hashed id (no duplicate)", () => {
    const legacy = task({ id: `ics-${"a".repeat(40)}`, source: "canvas", course: "Math", title: "Quiz", due_at: "2026-12-10T09:00" });
    const incoming = task({ id: "ics-aaaaaaaaaaaa-deadbeefdeadbeef", source: "canvas", course: "Math", title: "Quiz", due_at: "2026-12-10T09:00" });
    const r = mergeTasks([legacy], [incoming], []);
    expect(r.tasks).toHaveLength(1);
    expect(r.tasks[0].id).toBe(incoming.id);
    expect(r.added).toBe(0);
  });
  it("GAP:10 two-char codes match as whole tokens but not as bare prefixes", () => {
    expect(matchCourse([{ course: "AP" }], "AP Physics")?.course).toBe("AP");
    expect(matchCourse([{ course: "Apple Studies" }], "AP")?.course).toBeUndefined();
  });
});
