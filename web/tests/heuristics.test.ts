import { describe, expect, it } from "vitest";
import { dayNum, heuristicEstimate, intendedTools, ruleParse, validateCalls } from "../src/ai/heuristics";
import { defaultState } from "../src/core/types";

const NOW = new Date(2026, 10, 19, 15, 0);
const B = defaultState().buckets;

describe("rule parser (LLM fallback)", () => {
  it("banquet tonight + pre-clear physics", () => {
    const c = ruleParse("I have a banquet at 7 tonight, preclear my physics homework before 6:30", NOW, B);
    expect(c[0]).toMatchObject({ tool: "add_event", args: { title: "Banquet", date: "2026-11-19", start: "19:00" } });
    expect(c[1]).toMatchObject({ tool: "preclear_task", args: { date: "2026-11-19", before: "18:30" } });
  });
  it("event with a stated duration gets an explicit end (live #612)", () => {
    expect(ruleParse("I have a team meeting at 6pm today for 1 hour", NOW, B)[0])
      .toMatchObject({ tool: "add_event", args: { title: "Team Meeting", date: "2026-11-19", start: "18:00", end: "19:00" } });
    expect(ruleParse("I have a banquet at 7 tonight for 2 hours", NOW, B)[0])
      .toMatchObject({ tool: "add_event", args: { title: "Banquet", start: "19:00", end: "21:00" } });
    expect(ruleParse("I have a meeting at 6 today for 30 minutes", NOW, B)[0])
      .toMatchObject({ tool: "add_event", args: { start: "18:00", end: "18:30" } });
    // an explicit range end still wins over a trailing duration phrase
    expect(ruleParse("I have a banquet at 7 tonight to 9pm", NOW, B)[0])
      .toMatchObject({ tool: "add_event", args: { start: "19:00", end: "21:00" } });
    // no duration stated: end stays null (engine defaults it), as before
    expect(ruleParse("I have a banquet at 7 tonight", NOW, B)[0])
      .toMatchObject({ tool: "add_event", args: { start: "19:00", end: null } });
  });
  it("dated task phrasing creates an add_task (live #619)", () => {
    expect(ruleParse("I have math homework due tomorrow 45m", NOW, B)[0])
      .toMatchObject({ tool: "add_task", args: { title: "math homework", due_date: "2026-11-20", estimated_minutes: 45, course: null, work_mode: null, description: null } });
    expect(ruleParse("I have physics lab report due Friday for 1 hour", NOW, B)[0])
      .toMatchObject({ tool: "add_task", args: { title: "physics lab report", due_date: "2026-11-20", estimated_minutes: 60, course: "PHYSICS" } });
    expect(ruleParse("add task bio worksheet due tomorrow 30m", NOW, B)[0])
      .toMatchObject({ tool: "add_task", args: { title: "bio worksheet", due_date: "2026-11-20", estimated_minutes: 30 } });
    // no duration stated: estimate stays null (engine defaults it)
    expect(ruleParse("I have math homework due tomorrow", NOW, B)[0])
      .toMatchObject({ tool: "add_task", args: { estimated_minutes: null } });
    // moving an existing task's deadline is still set_due, never a duplicate add_task
    expect(ruleParse("my math homework is due tomorrow", NOW, B).map((c) => c.tool)).toEqual(["set_due"]);
    expect(ruleParse("the physics essay got extended to Friday", NOW, B).map((c) => c.tool)).toEqual(["set_due"]);
    // exams still go through add_exam, not add_task
    expect(ruleParse("I have a math quiz on Friday", NOW, B)[0]).toMatchObject({ tool: "add_exam" });
    expect(ruleParse("I have a chemistry test due tomorrow", NOW, B).some((c) => c.tool === "add_task")).toBe(false);
  });
  it("digs into Canvas classes", () => {
    expect(ruleParse("what's my grade in bio?", NOW, B)[0]).toMatchObject({ tool: "ask_canvas", args: { what: "grades", course: "bio" } });
    expect(ruleParse("any announcements for chemistry", NOW, B)[0]).toMatchObject({ tool: "ask_canvas", args: { what: "announcements", course: "chemistry" } });
    expect(ruleParse("show my missing assignments", NOW, B)[0]).toMatchObject({ tool: "ask_canvas", args: { what: "assignments", search: "missing" } });
  });
  it("timer, email drafts and mood", () => {
    expect(ruleParse("start a focus session for AIME", NOW, B)[0]).toMatchObject({ tool: "timer", args: { action: "start", target: "AIME" } });
    expect(ruleParse("pause the timer", NOW, B)[0]).toMatchObject({ tool: "timer", args: { action: "pause" } });
    const e = ruleParse("email my counselor about a 1:1 meeting this week", NOW, B)[0];
    expect(e.tool).toBe("draft_email");
    expect(e.args.to).toBe("counselor");
    expect(String(e.args.body)).toContain("1:1 meeting");
    expect(ruleParse("I'm so overwhelmed", NOW, B)[0]).toMatchObject({ tool: "check_in", args: { mood: 1 } });
    expect(ruleParse("i feel great", NOW, B)[0]).toMatchObject({ tool: "check_in", args: { mood: 5 } });
  });
  it("bucket target, estimate and done", () => {
    expect(ruleParse("bump AIME target to 8", NOW, B)[0]).toMatchObject({ tool: "set_bucket_target", args: { bucket: "AIME", hours: 8 } });
    expect(ruleParse("bump physics goal to 4 hours", NOW, B)[0]).toMatchObject({ tool: "set_bucket_target", args: { bucket: "PHYSICS", hours: 4 } });
    expect(ruleParse("set physics lab estimate to 2 hours", NOW, B)[0]).toMatchObject({ tool: "set_estimate", args: { minutes: 120 } });
    expect(ruleParse("I finished my calc homework", NOW, B)[0]).toMatchObject({ tool: "mark_done" });
  });
  it("recognizes the source date when moving an existing weekly block", () => {
    expect(ruleParse("move my AIME block from today to tomorrow evening", NOW, B)[0])
      .toMatchObject({ tool: "move_block", args: { target: "AIME", from_date: "2026-11-19", to_date: "2026-11-20", window: "evening" } });
  });
  it("validateCalls drops malformed LLM output", () => {
    const ok = validateCalls({ calls: [
      { tool: "add_event", args: { title: "Game", date: "2026-11-20", start: "18:00" } },
      { tool: "add_event", args: { title: "Bad", date: "tomorrow", start: "6pm" } },
      { tool: "rm_rf", args: {} },
      { name: "draft_email", arguments: JSON.stringify({ to: "counselor", subject: "Hi", body: "Hello" }) },
      { tool: "check_in", args: { mood: 9 } },
    ] });
    expect(ok.map((c) => c.tool)).toEqual(["add_event", "draft_email"]);
  });
  it("rejects an add_event whose end time is malformed, but allows a missing end", () => {
    const ok = validateCalls({ calls: [
      { tool: "add_event", args: { title: "Practice", date: "2026-11-20", start: "18:00" } },
      { tool: "add_event", args: { title: "Practice", date: "2026-11-20", start: "18:00", end: "20:00" } },
      { tool: "add_event", args: { title: "Bad", date: "2026-11-20", start: "18:00", end: "8pm" } },
      { tool: "add_event", args: { title: "Bad", date: "2026-11-20", start: "18:00", end: "25:00" } },
    ] });
    expect(ok).toHaveLength(2);
    expect(ok.map((c) => c.args.end)).toEqual([undefined, "20:00"]);
  });
  it("allows explicit routine edits and rejects invalid settings", () => {
    const calls = validateCalls([
      { tool: "set_schedule", args: { school_days: [1, 2, 3, 4, 5], school_start: "9:00", school_end: "16:00", after_school_min: 30 } },
      { tool: "set_schedule", args: { sleep_cutoff: "25:00" } },
      { tool: "set_schedule", args: { secret: true } },
      { tool: "move_block", args: { target: "AIME", from_date: "last week", to_date: "2026-11-20" } },
    ]);
    expect(calls).toEqual([{ tool: "set_schedule", args: { school_days: [1, 2, 3, 4, 5], school_start: "09:00", school_end: "16:00", after_school_min: 30 } }]);
    expect(intendedTools("change my school day to start at 9 and end at 4").has("set_schedule")).toBe(true);
    expect(intendedTools("what time does school start?").has("set_schedule")).toBe(false);
  });
  it("only enables saved milestones when the student asks to create them", () => {
    expect(intendedTools("Create a college roadmap and add its milestones to Tasks").has("add_task")).toBe(true);
    expect(intendedTools("What should I do to prepare for college?").has("add_task")).toBe(false);
    expect(validateCalls([
      { tool: "add_task", args: { title: "Research programs", course: "College Planning", due_date: "2027-01-15", estimated_minutes: 60 } },
      { tool: "add_task", args: { title: "Bad date", course: "College Planning", due_date: "next year" } },
    ])).toEqual([{ tool: "add_task", args: { title: "Research programs", course: "College Planning", due_date: "2027-01-15", estimated_minutes: 60 } }]);
  });
  it("rules path still covers the newer tools when no model is loaded", () => {
    expect(ruleParse("clear my whole Tuesday", NOW, B).map((c) => c.tool)).toContain("clear_day");
    const focus = ruleParse("this week is all about the AIME", NOW, B);
    expect(focus[0]?.tool).toBe("set_weekly_focus");
    expect(focus[0]?.args.focus).toBe("all about the AIME");
    expect(ruleParse("why is my plan like this", NOW, B).map((c) => c.tool)).toContain("explain_plan");
  });
  it("heuristic estimate counts problems", () => {
    const e = heuristicEstimate({ category: "homework", course: "AP Calculus BC", title: "HW 6.3", description: "6.3 #1-29 odd", points: 10 });
    expect(e.minutes).toBeGreaterThanOrEqual(40);
    expect(e.minutes).toBeLessThanOrEqual(65);
    expect(e.source).toBe("heuristic");

    const sameChap = heuristicEstimate({ category: "homework", course: "Algebra 2", title: "Practice 2.1-2.10", points: 10 });
    expect(sameChap.minutes).toBe(30);

    const unrelatedDec = heuristicEstimate({ category: "homework", course: "Algebra 2", title: "Rubric reflection 3.10-4.2", points: 10 });
    expect(unrelatedDec.minutes).toBe(35);
  });
});

