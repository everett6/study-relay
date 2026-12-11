import { describe, expect, it, vi } from "vitest";
import {
  DEFAULT_FREE_MODEL_ID,
  FALLBACK_FREE_MODELS,
  buildMatrixDistillPrompt,
  distillHomeworkWithFreeModel,
  distillMatrixWithFreeModel,
  distillTranscriptWithFreeModel,
  fetchFreeDistillModels,
  normalizeFreeModelId,
  parseLooseJson,
  type DistillApiFn,
} from "../src/ai/distill";
import { MatrixMapView, courseLoadBreakdown, isEditableTarget, tomorrowRadarIds, type MatrixViewDeps } from "../src/app/matrixView";
import { rankTasks } from "../src/core/matrix";
import { defaultState, type Task } from "../src/core/types";

function makeTask(p: Partial<Task>): Task {
  return {
    id: p.id ?? "t-1",
    source: "manual",
    course: "Biology",
    title: "Lab report",
    category: "homework",
    task_type: "HW",
    cognitive_load: 3,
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

const now = new Date(2026, 11, 8, 15, 0); // Mon 2026-12-08 15:00 local

function chatApi(reply: string): { apiFn: DistillApiFn; calls: Array<{ path: string; body: unknown }> } {
  const calls: Array<{ path: string; body: unknown }> = [];
  const apiFn = (async (path: string, body?: unknown) => {
    calls.push({ path, body });
    return { content: reply };
  }) as unknown as DistillApiFn;
  return { apiFn, calls };
}

describe("parseLooseJson resilience", () => {
  it("strips code fences, think blocks, prose, and trailing commas", () => {
    expect(parseLooseJson('```json\n{"a":1,}\n```')).toEqual({ a: 1 });
    expect(parseLooseJson('<think>reasoning</think>{"b":2}')).toEqual({ b: 2 });
    expect(parseLooseJson('Here you go: {"c":[1,2,],} hope that helps')).toEqual({ c: [1, 2] });
    expect(parseLooseJson("not json at all")).toBeNull();
  });
});

describe("fetchFreeDistillModels", () => {
  it("ranks :free models from /api/llm/models and always offers openrouter/free", async () => {
    const apiFn = (async () => ({
      models: [
        { id: "vendor/paid", name: "Paid", supported_parameters: ["tools", "response_format"], intelligence_index: 90 },
        { id: "vendor/free-a:free", name: "Free A", supported_parameters: [], intelligence_index: 10 },
        { id: "vendor/free-b:free", name: "Free B", supported_parameters: ["tools", "response_format"], intelligence_index: 40 },
      ],
    })) as unknown as DistillApiFn;
    const models = await fetchFreeDistillModels(apiFn);
    expect(models[0].id).toBe(DEFAULT_FREE_MODEL_ID);
    expect(models.map((m) => m.id)).toContain("vendor/free-b:free");
    expect(models.map((m) => m.id)).not.toContain("vendor/paid");
    const freeB = models.find((m) => m.id === "vendor/free-b:free")!;
    expect(freeB.planner_compatible).toBe(true);
  });

  it("falls back to the bundled :free list when offline", async () => {
    const apiFn: DistillApiFn = async () => { throw new Error("offline"); };
    const models = await fetchFreeDistillModels(apiFn);
    expect(models.map((m) => m.id)).toEqual(FALLBACK_FREE_MODELS.map((m) => m.id));
    expect(models.every((m) => m.id === DEFAULT_FREE_MODEL_ID || m.id.endsWith(":free"))).toBe(true);
  });

  it("normalizes non-free model ids to the free router", () => {
    expect(normalizeFreeModelId("openai/gpt-5")).toBe(DEFAULT_FREE_MODEL_ID);
    expect(normalizeFreeModelId("vendor/x:free")).toBe("vendor/x:free");
    expect(normalizeFreeModelId("")).toBe(DEFAULT_FREE_MODEL_ID);
    expect(normalizeFreeModelId(undefined)).toBe(DEFAULT_FREE_MODEL_ID);
  });
});

describe("distillMatrixWithFreeModel", () => {
  it("grades tasks, validates ids, clamps numbers, and posts an explicit :free model", async () => {
    const st = defaultState();
    const tasks = [
      makeTask({ id: "t-a", title: "History essay", due_at: "2026-12-09T23:59", estimated_minutes: 60, human_minutes: 60 }),
      makeTask({ id: "t-b", title: "Vocab check", estimated_minutes: 15, human_minutes: 15 }),
      makeTask({ id: "t-done", title: "Already done", status: "done" }),
    ];
    const reply = JSON.stringify({
      summary: "Essay first, vocab quick.",
      top_pick_id: "t-a",
      items: [
        { task_id: "t-a", quadrant: "do", priority: "high", do_today: true, est_minutes: 9999, cognitive_load: 9, first_step: "Outline thesis", reason: "Due tomorrow." },
        { task_id: "t-b", quadrant: "bogus", priority: "weird", do_today: "yes", est_minutes: 15, cognitive_load: 2, first_step: "Flashcards", reason: "Quick." },
        { task_id: "t-ghost", quadrant: "do", priority: "high", do_today: true, est_minutes: 30, cognitive_load: 3, first_step: "Nope", reason: "Unknown id must be dropped." },
        { task_id: "t-done", quadrant: "do", priority: "high", do_today: true, est_minutes: 30, cognitive_load: 3, first_step: "Nope", reason: "Done tasks must be dropped." },
      ],
    });
    const { apiFn, calls } = chatApi(reply);
    const result = await distillMatrixWithFreeModel(st, tasks, now, "vendor/free-b:free", apiFn, 120);

    expect(calls).toHaveLength(1);
    expect(calls[0].path).toBe("/api/llm/chat");
    const body = calls[0].body as { model: string; messages: Array<{ content: string }> };
    expect(body.model).toBe("vendor/free-b:free");
    expect(body.messages[1].content).toContain("History essay");
    expect(body.messages[1].content).toContain("Free study time today: ~120 minutes");

    expect(result.summary).toContain("Essay first");
    expect(result.top_pick_id).toBe("t-a");
    expect(result.modelId).toBe("vendor/free-b:free");
    expect(result.items.map((i) => i.task_id)).toEqual(["t-a", "t-b"]);
    expect(result.items[0]).toMatchObject({ quadrant: "do", priority: "high", do_today: true, est_minutes: 480, cognitive_load: 5 });
    expect(result.items[1]).toMatchObject({ quadrant: "later", priority: "normal", do_today: true });
  });

  it("survives fenced JSON with trailing commas and falls back to the first do item as top pick", async () => {
    const st = defaultState();
    const tasks = [makeTask({ id: "t-a", title: "Essay" })];
    const { apiFn } = chatApi('```json\n{"summary":"ok","top_pick_id":"ghost","items":[{"task_id":"t-a","quadrant":"do","priority":"high","do_today":true,"est_minutes":45,"cognitive_load":4,"first_step":"Start","reason":"Due soon.",},]}\n```');
    const result = await distillMatrixWithFreeModel(st, tasks, now, DEFAULT_FREE_MODEL_ID, apiFn);
    expect(result.items).toHaveLength(1);
    expect(result.top_pick_id).toBe("t-a");
  });

  it("returns empty recommendations without calling the model when nothing is open", async () => {
    const st = defaultState();
    const apiFn = vi.fn(async () => ({ content: "{}" })) as unknown as DistillApiFn;
    const result = await distillMatrixWithFreeModel(st, [makeTask({ id: "t-x", status: "done" })], now, DEFAULT_FREE_MODEL_ID, apiFn);
    expect(result.items).toEqual([]);
    expect(result.top_pick_id).toBeNull();
    expect(apiFn).not.toHaveBeenCalled();
  });

  it("builds a compact prompt with grades and capacity", () => {
    const st = defaultState();
    st.grades = [{ course: "Biology", score: 81, grade: "B-", target: 93, updated: "2026-12-08T10:00", history: [] }];
    const prompt = buildMatrixDistillPrompt(st, [makeTask({ id: "t-a", title: "Lab", due_at: "2026-12-10T23:59" })], now, 90);
    expect(prompt).toContain("Biology 81%");
    expect(prompt).toContain('"title":"Lab"');
    expect(prompt).toContain("~90 minutes");
  });
});

describe("distillHomeworkWithFreeModel", () => {
  it("distills estimate, load, steps, concepts, and tip with clamping", async () => {
    const st = defaultState();
    const task = makeTask({ id: "t-hw", title: "Photosynthesis worksheet", description: "Ch 4 questions 1-12", estimated_minutes: 30, human_minutes: 30 });
    const reply = JSON.stringify({
      est_minutes: 75,
      cognitive_load: 4,
      first_step: "Read the diagram on p.2",
      steps: [{ title: "Read", minutes: 15, load: 2 }, "Answer Q1-6", { title: "Check", minutes: 10, load: 3 }],
      concepts: ["light reactions", "Calvin cycle"],
      tip: "Draw the chloroplast first.",
    });
    const { apiFn, calls } = chatApi(reply);
    const result = await distillHomeworkWithFreeModel(task, st, now, "vendor/free-a:free", apiFn);
    expect((calls[0].body as { model: string }).model).toBe("vendor/free-a:free");
    expect(result.est_minutes).toBe(75);
    expect(result.cognitive_load).toBe(4);
    expect(result.first_step).toContain("diagram");
    expect(result.steps).toHaveLength(3);
    expect(result.steps[1]).toMatchObject({ title: "Answer Q1-6" });
    expect(result.concepts).toEqual(["light reactions", "Calvin cycle"]);
    expect(result.tip).toContain("chloroplast");
  });
});

describe("distillTranscriptWithFreeModel", () => {
  it("returns markdown, summary, concepts, and extracted tasks", async () => {
    const reply = JSON.stringify({
      markdown: "# Summary\n\nCells...\n\n## Key Concepts\n\n- Mitochondria\n\n## Action Items / Homework\n\n- Worksheet p.4",
      summary: "Cells and organelles.",
      concepts: ["Mitochondria", "Nucleus"],
      tasks: [{ title: "Worksheet p.4 Q1-8", due_hint: "tomorrow", est_minutes: 40 }],
    });
    const { apiFn } = chatApi(reply);
    const result = await distillTranscriptWithFreeModel("Biology", "Today we covered cells...", "vendor/free-a:free", apiFn);
    expect(result.markdown).toContain("# Summary");
    expect(result.summary).toContain("Cells");
    expect(result.concepts).toEqual(["Mitochondria", "Nucleus"]);
    expect(result.tasks).toEqual([{ title: "Worksheet p.4 Q1-8", due_hint: "tomorrow", est_minutes: 40 }]);
  });

  it("synthesizes markdown when the model omits it, and short-circuits empty transcripts", async () => {
    const { apiFn } = chatApi(JSON.stringify({ summary: "Short.", concepts: ["X"], tasks: [{ title: "HW", due_hint: "", est_minutes: 20 }] }));
    const result = await distillTranscriptWithFreeModel("Bio", "transcript text", DEFAULT_FREE_MODEL_ID, apiFn);
    expect(result.markdown).toContain("# Summary");
    expect(result.markdown).toContain("## Action Items / Homework");

    const empty = await distillTranscriptWithFreeModel("Bio", "   ", DEFAULT_FREE_MODEL_ID, apiFn);
    expect(empty).toEqual({ markdown: "", summary: "", concepts: [], tasks: [] });
  });
});

describe("Matrix v2 helpers", () => {
  it("ignores keyboard shortcuts while typing in form controls", () => {
    const el = (tagName: string, isContentEditable = false) => ({ tagName, isContentEditable }) as unknown as EventTarget;
    expect(isEditableTarget(el("INPUT"))).toBe(true);
    expect(isEditableTarget(el("TEXTAREA"))).toBe(true);
    expect(isEditableTarget(el("SELECT"))).toBe(true);
    expect(isEditableTarget(el("DIV", true))).toBe(true);
    expect(isEditableTarget(el("DIV"))).toBe(false);
    expect(isEditableTarget(null)).toBe(false);
  });

  it("flags tasks entering Do now within +24h on the Tomorrow Radar", () => {
    const st = defaultState();
    st.tasks.push(
      // Due in ~96h: urgency crosses the 0.45 line tomorrow (u≈0.43 today → 0.50 in 24h), importance is high.
      makeTask({ id: "t-soon", title: "Due soon essay", due_at: "2026-12-12T15:00", priority: "high", category: "project", estimated_minutes: 90, human_minutes: 90 }),
      makeTask({ id: "t-far", title: "Due next week", due_at: "2026-12-20T23:59", estimated_minutes: 30, human_minutes: 30 }),
    );
    const ranked = rankTasks(st, now, st.tasks);
    expect(ranked.find((r) => r.task.id === "t-soon")!.quadrant).not.toBe("do");
    const radar = tomorrowRadarIds(st, ranked, now);
    expect(radar.has("t-soon")).toBe(true);
    expect(radar.has("t-far")).toBe(false);
  });

  it("breaks open minutes down by course across quadrants", () => {
    const ranked = rankTasks(defaultState(), now, [
      makeTask({ id: "t-1", course: "Biology", estimated_minutes: 60, human_minutes: 60 }),
      makeTask({ id: "t-2", course: "Biology", estimated_minutes: 30, human_minutes: 30 }),
      makeTask({ id: "t-3", course: "History", estimated_minutes: 45, human_minutes: 45 }),
    ]);
    const rows = courseLoadBreakdown(ranked);
    expect(rows.map((r) => r.course)).toEqual(["Biology", "History"]);
    expect(rows[0]).toMatchObject({ minutes: 90, count: 2 });
    expect(Object.values(rows[0].byQuadrant).reduce((a, b) => a + b, 0)).toBe(90);
  });
});

// Minimal DOM stub (vitest runs in node) — enough for h()/MatrixMapView in grid mode.
type FakeNode = {
  tag: string;
  attrs: Record<string, string>;
  children: FakeNode[];
  listeners: Record<string, Array<(e: unknown) => unknown>>;
  className: string;
  classList: { add(c: string): void; remove(c: string): void; contains(c: string): boolean };
  value: string;
  checked: boolean;
  disabled: boolean;
  textContent: string;
  style: { setProperty(): void };
  setAttribute(k: string, v: string): void;
  getAttribute(k: string): string | null;
  appendChild(c: FakeNode): FakeNode;
  replaceChildren(...kids: Array<FakeNode | null>): void;
  addEventListener(type: string, fn: (e: unknown) => unknown): void;
  removeEventListener(): void;
  querySelector(sel: string): FakeNode | null;
  querySelectorAll(sel: string): FakeNode[];
  getBoundingClientRect(): { width: number; height: number };
  focus(): void;
};

function installDomStub() {
  const makeNode = (tag: string, text = ""): FakeNode => {
    const classes = new Set<string>();
    const node: FakeNode = {
      tag,
      attrs: {},
      children: [],
      listeners: {},
      className: "",
      classList: {
        add: (c) => { classes.add(c); },
        remove: (c) => { classes.delete(c); },
        contains: (c) => classes.has(c),
      },
      value: "",
      checked: false,
      disabled: false,
      textContent: text,
      style: { setProperty() {} },
      setAttribute(k, v) { node.attrs[k] = v; if (k === "class") node.className = v; },
      getAttribute(k) { return node.attrs[k] ?? null; },
      appendChild(c) { node.children.push(c); return c; },
      replaceChildren(...kids) { node.children = kids.filter((x): x is FakeNode => !!x); },
      addEventListener(type, fn) { (node.listeners[type] ??= []).push(fn); },
      removeEventListener() {},
      querySelector(sel) { return node.querySelectorAll(sel)[0] ?? null; },
      querySelectorAll(sel) {
        const out: FakeNode[] = [];
        const walk = (n: FakeNode) => {
          for (const c of n.children) {
            const cls = c.attrs.class ?? c.className ?? "";
            if (sel.startsWith(".") && cls.split(/\s+/).includes(sel.slice(1))) out.push(c);
            else if (c.tag === sel) out.push(c);
            walk(c);
          }
        };
        walk(node);
        return out;
      },
      getBoundingClientRect() { return { width: 640, height: 380 }; },
      focus() {},
    };
    Object.defineProperty(node, "className", {
      get() { return [...classes].join(" "); },
      set(v: string) { classes.clear(); for (const c of String(v).split(/\s+/).filter(Boolean)) classes.add(c); },
    });
    return node;
  };
  (globalThis as { document: unknown }).document = {
    createElement: (tag: string) => makeNode(tag),
    createElementNS: (_ns: string, tag: string) => makeNode(tag),
    createTextNode: (text: string) => makeNode("#text", text),
    addEventListener: () => {},
    removeEventListener: () => {},
  };
  (globalThis as { window: unknown }).window = globalThis;
  return makeNode;
}

function collectText(n: FakeNode): string {
  return [n.textContent, ...n.children.map(collectText)].filter(Boolean).join(" ");
}
function findAll(n: FakeNode, pred: (x: FakeNode) => boolean): FakeNode[] {
  return (pred(n) ? [n] : []).concat(...n.children.map((c) => findAll(c, pred)));
}
function hasClass(n: FakeNode, cls: string): boolean {
  return (n.attrs.class ?? n.className ?? "").split(/\s+/).includes(cls);
}

describe("MatrixMapView v2 integration (DOM stub)", () => {
  it("renders distill drawer controls, radar toggle, course load, and +Add buttons; applies selected via onApplyDistill", async () => {
    installDomStub();
    const st = defaultState();
    const tasks = [
      makeTask({ id: "t-a", title: "History essay", course: "History", due_at: "2026-12-09T23:59", estimated_minutes: 60, human_minutes: 60 }),
      makeTask({ id: "t-b", title: "Bio lab", course: "Biology", estimated_minutes: 30, human_minutes: 30 }),
    ];
    st.tasks = tasks;

    const applied: unknown[] = [];
    const quickAdds: string[] = [];
    const deps: MatrixViewDeps = {
      state: st,
      tasks,
      now,
      freeTodayMinutes: 120,
      courseColor: () => "blue",
      fmtMins: (m) => `${m}m`,
      dueText: () => "soon",
      render: () => {},
      toast: vi.fn(),
      onFocusTask: vi.fn(),
      onPlanTask: vi.fn(),
      onMarkDone: vi.fn(),
      onMoveQuadrant: vi.fn(),
      onSetPriority: vi.fn(),
      onSetDoToday: vi.fn(),
      onSetLoad: vi.fn(),
      onSetEstimate: vi.fn(),
      onBatchUpdate: vi.fn(),
      onOpenInList: vi.fn(),
      api: (async (path: string) => {
        if (path === "/api/llm/models") return { models: [{ id: "vendor/free-a:free", name: "Free A", supported_parameters: ["tools", "response_format"] }] };
        return {
          content: JSON.stringify({
            summary: "Essay first.",
            top_pick_id: "t-a",
            items: [{ task_id: "t-a", quadrant: "do", priority: "high", do_today: true, est_minutes: 60, cognitive_load: 4, first_step: "Outline", reason: "Due tomorrow." }],
          }),
        };
      }) as DistillApiFn,
      onApplyDistill: (items) => { applied.push(...items); },
      onQuickAddInQuadrant: (q) => { quickAdds.push(q); },
      onDistillHomework: vi.fn(),
    };

    const root = MatrixMapView(deps) as unknown as FakeNode;
    const text = collectText(root);
    expect(text).toContain("Distill with Free AI");
    expect(text).toContain("+24h Tomorrow Radar");
    expect(text).toContain("Course load");
    expect(text).toContain("History");
    expect(text).toContain("Biology");
    // +Add appears once per quadrant header
    expect(findAll(root, (n) => hasClass(n, "mx-quick-add"))).toHaveLength(4);

    // Open the drawer
    const distillBtn = findAll(root, (n) => n.tag === "button" && collectText(n).includes("Distill with Free AI"))[0];
    for (const fn of distillBtn.listeners.click ?? []) await fn({ stopPropagation() {} });
    // fetchFreeDistillModels resolves async; flush microtasks then re-render manually
    await Promise.resolve(); await Promise.resolve();
    const root2 = MatrixMapView(deps) as unknown as FakeNode;
    const text2 = collectText(root2);
    expect(text2).toContain("Run Distillation");
    expect(findAll(root2, (n) => n.tag === "select")).toHaveLength(1);

    // Run distillation
    const runBtn = findAll(root2, (n) => n.tag === "button" && collectText(n).includes("Run Distillation"))[0];
    for (const fn of runBtn.listeners.click ?? []) await fn({ stopPropagation() {} });
    const root3 = MatrixMapView(deps) as unknown as FakeNode;
    expect(collectText(root3)).toContain("Essay first.");
    expect(collectText(root3)).toContain("Outline");

    // Apply Selected routes through onApplyDistill with only the checked item
    const applyBtn = findAll(root3, (n) => n.tag === "button" && collectText(n).includes("Apply Selected"))[0];
    for (const fn of applyBtn.listeners.click ?? []) await fn({ stopPropagation() {} });
    expect(applied).toHaveLength(1);
    expect(applied[0]).toMatchObject({ task_id: "t-a", quadrant: "do" });

    // Quick-add button invokes the callback with its quadrant
    const addBtn = findAll(root3, (n) => hasClass(n, "mx-quick-add"))[0];
    for (const fn of addBtn.listeners.click ?? []) fn({ stopPropagation() {} });
    expect(quickAdds).toEqual(["do"]);
  });
});
