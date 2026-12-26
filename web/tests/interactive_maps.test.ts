import { describe, expect, it } from "vitest";
import { LLMClient } from "../src/ai/llmClient";
import { buildMatrixMarkdownSummary, distinctCourseTones } from "../src/app/matrixView";
import { Engine } from "../src/app/engine";
import { rankTasksWithOptions } from "../src/core/matrix";
import { Store } from "../src/core/store";
import {
  buildStudyGraph,
  computeBottlenecks,
  exportStudyGraphMarkdown,
  findConceptPath,
} from "../src/core/studyGraph";
import { defaultState, type Task } from "../src/core/types";

function makeTask(p: Partial<Task>): Task {
  return {
    id: p.id ?? "t-1",
    source: "manual",
    course: "AIME",
    title: "Modular arithmetic practice",
    category: "homework",
    task_type: "HW",
    cognitive_load: 4,
    llm_minutes: 45,
    estimated_minutes: 45,
    human_minutes: 45,
    confidence: 0.9,
    recommended_45m_blocks: [45],
    est_source: "human",
    logged_minutes: 0,
    status: "open",
    ...p,
  };
}

describe("Study Graph & Priority Matrix interactive map helpers", () => {
  it("traces shortest concept paths, computes bottlenecks, and exports Markdown brief", () => {
    const now = new Date(2026, 11, 8, 15, 0);
    const st = defaultState();
    st.grades = [{ course: "AIME", score: 82, grade: "B-", target: 93, updated: "2026-12-08T10:00", history: [] }];
    st.tasks.push(
      makeTask({ id: "t-mod", course: "AIME", title: "Modular Arithmetic & CRT problems" }),
      makeTask({ id: "t-mod2", course: "AIME", title: "Fermat congruence drill" }),
    );
    const graph = buildStudyGraph(st, now);

    const subj = graph.nodes.find((n) => n.kind === "subject" && n.label === "AIME");
    const taskNode = graph.nodes.find((n) => n.id === "task:t-mod");
    expect(subj).toBeTruthy();
    expect(taskNode).toBeTruthy();

    const path = findConceptPath(graph, subj!.id, taskNode!.id);
    expect(path).not.toBeNull();
    expect(path!.nodes[0].id).toBe(subj!.id);
    expect(path!.nodes[path!.nodes.length - 1].id).toBe(taskNode!.id);
    expect(path!.edges.length).toBe(path!.nodes.length - 1);

    const bottlenecks = computeBottlenecks(graph, 5);
    expect(bottlenecks.length).toBeGreaterThan(0);
    expect(bottlenecks[0].openTaskCount).toBeGreaterThan(0);

    const md = exportStudyGraphMarkdown(graph, graph.nodes.slice(0, 6), graph.edges.slice(0, 6), path);
    expect(md).toContain("# Study Knowledge Graph Summary");
    expect(md).toContain("## Traced Path");
    expect(md).toContain("Modular Arithmetic");
  });

  it("supports custom cutoffs/weights in Priority Matrix and exports action summary", () => {
    const now = new Date(2026, 11, 8, 15, 0);
    const st = defaultState();
    st.tasks.push(
      makeTask({
        id: "t-quick-today",
        course: "AP English",
        title: "Short vocabulary check",
        due_at: "2026-12-12T23:59",
        do_today: true,
        estimated_minutes: 20,
        human_minutes: 20,
      }),
      makeTask({
        id: "t-imp-later",
        course: "AP Physics C",
        title: "Final exam lab project",
        category: "project",
        due_at: "2026-12-20T23:59",
        priority: "high",
        estimated_minutes: 120,
        human_minutes: 120,
      }),
    );

    const ranked = rankTasksWithOptions(st, now, {
      urgencyCutoff: 0.45,
      importanceCutoff: 0.5,
      weights: { urgency: 0.6, importance: 0.3, quickWin: 0.1 },
    });
    const quick = ranked.find((r) => r.task.id === "t-quick-today")!;
    const proj = ranked.find((r) => r.task.id === "t-imp-later")!;
    expect(quick.signals.urgency).toBe(1); // do_today pushes urgency to 1.0
    expect(proj.quadrant).toBe("schedule");

    expect(quick.quadrant).toBe("quick");
    // Relax importanceCutoff so a normal-priority quick-today item shifts into Do now
    const shifted = rankTasksWithOptions(st, now, {
      urgencyCutoff: 0.45,
      importanceCutoff: 0.35,
    });
    expect(shifted.find((r) => r.task.id === "t-quick-today")!.quadrant).toBe("do");

    const md = buildMatrixMarkdownSummary(ranked);
    expect(md).toContain("# Priority Matrix Action Plan");
    expect(md).toContain("Final exam lab project");
  });

  it("mutates priority, do_today, quadrants, and batch selections with immediate replan", () => {
    const now = new Date(2026, 11, 8, 15, 0);
    const store = new Store(null, false);
    const base = defaultState();
    base.tasks.push(
      makeTask({ id: "t-a", title: "History essay", due_at: "2026-12-12T23:59", estimated_minutes: 45, human_minutes: 45 }),
      makeTask({ id: "t-b", title: "Biology worksheet", due_at: "2026-12-13T23:59", estimated_minutes: 30, human_minutes: 30 }),
    );
    store.state = base;
    const engine = new Engine(store, new LLMClient(), () => now);

    engine.moveTaskToQuadrant("t-a", "do");
    const ta = store.state.tasks.find((t) => t.id === "t-a")!;
    expect(ta.priority).toBe("high");
    expect(ta.do_today).toBe(true);
    expect(store.state.blocks.some((b) => b.task_id === "t-a" && b.date === "2026-12-08")).toBe(true);

    engine.setTaskDoToday("t-a", false);
    expect(store.state.tasks.find((t) => t.id === "t-a")!.do_today).toBe(false);

    const n = engine.batchUpdateTasks(["t-a", "t-b"], { priority: "low", done: true });
    expect(n).toBe(2);
    expect(store.state.tasks.every((t) => t.status === "done")).toBe(true);
  });
});

