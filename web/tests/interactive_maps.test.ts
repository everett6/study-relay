import { describe, expect, it } from "vitest";
import { LLMClient } from "../src/ai/llmClient";
import { buildMatrixMarkdownSummary } from "../src/app/matrixView";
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
    const sg = readFileSync(new URL("../src/app/studyGraphView.ts", import.meta.url), "utf8");
    expect(sg).toContain("State | (() => State)");
    expect(sg).not.toContain("deps.state.tasks");
  });
});
