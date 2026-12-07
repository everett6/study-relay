import { describe, expect, it } from "vitest";
import { aimeGapOk, isThinkAcademyOrAIME, plan } from "../src/core/schedule";
import { normalize, Store, type Transport } from "../src/core/store";
import { defaultProblemCount, trackFor } from "../src/core/tracks";
import { minutesBetween, parseLocal } from "../src/core/time";
import { defaultState, type BrowserUsage, type State, type Task } from "../src/core/types";

let seq = 0;
const nextId = () => `ta-${++seq}`;

function makeTask(p: Partial<Task>): Task {
  return {
    id: p.id ?? `t-${++seq}`,
    source: "manual",
    course: "Think Academy",
    title: "Week 1 AIME Homework",
    category: "homework",
    task_type: "HW",
    due_at: "2026-12-09T18:00",
    cognitive_load: 4,
    llm_minutes: 90,
    estimated_minutes: 90,
    human_minutes: null,
    confidence: 0.9,
    recommended_45m_blocks: [45, 45],
    est_source: "human",
    logged_minutes: 0,
    status: "open",
    ...p,
  };
}

function dayDiff(a: string, b: string): number {
  const [ya, ma, da] = a.split("-").map(Number);
  const [yb, mb, db] = b.split("-").map(Number);
  return Math.round((Date.UTC(yb, mb - 1, db) - Date.UTC(ya, ma - 1, da)) / 86400000);
}

