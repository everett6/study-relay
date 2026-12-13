// Live Study Knowledge Graph + GraphRAG Retriever (Graphify-style).
// Indexes subjects/buckets, curated STEM/humanities concepts & prerequisite chains,
// open/recent tasks, worksheets, track sessions, goals, grades, flags, problem logs,
// and slow/review Session subtimers into a typed multi-hop graph for AI context & UI.

import { gradeTrend, matchCourse } from "./grades";
import { isPianoItem } from "./schedule";
import { currentDay, TRACKS } from "./tracks";
import { parseLocal } from "./time";
import { SCHOOL, type ClassNoteNode, type State, type Subtimer, type Task } from "./types";
import type { WorksheetItem } from "../app/worksheetsApi";

export type GraphProvenance = "EXTRACTED" | "INFERRED";

/** Module entries may be strings or Canvas objects; render either safely. */
const moduleLabel = (m: unknown): string =>
  typeof m === "string" ? m : m && typeof m === "object"
    ? String((m as Record<string, unknown>).name ?? (m as Record<string, unknown>).title ?? (m as Record<string, unknown>).text ?? "")
    : m == null ? "" : String(m);

export type StudyNodeKind =
  | "subject"
  | "concept"
  | "worksheet"
  | "task"
  | "weakness"
  | "goal"
  | "session";

export type StudyEdgeRelation =
  | "belongs_to"
  | "covers_concept"
  | "prereq_of"
  | "weakness_in"
  | "practices"
  | "slow_split_on"
  | "supports_goal"
  | "linked_worksheet";

export interface StudyNode {
  id: string;
  label: string;
  kind: StudyNodeKind;
  subject?: string;
  weight: number;
  detail?: string;
  meta?: Record<string, unknown>;
}

export interface StudyEdge {
  source: string;
  target: string;
  relation: StudyEdgeRelation;
  confidence: GraphProvenance;
  score: number;
}

export interface StudyBridge {
  summary: string;
  subject: string;
  concept?: string;
  targetId?: string;
  targetLabel?: string;
  taskId?: string;
  worksheetId?: string;
  score: number;
  hops: string[];
}

export interface StudyGraphStats {
  nodeCount: number;
  edgeCount: number;
  extractedEdges: number;
  inferredEdges: number;
  weaknessCount: number;
  conceptCount: number;
  clusterCount: number;
}

export interface StudyGraph {
  nodes: StudyNode[];
  edges: StudyEdge[];
  adj: Map<string, { edge: StudyEdge; other: StudyNode }[]>;
  stats: StudyGraphStats;
  bridges: StudyBridge[];
}

export interface StudyGraphQueryResult {
  matchedNodes: StudyNode[];
  edges: StudyEdge[];
  lines: string[];
  tokensUsed: number;
}

export interface ConceptRule {
  id: string;
  label: string;
  subject: string;
  patterns: RegExp[];
}

/** Optional problem-log entries synced from the relay (mirrors server/state.go ProblemLog). */
interface ProblemLogLike {
  id: string;
  bucket: string;
  topic: string;
  attempted: number;
  solved: number;
  error_type?: string;
  at: string;
}

export const SLOW_SUBTIMER_SEC = 720; // >= 12 minutes