describe("imp-web-ui audit fixes (#523 #17,#19 matrix)", () => {
  it("source guards: inspector quadrant-move control + in-place top3/inspector sync without full render", async () => {
    const { readFileSync } = await import("node:fs");
    const src = readFileSync(new URL("../src/app/matrixView.ts", import.meta.url), "utf8");
    expect(src).toContain("mx-quadrant-move-btn");
    expect(src).toContain("Move task to quadrant");
    expect(src).toContain("onMoveQuadrant(tk.id, q)");
    expect(src).toContain("renderTop3Fn");
    expect(src).toContain("renderInspectorFn");
    expect(src).toContain("mx-top3-host");
    expect(src).toContain("mx-inspector-host");
    // In-place path must not steal focus via a full render when hosts exist.
    const idx = src.indexOf("const rerenderResultsInPlace");
    expect(src.slice(idx, idx + 900)).toContain("renderTop3Fn?.()");
    expect(src.slice(idx, idx + 900)).toContain("renderInspectorFn?.()");
  });

  it("source guards: extension load seq + dirty guard, worksheets bar + alert dedupe, screenshot worker reset", async () => {
    const { readFileSync } = await import("node:fs");
    const ext = readFileSync(new URL("../src/app/extensionView.ts", import.meta.url), "utf8");
    expect(ext).toContain("loadSeq");
    expect(ext).toContain("formDirty");
    expect(ext).toContain("refreshBtn.disabled = true");
    // Save invalidates any in-flight load so a stale GET can't clobber saved rules.
    expect(ext).toContain("loadSeq++;");
    const wv = readFileSync(new URL("../src/app/worksheetsView.ts", import.meta.url), "utf8");
    expect(wv).toContain("if (worksheetId || downloadUrl)");
    expect(wv).toContain("querySelectorAll('[role=\"alert\"]')");
    const shot = readFileSync(new URL("../src/app/screenshot.ts", import.meta.url), "utf8");
    expect(shot).toContain("clearIdleTimer()");
    expect(shot).toContain("worker = null");
    expect(shot).toContain("ocrChain");
    const linked = readFileSync(new URL("../src/app/linkedAccountsView.ts", import.meta.url), "utf8");
    expect(linked).toContain("clearInvite()");
    expect(linked).toContain("linked-account-retry-btn");
    // refresh() is sequence-guarded against out-of-order responses.
    expect(linked).toContain("refreshSeq");
    expect(linked).toContain("if (seq !== refreshSeq) return;");
    const sg = readFileSync(new URL("../src/app/studyGraphView.ts", import.meta.url), "utf8");
    expect(sg).toContain("State | (() => State)");
    expect(sg).not.toContain("deps.state.tasks");
    // KPI/bridges/clusters live in hosts re-rendered by refreshAll() (no stale snapshot).
    expect(sg).toContain("kpiHost.replaceChildren(renderKpiStrip(graph))");
    expect(sg).toContain("renderLiveSections?.()");
    expect(sg).toContain("renderBridgesSection");
    expect(sg).toContain("renderClustersSection");
    expect(sg).not.toContain("bridgesSection,");
    expect(sg).not.toContain("clustersSection,");
  });

  it("source guards: worksheets search re-renders only the list host (input never recreated)", async () => {
    const { readFileSync } = await import("node:fs");
    const wv = readFileSync(new URL("../src/app/worksheetsView.ts", import.meta.url), "utf8");
    expect(wv).toContain("ws-list-host");
    expect(wv).toContain("function renderListHost()");
    expect(wv).toContain("listHost.replaceChildren");
    expect(wv).toContain("allWorksheets");
    // Search/track handlers must update the host in place, not rely on a
    // caller full render() that detaches the search <input> (Playwright stale).
    const idx = wv.indexOf("searchInput.oninput");
    expect(idx).toBeGreaterThan(-1);
    expect(wv.slice(idx, idx + 500)).toContain("renderListHost()");
  });

  it("distinctCourseTones: <=6 courses never share a tone (hash collisions resolved)", () => {
    // main.ts hash collisions (e.g. Bio/USAAIO/ACT all violet) must be resolved.
    const hash = (c: string) => { let x = 0; for (const ch of c) x = (x * 31 + ch.charCodeAt(0)) >>> 0; return ["violet", "blue", "green", "orange", "pink", "teal"][x % 6]; };
    const courses = ["AIME", "PHYSICS", "Bio", "Calc", "USAAIO", "ACT"];
    const tones = distinctCourseTones(courses, hash);
    expect(new Set(tones.values()).size).toBe(courses.length);
    expect(tones.get("AIME")).toBe(hash("AIME")); // first course keeps its hash tone
    expect(tones.get("USAAIO")).not.toBe(hash("USAAIO")); // violet collision bumped to unused tone
  });

  it("source guards: linked fresh-token copy + single Revoked badge; study-graph server-vs-local labels", async () => {
    const { readFileSync } = await import("node:fs");
    const linked = readFileSync(new URL("../src/app/linkedAccountsView.ts", import.meta.url), "utf8");
    expect(linked).toContain("freshTokens");
    expect(linked).toContain("freshTokens.set(account.id, account.token)");
    expect(linked).toContain("a.token ?? freshTokens.get(a.id)");
    expect(linked).toContain("await refresh(true)");
    expect(linked).toContain("linked-account-revoked-badge");
    expect(linked).not.toContain('revoked ? "Revoked" : "Revoke"');
    const sg = readFileSync(new URL("../src/app/studyGraphView.ts", import.meta.url), "utf8");
    expect(sg).toContain("server nodes");
    expect(sg).toContain("cards show local graph");
    expect(sg).toContain('kpiCard("Nodes (local)"');
    expect(sg).toContain('kpiCard("Edges (local)"');
  });
});

