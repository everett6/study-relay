import { afterEach, describe, expect, it, vi } from "vitest";
import { buildBlockState } from "../bench/block-cases";
import { NOW } from "../bench/cases";
import { ruleParse, validateCalls, type ToolCall } from "../src/ai/heuristics";
import { LLMClient } from "../src/ai/llmClient";
import { Engine } from "../src/app/engine";
import { guessTopic, lookMine } from "../src/app/myData";
import { fmtDate, addDays } from "../src/core/time";
import { Store, normalize } from "../src/core/store";
import type { State } from "../src/core/types";

function withRecords(): State {
  const st = buildBlockState();
  const day = (n: number) => fmtDate(addDays(NOW, n));
  st.grades = [
    { course: "Chemistry", score: 88, grade: "B+", history: [{ date: day(-14), score: 91 }, { date: day(-7), score: 88 }], updated: day(-1) },
    { course: "English", score: 95, grade: "A", history: [], updated: day(-1) },
  ];
  st.tasks.push(
    { id: "t-lab", source: "canvas", course: "Physics", title: "Lab 4 report", category: "lab", task_type: "Lab", due_at: `${day(-3)}T23:59`,
      cognitive_load: 3, llm_minutes: 60, estimated_minutes: 60, confidence: 0.8, recommended_45m_blocks: [], est_source: "heuristic",
      logged_minutes: 60, status: "done" },
    { id: "t-ess", source: "canvas", course: "English", title: "Essay draft", category: "homework", task_type: "HW", due_at: `${day(2)}T23:59`,
      cognitive_load: 3, llm_minutes: 90, estimated_minutes: 90, confidence: 0.8, recommended_45m_blocks: [], est_source: "heuristic",
      logged_minutes: 0, status: "open" },
  );
  st.sessions.push(
    { id: "s1", bucket: "USAAIO", planned_min: 60, actual_min: 50, energy: "ok", outcome: "done", ended_at: `${day(-2)}T18:00:00Z` },
    { id: "s2", bucket: "USAAIO", planned_min: 60, actual_min: 40, energy: "ok", outcome: "done", ended_at: `${day(-20)}T18:00:00Z` },
  );
  return st;
}

describe("look_up in the student's own records", () => {
  it("finds a past grade with its history, finished work, and study time per goal", () => {
    const st = withRecords();
    const g = lookMine(st, "grades", "what was my chem grade last week", NOW);
    expect(g.records).toHaveLength(1);
    expect(g.records[0]).toMatch(/Chemistry: 88%.*history .*91%.*88%/);
    const a = lookMine(st, null, "which physics assignments did I finish", NOW);
    expect(a.topic).toBe("assignments");
    expect(a.records.some((r) => /Physics: Lab 4 report — done/.test(r))).toBe(true);
    const t = lookMine(st, null, "how many hours of USAAIO did I study", NOW);
    expect(t.records[0]).toMatch(/USAAIO: 50 min in the last 7 days, 90 min in the last 30 days/);
  });
  it("guesses the topic from the question", () => {
    expect(guessTopic("what's my average in bio")).toBe("grades");
    expect(guessTopic("any emails from my counselor")).toBe("inbox");
    expect(guessTopic("random words")).toBeNull();
  });
});

describe("look_up arguments and rules", () => {
  it("fills in the source and the trusted site, and refuses bad ones", () => {
    const [c] = validateCalls([{ tool: "look_up", args: { query: "when is the AIME" } }]);
    expect(c.args).toMatchObject({ source: "web", site: "maa" });
    expect(validateCalls([{ tool: "look_up", args: { source: "web", query: "x", site: "example.com" } }])).toHaveLength(0);
    expect(validateCalls([{ tool: "look_up", args: { source: "web", query: " " } }])).toHaveLength(0);
    expect(validateCalls([{ tool: "look_up", args: { source: "mine", query: "", topic: "passwords" } }])).toHaveLength(0);
    expect(validateCalls([{ tool: "look_up", args: { topic: "grades", query: "chem" } }])[0].args.source).toBe("mine");
  });
  it("works without a model for contest dates and study hours", () => {
    expect(ruleParse("when is the aime", NOW, buildBlockState().buckets)[0]).toMatchObject({ tool: "look_up", args: { source: "web", site: "maa" } });
    expect(ruleParse("how many hours did I study usaaio this week", NOW, buildBlockState().buckets)[0])
      .toMatchObject({ tool: "look_up", args: { source: "mine", topic: "study_time" } });
  });
});