export const CONCEPT_RULES: ConceptRule[] = [
  // Math / AIME / Calculus
  {
    id: "modular_arithmetic",
    label: "Modular Arithmetic",
    subject: "AIME",
    patterns: [/\bmod(?:ular|ulo)?\b|\bcongruen|\bfermat|\beuler'?s?\s+theorem|\blifting\s+the\s+exponent|\blte\b|\bmod\s*\d+/i],
  },
  {
    id: "crt",
    label: "Chinese Remainder Theorem",
    subject: "AIME",
    patterns: [/\bcrt\b|\bchinese\s+remainder|\bsystem\s+of\s+congruences|\bcoprime\s+mod/i],
  },
  {
    id: "diophantine",
    label: "Diophantine Equations",
    subject: "AIME",
    patterns: [/\bdiophantine|\bpell|\binteger\s+solutions?|\bbezout|\beuclid(?:ean)?\s+algorithm|\bgcd\b|\blcm\b|\bdivisors?\b/i],
  },
  {
    id: "polynomials",
    label: "Polynomials & Roots",
    subject: "AIME",
    patterns: [/\bpolynomial|\bremainder\s+theorem|\bfactor\s+theorem|\bnewton\s+sums?|\bsymmetric\s+substit/i],
  },
  {
    id: "vieta",
    label: "Vieta's Formulas",
    subject: "AIME",
    patterns: [/\bvieta/i],
  },
  {
    id: "sequences",
    label: "Sequences & Series",
    subject: "AIME",
    patterns: [/\bsequences?\b|\btelescop|\barithmetic\s+sum|\bgeometric\s+sum|\bseries\b|\bfloor[- ]function/i],
  },
  {
    id: "recurrences",
    label: "Linear Recurrences",
    subject: "AIME",
    patterns: [/\brecurrences?\b|\bcharacteristic\s+root|\bfibonacci|\bgenerating\s+function/i],
  },
  {
    id: "counting",
    label: "Counting & Combinatorics",
    subject: "AIME",
    patterns: [/\bcounting|\bcombinatoric|\bcasework|\bstars\s+and\s+bars|\binclusion[-–]exclusion|\bbijection|\blattice\s+path|\bpermutation|\bcombination/i],
  },
  {
    id: "probability",
    label: "Probability & Random Walks",
    subject: "AIME",
    patterns: [/\bprobabilit|\bconditional\s+prob|\brandom\s+walk|\bmarkov|\bstate\s+transition/i],
  },
  {
    id: "expected_value",
    label: "Expected Value & Indicators",
    subject: "AIME",
    patterns: [/\bexpected\s+value|\bexpectation|\bindicator/i],
  },
  {
    id: "triangles",
    label: "Triangle Geometry",
    subject: "AIME",
    patterns: [/\btriangles?\b|\bstewart|\bangle\s+bisector|\bmass\s+points|\bheron|\bceva|\bmenelaus|\bsimilar\s+triangle/i],
  },
  {
    id: "circles_pop",
    label: "Circles & Power of a Point",
    subject: "AIME",
    patterns: [/\bcircles?\b|\bpower\s+of\s+a\s+point|\binscribed\s+angle|\bcyclic|\bptolemy|\bradical\s+axis|\btangent\s+length/i],
  },
  {
    id: "trig_identities",
    label: "Trig Identities",
    subject: "AIME",
    patterns: [/\btrig(?:onometr)?|\bsum-to-product|\bdouble[- ]angle|\btriple[- ]angle|\blaw\s+of\s+(?:sines|cosines)|\bsine|\bcosine/i],
  },
  {
    id: "complex_roots",
    label: "Complex Numbers & Roots of Unity",
    subject: "AIME",
    patterns: [/\bcomplex\s+(?:number|plane|root|rotation)|\broots?\s+of\s+unity|\bde\s+moivre|\bpolar\s+form/i],
  },
  {
    id: "limits_derivatives",
    label: "Limits & Derivatives",
    subject: "Calculus",
    patterns: [/\blimits?\b|\bderivatives?\b|\bdifferentiat|\bimplicit\s+diff|\brelated\s+rate|\bl'?hopital|\bcontinuity/i],
  },
  {
    id: "integration",
    label: "Integration & FTC",
    subject: "Calculus",
    patterns: [/\bintegrat|\bintegral|\bantiderivative|\briemann|\bftc\b|\bfundamental\s+theorem|\bu-sub/i],
  },

  // CS / USAAIO
  {
    id: "linear_algebra",
    label: "Linear Algebra & SVD",
    subject: "USAAIO",
    patterns: [/\blinear\s+algebra|\bmatrix|\bmatrices|\bvectors?\b|\bdot\s+product|\beigen|\bsvd\b|\bpca\b|\bprojection|\borthogonal|\bspectral|\bquadratic\s+form/i],
  },
  {
    id: "gradients_backprop",
    label: "Gradients & Backprop",
    subject: "USAAIO",
    patterns: [/\bgradient|\bbackprop|\bautograd|\bpartial\s+derivative|\bhessian|\bjacobian|\bsgd\b|\badam\b|\bmatrix\s+calculus|\bchain\s+rule/i],
  },
  {
    id: "neural_nets",
    label: "Neural Networks & CNNs",
    subject: "USAAIO",
    patterns: [/\bneural\s+net|\bmlp\b|\bcnn\b|\bconvolutional|\bresnet|\bbatch\s*norm|\blayer\s*norm|\bdeep\s+learning|\bactivation|\bloss\s+function/i],
  },
  {
    id: "transformers_attention",
    label: "Transformers & Attention",
    subject: "USAAIO",
    patterns: [/\btransformer|\battention|\bself-attention|\bsoftmax|\bpositional\s+encoding|\bmulti-head/i],
  },
  {
    id: "python_numpy",
    label: "Python & Vectorized NumPy",
    subject: "USAAIO",
    patterns: [/\bnumpy|\bbroadcasting|\bvectoriz|\bpython|\bslicing|\breshape|\bswapaxes|\bboolean\s+mask/i],
  },
  {
    id: "pytorch_training",
    label: "PyTorch Training Loops",
    subject: "USAAIO",
    patterns: [/\bpytorch|\btensors?\b|\bdataloader|\btraining\s+loop|\bnn\.module|\boptimizer|\bepoch/i],
  },
  {
    id: "graphs_dp",
    label: "Graphs & Dynamic Programming",
    subject: "CS",
    patterns: [/\bdynamic\s+programming|\bdp\b|\bgraph\s+theory|\bshortest\s+path|\btopological|\bmemoiz/i],
  },
  {
    id: "search_opt",
    label: "Search & Optimization",
    subject: "CS",
    patterns: [/\bbfs\b|\bdfs\b|\bdijkstra|\ba\*|\bbinary\s+search|\bgreedy|\bbacktracking|\bbranch\s+and\s+bound/i],
  },

  // Physics
  {
    id: "kinematics",
    label: "Kinematics",
    subject: "PHYSICS",
    patterns: [/\bkinematic|\bprojectile|\bvelocity|\bacceleration|\bdisplacement|\bfree[- ]fall|\bangular\s+kinematics/i],
  },
  {
    id: "newton_laws",
    label: "Newton's Laws & Forces",
    subject: "PHYSICS",
    patterns: [/\bnewton|\bforces?\b|\bfree[- ]body|\bfriction|\bpulley|\batwood|\bincline|\btension/i],
  },
  {
    id: "work_energy",
    label: "Work & Energy",
    subject: "PHYSICS",
    patterns: [/\bwork[- ]energy|\bkinetic\s+energy|\bpotential\s+energy|\benergy\s+conservation|\bconservation\s+of\s+energy|\bflywheel/i],
  },
  {
    id: "momentum",
    label: "Momentum & Collisions",
    subject: "PHYSICS",
    patterns: [/\bmomentum|\bimpulse|\bcollision|\belastic|\binelastic|\bcenter\s+of\s+mass/i],
  },
  {
    id: "rotational_torque",
    label: "Rotational Torque & Inertia",
    subject: "PHYSICS",
    patterns: [/\brotation|\btorque|\bmoment\s+of\s+inertia|\brolling|\bangular\b|\bequilibrium|\blever\s+arm|\bf=ma/i],
  },

  // Humanities / Econ / Lang
  {
    id: "macro_policy",
    label: "Macro Policy & AD-AS",
    subject: "AP Macro",
    patterns: [/\bmacro|\bfiscal|\bmonetary|\bfed\b|\bgdp\b|\binflation|\bphillips|\bad[-–]as|\baggregate\s+(?:demand|supply)|\bkrugman/i],
  },
  {
    id: "fx_capital_flows",
    label: "FX & Capital Flows",
    subject: "AP Macro",
    patterns: [/\bforeign\s+exchange|\bforex|\bfx\b|\bexchange\s+rate|\bcapital\s+flow|\bbalance\s+of\s+payments|\bcurrency/i],
  },
  {
    id: "rhetoric_thesis",
    label: "Rhetoric & Thesis",
    subject: "English",
    patterns: [/\brhetoric|\bthesis|\bclaim|\bargument|\bexigence|\banalysis\b/i],
  },
  {
    id: "essay_synthesis",
    label: "Essay & Synthesis",
    subject: "English",
    patterns: [/\bessay|\bsynthesis|\bsynthesiz|\bdbq\b|\bfrq\b|\bdraft\b|\bcomposition/i],
  },
  {
    id: "spanish_grammar",
    label: "Spanish Grammar",
    subject: "Spanish",
    patterns: [/\bspanish|\bespa[nñ]ol|\bpreterite|\bimperfect|\bsubjunctive|\bconjugat/i],
  },
  {
    id: "mandarin_vocab",
    label: "Mandarin Vocabulary",
    subject: "Mandarin",
    patterns: [/\bmandarin|\bchinese|\bpinyin|\bhanzi|\bvocab|\bcharacters?\b/i],
  },
];

export const PREREQ_EDGES: readonly [string, string][] = [
  ["modular_arithmetic", "crt"],
  ["crt", "diophantine"],
  ["polynomials", "vieta"],
  ["sequences", "recurrences"],
  ["counting", "probability"],
  ["probability", "expected_value"],
  ["triangles", "circles_pop"],
  ["trig_identities", "complex_roots"],
  ["limits_derivatives", "integration"],
  ["linear_algebra", "gradients_backprop"],
  ["gradients_backprop", "neural_nets"],
  ["neural_nets", "transformers_attention"],
  ["python_numpy", "pytorch_training"],
  ["graphs_dp", "search_opt"],
  ["kinematics", "newton_laws"],
  ["newton_laws", "work_energy"],
  ["work_energy", "momentum"],
  ["momentum", "rotational_torque"],
  ["macro_policy", "fx_capital_flows"],
  ["rhetoric_thesis", "essay_synthesis"],
];

const CONCEPT_BY_ID = new Map(CONCEPT_RULES.map((r) => [r.id, r]));

const STOPWORDS = new Set([
  "the", "and", "for", "with", "what", "should", "how", "can", "this", "that",
  "today", "tonight", "tomorrow", "week", "help", "plan", "study", "work",
  "about", "from", "into", "your", "have", "need", "next", "best", "make",
]);

const estTokens = (s: string): number => Math.ceil(s.length / 3.5);
const nodeMapOf = (g: StudyGraph): Map<string, StudyNode> => new Map(g.nodes.map((n) => [n.id, n]));
const normKey = (s: string): string => s.toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_|_$/g, "");
const normWords = (s: string): string[] =>
  s.toLowerCase().replace(/[^a-z0-9\s]/g, " ").split(/\s+/).filter((w) => w.length >= 2);

/** Match concept IDs whose regex patterns appear in text. */
export function matchConceptIds(text: string): string[] {
  if (!text.trim()) return [];
  const hits: string[] = [];
  for (const rule of CONCEPT_RULES) {
    if (rule.patterns.some((re) => re.test(text))) hits.push(rule.id);
  }
  return hits;
}

/** Subject family key for bridging courses like "AP Physics 1" with bucket "PHYSICS". */
function subjectFamily(raw: string): string {
  const s = raw.toLowerCase();
  if (/\b(aime|think\s*academy|amc)\b/.test(s)) return "aime";
  if (/\b(usaaio|ai\s*olympiad)\b/.test(s)) return "usaaio";
  if (/\bphys(?:ics)?\b|\bf=ma\b|\bmechanics\b/.test(s)) return "physics"; // "physical ed" must not match
  if (/\b(?:precalc\w*|calc\w*|math\w*)\b/.test(s)) return "math";
  if (/\b(macro|micro|econ)\b/.test(s)) return "econ";
  if (/\b(english|lang|lit|rhetoric|essay)\b/.test(s)) return "english";
  if (/\b(spanish|espanol)\b/.test(s)) return "spanish";
  if (/\b(mandarin|chinese)\b/.test(s)) return "mandarin";
  if (/\b(act|sat)\b/.test(s)) return "act";
  if (/\b(research|isef|synopsys)\b/.test(s)) return "research";
  if (/\b(?:cs|comp(?:uter|uters|uting|sc\w*)?|python|algo\w*)\b/.test(s)) return "cs"; // "company"/"compare" must not match
  return normKey(raw);
}

/** Build the live Study Knowledge Graph from current application state. */
export function buildStudyGraph(state: State, now: Date): StudyGraph {
  const nodeMap = new Map<string, StudyNode>();
  const edgeMap = new Map<string, StudyEdge>();
  const subjectIdsByKey = new Map<string, string>();
  const subjectsByFamily = new Map<string, string[]>();

  const upsertNode = (node: StudyNode): StudyNode => {
    const prev = nodeMap.get(node.id);
    if (!prev) {
      nodeMap.set(node.id, node);
      return node;
    }
    prev.weight = Math.max(prev.weight, node.weight);
    if (!prev.detail && node.detail) prev.detail = node.detail;
    if (!prev.subject && node.subject) prev.subject = node.subject;
    if (node.meta) prev.meta = { ...(prev.meta ?? {}), ...node.meta };
    return prev;
  };

  const addEdge = (
    source: string,
    target: string,
    relation: StudyEdgeRelation,
    confidence: GraphProvenance,
    score: number,
  ): void => {
    if (!source || !target || source === target) return;
    if (!nodeMap.has(source) || !nodeMap.has(target)) return;
    const key = `${source}|${relation}|${target}`;
    const prev = edgeMap.get(key);
    if (!prev) {
      edgeMap.set(key, { source, target, relation, confidence, score: Math.round(score * 100) / 100 });
    } else {
      prev.score = Math.max(prev.score, Math.round(score * 100) / 100);
      if (confidence === "EXTRACTED") prev.confidence = "EXTRACTED";
    }
  };

  const ensureSubject = (rawName: string | undefined, weight = 1.0, detail?: string): string | undefined => {
    const trimmed = (rawName ?? "").trim();
    if (!trimmed) return undefined;
    const k = normKey(trimmed);
    if (!k) return undefined;
    const existing = subjectIdsByKey.get(k);
    if (existing) {
      const n = nodeMap.get(existing)!;
      n.weight = Math.max(n.weight, weight);
      return existing;
    }
    const id = `subj:${k}`;
    upsertNode({ id, label: trimmed, kind: "subject", subject: trimmed, weight, detail });
    subjectIdsByKey.set(k, id);
    const fam = subjectFamily(trimmed);
    const list = subjectsByFamily.get(fam) ?? [];
    list.push(id);
    subjectsByFamily.set(fam, list);
    return id;
  };

  const resolveSubjectId = (raw: string | undefined): string | undefined => {
    if (!raw?.trim()) return undefined;
    const k = normKey(raw);
    if (subjectIdsByKey.has(k)) return subjectIdsByKey.get(k);
    // Try loose match against existing subject nodes
    const candidates = [...nodeMap.values()].filter((n) => n.kind === "subject").map((n) => ({ course: n.label, id: n.id }));
    const hit = matchCourse(candidates, raw);
    if (hit) return hit.id;
    return ensureSubject(raw);
  };

  const ensureConcept = (conceptId: string, weight = 1.0): string | undefined => {
    const rule = CONCEPT_BY_ID.get(conceptId);
    if (!rule) return undefined;
    const id = `concept:${rule.id}`;
    upsertNode({ id, label: rule.label, kind: "concept", subject: rule.subject, weight, meta: { conceptId: rule.id } });
    return id;
  };

  const linkConcepts = (
    ownerId: string,
    directText: string,
    inferredText = "",
    relation: StudyEdgeRelation = "covers_concept",
  ): string[] => {
    const linked: string[] = [];
    for (const cid of matchConceptIds(directText)) {
      const cNodeId = ensureConcept(cid, 1.4);
      if (cNodeId) {
        addEdge(ownerId, cNodeId, relation, "EXTRACTED", 0.92);
        linked.push(cNodeId);
      }
    }
    if (inferredText) {
      for (const cid of matchConceptIds(inferredText)) {
        const cNodeId = ensureConcept(cid, 1.1);
        if (cNodeId && !linked.includes(cNodeId)) {
          addEdge(ownerId, cNodeId, relation, "INFERRED", 0.74);
          linked.push(cNodeId);
        }
      }
    }
    return linked;
  };

  // 1. Index buckets as subjects (skip SCHOOL unless directly referenced by a task)
  for (const b of state.buckets ?? []) {
    if (b.key === SCHOOL) continue;
    ensureSubject(b.key, 1.2 + (b.target_hours > 0 ? 0.3 : 0), b.name);
  }

  // 2. Index open & recent non-dismissed tasks
  const openTasks: Task[] = [];
  const taskNodeById = new Map<string, string>();
  const recentCutoffMs = now.getTime() - 14 * 864e5;
  for (const t of state.tasks ?? []) {
    if (t.status === "dismissed" || isPianoItem(t)) continue;
    const isRecentDone = t.status === "done" && (t.updated_at ? t.updated_at >= recentCutoffMs : false);
    if (t.status !== "open" && !isRecentDone) continue;
    if (t.status === "open") openTasks.push(t);

    const subjName = t.course?.trim() || "Study";
    const subjId = resolveSubjectId(subjName);
    const id = `task:${t.id}`;
    const dueMs = t.due_at ? parseLocal(t.due_at).getTime() : NaN;
    const urgent = Number.isFinite(dueMs) && dueMs - now.getTime() <= 3 * 864e5;
    const w = t.status === "open" ? (urgent ? 2.4 : 1.8) + (t.priority === "high" ? 0.5 : 0) : 0.8;

    upsertNode({
      id,
      label: t.title,
      kind: "task",
      subject: subjName,
      weight: w,
      detail: `${subjName}${t.due_at ? ` · due ${t.due_at.slice(0, 10)}` : ""} · ${t.status}`,
      meta: { taskId: t.id, status: t.status, worksheetId: t.worksheet_id, dueAt: t.due_at },
    });
    taskNodeById.set(t.id, id);
    if (subjId) addEdge(id, subjId, "belongs_to", "EXTRACTED", 0.95);
    linkConcepts(id, `${t.course} ${t.title}`, `${t.description ?? ""} ${(t.steps ?? []).map((s) => s.title).join(" ")}`);
  }

  // 3. Index worksheets & link to tasks / subjects / concepts
  const wsNodeById = new Map<string, string>();
  const worksheets: WorksheetItem[] = state.worksheets ?? [];
  for (const ws of worksheets) {
    if (isPianoItem({ title: ws.title, course: ws.course })) continue;
    const subjName = ws.course?.trim() || ws.track?.trim() || "Study";
    const subjId = resolveSubjectId(subjName);
    const id = `ws:${ws.id}`;
    upsertNode({
      id,
      label: ws.title,
      kind: "worksheet",
      subject: subjName,
      weight: 1.7,
      detail: ws.subtitle ?? (ws.track ? `${ws.track} worksheet` : subjName),
      meta: { worksheetId: ws.id, assignedTaskId: ws.assigned_task_id, track: ws.track, syncStatus: ws.sync_status },
    });
    wsNodeById.set(ws.id, id);
    if (subjId) addEdge(id, subjId, "belongs_to", "EXTRACTED", 0.94);
    if (ws.track && normKey(ws.track) !== normKey(subjName)) {
      const trackSubjId = resolveSubjectId(ws.track);
      if (trackSubjId) addEdge(id, trackSubjId, "belongs_to", "EXTRACTED", 0.9);
    }

    const problemText = (ws.problems ?? []).map((p) => p.prompt).join(" ");
    linkConcepts(id, `${ws.title} ${ws.subtitle ?? ""}`, `${ws.content ?? ""} ${problemText}`);

    if (ws.assigned_task_id && taskNodeById.has(ws.assigned_task_id)) {
      addEdge(id, taskNodeById.get(ws.assigned_task_id)!, "linked_worksheet", "EXTRACTED", 0.98);
    }
  }

  // Link Task.worksheet_id -> Worksheet and inferred title/course links
  for (const t of state.tasks ?? []) {
    const tNode = taskNodeById.get(t.id);
    if (!tNode) continue;
    if (t.worksheet_id && wsNodeById.has(t.worksheet_id)) {
      addEdge(wsNodeById.get(t.worksheet_id)!, tNode, "linked_worksheet", "EXTRACTED", 0.98);
      continue;
    }
    const tWords = new Set(normWords(t.title).filter((w) => !STOPWORDS.has(w)));
    for (const ws of worksheets) {
      const wsNode = wsNodeById.get(ws.id);
      if (!wsNode || ws.assigned_task_id === t.id) continue;
      const sameFam = subjectFamily(t.course) === subjectFamily(ws.course || ws.track || "");
      if (!sameFam) continue;
      const overlap = normWords(ws.title).filter((w) => tWords.has(w)).length;
      if (overlap >= 2) {
        addEdge(wsNode, tNode, "linked_worksheet", "INFERRED", 0.76);
      }
    }
  }

  // 4. Index upcoming Track sessions
  for (const tr of TRACKS) {
    const hasBucket = (state.buckets ?? []).some((b) => b.key === tr.key);
    const hasProgress = tr.key === "USAAIO" ? !!state.usaaio : !!state.tracks?.[tr.key];
    const hasWs = worksheets.some((w) => w.track === tr.key);
    if (!hasBucket && !hasProgress && !hasWs) continue;

    const cur = currentDay(state, tr);
    if (!cur) continue;
    const subjId = resolveSubjectId(tr.key);
    const id = `session:track:${tr.key}:${cur.day}`;
    const shortName = tr.name.split("·")[0].trim();
    upsertNode({
      id,
      label: `${shortName} ${tr.unit} ${cur.day}: ${cur.theme}`,
      kind: "session",
      subject: tr.key,
      weight: 1.65,
      detail: `${cur.math} · ${cur.lab}`,
      meta: { track: tr.key, day: cur.day, upcoming: true },
    });
    if (subjId) addEdge(id, subjId, "belongs_to", "EXTRACTED", 0.95);
    linkConcepts(id, `${cur.theme} ${cur.math}`, cur.lab);

    for (const ws of worksheets) {
      if (ws.track === tr.key && wsNodeById.has(ws.id)) {
        addEdge(wsNodeById.get(ws.id)!, id, "practices", "INFERRED", 0.78);
      }
    }
  }

  // 5. Index slipping grades as weakness nodes
  for (const g of state.grades ?? []) {
    if (g.score == null || g.ignore || isPianoItem({ title: g.course })) continue;
    const target = g.target ?? 93;
    const trend = gradeTrend(g, now);
    const gap = Math.max(0, target - g.score);
    const isSlipping = g.score < target || (trend != null && trend <= -1);
    if (!isSlipping) continue;

    const subjId = ensureSubject(g.course, 2.2);
    const id = `weak:grade:${normKey(g.course)}`;
    const bits: string[] = [`${g.score}%`];
    if (gap > 0) bits.push(`${Math.round(gap * 10) / 10} below ${target}% target`);
    if (trend != null && trend <= -1) bits.push(`down ${Math.round(-trend * 10) / 10} pts`);
    upsertNode({
      id,
      label: `${g.course} grade slip (${bits.join(", ")})`,
      kind: "weakness",
      subject: g.course,
      weight: 2.3 + Math.min(1.5, gap * 0.12 + (trend && trend < 0 ? -trend * 0.15 : 0)),
      detail: bits.join(", "),
      meta: { kind: "grade", score: g.score, target, trend },
    });
    if (subjId) addEdge(id, subjId, "weakness_in", "EXTRACTED", 0.96);
    linkConcepts(id, g.course, "", "weakness_in");
  }

  // 6. Index missing / zero work flags as weakness nodes
  for (const f of state.flags ?? []) {
    if (f.status === "dismissed" || isPianoItem(f)) continue;
    const subjId = ensureSubject(f.course, 2.1);
    const id = `weak:flag:${normKey(f.id || `${f.course}_${f.title}`)}`;
    const tag = f.kind === "zero" ? `0/${f.points}` : "missing";
    upsertNode({
      id,
      label: `${f.course}: ${f.title} (${tag})`,
      kind: "weakness",
      subject: f.course,
      weight: 2.4 + (f.kind === "zero" ? 0.3 : 0.2),
      detail: `${tag} · ${f.points} pts`,
      meta: { kind: "flag", flagKind: f.kind, points: f.points, taskId: f.task_id },
    });
    if (subjId) addEdge(id, subjId, "weakness_in", "EXTRACTED", 0.96);
    if (f.task_id && taskNodeById.has(f.task_id)) {
      addEdge(id, taskNodeById.get(f.task_id)!, "practices", "EXTRACTED", 0.92);
    }
    linkConcepts(id, `${f.course} ${f.title}`, "", "weakness_in");
  }

  // 7. Index problem logs (solved / attempted < 0.7)
  const problems = (state as State & { problems?: ProblemLogLike[] }).problems ?? [];
  for (const p of problems) {
    if (!p || p.attempted <= 0) continue;
    const rate = p.solved / p.attempted;
    if (rate >= 0.7) continue;
    const subjId = resolveSubjectId(p.bucket);
    const id = `weak:problem:${normKey(p.id || `${p.bucket}_${p.topic}`)}`;
    upsertNode({
      id,
      label: `${p.topic} (${p.solved}/${p.attempted} solved${p.error_type ? `, ${p.error_type}` : ""})`,
      kind: "weakness",
      subject: p.bucket,
      weight: 2.3 + (0.7 - rate) * 1.5,
      detail: `${Math.round(rate * 100)}% accuracy in ${p.bucket}`,
      meta: { kind: "problem_log", solved: p.solved, attempted: p.attempted, errorType: p.error_type },
    });
    if (subjId) addEdge(id, subjId, "weakness_in", "EXTRACTED", 0.95);
    linkConcepts(id, p.topic, p.bucket, "weakness_in");
  }

  // 8. Index recent sessions + slow/review subtimer splits (>= 12m or status === "review")
  const sessionCutoffMs = now.getTime() - 45 * 864e5;
  const addSlowSubtimer = (
    sub: Subtimer,
    sessionNodeId: string | undefined,
    bucket: string,
    taskId: string | undefined,
    noteText: string,
  ): void => {
    const isReview = sub.status === "review";
    const isSlow = sub.elapsed_sec >= SLOW_SUBTIMER_SEC;
    if (!isReview && !isSlow) return;

    const mins = Math.round(sub.elapsed_sec / 60);
    const subjId = resolveSubjectId(bucket);
    const weakId = `weak:subtimer:${normKey(sessionNodeId ?? "active")}:${normKey(sub.id)}`;
    const reason = [isSlow ? `${mins}m split` : "", isReview ? "marked review" : ""].filter(Boolean).join(", ");
    upsertNode({
      id: weakId,
      label: `${bucket} ${sub.label} (${reason})`,
      kind: "weakness",
      subject: bucket,
      weight: 2.25 + (isReview ? 0.35 : 0) + Math.min(0.6, Math.max(0, mins - 12) * 0.04),
      detail: `Subtimer ${sub.label}: ${mins}m${isReview ? " [review]" : ""}`,
      meta: { kind: "subtimer", subtimerId: sub.id, elapsed_sec: sub.elapsed_sec, status: sub.status, taskId },
    });

    if (sessionNodeId) addEdge(sessionNodeId, weakId, "slow_split_on", "EXTRACTED", 0.96);
    if (subjId) addEdge(weakId, subjId, "weakness_in", "EXTRACTED", 0.94);

    // Direct concept hits on subtimer label/note
    const directHits = linkConcepts(weakId, `${sub.label} ${noteText}`, "", "weakness_in");

    // Link to task & infer concepts from task / track session if label itself was terse (e.g. "#3")
    if (taskId && taskNodeById.has(taskId)) {
      const tNodeId = taskNodeById.get(taskId)!;
      addEdge(weakId, tNodeId, "slow_split_on", "EXTRACTED", 0.9);
      const tObj = (state.tasks ?? []).find((t) => t.id === taskId);
      if (tObj && !directHits.length) {
        linkConcepts(weakId, "", `${tObj.title} ${tObj.description ?? ""}`, "weakness_in");
      }
    } else if (!directHits.length) {
      const tr = TRACKS.find((x) => x.key === bucket);
      const cur = tr ? currentDay(state, tr) : null;
      if (cur) linkConcepts(weakId, "", `${cur.theme} ${cur.math}`, "weakness_in");
    }
  };

  const recentSessions = (state.sessions ?? [])
    .filter((s) => {
      const ms = new Date(s.ended_at).getTime();
      return Number.isFinite(ms) && ms >= sessionCutoffMs; // corrupt dates are not "forever recent" 
    })
    .slice(-15);

  for (const s of recentSessions) {
    const subs = s.subtimers ?? [];
    const hasSignal = subs.some((sub) => sub.status === "review" || sub.elapsed_sec >= SLOW_SUBTIMER_SEC) || s.confidence === 1;
    if (!hasSignal && !s.task_id) continue;

    const subjId = resolveSubjectId(s.bucket);
    const sId = `session:logged:${s.id}`;
    upsertNode({
      id: sId,
      label: `${s.bucket} session (${s.actual_min}m${s.ended_at ? ` · ${s.ended_at.slice(0, 10)}` : ""})`,
      kind: "session",
      subject: s.bucket,
      weight: 1.4,
      detail: s.note || `${s.outcome} · ${s.actual_min}m`,
      meta: { sessionId: s.id, taskId: s.task_id, confidence: s.confidence },
    });
    if (subjId) addEdge(sId, subjId, "belongs_to", "EXTRACTED", 0.94);
    if (s.task_id && taskNodeById.has(s.task_id)) {
      addEdge(sId, taskNodeById.get(s.task_id)!, "practices", "EXTRACTED", 0.95);
    }
    if (s.note) linkConcepts(sId, s.note);

    for (const sub of subs) {
      addSlowSubtimer(sub, sId, s.bucket, s.task_id, s.note ?? "");
    }
  }

  // Also inspect active/paused timer subtimers if any already crossed 12m or review
  if (state.timer && state.timer.state !== "idle" && (state.timer.subtimers ?? []).length > 0) {
    const bucket = state.timer.bucket ?? "Study";
    for (const sub of state.timer.subtimers ?? []) {
      addSlowSubtimer(sub, undefined, bucket, state.timer.task_id, state.timer.next_action ?? "");
    }
  }

  // 9. Index student goals & link to subjects/concepts
  for (const g of state.goals ?? []) {
    const id = `goal:${normKey(g.id || g.text.slice(0, 24))}`;
    upsertNode({
      id,
      label: g.text,
      kind: "goal",
      weight: g.kind === "goal" ? 1.8 : 1.3,
      detail: g.by ? `by ${g.by}` : g.kind,
      meta: { goalId: g.id, kind: g.kind, by: g.by },
    });
    const goalWords = new Set(normWords(g.text));
    for (const n of [...nodeMap.values()]) {
      if (n.kind !== "subject") continue;
      const subjTokens = normWords(n.label);
      if (subjTokens.some((w) => goalWords.has(w)) || subjectFamily(g.text) === subjectFamily(n.label)) {
        addEdge(n.id, id, "supports_goal", "INFERRED", 0.84);
      }
    }
    for (const cid of matchConceptIds(g.text)) {
      const cId = ensureConcept(cid, 1.2);
      if (cId) addEdge(cId, id, "supports_goal", "INFERRED", 0.8);
    }
  }

  // 9b. Index persistent class-note concept nodes (distilled from lectures; they carry
  // context between sessions and prime later transcription).
  const classNodes: ClassNoteNode[] = state.class_note_nodes ?? [];
  for (const cn of classNodes) {
    const label = (cn.label ?? "").trim();
    if (!label) continue;
    const subjName = (cn.subject ?? cn.class_name ?? "").trim() || "Study";
    const subjId = resolveSubjectId(subjName);
    const slug = cn.id?.trim()
      ? cn.id.trim().toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "")
      : normKey(label).replace(/_/g, "-");
    const id = `classnote:${slug || normKey(label).replace(/_/g, "-")}`;
    const seen = Math.max(1, Math.min(20, cn.seen_count ?? 1));
    upsertNode({
      id,
      label,
      kind: "concept",
      subject: subjName,
      weight: 1.1 + Math.min(1.2, seen * 0.12),
      detail: cn.detail?.trim() || undefined,
      meta: { source: "class_notes", className: cn.class_name, lastSeenAt: cn.last_seen_at, seenCount: seen, nodeKind: cn.kind },
    });
    if (subjId) addEdge(id, subjId, "belongs_to", "EXTRACTED", 0.9);
    // Link to curated concepts mentioned in the label/detail so prereq chains connect.
    linkConcepts(id, `${label} ${cn.detail ?? ""}`, "", "covers_concept");
  }

  // 9c. Index course contexts (syllabus / current unit / teacher / modules) so the graph
  // knows what each class is actually covering right now, linked to its subject, the
  // concepts in the syllabus/unit, and any open tasks in that course.
  for (const cc of state.course_contexts ?? []) {
    const courseName = (cc.course ?? "").trim();
    if (!courseName || isPianoItem({ title: courseName })) continue;
    const subjId = resolveSubjectId(courseName);
    const slug = normKey(courseName);
    const id = `coursectx:${slug}`;
    const bits: string[] = [];
    if (cc.teacher) bits.push(`teacher ${cc.teacher}`);
    if (cc.period) bits.push(cc.period);
    if (cc.current_unit) bits.push(`now: ${cc.current_unit}`);
    if (cc.modules?.length) bits.push(`modules: ${cc.modules.slice(-4).map(moduleLabel).filter(Boolean).join(", ")}`);
    upsertNode({
      id,
      label: `${courseName} syllabus${cc.current_unit ? ` (${cc.current_unit})` : ""}`,
      kind: "session",
      subject: courseName,
      weight: 1.5,
      detail: bits.join(" · ") || undefined,
      meta: { source: "course_context", course: courseName, teacher: cc.teacher, period: cc.period,
        currentUnit: cc.current_unit, modules: cc.modules, courseId: cc.course_id },
    });
    if (subjId) addEdge(id, subjId, "belongs_to", "EXTRACTED", 0.92);
    const syllabusText = `${cc.syllabus ?? ""} ${cc.current_unit ?? ""} ${(cc.modules ?? []).map(moduleLabel).join(" ")}`;
    linkConcepts(id, syllabusText, `${courseName} ${cc.teacher ?? ""}`);
    // Link to open tasks in this course: what we are doing in class explains the homework.
    for (const t of openTasks) {
      if (normKey(t.course) === slug || subjectFamily(t.course) === subjectFamily(courseName)) {
        const tNode = taskNodeById.get(t.id);
        if (tNode) addEdge(id, tNode, "covers_concept", "INFERRED", 0.72);
      }
    }
  }

  // 9d. Index recent class-note summaries ("what we covered in class") linked to their
  // subject and concepts, so lecture coverage connects to homework and weaknesses.
  const recentNotes = [...(state.class_notes ?? [])]
    .filter((n) => n.class_name?.trim())
    .sort((a, b) => (b.created_at ?? "").localeCompare(a.created_at ?? ""))
    .slice(0, 12);
  for (const cn of recentNotes) {
    const className = cn.class_name.trim();
    if (isPianoItem({ title: className })) continue;
    const subjId = resolveSubjectId(className);
    const slug = normKey(`${className}_${(cn.created_at ?? "").slice(0, 10)}_${cn.file_name ?? cn.id ?? ""}`) || normKey(className);
    const id = `classnote-summary:${slug}`;
    const summary = (cn.summary ?? "").replace(/\s+/g, " ").trim();
    upsertNode({
      id,
      label: `${className} class notes (${(cn.created_at ?? "").slice(0, 10)})`,
      kind: "session",
      subject: className,
      weight: 1.45,
      detail: summary ? summary.slice(0, 220) : (cn.teacher ? `teacher ${cn.teacher}` : undefined),
      meta: { source: "class_notes", className, teacher: cn.teacher, createdAt: cn.created_at,
        nodesCount: cn.nodes_count, summary: summary.slice(0, 400) || undefined },
    });
    if (subjId) addEdge(id, subjId, "belongs_to", "EXTRACTED", 0.9);
    linkConcepts(id, `${className} ${summary}`, cn.teacher ?? "");
    for (const t of openTasks) {
      if (normKey(t.course) === normKey(className) || subjectFamily(t.course) === subjectFamily(className)) {
        const tNode = taskNodeById.get(t.id);
        if (tNode) addEdge(id, tNode, "covers_concept", "INFERRED", 0.7);
      }
    }
  }

  // 10. Link subject aliases in same family (e.g., "AP Physics 1" <-> "PHYSICS")
  for (const [, ids] of subjectsByFamily) {
    if (ids.length < 2) continue;
    for (let i = 0; i < ids.length; i++) {
      for (let j = i + 1; j < ids.length; j++) {
        addEdge(ids[i], ids[j], "belongs_to", "INFERRED", 0.78);
      }
    }
  }

  // 11. Materialize prerequisite chains whenever either concept endpoint is active
  const activeConcepts = new Set([...nodeMap.values()].filter((n) => n.kind === "concept").map((n) => String(n.meta?.conceptId ?? "")));
  for (const [pre, post] of PREREQ_EDGES) {
    if (!activeConcepts.has(pre) && !activeConcepts.has(post)) continue;
    const preId = ensureConcept(pre, 1.0);
    const postId = ensureConcept(post, 1.0);
    if (preId && postId) {
      addEdge(preId, postId, "prereq_of", "INFERRED", 0.84);
    }
  }

  // Build undirected adjacency list for multi-hop BFS
  const nodes = [...nodeMap.values()];
  const edges = [...edgeMap.values()];
  const adj = new Map<string, { edge: StudyEdge; other: StudyNode }[]>();
  for (const n of nodes) adj.set(n.id, []);
  for (const e of edges) {
    const a = nodeMap.get(e.source);
    const b = nodeMap.get(e.target);
    if (!a || !b) continue;
    adj.get(a.id)!.push({ edge: e, other: b });
    adj.get(b.id)!.push({ edge: e, other: a });
  }

  // 12. Discover ranked multi-hop StudyBridges from weakness nodes -> concepts/subjects -> open tasks/worksheets/sessions
  const bridges = discoverBridges(nodes, adj, nodeMap);

  const extractedEdges = edges.filter((e) => e.confidence === "EXTRACTED").length;
  const inferredEdges = edges.length - extractedEdges;
  const stats: StudyGraphStats = {
    nodeCount: nodes.length,
    edgeCount: edges.length,
    extractedEdges,
    inferredEdges,
    weaknessCount: nodes.filter((n) => n.kind === "weakness").length,
    conceptCount: nodes.filter((n) => n.kind === "concept").length,
    clusterCount: nodes.filter((n) => n.kind === "subject").length,
  };

  return { nodes, edges, adj, stats, bridges };
}