describe("Think Academy AIME homework & bucket spacing", () => {
  it("schedules 90m Think Academy AIME HW as 2 sittings >= 1 full day apart and skips Wed class + drive", () => {
    const now = new Date(2026, 11, 6, 14, 0); // Sun Dec 6 2026, 14:00
    const s = defaultState();
    for (const b of s.buckets) b.target_hours = 0;
    s.events.push({
      id: "ta-wed",
      title: "ThinkAcademy AIME Class",
      kind: "event",
      start: "2026-12-09T18:00",
      end: "2026-12-09T21:00",
    });
    s.tasks.push(makeTask({ id: "aime-hw", due_at: "2026-12-09T18:00", estimated_minutes: 90 }));

    const res = plan(s, now, { newId: nextId });
    const hwBlocks = res.blocks.filter((b) => b.task_id === "aime-hw");
    expect(hwBlocks).toHaveLength(2);
    const totalMin = hwBlocks.reduce((acc, b) => acc + minutesBetween(parseLocal(b.start), parseLocal(b.end)), 0);
    expect(totalMin).toBe(90);

    const dates = hwBlocks.map((b) => b.date).sort();
    expect(new Set(dates).size).toBe(2);
    expect(Math.abs(dayDiff(dates[0], dates[1]))).toBeGreaterThanOrEqual(2);
    expect(dates).toEqual(["2026-12-06", "2026-12-08"]);

    // Never overlaps Wednesday ThinkAcademy class + 30m prep (17:30–21:30)
    expect(res.blocks.some((b) => b.start < "2026-12-09T21:30" && b.end > "2026-12-09T17:30")).toBe(false);
    expect(res.atRisk).toEqual([]);
  });

  it("falls back to distinct consecutive days (minGapDays=1) when <2 days remain before deadline", () => {
    const now = new Date(2026, 11, 6, 14, 0); // Sun Dec 6 2026, 14:00
    const s = defaultState();
    for (const b of s.buckets) b.target_hours = 0;
    s.tasks.push(makeTask({ id: "aime-hw-tight", due_at: "2026-12-07T22:00", estimated_minutes: 90 }));

    const res = plan(s, now, { newId: nextId });
    const hwBlocks = res.blocks.filter((b) => b.task_id === "aime-hw-tight");
    expect(hwBlocks).toHaveLength(2);
    const dates = hwBlocks.map((b) => b.date).sort();
    expect(dates).toEqual(["2026-12-06", "2026-12-07"]);
    expect(res.atRisk).toEqual([]);
  });

  it("never stacks multiple sittings on the same day unless deadline is today", () => {
    const now = new Date(2026, 11, 6, 10, 0); // Sun Dec 6 2026, 10:00

    // Case 1: due tomorrow, but tomorrow is completely blacked out -> does NOT stack both on today
    const sTomorrow = defaultState();
    for (const b of sTomorrow.buckets) b.target_hours = 0;
    sTomorrow.events.push({
      id: "all-day-mon",
      title: "All-day trip",
      kind: "blackout",
      start: "2026-12-07T00:00",
      end: "2026-12-07T23:59",
    });
    sTomorrow.tasks.push(makeTask({ id: "aime-hw-blocked", due_at: "2026-12-07T22:00", estimated_minutes: 90 }));
    const rTomorrow = plan(sTomorrow, now, { newId: nextId });
    const placedTomorrow = rTomorrow.blocks.filter((b) => b.task_id === "aime-hw-blocked");
    expect(placedTomorrow).toHaveLength(1);
    expect(placedTomorrow[0].date).toBe("2026-12-06");

    // Case 2: due today -> allows placing both sittings today so work finishes on time
    const sToday = defaultState();
    for (const b of sToday.buckets) b.target_hours = 0;
    sToday.tasks.push(makeTask({ id: "aime-hw-today", due_at: "2026-12-06T22:00", estimated_minutes: 90 }));
    const rToday = plan(sToday, now, { newId: nextId });
    const placedToday = rToday.blocks.filter((b) => b.task_id === "aime-hw-today");
    expect(placedToday.reduce((acc, b) => acc + minutesBetween(parseLocal(b.start), parseLocal(b.end)), 0)).toBe(90);
    expect(placedToday.every((b) => b.date === "2026-12-06")).toBe(true);
  });

  it("spaces Tier 2 AIME bucket sessions >= 2 days apart across a full week and avoids Tier 1 AIME days", () => {
    const now = new Date(2026, 11, 7, 9, 0); // Mon Dec 7 2026, 09:00
    const s = defaultState();
    for (const b of s.buckets) {
      b.week = "2026-W50";
      b.target_hours = b.key === "AIME" ? 3 : 0; // 180m = 2 sessions of 90m
    }

    const res = plan(s, now, { newId: nextId });
    const aimeDates = [...new Set(res.blocks.filter((b) => b.bucket === "AIME").map((b) => b.date))].sort();
    expect(aimeDates.length).toBe(2);
    expect(Math.abs(dayDiff(aimeDates[0], aimeDates[1]))).toBeGreaterThanOrEqual(2);

    // Now add a Tier 1 Think Academy HW task (90m, due Wed Dec 9) and bump AIME target to 4.5h (270m total -> 90m Tier 1 + 180m Tier 2)
    const sCombined = defaultState();
    for (const b of sCombined.buckets) {
      b.week = "2026-W50";
      b.target_hours = b.key === "AIME" ? 4.5 : 0;
    }
    sCombined.events.push({
      id: "ta-wed",
      title: "ThinkAcademy AIME Class",
      kind: "event",
      start: "2026-12-09T18:00",
      end: "2026-12-09T21:00",
    });
    sCombined.tasks.push(makeTask({ id: "aime-hw", due_at: "2026-12-09T18:00", estimated_minutes: 90 }));

    const res2 = plan(sCombined, new Date(2026, 11, 6, 14, 0), { newId: nextId });
    const t1Days = new Set(res2.blocks.filter((b) => b.task_id === "aime-hw").map((b) => b.date));
    const t2Days = new Set(res2.blocks.filter((b) => b.kind === "bucket" && b.bucket === "AIME").map((b) => b.date));
    for (const d of t2Days) expect(t1Days.has(d)).toBe(false);
    // All AIME days (Tier 1 + Tier 2) should be distinct (max 1 sitting per day)
    const allAimeDays = [...t1Days, ...t2Days].sort();
    expect(new Set(allAimeDays).size).toBe(allAimeDays.length);
  });

  it("helpers isThinkAcademyOrAIME and aimeGapOk work accurately", () => {
    expect(isThinkAcademyOrAIME({ bucket: "AIME" })).toBe(true);
    expect(isThinkAcademyOrAIME({ course: "Think Academy", title: "HW 1" })).toBe(true);
    expect(isThinkAcademyOrAIME({ course: "AP Physics", title: "Lab 3" })).toBe(false);

    const used = new Set(["2026-12-06"]);
    expect(aimeGapOk("2026-12-06", used, 2)).toBe(false);
    expect(aimeGapOk("2026-12-07", used, 2)).toBe(false);
    expect(aimeGapOk("2026-12-08", used, 2)).toBe(true);
    expect(aimeGapOk("2026-12-07", used, 1)).toBe(true);
    expect(aimeGapOk("2026-12-06", used, 1)).toBe(false);
  });
});