describe("look_up in a chat turn", () => {
  afterEach(() => vi.unstubAllGlobals());
  function make(calls: ToolCall[], reply: string) {
    const store = new Store(null, false);
    store.state = withRecords();
    const llm = new LLMClient();
    llm.command = async () => ({ calls: structuredClone(calls), modelCalls: [], reply, thinking: "", via: "llm" as const });
    const asked: string[] = [];
    llm.summarize = async (q, data) => { asked.push(JSON.stringify(data)); return `Answer to: ${q}`; };
    return { engine: new Engine(store, llm, () => NOW), asked };
  }
  it("answers from the trusted site with its source, hides the model's guess, and adds no undo step", async () => {
    const urls: string[] = [];
    const fetchMock = vi.fn(async (url: RequestInfo | URL) => {
      urls.push(String(url));
      return new Response(JSON.stringify(String(url).includes("/api/lookup")
        ? { results: [{ title: "", url: "https://maa.org/x", text: "AIME is on February 5 and 6, 2027." }] } : {}));
    });
    vi.stubGlobal("fetch", fetchMock);
    vi.stubGlobal("localStorage", { getItem: () => null, setItem: () => undefined, removeItem: () => undefined });
    const { engine, asked } = make([{ tool: "look_up", args: { source: "web", site: "maa", query: "when is the AIME 2025" } }], "The AIME is on February 12.");
    const out = await engine.run("when is the AIME?");
    expect(urls.some((u) => u.includes("/api/lookup?q=when+is+the+AIME&site=maa"))).toBe(true);
    expect(asked[0]).toContain("February 5 and 6, 2027");
    expect(out.map((o) => o.text).join("\n")).toMatch(/Answer to: when is the AIME\?\nSource: https:\/\/maa.org\/x/);
    expect(out.some((o) => o.text.includes("February 12"))).toBe(false);
    expect(engine.undoLastAI()).toBeNull();
  });
  it("answers from the saved records without the network", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const { engine, asked } = make([{ tool: "look_up", args: { source: "mine", topic: "grades", query: "chem" } }], "");
    const out = await engine.run("what was my chem grade last week?");
    expect(asked[0]).toContain("Chemistry: 88%");
    expect(out[0].text).toBe("Answer to: what was my chem grade last week?");
    expect(fetchMock).not.toHaveBeenCalledWith(expect.stringContaining("/api/lookup"), expect.anything());
  });
});

describe("session times", () => {
  it("an evening session counts for today, and old UTC times are moved to local time", () => {
    const evening = new Date(2026, 11, 6, 21, 0); // 9 PM local, already tomorrow in UTC
    const store = new Store(null, false);
    store.state = withRecords();
    store.state.timer = { state: "running", started_at: new Date(+evening - 30 * 60000).toISOString(), elapsed_sec: 0, bucket: "USAAIO" };
    new Engine(store, new LLMClient(), () => evening).finishSession({ energy: "med", outcome: "done" });
    expect(store.state.sessions.at(-1)?.ended_at).toBe("2026-12-06T21:00");
    expect(lookMine(store.state, "study_time", "usaaio", evening).records.some((r) => r.includes("session 2026-12-06 USAAIO"))).toBe(true);
    const old = normalize({ sessions: [{ id: "x", bucket: "ACT", planned_min: 20, actual_min: 20, energy: "ok", outcome: "done",
      ended_at: new Date(2026, 10, 30, 16, 6).toISOString() }] });
    expect(old.sessions[0].ended_at).toBe("2026-11-30T16:06");
  });
});