function isActionableTarget(n: StudyNode): boolean {
  if (n.kind === "worksheet") return true;
  if (n.kind === "task") return n.meta?.status === "open";
  if (n.kind === "session") return Boolean(n.meta?.upcoming);
  return false;
}

function resolveTaskAndWorksheetIds(
  target: StudyNode,
  adj: Map<string, { edge: StudyEdge; other: StudyNode }[]>,
): { taskId?: string; worksheetId?: string } {
  let taskId = typeof target.meta?.taskId === "string" ? target.meta.taskId : undefined;
  let worksheetId = typeof target.meta?.worksheetId === "string" ? target.meta.worksheetId : undefined;
  if (!taskId && typeof target.meta?.assignedTaskId === "string") taskId = target.meta.assignedTaskId;

  for (const { edge, other } of adj.get(target.id) ?? []) {
    if (edge.relation !== "linked_worksheet" && edge.relation !== "practices") continue;
    if (!taskId && other.kind === "task" && other.meta?.status === "open" && typeof other.meta.taskId === "string") {
      taskId = other.meta.taskId;
    }
    if (!worksheetId && other.kind === "worksheet" && typeof other.meta?.worksheetId === "string") {
      worksheetId = other.meta.worksheetId;
    }
  }
  return { taskId, worksheetId };
}