describe("Think Academy AIME track metadata & problem count", () => {
  it("exposes 12 sessions (6 weeks × 2 sessions × 5 problems) with updated labels", () => {
    const aime = trackFor("AIME")!;
    expect(aime.name).toBe("Think Academy · AIME HW (2×5/wk)");
    expect(aime.title).toBe("Think Academy AIME Homework · Weekly 2 Sessions × 5 Problems");
    expect(aime.labels).toEqual({ math: "Weekly topic", lab: "Homework set (5 problems)" });
    expect(aime.days).toHaveLength(12);
    expect(aime.days.every((d) => d.problems === 5)).toBe(true);
    expect(aime.days[0].theme).toContain("Week 1 · Session 1 (#1–#5)");
    expect(aime.days[11].theme).toContain("Week 6 · Session 2 (#6–#10)");
  });

  it("defaultProblemCount parses ranges, explicit problem counts, and defaults to 5", () => {
    expect(defaultProblemCount("AIME")).toBe(5);
    expect(defaultProblemCount("Think Academy HW")).toBe(5);
    expect(defaultProblemCount("Week 1 · Session 2 (#6–#10)")).toBe(5);
    expect(defaultProblemCount("Full Mock (#1–#15)")).toBe(15);
    expect(defaultProblemCount("Practice 8 problems")).toBe(8);
    expect(defaultProblemCount("25 problems")).toBe(15);
    expect(defaultProblemCount("0 problems")).toBe(1);
    expect(defaultProblemCount("Physics")).toBe(5);
  });
});

