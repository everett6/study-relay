// Undo that takes back one change and nothing else: whatever happened since (a timer session, a
// finished block, an edit from another device) stays. A three-way merge of before / after / now.

import type { State } from "./types";

const same = (a: unknown, b: unknown) => a === b || JSON.stringify(a) === JSON.stringify(b);
const isObj = (x: unknown): x is Record<string, unknown> => !!x && typeof x === "object" && !Array.isArray(x);
const idOf = (x: unknown): string | null => {
  if (!isObj(x)) return null;
  const k = x.id ?? x.key ?? x.course;
  return typeof k === "string" ? k : null;
};
const keyed = (x: unknown): x is Record<string, unknown>[] => Array.isArray(x) && x.every((y) => idOf(y) !== null) && new Set(x.map(idOf)).size === x.length;

/** `cur` with the step before→after taken back. Parts changed again since are left as they are now. */
export function revert(before: unknown, after: unknown, cur: unknown): unknown {
  if (same(before, after)) return cur;
  if (same(cur, after)) return before;
  if (keyed(before) && keyed(after) && keyed(cur)) {
    const a = new Map(after.map((x) => [idOf(x)!, x])), b = new Map(before.map((x) => [idOf(x)!, x])), c = new Map(cur.map((x) => [idOf(x)!, x]));
    const out: unknown[] = [];
    for (const [id, x] of c) { const v = revert(b.get(id), a.get(id), x); if (v !== undefined) out.push(v); }
    // removed by the change, and still gone
    for (const [id, x] of b) if (!c.has(id) && !a.has(id)) out.push(x);
    return out;
  }
  if (isObj(before) && isObj(after) && isObj(cur)) {
    const out: Record<string, unknown> = {};
    for (const k of new Set([...Object.keys(cur), ...Object.keys(before)])) {
      const v = revert(before[k], after[k], cur[k]);
      if (v !== undefined) out[k] = v;
    }
    return out;
  }
  return cur;
}

/** Take one change back out of the document. The chat transcript is never rewound. */
export function undoInto(st: State, before: State, after: State, stamp: number): void {
  const { ai_memory } = st;
  const next = structuredClone(revert(before, after, st)) as State;
  if (ai_memory) next.ai_memory = ai_memory; else delete next.ai_memory;
  // what the planner placed itself is put back as it was; a re-plan since then gave it new ids
  const open = (b: State["blocks"][number]) => b.status === "planned" && !b.locked;
  const changed = (b: State["blocks"][number]) => !same(b, st.blocks.find((x) => x.id === b.id));
  if (!same(before.blocks, after.blocks)) {
    const was = new Map(before.blocks.map((b) => [b.id, b]));
    const settled = next.blocks.filter((b) => !open(b));
    const taken = new Set(settled.map((b) => b.id));
    next.blocks = [...settled, ...[...was.values()].filter((b) => open(b) && !taken.has(b.id)
      && !settled.some((x) => !x.deleted_at && x.status !== "missed" && x.start < b.end && x.end > b.start)).map((b) => structuredClone(b))];
  }
  for (const b of next.blocks) if (changed(b)) b.updated_at = stamp;
  for (const e of next.events) if (!same(e, st.events.find((x) => x.id === e.id))) e.updated_at = stamp;
  for (const key of Object.keys(st) as (keyof State)[]) delete (st as unknown as Record<string, unknown>)[key];
  Object.assign(st, next);
}