function discoverBridges(
  nodes: StudyNode[],
  adj: Map<string, { edge: StudyEdge; other: StudyNode }[]>,
  nodeMap: Map<string, StudyNode>,
): StudyBridge[] {
  const weaknesses = nodes.filter((n) => n.kind === "weakness");
  const bestByPair = new Map<string, StudyBridge>();

  for (const w of weaknesses) {
    // BFS up to 3 hops to reach actionable targets (worksheet, open task, upcoming session)
    const queue: { id: string; path: string[]; edgeScore: number; viaConcept?: StudyNode; depth: number }[] = [
      { id: w.id, path: [w.id], edgeScore: 1.0, depth: 0 },
    ];
    const visited = new Set<string>([w.id]);

    while (queue.length > 0) {
      const cur = queue.shift()!;
      if (cur.depth >= 3) continue;

      for (const { edge, other } of adj.get(cur.id) ?? []) {
        if (cur.path.includes(other.id)) continue;
        const nextPath = [...cur.path, other.id];
        const nextViaConcept = cur.viaConcept ?? (other.kind === "concept" ? other : undefined);
        const nextScore = cur.edgeScore * edge.score * (edge.confidence === "EXTRACTED" ? 1.0 : 0.88);

        if (isActionableTarget(other) && nextPath.length >= 2) {
          const { taskId, worksheetId } = resolveTaskAndWorksheetIds(other, adj);
          const pairKey = `${w.id}->${other.id}`;
          const conceptBonus = nextViaConcept ? 1.8 : 0;
          const targetBonus = other.kind === "worksheet" ? 1.1 : other.kind === "task" ? 1.3 : 0.8;
          const linkBonus = taskId && worksheetId ? 0.8 : 0;
          const totalScore = Math.round((w.weight + conceptBonus + targetBonus + linkBonus) * nextScore * 100) / 100;

          const hops = nextPath.map((id) => nodeMap.get(id)?.label ?? id);
          const subj = w.subject || other.subject || "Study";
          const conceptPart = nextViaConcept ? ` → ${nextViaConcept.label}` : "";
          const kindTag = other.kind === "worksheet" ? "worksheet" : other.kind === "task" ? "task" : "session";
          const summary = `${w.label}${conceptPart} → ${other.label} (${kindTag})`;

          const cand: StudyBridge = {
            summary,
            subject: subj,
            concept: nextViaConcept?.label,
            targetId: other.id,
            targetLabel: other.label,
            taskId,
            worksheetId,
            score: totalScore,
            hops,
          };
          const prev = bestByPair.get(pairKey);
          if (!prev || cand.score > prev.score) bestByPair.set(pairKey, cand);
        }

        if (!visited.has(other.id) && cur.depth + 1 < 3) {
          // Only traverse through subjects, concepts, sessions, tasks, worksheets
          if (other.kind !== "weakness" && other.kind !== "goal") {
            visited.add(other.id);
            queue.push({ id: other.id, path: nextPath, edgeScore: nextScore, viaConcept: nextViaConcept, depth: cur.depth + 1 });
          }
        }
      }
    }
  }

  return [...bestByPair.values()].sort((a, b) => b.score - a.score || a.summary.localeCompare(b.summary));
}