describe("Store offline browser_usage preservation & timer subtimers normalization", () => {
  it("preserves newer or missing browser_usage when settleOffline(true) restores kept offline edits", async () => {
    let version = 1;
    const remoteDoc = defaultState();
    const newerUsage: BrowserUsage = {
      config: {
        mode: "study_blocks",
        blocklist: ["reddit.com"],
        allowlist: ["artofproblemsolving.com"],
        block_yt_shorts: true,
        block_youtube_all: false,
        updated_at: "2026-12-06T15:00:00Z",
      },
      days: {
        "2026-12-06": {
          date: "2026-12-06",
          by_domain: {
            "artofproblemsolving.com": { category: "study", seconds: 2400, visits: 3, blocked: 0 },
          },
          blocked_attempts: 2,
          bypasses: 0,
        },
      },
    };
    remoteDoc.browser_usage = structuredClone(newerUsage);

    const transport: Transport = {
      async get() { return { version, state: structuredClone(remoteDoc) }; },
      async put(base, st) {
        if (base !== version) return { ok: false, version, state: structuredClone(remoteDoc) };
        version++;
        Object.assign(remoteDoc, structuredClone(st));
        return { ok: true, version };
      },
    };

    const store = new Store(transport, false);
    await store.load();

    // Simulate kept offline edits with NO browser_usage
    const offlineState = defaultState();
    offlineState.events.push({ id: "ev1", title: "Offline Dentist", kind: "event", start: "2026-12-07T16:30", end: "2026-12-07T17:30" });
    store.offline = offlineState;

    store.settleOffline(true);
    await store.flush();

    expect(store.state.events.map((e) => e.id)).toEqual(["ev1"]);
    expect(store.state.browser_usage).toEqual(newerUsage);
    expect(remoteDoc.browser_usage).toEqual(newerUsage);
  });

  it("preserves live browser_usage days/config when kept offline edits hold older browser_usage", () => {
    const store = new Store(null, false);
    store.state.browser_usage = {
      config: {
        mode: "strict_study",
        blocklist: ["youtube.com"],
        allowlist: [],
        block_yt_shorts: true,
        block_youtube_all: true,
        updated_at: "2026-12-06T16:00:00Z",
      },
      days: {
        "2026-12-06": {
          date: "2026-12-06",
          by_domain: { "khanacademy.org": { category: "study", seconds: 1800, visits: 2, blocked: 0 } },
          blocked_attempts: 5,
          bypasses: 0,
        },
      },
    };

    const kept = defaultState();
    kept.tasks.push(makeTask({ id: "kept-task" }));
    kept.browser_usage = {
      config: {
        mode: "study_blocks",
        blocklist: [],
        allowlist: [],
        block_yt_shorts: true,
        block_youtube_all: false,
        updated_at: "2026-12-05T10:00:00Z",
      },
      days: {
        "2026-12-05": {
          date: "2026-12-05",
          by_domain: { "khanacademy.org": { category: "study", seconds: 900, visits: 1, blocked: 0 } },
          blocked_attempts: 1,
          bypasses: 0,
        },
        "2026-12-06": {
          date: "2026-12-06",
          by_domain: { "khanacademy.org": { category: "study", seconds: 120, visits: 1, blocked: 0 } },
          blocked_attempts: 0,
          bypasses: 0,
        },
      },
    };
    store.offline = kept;
    store.settleOffline(true);

    expect(store.state.tasks.map((t) => t.id)).toEqual(["kept-task"]);
    expect(store.state.browser_usage?.config.mode).toBe("strict_study");
    expect(store.state.browser_usage?.days["2026-12-06"].by_domain["khanacademy.org"].seconds).toBe(1800);
    expect(store.state.browser_usage?.days["2026-12-05"].by_domain["khanacademy.org"].seconds).toBe(900);
  });

  it("normalizes timer.subtimers safely in normalize()", () => {
    const raw = {
      timer: {
        state: "running" as const,
        elapsed_sec: 120,
        active_subtimer_id: "p2",
        subtimers: [
          { id: "p1", label: "#1", state: "done" as const, elapsed_sec: 300, status: "solved" as const },
          { id: "p2", label: "#2", state: "bogus" as never, elapsed_sec: -10, status: "bad" as never },
          { id: "", label: "missing id", state: "idle" as const, elapsed_sec: 0 },
        ],
      },
    } as unknown as Partial<State>;

    const norm = normalize(raw);
    expect(norm.timer.subtimers).toEqual([
      { id: "p1", label: "#1", state: "done", elapsed_sec: 300, status: "solved" },
      { id: "p2", label: "#2", state: "idle", elapsed_sec: 0 },
    ]);
    expect(norm.timer.active_subtimer_id).toBe("p2");

    const badActive = normalize({
      timer: {
        state: "idle",
        elapsed_sec: 0,
        active_subtimer_id: "missing",
        subtimers: [{ id: "p1", label: "#1", state: "idle", elapsed_sec: 0 }],
      },
    });
    expect(badActive.timer.active_subtimer_id).toBeUndefined();

    const nonArray = normalize({
      timer: { state: "idle", elapsed_sec: 0, subtimers: "corrupt" as never, active_subtimer_id: "p1" },
    });
    expect(nonArray.timer.subtimers).toBeUndefined();
    expect(nonArray.timer.active_subtimer_id).toBeUndefined();
  });
});