describe("LLMClient chat history persistence (audit round 5)", () => {
  it("saveHistory persists pruned history to sessionStorage and clearHistory removes it", () => {
    const store = new Map<string, string>();
    const g = globalThis as unknown as { sessionStorage?: Storage };
    const fake: Storage = {
      get length() { return store.size; },
      clear: () => store.clear(),
      getItem: (k: string) => store.get(k) ?? null,
      key: (i: number) => [...store.keys()][i] ?? null,
      removeItem: (k: string) => { store.delete(k); },
      setItem: (k: string, v: string) => { store.set(k, v); },
    };
    const prev = g.sessionStorage;
    g.sessionStorage = fake;
    try {
      const llm = new LLMClient(() => {});
      llm.chatHistory.push({ role: "user", content: "hello" }, { role: "assistant", content: "hi there" });
      (llm as unknown as { saveHistory: () => void }).saveHistory();
      const saved = JSON.parse(store.get("studyflow_chat_history") ?? "[]") as unknown[];
      expect(saved).toHaveLength(2);
      expect(saved[0]).toMatchObject({ role: "user", content: "hello" });

      llm.clearHistory();
      expect(llm.chatHistory).toEqual([]);
      expect(store.has("studyflow_chat_history")).toBe(false);
    } finally {
      g.sessionStorage = prev;
    }
  });
});