/** Query the Study Knowledge Graph using 2-hop BFS GraphRAG, strictly respecting maxTokens. */
export function queryStudyGraph(graph: StudyGraph, query: string, maxTokens = 300): StudyGraphQueryResult {
  if (maxTokens <= 0 || graph.nodes.length === 0) {
    return { matchedNodes: [], edges: [], lines: [], tokensUsed: 0 };
  }

  const q = query.trim().toLowerCase();
  const qTokens = normWords(q).filter((w) => !STOPWORDS.has(w));
  const qConceptIds = new Set(matchConceptIds(query));
  const isBroad = qTokens.length === 0 && qConceptIds.size === 0;

  const nodeMap = nodeMapOf(graph);
  const seedScores = new Map<string, number>();

  for (const n of graph.nodes) {
    let score = 0;
    const hay = `${n.label} ${n.subject ?? ""} ${n.detail ?? ""}`.toLowerCase();
    if (!isBroad) {
      if (q && hay.includes(q)) score += 4.0;
      for (const tok of qTokens) {
        if (hay.includes(tok)) score += tok.length >= 4 ? 1.8 : 1.1;
      }
      if (n.kind === "concept" && typeof n.meta?.conceptId === "string" && qConceptIds.has(n.meta.conceptId)) {
        score += 3.5;
      }
      if (score > 0) score += n.weight * 0.35;
    } else {
      if (n.kind === "weakness") score = n.weight * 1.6;
      else if (n.kind === "task" && n.meta?.status === "open") score = n.weight * 1.25;
      else if (n.kind === "worksheet") score = n.weight * 1.1;
      else if (n.kind === "session" && n.meta?.upcoming) score = n.weight * 1.0;
      else if (n.kind === "concept") score = n.weight * 0.6;
    }
    if (score > 0) seedScores.set(n.id, score);
  }

  // Fallback to top weakness/task/bridge seeds when query didn't hit anything directly
  if (seedScores.size === 0) {
    for (const n of graph.nodes) {
      if (n.kind === "weakness") seedScores.set(n.id, n.weight * 1.5);
      else if (n.kind === "task" && n.meta?.status === "open") seedScores.set(n.id, n.weight * 1.2);
      else if (n.kind === "worksheet") seedScores.set(n.id, n.weight);
    }
  }

  const seeds = [...seedScores.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 6)
    .map(([id, score]) => ({ id, score }));

  // 2-hop BFS from seeds
  const reachedRank = new Map<string, number>();
  const collectedEdges = new Map<string, StudyEdge>();
  const pathCandidates: { text: string; score: number }[] = [];

  for (const seed of seeds) {
    reachedRank.set(seed.id, Math.max(reachedRank.get(seed.id) ?? 0, seed.score + 5));
    const qBfs: { id: string; depth: number; viaEdge?: StudyEdge; prevId?: string }[] = [{ id: seed.id, depth: 0 }];
    const localVisited = new Set<string>([seed.id]);

    while (qBfs.length > 0) {
      const cur = qBfs.shift()!;
      if (cur.depth >= 2) continue;

      const neighbors = [...(graph.adj.get(cur.id) ?? [])].sort((a, b) => b.edge.score - a.edge.score);
      for (const { edge, other } of neighbors) {
        const eKey = `${edge.source}|${edge.relation}|${edge.target}`;
        collectedEdges.set(eKey, edge);
        const hopRank = seed.score * edge.score * (cur.depth === 0 ? 0.9 : 0.65);
        reachedRank.set(other.id, Math.max(reachedRank.get(other.id) ?? 0, hopRank));

        if (cur.depth === 1 && cur.prevId && other.id !== cur.prevId) {
          const n0 = nodeMap.get(cur.prevId);
          const n1 = nodeMap.get(cur.id);
          if (n0 && n1) {
            const relConf = edge.confidence === "EXTRACTED" ? 1 : 0.85;
            const pathScore = (seed.score + n1.weight + other.weight) * edge.score * relConf;
            pathCandidates.push({
              text: `- [${edge.confidence}] ${n0.label} → ${n1.label} (${edge.relation}) → ${other.label}`,
              score: pathScore,
            });
          }
        }

        if (!localVisited.has(other.id) && cur.depth + 1 < 2) {
          localVisited.add(other.id);
          qBfs.push({ id: other.id, depth: cur.depth + 1, viaEdge: edge, prevId: cur.id });
        }
      }
    }
  }

  // Prioritize high-ROI StudyBridges matching the query/reached nodes
  const bridgeCandidates: { text: string; score: number }[] = [];
  for (const b of graph.bridges) {
    const bHay = `${b.summary} ${b.subject} ${b.concept ?? ""}`.toLowerCase();
    const hitsQuery = !isBroad && (qTokens.some((t) => bHay.includes(t)) || (b.targetId ? reachedRank.has(b.targetId) : false));
    if (isBroad || hitsQuery || bridgeCandidates.length < 2) {
      bridgeCandidates.push({
        text: `- [BRIDGE] ${b.summary}`,
        score: b.score + (hitsQuery ? 4.0 : 0),
      });
    }
  }

  // Add direct prereq chain lines if matched concepts participate in a prereq edge
  for (const e of collectedEdges.values()) {
    if (e.relation === "prereq_of") {
      const a = nodeMap.get(e.source);
      const b = nodeMap.get(e.target);
      if (a && b) {
        pathCandidates.push({
          text: `- [INFERRED] Prereq: ${a.label} → ${b.label}`,
          score: 3.2 * e.score,
        });
      }
    }
  }

  // Merge, deduplicate, and rank candidate lines
  const seenText = new Set<string>();
  const allCandidates = [...bridgeCandidates, ...pathCandidates]
    .sort((a, b) => b.score - a.score || a.text.localeCompare(b.text))
    .filter((c) => {
      if (seenText.has(c.text)) return false;
      seenText.add(c.text);
      return true;
    });

  const lines: string[] = [];
  for (const c of allCandidates) {
    const nextJoined = lines.length ? `${lines.join("\n")}\n${c.text}` : c.text;
    if (estTokens(nextJoined) <= maxTokens) {
      lines.push(c.text);
    } else if (lines.length === 0 && maxTokens >= 12) {
      const maxChars = Math.max(10, Math.floor(maxTokens * 3.5) - 1);
      lines.push(`${c.text.slice(0, maxChars)}…`);
      break;
    }
    if (lines.length >= 6) break;
  }

  const matchedNodes = [...reachedRank.entries()]
    .sort((a, b) => b[1] - a[1])
    .map(([id]) => nodeMap.get(id)!)
    .filter(Boolean);

  const tokensUsed = lines.length ? estTokens(lines.join("\n")) : 0;
  return { matchedNodes, edges: [...collectedEdges.values()], lines, tokensUsed };
}

