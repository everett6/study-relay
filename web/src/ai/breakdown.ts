// Breaking a piece of work into ordered steps ("read the story → annotate → outline → draft").
// The model does it from the Canvas directions when one is loaded; these templates are the
// offline fallback and the shape every answer is checked against.

export interface WorkStep { title: string; minutes: number; load: number; done?: boolean }

const round5 = (m: number) => Math.max(5, Math.round(m / 5) * 5);

type Recipe = [string, number, number][]; // step, share of the time, difficulty change
const RECIPES: [RegExp, Recipe][] = [
  [/\b(aime|amc|usaaio|usamo|olympiad|competition|contest)\b/i,
    [["Warm up: redo one solved problem", 0.15, -1], ["Timed problem set", 0.6, 1], ["Review solutions and log mistakes", 0.25, 0]]],
  [/\b(test|exam|quiz|midterm|final)\b/i,
    [["Review notes and key ideas", 0.3, -1], ["Practice problems, mixing old units in", 0.4, 1], ["Self-test without notes", 0.2, 1], ["Fix weak spots", 0.1, 0]]],
  [/\b(lab|report)\b/i,
    [["Organize data and tables", 0.25, -1], ["Analysis and calculations", 0.4, 1], ["Write the conclusion", 0.35, 0]]],
  [/\b(essay|paper|response|writing|draft|analysis|story|novel|menagerie|poem|book)\b/i,
    [["Read and annotate the text", 0.3, -1], ["Pick quotes and outline", 0.2, 0], ["Write the draft", 0.4, 1], ["Revise and proofread", 0.1, -1]]],
  [/\b(read|reading|chapter|pages?)\b/i,
    [["Skim headings and questions", 0.15, -1], ["Read and annotate", 0.65, 0], ["Write a short summary", 0.2, 0]]],
  [/\b(extra credit|ec|project|presentation|poster|storyboard|slides)\b/i,
    [["Plan what to make", 0.2, 0], ["Build the main part", 0.6, 1], ["Finish and check requirements", 0.2, -1]]],
  [/./,
    [["Look over notes and the first example", 0.15, -1], ["Work the problems", 0.65, 1], ["Check answers and mark questions", 0.2, -1]]],
];

/** Offline breakdown from the title. Short work stays one step. */
export function templateSteps(title: string, minutes: number, load: number, minStep = 15): WorkStep[] {
  if (minutes < minStep * 2) return [{ title: "Do it in one sitting", minutes: round5(minutes), load }];
  const recipe = RECIPES.find(([re]) => re.test(title))![1];
  return fitSteps(recipe.map(([t, share, d]) => ({ title: t, minutes: minutes * share, load: Math.max(1, Math.min(5, load + d)) })), minutes, minStep);
}

/** Round step times, fold steps too short to stand alone into a neighbor, and keep the total. */
export function fitSteps(steps: WorkStep[], total: number, minStep = 15): WorkStep[] {
  let out = steps.filter((s) => s.title.trim() && s.minutes > 0).map((s) => ({ ...s, title: s.title.trim().slice(0, 60) }));
  if (!out.length) return [];
  const sum = out.reduce((n, s) => n + s.minutes, 0);
  out = out.map((s) => ({ ...s, minutes: (s.minutes / sum) * total }));
  for (let i = 0; i < out.length && out.length > 1;) {
    if (out[i].minutes >= minStep) { i++; continue; }
    const j = i === out.length - 1 ? i - 1 : i + 1; // fold into the next step (or the previous one at the end)
    out[j] = { ...out[j], minutes: out[j].minutes + out[i].minutes, load: Math.max(out[j].load, out[i].load) };
    out.splice(i, 1);
  }
  while (out.length > 6) { const s = out.pop()!; out[out.length - 1].minutes += s.minutes; }
  return out.map((s) => ({ title: s.title, minutes: round5(s.minutes), load: Math.max(1, Math.min(5, Math.round(s.load))) }));
}

/** A model's steps, or null when they can't be used. */
export function checkSteps(value: unknown, estimate: number, minStep = 15): WorkStep[] | null {
  const raw = (value as { steps?: unknown } | null)?.steps;
  if (!Array.isArray(raw) || !raw.length) return null;
  const steps = raw.slice(0, 8).map((x) => {
    const o = (x ?? {}) as { step?: unknown; title?: unknown; minutes?: unknown; load?: unknown };
    return { title: String(o.step ?? o.title ?? ""), minutes: Number(o.minutes), load: Number(o.load) || 3 };
  }).filter((s) => s.title.trim().length > 2 && s.minutes >= 3 && s.minutes <= 240);
  if (!steps.length) return null;
  const total = steps.reduce((n, s) => n + s.minutes, 0);
  // the model may rethink the size, within reason; a wild total keeps the estimate
  const keep = total >= estimate * 0.5 && total <= estimate * 2.5 ? total : estimate;
  return fitSteps(steps, keep, minStep);
}

export const BREAKDOWN_SCHEMA = {
  type: "object",
  properties: {
    steps: { type: "array", minItems: 1, maxItems: 6, items: { type: "object", properties: {
      step: { type: "string" }, minutes: { type: "integer" }, load: { type: "integer" } }, required: ["step", "minutes", "load"] } },
  },
  required: ["steps"],
};
