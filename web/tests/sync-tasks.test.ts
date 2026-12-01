import { describe, expect, it } from "vitest";
import { Store, type Transport } from "../src/core/store";
import { defaultState, type State, type Task } from "../src/core/types";
import { mergeTasks, parseAssignments, syncCanvas, type Fetcher } from "../src/core/canvas";
import { splitChunks } from "../src/core/schedule";
import { isoWeek } from "../src/core/time";
import { Engine } from "../src/app/engine";
import { LLMClient } from "../src/ai/llmClient";

const NOW = new Date(2026, 10, 19, 15, 0);
const COURSE = { id: 1, name: "Spanish" };
const HW = { id: 5, name: "HW", due_at: "2026-11-25T20:00:00Z" };
const TURNED_IN = { ...HW, submission: { workflow_state: "submitted", submitted_at: "2026-11-19T20:00:00Z" } };
const task = (id: string, title: string, due: string, x: Partial<Task> = {}): Task => ({
  ...parseAssignments(COURSE, [{ id: 1, name: title, due_at: "2026-11-25T20:00:00Z" }], NOW)[0], id, title, due_at: due, ...x,
});

/** A relay that answers like the server: no state when nothing changed since `since`. */
function relay(doc: State) {
  const r = { doc, version: 1, sentState: 0 };
  const t: Transport = {
    async get(since) {
      if (since === r.version) return { version: r.version };
      r.sentState++;
      return { version: r.version, state: structuredClone(r.doc) };
    },
    async put(base, s) {
      if (base !== r.version) return { ok: false, version: r.version, state: structuredClone(r.doc) };
      r.doc = structuredClone(s);
      return { ok: true, version: ++r.version };
    },
  };
  return { r, t };
}

async function open(doc: State) {
  const { r, t } = relay(doc);
  const store = new Store(t, false);
  await store.load();
  return { r, store, engine: new Engine(store, new LLMClient(), () => NOW) };
}

describe("Canvas sync", () => {
  it("reports work that was turned in, from both lists, and closes it", async () => {
    const fetcher: Fetcher = async ({ path }) => ({ status: 200, text: "", next: null,
      json: path.includes("bucket=future") ? [TURNED_IN] : path.includes("bucket=past") ? [{ ...TURNED_IN, id: 6 }, { ...HW, id: 7 }] : [COURSE] });
    const { submitted } = await syncCanvas(fetcher, NOW);
    expect(submitted.sort()).toEqual(["canvas-5", "canvas-6"]);

    const before = mergeTasks([], parseAssignments(COURSE, [HW], NOW)).tasks;
    expect(mergeTasks(before, [], submitted).tasks.map((t) => [t.id, t.status])).toEqual([["canvas-5", "done"]]);
  });

  it("keeps a task another app added while this tab was syncing", async () => {
    const { r, store } = await open(defaultState());
    r.doc.tasks.push(task("mcp1", "Claude task", "2026-11-25T20:00", { source: "mcp" }));
    r.version++;
    store.update((st) => { st.tasks = mergeTasks(st.tasks, parseAssignments(COURSE, [HW], NOW)).tasks; });
    await store.flush();
    expect(r.doc.tasks.map((t) => t.id).sort()).toEqual(["canvas-5", "mcp1"]);
  });

  it("does not bring back an assignment deleted in the chat", async () => {
    const doc = defaultState();
    doc.tasks = parseAssignments(COURSE, [HW], NOW);
    const { store, engine } = await open(doc);
    await engine.apply({ tool: "delete_task", args: { task_query: "HW" } }, "", NOW);
    store.update((st) => { st.tasks = mergeTasks(st.tasks, parseAssignments(COURSE, [HW], NOW)).tasks; });
    expect(store.state.tasks.map((t) => t.status)).toEqual(["dismissed"]);
    expect(store.state.blocks.some((b) => b.task_id === "canvas-5")).toBe(false);
  });
});

it("clean up leaves the weekly quiz alone and closes the real duplicate", async () => {
  const doc = defaultState();
  doc.tasks = [task("a", "Vocab Quiz", "2026-11-20T20:00"), task("b", "Vocab Quiz", "2026-11-27T20:00"), task("c", "Vocab Quiz", "2026-11-27T20:00")];
  const { store, engine } = await open(doc);
  expect(engine.cleanupImportedTasks()).toBe(1);
  expect(store.state.tasks.map((t) => [t.id, t.status])).toEqual([["a", "open"], ["b", "open"], ["c", "dismissed"]]);
});

it("a session finished in a tab left open since last week counts for this week only", async () => {
  const doc = defaultState();
  Object.assign(doc.buckets[0], { logged_minutes: 300, week: "2026-W46" });
  doc.timer = { state: "running", started_at: new Date(+NOW - 30 * 60000).toISOString(), elapsed_sec: 0, bucket: doc.buckets[0].key };
  const { store, engine } = await open(doc);
  engine.finishSession({ energy: "med", outcome: "done" });
  expect(store.state.buckets[0]).toMatchObject({ logged_minutes: 30, week: isoWeek(NOW) });
});

it("a pull with nothing new moves no document, and a new version still arrives", async () => {
  const { r, store } = await open(defaultState());
  const loaded = r.sentState;
  expect(await store.pull()).toBe(false);
  expect(r.sentState).toBe(loaded);
  r.doc.tasks.push(task("x", "New", "2026-11-25T20:00"));
  r.version++;
  expect(await store.pull()).toBe(true);
  expect(store.state.tasks.map((t) => t.id)).toEqual(["x"]);
});

it("a block length of 0 cannot break the plan", () => {
  for (const len of [0, -5]) expect(splitChunks(60, len, 15).reduce((a, b) => a + b)).toBe(60);
});