export interface StudyGraphPath {
  nodes: StudyNode[];
  edges: StudyEdge[];
}

export interface StudyBottleneck {
  node: StudyNode;
  score: number;
  weaknessCount: number;
  openTaskCount: number;
  actionTask?: StudyNode;
}

/**
 * Find the shortest multi-hop study path between `fromId` and `toId` across the knowledge graph,
 * preferring higher-confidence edges when lengths tie.
 */
export function findConceptPath(graph: StudyGraph, fromId: string, toId: string): StudyGraphPath | null {
  if (!fromId || !toId) return null;
  const nodeMap = nodeMapOf(graph);
  if (!nodeMap.has(fromId) || !nodeMap.has(toId)) return null;
  if (fromId === toId) return { nodes: [nodeMap.get(fromId)!], edges: [] };

  const parent = new Map<string, { prev: string; edge: StudyEdge }>();
  const visited = new Set<string>([fromId]);
  const queue: string[] = [fromId];

  while (queue.length > 0) {
    const cur = queue.shift()!;
    const neighbors = [...(graph.adj.get(cur) ?? [])].sort((a, b) => b.edge.score - a.edge.score);
    for (const { edge, other } of neighbors) {
      if (visited.has(other.id)) continue;
      visited.add(other.id);
      parent.set(other.id, { prev: cur, edge });
      if (other.id === toId) {
        const nodes: StudyNode[] = [nodeMap.get(toId)!];
        const edges: StudyEdge[] = [];
        let walk = toId;
        while (walk !== fromId) {
          const step = parent.get(walk)!;
          edges.unshift(step.edge);
          nodes.unshift(nodeMap.get(step.prev)!);
          walk = step.prev;
        }
        return { nodes, edges };
      }
      queue.push(other.id);
    }
  }
  return null;
}

