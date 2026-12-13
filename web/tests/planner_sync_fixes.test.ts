// Regression tests for the planner/sync audit fixes (fix-planner-sync):
// time parsing, store put_sent/offline handling, canvas merge/sync, schedule
// in-progress crediting + Tier-2 windows + dinner, blocks/planWork slots,
// matrix/grades/undo filtering.
import { describe, expect, it } from "vitest";
import { parseLocal, fmtLocal, fmtDate } from "../src/core/time";
import { Store, type Transport } from "../src/core/store";
import { mergeTasks, parseICS, syncCanvas, type Fetcher } from "../src/core/canvas";
import { dinnerStart, isDoTodayTask, plan } from "../src/core/schedule";
import { nextFreeSlotForBlock, findAutoSlot } from "../src/app/blocks";
import { schedulePieces } from "../src/app/planWork";
import { rankClasswork, rankTasksWithOptions, taskSignals } from "../src/core/matrix";
import { gradeTrend, recordGrades } from "../src/core/grades";
import { undoInto } from "../src/core/undo";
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
