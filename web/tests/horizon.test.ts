import { describe, expect, it } from "vitest";
import { MCP_SAID, decisionLines, fitContext, goalLines, goalPace, recordDecision, trendLines } from "../src/ai/context";
import { contextSections } from "../src/ai/llmClient";
import { Engine } from "../src/app/engine";
import { LLMClient } from "../src/ai/llmClient";
import { Store } from "../src/core/store";
import { defaultState, type Session } from "../src/core/types";

const NOW = new Date(2026, 10, 30, 15, 0);
const session = (bucket: string, daysAgo: number, min: number): Session => ({ id: `${bucket}${daysAgo}`, bucket, planned_min: min, actual_min: min, energy: "med", outcome: "done",
  ended_at: new Date(NOW.getTime() - daysAgo * 864e5).toISOString() });

describe("long-range memory", () => {
  it("keeps one decision per goal or setting, newest wins", () => {
    let d = recordDecision([], { tool: "set_bucket_target", args: { bucket: "ACT", hours: 2 } }, "Adjust weekly goal: ACT is now 2 h/week.", "only 2h of ACT", "2026-11-01");
    d = recordDecision(d, { tool: "set_bucket_target", args: { bucket: "AIME", hours: 5 } }, "Adjust weekly goal: AIME is now 5 h/week.", "5h AIME", "2026-11-02");
    d = recordDecision(d, { tool: "set_bucket_target", args: { bucket: "ACT", hours: 3 } }, "Adjust weekly goal: ACT is now 3 h/week.", "3h ACT", "2026-11-20");
    d = recordDecision(d, { tool: "move_block", args: { target: "ACT" } }, "Move", "move it", "2026-11-21");
    expect(d.map((x) => x.did)).toEqual(["Adjust weekly goal: AIME is now 5 h/week.", "Adjust weekly goal: ACT is now 3 h/week."]);
    expect(decisionLines({ ...defaultState(), decisions: d })).toContain("2026-11-20: Adjust weekly goal: ACT is now 3 h/week. (they said “3h ACT”)");
  });
  it("records lasting chat changes and puts them in every prompt", async () => {
    const store = new Store(null, false);
    store.state = defaultState();
    const engine = new Engine(store, new LLMClient(), () => NOW);
    await engine.run("i want to sleep at 10 from now on");
    expect(store.state.decisions?.[0]).toMatchObject({ date: "2026-11-30", said: "i want to sleep at 10 from now on" });
    const quick = fitContext(contextSections(store.state, "move AIME", NOW, false), 2500);
    expect(quick.text).toContain("Lasting changes the student asked for");
  });
  it("counts down to a goal's date", () => {
    const s = { ...defaultState(), goals: [{ id: "g", text: "Qualify for AIME", kind: "goal" as const, by: "2027-02-01", added: "2026-11-26" }] };
    expect(goalLines(s, 20, NOW)).toContain("by 2027-02-01 (9 weeks left)");
  });
  it("shows twelve weeks of hours and which way they're going", () => {
    const s = defaultState();
    s.sessions = [...[80, 73, 66, 59, 52, 45].map((d) => session("AIME", d, 180)), ...[24, 17, 10, 3].map((d) => session("AIME", d, 30))];
    const t = trendLines(s, NOW);
    expect(t).toMatch(/AIME: .*\(target \d+(\.\d+)?, last 4 weeks avg 0\.5, falling\)/);
    expect(t.split("\n")[0].split(" h/week")[0].split(" ").length).toBeLessThanOrEqual(14);
    expect(fitContext(contextSections(s, "plan my semester", NOW, true), 9000).text).toContain("last 12 weeks");
    expect(trendLines(defaultState(), NOW)).toBe("");
  });
  it("tracks a goal's pace from the hours logged since it was saved", () => {
    const s = defaultState();
    const aime = s.buckets.find((b) => b.key === "AIME")!;
    aime.target_hours = 4;
    const goal = { id: "g", text: "Qualify for AIME", kind: "goal" as const, by: "2027-02-01", added: "2026-11-16" };
    s.goals = [goal];
    s.sessions = [session("AIME", 10, 120), session("AIME", 3, 60), session("AIME", 20, 600)];
    expect(goalPace(s, goal, NOW)).toBe(" [AIME: 3.0 h since it was saved, 1.4 h/week vs target 4, behind pace]");
    expect(goalLines(s, 20, NOW)).toContain("(9 weeks left) [AIME:");
    expect(goalPace(s, { ...goal, added: "2026-11-27" }, NOW)).toBe("");
    expect(goalPace(s, { ...goal, text: "read more books" }, NOW)).toBe("");
  });
  it("says when a decision came through the assistant", () => {
    const s = { ...defaultState(), decisions: [{ date: "2026-11-19", said: MCP_SAID, did: "Adjust weekly goal: AIME is now 6 h/week", key: "set_bucket_target:AIME" }] };
    expect(decisionLines(s)).toBe("- 2026-11-19: Adjust weekly goal: AIME is now 6 h/week (asked through the study assistant)");
  });
});