/** Rank concept/subject nodes that connect the most active weaknesses and open practice tasks. */
export function computeBottlenecks(graph: StudyGraph, limit = 6): StudyBottleneck[] {
  const out: StudyBottleneck[] = [];
  for (const n of graph.nodes) {
    if (n.kind !== "concept" && n.kind !== "subject") continue;
    let weaknesses = 0;
    const taskIds = new Set<string>(); // distinct open tasks: one task reached via several weaknesses counts once
    let bestTask: StudyNode | undefined;
    let bestTaskScore = -Infinity;
    const consider = (taskNode: StudyNode, score: number) => {
      taskIds.add(taskNode.id);
      if (score > bestTaskScore) { bestTaskScore = score; bestTask = taskNode; }
    };
    for (const { edge, other } of graph.adj.get(n.id) ?? []) {
      if (other.kind === "weakness") {
        weaknesses++;
        for (const hop2 of graph.adj.get(other.id) ?? []) {
          if (hop2.other.kind === "task" && hop2.other.meta?.status === "open") {
            consider(hop2.other, hop2.other.weight + hop2.edge.score);
          }
        }
      } else if (other.kind === "task" && other.meta?.status === "open") {
        consider(other, other.weight + edge.score);
      }
    }
    const openTasks = taskIds.size;
    if (weaknesses === 0 && openTasks === 0) continue;
    const score = weaknesses * 3 + openTasks * 1.4 + n.weight * 0.2;
    if (weaknesses > 0 || openTasks >= 2) {
      out.push({ node: n, score, weaknessCount: weaknesses, openTaskCount: openTasks, actionTask: bestTask });
    }
  }
  return out.sort((a, b) => b.score - a.score || a.node.label.localeCompare(b.node.label)).slice(0, limit);
}