describe("validateCalls add_block end-of-day clamp (audit round 4)", () => {
  it("clamps a missing end that would cross midnight to 23:59 instead of 24:30", () => {
    const calls = validateCalls([{
      tool: "add_block",
      args: { what: "Late review", kind: "study", start: "23:30", minutes: 60, dates: ["2026-12-14"] },
    }]);
    expect(calls).toHaveLength(1);
    expect(calls[0].args.end).toBe("23:59");
  });

  it("still derives a normal end when start + minutes fits in the day", () => {
    const calls = validateCalls([{
      tool: "add_block",
      args: { what: "Evening review", kind: "study", start: "22:30", minutes: 60, dates: ["2026-12-14"] },
    }]);
    expect(calls).toHaveLength(1);
    expect(calls[0].args.end).toBe("23:30");
  });

  it("drops a block starting at 23:59 whose clamped end is not after start", () => {
    const calls = validateCalls([{
      tool: "add_block",
      args: { what: "Too late", kind: "study", start: "23:59", minutes: 30, dates: ["2026-12-14"] },
    }]);
    expect(calls).toHaveLength(0);
  });
});

describe("audit round 5 fixes (heuristics)", () => {
  it("dayNum requires an exact day name: 'sunblock' is not Sunday", () => {
    expect(dayNum("sun")).toBe(7);
    expect(dayNum("Sunday")).toBe(7);
    expect(dayNum("sunblock")).toBeNull();
    expect(dayNum("monopoly")).toBeNull();
    expect(dayNum("tues")).toBe(2);
    expect(dayNum("thurs")).toBe(4);
    expect(dayNum("saturday")).toBe(6);
  });

  it("rejects a set_workload with an invalid level", () => {
    const calls = validateCalls([{ tool: "set_workload", args: { level: "way heavier", date: "2026-11-20" } }]);
    expect(calls).toHaveLength(0);
    expect(validateCalls([{ tool: "set_workload", args: { level: "heavier", date: "2026-11-20" } }])).toHaveLength(1);
    // minutes-only form still works without a level
    expect(validateCalls([{ tool: "set_workload", args: { daily_minutes: 120 } }])).toHaveLength(1);
  });

  it("handles a week-wrapping trip range ('Friday to Monday' said midweek)", () => {
    // NOW is Thursday 2026-11-19: "Friday to Monday" must span Fri 20 -> Mon 23.
    const calls = ruleParse("I'm going on a trip Friday to Monday", NOW, B);
    const trip = calls.find((c) => c.tool === "days_off" && c.args.away === true);
    expect(trip).toBeTruthy();
    expect(trip!.args.dates).toEqual(["2026-11-20", "2026-11-21", "2026-11-22", "2026-11-23"]);
  });

  it("still parses a same-week trip range", () => {
    const calls = ruleParse("I'm going on a trip Friday to Saturday", NOW, B);
    const trip = calls.find((c) => c.tool === "days_off" && c.args.away === true);
    expect(trip!.args.dates).toEqual(["2026-11-20", "2026-11-21"]);
  });
});
