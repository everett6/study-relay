import { describe, expect, it } from "vitest";
import { checkSteps, fitSteps, templateSteps } from "../src/ai/breakdown";
import { placeWork, resolveWork, schedulePieces } from "../src/app/planWork";
import { defaultState, type Task } from "../src/core/types";
import { parseLocal } from "../src/core/time";

const NOW = new Date(2026, 10, 30, 15, 0); // Monday 3 PM
let n = 0;
const id = () => `b${n++}`;
const sum = (xs: { minutes: number }[]) => xs.reduce((a, x) => a + x.minutes, 0);
const task = (over: Partial<Task>): Task => ({
  id: "t1", source: "canvas", course: "English", title: "Paper Menagerie essay", category: "project", task_type: "HW", cognitive_load: 4,
  llm_minutes: 120, estimated_minutes: 120, human_minutes: null, confidence: 0.5, recommended_45m_blocks: [], est_source: "heuristic",
  logged_minutes: 0, status: "open", due_at: "2026-12-03T23:59", ...over } as Task);

describe("breaking work into steps", () => {
  it("picks a recipe from the title and keeps the total", () => {
    const essay = templateSteps("English Paper Menagerie essay", 180, 4);
    expect(essay.map((s) => s.title)).toEqual(["Read and annotate the text", "Pick quotes and outline", "Write the draft", "Revise and proofread"]);
    expect(sum(essay)).toBe(180);
    expect(essay[2].load).toBe(5); // drafting is the hard part
    expect(templateSteps("AIME", 120, 4)[1].title).toBe("Timed problem set");
    expect(templateSteps("physics quiz", 60, 3)[0].title).toBe("Review notes and key ideas");
    expect(templateSteps("anything", 20, 3)).toEqual([{ title: "Do it in one sitting", minutes: 20, load: 3 }]);
  });
  it("folds steps too short to stand alone into a neighbor", () => {
    const s = fitSteps([{ title: "a", minutes: 5, load: 2 }, { title: "b", minutes: 50, load: 3 }, { title: "c", minutes: 5, load: 5 }], 60, 15);
    expect(s.map((x) => x.title)).toEqual(["b"]);
    expect(s[0]).toEqual({ title: "b", minutes: 60, load: 5 });
  });
  it("checks the model's steps and rejects nonsense", () => {
    expect(checkSteps({ steps: [{ step: "Read the prompt and rubric", minutes: 15, load: 2 }, { step: "Draft the essay", minutes: 60, load: 5 }] }, 90))
      .toEqual([{ title: "Read the prompt and rubric", minutes: 15, load: 2 }, { title: "Draft the essay", minutes: 60, load: 5 }]);
    // a wild total keeps the estimate
    expect(sum(checkSteps({ steps: [{ step: "Do the whole thing", minutes: 240, load: 3 }] }, 30)!)).toBe(30);
    expect(checkSteps({ steps: [] }, 60)).toBeNull();
    expect(checkSteps("nope", 60)).toBeNull();
    expect(checkSteps({ steps: [{ step: "x", minutes: 30 }] }, 60)).toBeNull();
  });
});

describe("scheduling steps", () => {
  it("puts each step in order, named after it, before the due date", () => {
    const s = defaultState();
    s.tasks = [task({ estimated_minutes: 180, llm_minutes: 180 })];
    const plan = placeWork(s, [{ what: "paper menagerie essay" }], {}, NOW, id);
    const blocks = [...plan.blocks].sort((a, b) => a.start.localeCompare(b.start));
    expect(blocks.length).toBeGreaterThanOrEqual(4);
    expect(blocks[0].title).toBe("English: Paper Menagerie essay — Read and annotate the text");
    // steps shorter than the shortest block (30 min) fold into a neighbor: proofreading joins the draft
    expect(blocks.at(-1)!.title).toMatch(/Write the draft$/);
    // the steps keep their order: each starts after the one before has ended (plus a break)
    for (let i = 1; i < blocks.length; i++) expect(parseLocal(blocks[i].start) >= parseLocal(blocks[i - 1].end)).toBe(true);
    expect(blocks.every((b) => b.date <= "2026-12-03")).toBe(true);
    expect(plan.steps.t1.map((x) => x.title)).toEqual(["Read and annotate the text", "Pick quotes and outline", "Write the draft"]);
    expect(plan.replaces).toEqual(["t1"]);
  });
  it("uses steps it is given (from the model) and says when there is no room before the due date", () => {
    const s = defaultState();
    s.tasks = [task({ due_at: "2026-11-30T16:00" })];
    const { pieces, tasks } = resolveWork(s, [{ what: "paper menagerie essay" }], id);
    pieces[0].steps = [{ title: "Read the prompt", minutes: 30, load: 2 }, { title: "Draft", minutes: 90, load: 5 }];
    const plan = schedulePieces(s, pieces, tasks, {}, NOW, id);
    expect(plan.blocks[0].title).toMatch(/— Read the prompt$/);
    expect(plan.blocks.filter((b) => /— Draft$/.test(b.title)).length).toBe(2);
    expect(plan.notes.some((x) => /after it's due/.test(x))).toBe(true);
  });
});