/** Export the active subgraph view, bottlenecks, and optional shortest path as clean Markdown. */
export function exportStudyGraphMarkdown(
  graph: StudyGraph,
  focusNodes: StudyNode[],
  edges: StudyEdge[],
  path?: StudyGraphPath | null,
): string {
  const nodeMap = nodeMapOf(graph);
  const lines: string[] = [
    `# Study Knowledge Graph Summary`,
    ``,
    `- Nodes: ${graph.stats.nodeCount} · Edges: ${graph.stats.edgeCount} (${graph.stats.extractedEdges} extracted, ${graph.stats.inferredEdges} inferred) · Weaknesses: ${graph.stats.weaknessCount}`,
    ``,
  ];
  if (path && path.nodes.length > 1) {
    lines.push(`## Traced Path (${path.nodes[0].label} -> ${path.nodes[path.nodes.length - 1].label})`);
    lines.push(path.nodes.map((n) => `**${n.label}** (${n.kind})`).join(" -> "));
    lines.push(``);
  }
  if (focusNodes.length) {
    lines.push(`## Visible Nodes (${focusNodes.length})`);
    for (const n of focusNodes.slice(0, 20)) {
      lines.push(`- [${n.kind.toUpperCase()}] ${n.label}${n.subject ? ` (${n.subject})` : ""}${n.detail ? ` — ${n.detail}` : ""}`);
    }
    lines.push(``);
  }
  if (edges.length) {
    lines.push(`## Connections (${edges.length})`);
    for (const e of edges.slice(0, 20)) {
      const a = nodeMap.get(e.source)?.label ?? e.source;
      const b = nodeMap.get(e.target)?.label ?? e.target;
      lines.push(`- [${e.confidence}] ${a} --${e.relation}--> ${b} (${Math.round(e.score * 100)}%)`);
    }
    lines.push(``);
  }
  if (graph.bridges.length) {
    lines.push(`## Top Weakness-to-Practice Bridges`);
    for (const br of graph.bridges.slice(0, 6)) {
      lines.push(`- [ROI ${br.score.toFixed(1)}] ${br.summary}`);
    }
  }
  return lines.join("\n").trim();
}
