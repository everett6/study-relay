// Interactive Study Knowledge Graph Explorer UI (pure DOM + SVG, zero innerHTML).

import { h, ICON, svg } from "./dom";
import {
  buildStudyGraph,
  computeBottlenecks,
  exportStudyGraphMarkdown,
  findConceptPath,
  queryStudyGraph,
  type StudyBridge,
  type StudyEdge,
  type StudyGraph,
  type StudyGraphPath,
  type StudyNode,
  type StudyNodeKind,
} from "../core/studyGraph";
import { SCHOOL, type State } from "../core/types";

export interface StudyGraphSheetDeps {
  state: State | (() => State);
  now: () => Date;
  sheet: (
    title: string,
    body: Node,
    opts?: { wide?: boolean; className?: string; focusSelector?: string; locked?: boolean; onClose?: () => void },
  ) => () => void;
  toast: (text: string, tone?: "ok" | "warn" | "info", ms?: number, action?: { label: string; run: () => void }) => void;
  api: <T = unknown>(path: string, body?: unknown) => Promise<T>;
  onFocusTask?: (taskId: string, bucket?: string) => void;
  onOpenWorksheets?: () => void;
  onPlanTask?: (taskId: string) => void | Promise<void>;
  onMarkTaskDone?: (taskId: string) => void;
  onOpenTask?: (taskId: string) => void;
}

interface ServerStudyGraphReport {
  stats?: {
    node_count?: number;
    edge_count?: number;
    extracted_edges?: number;
    inferred_edges?: number;
    weakness_count?: number;
    concept_count?: number;
  };
  top_bridges?: unknown[];
}

interface SubjectClusterSummary {
  node: StudyNode;
  color: string;
  openTasks: number;
  worksheets: number;
  concepts: StudyNode[];
  weaknesses: StudyNode[];
  sessions: number;
}

const SVG_NS = "http://www.w3.org/2000/svg";
const CANVAS_W = 860;
const CANVAS_H = 440;

const QUICK_TOPICS = ["AIME", "USAAIO", "PHYSICS", "Slipping grades", "Slow problems"] as const;
const ALL_KINDS: StudyNodeKind[] = ["subject", "concept", "weakness", "task", "worksheet", "session", "goal"];

const BUCKET_COLORS: Record<string, string> = {
  AIME: "violet",
  USAAIO: "blue",
  RESEARCH: "green",
  ACT: "orange",
  PHYSICS: "pink",
  [SCHOOL]: "teal",
};
const KIND_FILL: Record<StudyNodeKind, string> = {
  subject: "#10b981",
  concept: "#7c3aed",
  weakness: "#ef4444",
  task: "#4f46e5",
  worksheet: "#0d9488",
  session: "#f59e0b",
  goal: "#ec4899",
};
const PALETTE = ["violet", "blue", "green", "orange", "pink", "teal"] as const;

const KIND_LABELS: Record<StudyNodeKind, string> = {
  subject: "Subject",
  concept: "Concept",
  weakness: "Weakness",
  task: "Task",
  worksheet: "Worksheet",
  session: "Session",
  goal: "Goal",
};

const RELATION_LABELS: Record<StudyEdge["relation"], string> = {
  belongs_to: "belongs to",
  covers_concept: "covers",
  prereq_of: "prereq of",
  weakness_in: "weakness in",
  practices: "practices",
  slow_split_on: "slow split on",
  supports_goal: "supports",
  linked_worksheet: "linked worksheet",
};

/** Uniform SVG px->viewBox-unit scale. Prefer getScreenCTM() (accounts for
 *  preserveAspectRatio letterboxing + viewBox pan/zoom); fall back to uniform
 *  meet scale max(viewW/rect.w, viewH/rect.h) so drag/pan never drift. */
export function svgUniformScale(svgEl: SVGSVGElement, viewW: number, viewH: number): number {
  try {
    const ctm = typeof svgEl.getScreenCTM === "function" ? svgEl.getScreenCTM() : null;
    if (ctm && Number.isFinite(ctm.a) && ctm.a > 0) return 1 / ctm.a;
  } catch { /* fall through */ }
  const rect = svgEl.getBoundingClientRect();
  return Math.max(viewW / Math.max(1, rect.width), viewH / Math.max(1, rect.height));
}

function svgEl<K extends keyof SVGElementTagNameMap>(
  tag: K,
  attrs: Record<string, string | number> = {},
  ...children: SVGElement[]
): SVGElementTagNameMap[K] {
  const el = document.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, String(v));
  for (const ch of children) el.appendChild(ch);
  return el;
}

function subjectColor(subject?: string): string {
  const s = (subject ?? "").trim();
  if (!s) return "teal";
  const upper = s.toUpperCase();
  if (BUCKET_COLORS[upper]) return BUCKET_COLORS[upper];
  if (upper.includes("AIME") || upper.includes("MATH") || upper.includes("CALC")) return "violet";
  if (upper.includes("USAAIO") || upper.includes("CS") || upper.includes("AI")) return "blue";
  if (upper.includes("PHYS")) return "pink";
  if (upper.includes("RESEARCH")) return "green";
  if (upper.includes("ACT")) return "orange";
  let hash = 0;
  for (const ch of s) hash = (hash * 31 + ch.charCodeAt(0)) >>> 0;
  return PALETTE[hash % PALETTE.length];
}

function resolveTaskBucket(state: State, subject: string, taskId: string): string {
  const buckets = state.buckets ?? [];
  const subLower = subject.trim().toLowerCase();
  const matchedBucket = buckets.find(
    (b) => b.key.toLowerCase() === subLower || b.name.toLowerCase() === subLower,
  );
  if (matchedBucket) return matchedBucket.key;
  const task = (state.tasks ?? []).find((t) => t.id === taskId);
  if (task?.course) {
    const cUpper = task.course.trim().toUpperCase();
    const byCourse = buckets.find((b) => b.key.toUpperCase() === cUpper || cUpper.includes(b.key.toUpperCase()));
    if (byCourse) return byCourse.key;
  }
  return SCHOOL;
}

function buildClusterSummaries(graph: StudyGraph): SubjectClusterSummary[] {
  const subjects = graph.nodes.filter((n) => n.kind === "subject");
  const out: SubjectClusterSummary[] = [];

  for (const subj of subjects) {
    const tasks = new Set<string>();
    const worksheets = new Set<string>();
    const sessions = new Set<string>();
    const concepts = new Map<string, StudyNode>();
    const weaknesses = new Map<string, StudyNode>();

    for (const { other } of graph.adj.get(subj.id) ?? []) {
      if (other.kind === "task" && other.meta?.status === "open") {
        tasks.add(other.id);
        for (const hop2 of graph.adj.get(other.id) ?? []) {
          if (hop2.other.kind === "concept") concepts.set(hop2.other.id, hop2.other);
        }
      } else if (other.kind === "worksheet") {
        worksheets.add(other.id);
        for (const hop2 of graph.adj.get(other.id) ?? []) {
          if (hop2.other.kind === "concept") concepts.set(hop2.other.id, hop2.other);
        }
      } else if (other.kind === "concept") {
        concepts.set(other.id, other);
      } else if (other.kind === "weakness") {
        weaknesses.set(other.id, other);
        for (const hop2 of graph.adj.get(other.id) ?? []) {
          if (hop2.other.kind === "concept") concepts.set(hop2.other.id, hop2.other);
        }
      } else if (other.kind === "session") {
        sessions.add(other.id);
        for (const hop2 of graph.adj.get(other.id) ?? []) {
          if (hop2.other.kind === "concept") concepts.set(hop2.other.id, hop2.other);
        }
      }
    }

    out.push({
      node: subj,
      color: subjectColor(subj.label),
      openTasks: tasks.size,
      worksheets: worksheets.size,
      concepts: [...concepts.values()].sort((a, b) => b.weight - a.weight),
      weaknesses: [...weaknesses.values()].sort((a, b) => b.weight - a.weight),
      sessions: sessions.size,
    });
  }

  return out.sort(
    (a, b) =>
      b.weaknesses.length - a.weaknesses.length ||
      b.openTasks + b.worksheets - (a.openTasks + a.worksheets) ||
      a.node.label.localeCompare(b.node.label),
  );
}

/** Deterministic radial + kind-layered coordinate layout for up to ~32 visible nodes. */
function layoutSubgraph(
  nodes: StudyNode[],
  edges: StudyEdge[],
  anchorIds: Set<string>,
  pinned: Map<string, { x: number; y: number }>,
): Map<string, { x: number; y: number }> {
  const pos = new Map<string, { x: number; y: number }>();
  if (!nodes.length) return pos;
  const cx = CANVAS_W / 2;
  const cy = CANVAS_H / 2;

  const sorted = [...nodes].sort((a, b) => {
    const aa = Number(anchorIds.has(a.id));
    const ab = Number(anchorIds.has(b.id));
    if (aa !== ab) return ab - aa;
    const rankKind: Record<StudyNodeKind, number> = {
      subject: 0,
      weakness: 1,
      concept: 2,
      task: 3,
      worksheet: 4,
      session: 5,
      goal: 6,
    };
    return rankKind[a.kind] - rankKind[b.kind] || b.weight - a.weight;
  });

  const anchors = sorted.filter((n) => anchorIds.has(n.id)).slice(0, 6);
  const ring1 = sorted.filter((n) => !anchors.includes(n) && (n.kind === "subject" || n.kind === "weakness" || n.kind === "concept"));
  const ring2 = sorted.filter((n) => !anchors.includes(n) && !ring1.includes(n));

  if (anchors.length === 1) {
    pos.set(anchors[0].id, { x: cx, y: cy });
  } else if (anchors.length > 1) {
    anchors.forEach((n, i) => {
      const a = (i / anchors.length) * Math.PI * 2 - Math.PI / 2;
      pos.set(n.id, { x: cx + Math.cos(a) * 82, y: cy + Math.sin(a) * 58 });
    });
  }

  ring1.forEach((n, i) => {
    const a = (i / Math.max(1, ring1.length)) * Math.PI * 2 - Math.PI / 2;
    const rx = anchors.length ? 225 : 175;
    const ry = anchors.length ? 132 : 112;
    pos.set(n.id, { x: cx + Math.cos(a) * rx, y: cy + Math.sin(a) * ry });
  });

  ring2.forEach((n, i) => {
    const a = (i / Math.max(1, ring2.length)) * Math.PI * 2 - Math.PI / 3;
    const rx = 345;
    const ry = 178;
    pos.set(n.id, { x: cx + Math.cos(a) * rx, y: cy + Math.sin(a) * ry });
  });

  // 4 quick spring-repulsion passes so connected nodes cluster cleanly without overlaps
  for (let step = 0; step < 5; step++) {
    for (const e of edges) {
      const pa = pos.get(e.source);
      const pb = pos.get(e.target);
      if (!pa || !pb) continue;
      const dx = pb.x - pa.x;
      const dy = pb.y - pa.y;
      const dist = Math.hypot(dx, dy) || 1;
      const ideal = 125;
      const f = ((dist - ideal) / dist) * 0.045;
      if (!anchorIds.has(e.source)) {
        pa.x += dx * f;
        pa.y += dy * f;
      }
      if (!anchorIds.has(e.target)) {
        pb.x -= dx * f;
        pb.y -= dy * f;
      }
    }
    for (let i = 0; i < sorted.length; i++) {
      const pi = pos.get(sorted[i].id)!;
      for (let j = i + 1; j < sorted.length; j++) {
        const pj = pos.get(sorted[j].id)!;
        const dx = pj.x - pi.x;
        const dy = pj.y - pi.y;
        const dist = Math.hypot(dx, dy) || 1;
        if (dist < 76) {
          const push = (76 - dist) * 0.35;
          const ux = dx / dist;
          const uy = dy / dist;
          pi.x -= ux * push;
          pi.y -= uy * push;
          pj.x += ux * push;
          pj.y += uy * push;
        }
      }
      pi.x = Math.max(54, Math.min(CANVAS_W - 54, pi.x));
      pi.y = Math.max(38, Math.min(CANVAS_H - 38, pi.y));
    }
  }

  for (const [id, p] of pinned) {
    if (pos.has(id)) pos.set(id, { ...p });
  }
  return pos;
}

function kpiCard(label: string, value: string, sub: string, extra?: HTMLElement, warn = false): HTMLElement {
  return h("div", { class: `sg-kpi-card${warn ? " has-warn" : ""}` },
    h("span", { class: "sg-kpi-label" }, label),
    h("strong", { class: "sg-kpi-value" }, value),
    ...(extra ? [extra] : []),
    h("small", { class: "muted" }, sub));
}

function renderKpiStrip(graph: StudyGraph): HTMLElement {
  const { stats } = graph;
  const totalEdges = Math.max(0, stats.edgeCount);
  const extractedPct = totalEdges > 0 ? Math.round((stats.extractedEdges / totalEdges) * 100) : 0;
  return h("section", { class: "sg-kpis", "aria-label": "Study graph statistics" },
    kpiCard("Nodes (local)", String(stats.nodeCount), `${stats.clusterCount} subject cluster${stats.clusterCount === 1 ? "" : "s"}`),
    kpiCard("Edges (local)", String(stats.edgeCount), `${stats.extractedEdges} extracted · ${stats.inferredEdges} inferred`,
      h("div", { class: "sg-ratio-bar", title: `${extractedPct}% extracted vs ${100 - extractedPct}% inferred` },
        h("span", { class: "sg-ratio-extracted", style: `width:${extractedPct}%` }))),
    kpiCard("Concepts", String(stats.conceptCount), "Indexed skills & prereqs"),
    kpiCard("High-ROI Bridges", String(graph.bridges.length), "Weakness → practice chains"),
    kpiCard("Weaknesses Linked", String(stats.weaknessCount), "Grades, flags, logs & splits", undefined, stats.weaknessCount > 0));
}

function renderContextLine(line: string): HTMLElement {
  const tagMatch = line.match(/^-\s*\[(BRIDGE|EXTRACTED|INFERRED)\]\s*(.*)$/);
  if (!tagMatch) {
    return h("li", { class: "sg-line-row" }, h("span", { class: "sg-line-text" }, line));
  }
  const tag = tagMatch[1];
  const rest = tagMatch[2];
  const tone = tag === "BRIDGE" ? "bridge" : tag === "EXTRACTED" ? "extracted" : "inferred";
  return h(
    "li",
    { class: "sg-line-row" },
    h("span", { class: `sg-prov ${tone}` }, tag),
    h("span", { class: "sg-line-text" }, rest),
  );
}

/** Resolve the current State from either a snapshot or a getter (fresh after store rebases). */
export function resolveStudyGraphState(deps: StudyGraphSheetDeps): State {
  return typeof deps.state === "function" ? (deps.state as () => State)() : deps.state;
}

function renderBridgeCard(
  bridge: StudyBridge,
  deps: StudyGraphSheetDeps,
  closeSheet: () => void,
  onSelectQuery: (q: string) => void,
  onChanged?: () => void,
): HTMLElement {
  const color = subjectColor(bridge.subject);
  const trailNodes: (HTMLElement | string)[] = [];
  bridge.hops.forEach((hop, idx) => {
    if (idx > 0) trailNodes.push(h("span", { class: "sg-trail-arrow", "aria-hidden": "true" }, "→"));
    const roleCls =
      idx === 0
        ? "weakness"
        : idx === bridge.hops.length - 1
          ? bridge.worksheetId
            ? "worksheet"
            : "task"
          : "concept";
    trailNodes.push(
      h(
        "button",
        {
          type: "button",
          class: `sg-hop ${roleCls}`,
          title: `Explore "${hop}" in GraphRAG`,
          onclick: () => onSelectQuery(hop),
        },
        hop,
      ),
    );
  });

  const actionBtns: HTMLElement[] = [];
  if (bridge.taskId && deps.onFocusTask) {
    const taskId = bridge.taskId;
    const bucket = resolveTaskBucket(resolveStudyGraphState(deps), bridge.subject, taskId);
    actionBtns.push(
      h(
        "button",
        {
          type: "button",
          class: "btn primary sm",
          onclick: () => {
            closeSheet();
            deps.onFocusTask?.(taskId, bucket);
          },
        },
        svg(ICON.play),
        "Start Focus",
      ),
    );
  }
  if (bridge.taskId && deps.onPlanTask) {
    const taskId = bridge.taskId;
    actionBtns.push(
      h(
        "button",
        {
          type: "button",
          class: "btn ghost sm",
          onclick: async () => {
            await deps.onPlanTask?.(taskId);
            // Planning changed the state (task scheduled): re-render the live
            // sections so KPI/Bridges/Clusters/Bottlenecks reflect it.
            onChanged?.();
          },
        },
        "Plan It",
      ),
    );
  }
  if (bridge.worksheetId && deps.onOpenWorksheets) {
    actionBtns.push(
      h(
        "button",
        {
          type: "button",
          class: "btn ghost sm",
          onclick: () => {
            closeSheet();
            deps.onOpenWorksheets?.();
          },
        },
        "Open Worksheets",
      ),
    );
  }

  return h(
    "article",
    { class: `sg-bridge-card accent-${color}` },
    h(
      "div",
      { class: "sg-bridge-head" },
      h(
        "div",
        { class: "sg-bridge-tags" },
        h("span", { class: `pill sg-subj-pill ${color}` }, bridge.subject),
        bridge.concept ? h("span", { class: "pill sg-concept-pill" }, bridge.concept) : null,
      ),
      h("span", { class: "sg-score-badge", title: "GraphRAG bridge priority score" }, `ROI ${bridge.score.toFixed(1)}`),
    ),
    h("p", { class: "sg-bridge-summary" }, bridge.summary),
    h("div", { class: "sg-trail", "aria-label": "Bridge hop trail" }, trailNodes),
    actionBtns.length ? h("div", { class: "sg-bridge-actions" }, actionBtns) : null,
  );
}

/** Open the interactive Study Knowledge Graph Explorer sheet. */
export function openStudyGraphSheet(deps: StudyGraphSheetDeps): void {
  const getState = () => resolveStudyGraphState(deps);
  const rebuildGraph = () => {
    graph = buildStudyGraph(getState(), deps.now());
    nodeMap = new Map(graph.nodes.map((n) => [n.id, n]));
    clusters = buildClusterSummaries(graph);
    bottlenecks = computeBottlenecks(graph, 6);
  };
  let graph = buildStudyGraph(getState(), deps.now());
  let nodeMap = new Map(graph.nodes.map((n) => [n.id, n]));
  let clusters = buildClusterSummaries(graph);
  let bottlenecks = computeBottlenecks(graph, 6);

  // Interactive visual map state
  let activeSubject = ""; // "" = all subjects
  const activeKinds = new Set<StudyNodeKind>(ALL_KINDS);
  let provFilter: "all" | "EXTRACTED" | "INFERRED" = "all";
  let hopDepth: 1 | 2 = 2;
  let selectedNodeId: string | null = graph.nodes[0]?.id ?? null;
  let hoveredNodeId: string | null = null;
  let pathFromId: string | null = null;
  let pathToId: string | null = null;
  let activePath: StudyGraphPath | null = null;
  let zoom = 1;
  let panX = 0;
  let panY = 0;
  const pinnedCoords = new Map<string, { x: number; y: number }>();

  const syncBadge = h("span", { class: "sg-sync-pill muted small", role: "status" }, "Local live graph · checking relay…");
  const searchInput = h("input", {
    type: "search",
    class: "sg-search-input",
    placeholder: "Query GraphRAG (e.g. modular arithmetic, momentum, AIME, slow splits…)",
    "aria-label": "Query Study Knowledge Graph",
  }) as HTMLInputElement;
  const clearBtn = h("button", { type: "button", class: "btn ghost sm", hidden: true, onclick: () => setQuery("") }, "Clear") as HTMLButtonElement;
  const queryMeta = h("span", { class: "sg-query-meta muted small" });
  const resultsHost = h("div", { class: "sg-query-results stack tight" });
  const canvasWrap = h("div", { class: "sg-canvas-wrap" });
  const inspectorHost = h("aside", { class: "sg-inspector", "aria-label": "Selected node inspector" });
  const pathBanner = h("div", { class: "sg-path-banner", hidden: true });
  const zoomReadout = h("span", { class: "muted small" }, "100%");

  let lastVisibleNodes: StudyNode[] = [];
  let lastVisibleEdges: StudyEdge[] = [];

  const exportBriefBtn = h(
    "button",
    {
      type: "button",
      class: "btn ghost sm",
      onclick: async () => {
        const md = exportStudyGraphMarkdown(graph, lastVisibleNodes, lastVisibleEdges, activePath);
        try {
          await navigator.clipboard?.writeText(md);
          deps.toast("Copied Study Knowledge Graph brief (Markdown) to clipboard.", "ok");
        } catch {
          deps.toast("Graph brief prepared (clipboard unavailable in this context).", "info");
        }
      },
    },
    "Copy Brief (MD)",
  );

  const chipButtons = QUICK_TOPICS.map((topic) =>
    h(
      "button",
      {
        type: "button",
        class: "chip sg-topic-chip",
        onclick: () => {
          const next = searchInput.value.trim().toLowerCase() === topic.toLowerCase() ? "" : topic;
          setQuery(next);
        },
      },
      topic,
    ),
  );

  // Cluster switcher chips
  const clusterFilterRow = h("div", { class: "chips sg-filter-chips", role: "group", "aria-label": "Filter by subject cluster" });
  const kindFilterRow = h("div", { class: "chips sg-filter-chips", role: "group", "aria-label": "Filter node kinds" });
  const provFilterRow = h("div", { class: "chips sg-filter-chips", role: "group", "aria-label": "Filter edge provenance" });
  const depthSeg = h("div", { class: "seg", role: "group", "aria-label": "Neighborhood hops" });

  let closeSheet: () => void = () => {};

  const linkedTaskForNode = (n: StudyNode): { taskId: string; bucket: string } | null => {
    const cur = getState();
    if (n.kind === "task") {
      const rawId = typeof n.meta?.taskId === "string" ? n.meta.taskId : n.id.replace(/^task:/, "");
      if (cur.tasks.some((t) => t.id === rawId && t.status === "open")) {
        return { taskId: rawId, bucket: resolveTaskBucket(cur, n.subject ?? "", rawId) };
      }
    }
    for (const { other } of graph.adj.get(n.id) ?? []) {
      if (other.kind === "task" && other.meta?.status === "open") {
        const rawId = typeof other.meta?.taskId === "string" ? other.meta.taskId : other.id.replace(/^task:/, "");
        return { taskId: rawId, bucket: resolveTaskBucket(cur, other.subject ?? n.subject ?? "", rawId) };
      }
    }
    return null;
  };

  const applyViewBox = (svgRoot: SVGSVGElement) => {
    const vw = CANVAS_W / zoom;
    const vh = CANVAS_H / zoom;
    const vx = (CANVAS_W - vw) / 2 - panX;
    const vy = (CANVAS_H - vh) / 2 - panY;
    svgRoot.setAttribute("viewBox", `${vx.toFixed(1)} ${vy.toFixed(1)} ${vw.toFixed(1)} ${vh.toFixed(1)}`);
    zoomReadout.textContent = `${Math.round(zoom * 100)}%`;
  };

  const updateFiltersUI = () => {
    clusterFilterRow.replaceChildren(
      h("button", {
        type: "button",
        class: `chip ${activeSubject === "" ? "on" : "off"}`,
        onclick: () => { activeSubject = ""; refreshAll(); },
      }, "All Subjects"),
      ...clusters.map((c) =>
        h("button", {
          type: "button",
          class: `chip ${activeSubject === c.node.label ? "on" : "off"}`,
          onclick: () => {
            activeSubject = activeSubject === c.node.label ? "" : c.node.label;
            if (activeSubject) selectedNodeId = c.node.id;
            refreshAll();
          },
        }, `${c.node.label} (${c.openTasks + c.worksheets})`),
      ),
    );

    kindFilterRow.replaceChildren(
      h("button", {
        type: "button",
        class: `chip ${activeKinds.size === ALL_KINDS.length ? "on" : "off"}`,
        onclick: () => {
          for (const k of ALL_KINDS) activeKinds.add(k);
          refreshAll();
        },
      }, "All Kinds"),
      ...ALL_KINDS.map((k) =>
        h("button", {
          type: "button",
          class: `chip ${activeKinds.has(k) ? "on" : "off"}`,
          onclick: () => {
            if (activeKinds.has(k) && activeKinds.size > 1) activeKinds.delete(k);
            else activeKinds.add(k);
            refreshAll();
          },
        }, KIND_LABELS[k]),
      ),
    );

    provFilterRow.replaceChildren(
      ...([
        ["all", "All Edges"],
        ["EXTRACTED", "Extracted"],
        ["INFERRED", "Inferred"],
      ] as const).map(([val, lbl]) =>
        h("button", {
          type: "button",
          class: `chip ${provFilter === val ? "on" : "off"}`,
          onclick: () => { provFilter = val; refreshAll(); },
        }, lbl),
      ),
    );

    depthSeg.replaceChildren(
      ...([1, 2] as const).map((d) =>
        h("button", {
          type: "button",
          class: hopDepth === d ? "on" : "",
          "aria-pressed": String(hopDepth === d),
          onclick: () => { hopDepth = d; refreshAll(); },
        }, `${d}-Hop`),
      ),
    );
  };

  const renderPathBanner = () => {
    if (!pathFromId) {
      pathBanner.hidden = true;
      pathBanner.replaceChildren();
      return;
    }
    pathBanner.hidden = false;
    const fromNode = nodeMap.get(pathFromId);
    if (!pathToId) {
      pathBanner.replaceChildren(
        h("span", { class: "small" }, `Path start: `, h("strong", null, fromNode?.label ?? pathFromId), " — click any second node on the map to trace the shortest study chain."),
        h("button", {
          type: "button",
          class: "btn ghost sm",
          onclick: () => { pathFromId = null; pathToId = null; activePath = null; renderPathBanner(); refreshAll(); },
        }, "Cancel"),
      );
      return;
    }
    const hops = activePath?.nodes.length
      ? activePath.nodes.map((n, i) => [
          i > 0 ? h("span", { class: "sg-trail-arrow" }, "→") : null,
          h("button", {
            type: "button",
            class: "sg-mini-tag",
            onclick: () => { selectedNodeId = n.id; renderInspector(); },
          }, n.label),
        ])
      : [h("span", { class: "muted small" }, "No connected path found in the current graph.")];
    pathBanner.replaceChildren(
      h("div", { class: "sg-path-hops" }, h("b", { class: "small" }, "Shortest Path: "), ...hops.flat()),
      h("button", {
        type: "button",
        class: "btn ghost sm",
        onclick: () => { pathFromId = null; pathToId = null; activePath = null; renderPathBanner(); refreshAll(); },
      }, "Clear Path"),
    );
  };

  const renderInspector = () => {
    const n = selectedNodeId ? nodeMap.get(selectedNodeId) : undefined;
    if (!n) {
      inspectorHost.replaceChildren(
        h("p", { class: "muted small" }, "Click any node on the interactive map to inspect connections, trace paths, or launch focus/scheduling."),
      );
      return;
    }
    const neighbors = (graph.adj.get(n.id) ?? []).filter(({ edge }) => provFilter === "all" || edge.confidence === provFilter);
    const linked = linkedTaskForNode(n);
    const isTaskOpen = n.kind === "task" && n.meta?.status === "open";
    const taskRawId = typeof n.meta?.taskId === "string" ? n.meta.taskId : n.id.replace(/^task:/, "");

    const actions: HTMLElement[] = [
      h("button", {
        type: "button",
        class: "btn ghost sm",
        onclick: () => setQuery(n.label),
      }, "Filter to Node"),
      h("button", {
        type: "button",
        class: `btn sm ${pathFromId === n.id ? "primary" : "ghost"}`,
        onclick: () => {
          pathFromId = n.id;
          pathToId = null;
          activePath = null;
          renderPathBanner();
          deps.toast(`Path start: ${n.label}. Click another node to trace.`, "info");
        },
      }, pathFromId === n.id ? "Pick Target…" : "Trace Path From Here"),
    ];

    if (linked && deps.onFocusTask) {
      actions.unshift(
        h("button", {
          type: "button",
          class: "btn primary sm",
          onclick: () => {
            closeSheet();
            deps.onFocusTask?.(linked.taskId, linked.bucket);
          },
        }, svg(ICON.play), "Focus"),
      );
    }
    if (isTaskOpen && deps.onPlanTask) {
      actions.push(
        h("button", {
          type: "button",
          class: "btn ghost sm",
          onclick: () => void deps.onPlanTask?.(taskRawId),
        }, "Schedule"),
      );
    }
    if (isTaskOpen && deps.onMarkTaskDone) {
      actions.push(
        h("button", {
          type: "button",
          class: "btn ghost sm",
          onclick: () => {
            deps.onMarkTaskDone?.(taskRawId);
            refreshAll();
          },
        }, svg(ICON.check), "Mark Done"),
      );
    }
    if (isTaskOpen && deps.onOpenTask) {
      actions.push(
        h("button", {
          type: "button",
          class: "btn ghost sm",
          onclick: () => {
            closeSheet();
            deps.onOpenTask?.(taskRawId);
          },
        }, "Open Task"),
      );
    }
    if (n.kind === "worksheet" && deps.onOpenWorksheets) {
      actions.push(
        h("button", {
          type: "button",
          class: "btn ghost sm",
          onclick: () => {
            closeSheet();
            deps.onOpenWorksheets?.();
          },
        }, "Open Worksheet"),
      );
    }

    inspectorHost.replaceChildren(
      h("div", { class: "sg-insp-head" },
        h("div", { class: "row wrap", style: "gap:6px;align-items:center" },
          h("span", { class: `sg-kind-badge kind-${n.kind}` }, KIND_LABELS[n.kind]),
          n.subject ? h("span", { class: `pill sg-subj-pill ${subjectColor(n.subject)}` }, n.subject) : null,
          h("small", { class: "muted" }, `Weight ${n.weight.toFixed(1)}`),
        ),
        h("h4", { class: "sg-insp-title" }, n.label),
        n.detail ? h("p", { class: "muted small" }, n.detail) : null,
      ),
      h("div", { class: "row wrap", style: "gap:6px" }, ...actions),
      neighbors.length
        ? h("div", { class: "sg-insp-links" },
            h("small", { class: "muted" }, `Connected neighbors (${neighbors.length}):`),
            h("div", { class: "sg-cluster-concepts" },
              ...neighbors.slice(0, 12).map(({ edge, other }) =>
                h("button", {
                  type: "button",
                  class: "sg-mini-tag",
                  title: `${RELATION_LABELS[edge.relation] ?? edge.relation} (${edge.confidence} ${Math.round(edge.score * 100)}%)`,
                  onclick: () => {
                    if (pathFromId && pathFromId !== other.id && !pathToId) {
                      pathToId = other.id;
                      activePath = findConceptPath(graph, pathFromId, pathToId);
                      renderPathBanner();
                    }
                    selectedNodeId = other.id;
                    refreshAll();
                  },
                }, `${other.label} · ${RELATION_LABELS[edge.relation] ?? edge.relation}`),
              ),
            ),
          )
        : h("p", { class: "muted small" }, "No edges matching current provenance filter."),
    );
  };

  const renderSvgCanvas = (subNodes: StudyNode[], subEdges: StudyEdge[], anchorIds: Set<string>) => {
    // DOM is about to be replaced: a stale hover id would dim/highlight ghosts.
    hoveredNodeId = null;
    if (!subNodes.length) {
      canvasWrap.replaceChildren(
        h("div", { class: "sg-empty-inline muted small" }, "No nodes match the current query & filters. Reset filters or clear the query."),
      );
      return;
    }

    const pos = layoutSubgraph(subNodes, subEdges, anchorIds, pinnedCoords);
    const pathEdgeKeys = new Set<string>(
      (activePath?.edges ?? []).map((e) => `${e.source}|${e.relation}|${e.target}`),
    );
    const pathNodeIds = new Set<string>((activePath?.nodes ?? []).map((n) => n.id));
    const focusId = hoveredNodeId ?? selectedNodeId;
    const focusNeighbors = new Set<string>();
    if (focusId) {
      focusNeighbors.add(focusId);
      for (const e of subEdges) {
        if (e.source === focusId) focusNeighbors.add(e.target);
        if (e.target === focusId) focusNeighbors.add(e.source);
      }
    }

    const svgRoot = svgEl("svg", {
      class: "sg-svg-canvas",
      role: "img",
      "aria-label": "Interactive Study Knowledge Graph map",
    });
    const defs = svgEl("defs", {},
      svgEl("marker", { id: "sg-arrow", viewBox: "0 0 10 10", refX: "9", refY: "5", markerWidth: "5", markerHeight: "5", orient: "auto-start-reverse" },
        svgEl("path", { d: "M 0 1 L 10 5 L 0 9 z", fill: "currentColor" }),
      ),
    );
    svgRoot.appendChild(defs);

    // Edges are decorative: never let a stroke swallow a click meant for a node
    // or for background pan (Safari hit-tests painted strokes by default).
    const edgeLayer = svgEl("g", { class: "sg-svg-edges", "pointer-events": "none" });
    const nodeLayer = svgEl("g", { class: "sg-svg-nodes" });
    const edgeDom = new Map<StudyEdge, SVGLineElement>();

    for (const e of subEdges) {
      const pa = pos.get(e.source);
      const pb = pos.get(e.target);
      if (!pa || !pb) continue;
      const eKey = `${e.source}|${e.relation}|${e.target}`;
      const onPath = pathEdgeKeys.has(eKey);
      const connectedToFocus = !focusId || e.source === focusId || e.target === focusId;
      const stroke = onPath ? "#f59e0b" : e.relation === "weakness_in" ? "#ef4444" : e.confidence === "EXTRACTED" ? "#6366f1" : "#94a3b8";
      const line = svgEl("line", {
        x1: pa.x.toFixed(1),
        y1: pa.y.toFixed(1),
        x2: pb.x.toFixed(1),
        y2: pb.y.toFixed(1),
        stroke,
        "stroke-width": onPath ? 3.2 : e.source === focusId || e.target === focusId ? 2.2 : 1.3,
        "stroke-opacity": onPath ? 1 : connectedToFocus ? 0.72 : 0.16,
        ...(e.confidence === "INFERRED" ? { "stroke-dasharray": "5 4" } : {}),
      });
      if (e.relation === "prereq_of" || e.relation === "weakness_in") {
        line.setAttribute("marker-end", "url(#sg-arrow)");
      }
      edgeDom.set(e, line);
      edgeLayer.appendChild(line);
    }

    for (const n of subNodes) {
      const p = pos.get(n.id)!;
      const r = Math.max(9, Math.min(20, 9 + n.weight * 0.9));
      const isSel = selectedNodeId === n.id;
      const onPath = pathNodeIds.has(n.id);
      const dimmed = focusId ? !focusNeighbors.has(n.id) : false;
      const fill = KIND_FILL[n.kind] ?? "#6366f1";
      const g = svgEl("g", {
        class: `sg-svg-node${isSel ? " is-selected" : ""}${onPath ? " on-path" : ""}${dimmed ? " is-dim" : ""}`,
        transform: `translate(${p.x.toFixed(1)}, ${p.y.toFixed(1)})`,
        style: "cursor:grab",
      });
      const ring = isSel || onPath
        ? svgEl("circle", {
            r: String(r + 5),
            fill: "none",
            stroke: onPath ? "#f59e0b" : "#4f46e5",
            "stroke-width": "2.4",
            "stroke-opacity": "0.9",
          })
        : null;
      const circle = svgEl("circle", {
        r: String(r),
        fill,
        stroke: "#ffffff",
        "stroke-width": "2",
      });
      const short = n.label.length > 22 ? `${n.label.slice(0, 21)}…` : n.label;
      const label = svgEl("text", {
        x: "0",
        y: String(r + 14),
        "text-anchor": "middle",
        class: "sg-svg-label",
      });
      label.textContent = short;
      const titleEl = svgEl("title");
      titleEl.textContent = `${KIND_LABELS[n.kind]}: ${n.label}${n.detail ? ` — ${n.detail}` : ""}`;
      g.appendChild(titleEl);
      if (ring) g.appendChild(ring);
      g.appendChild(circle);
      g.appendChild(label);

      // Drag node to pin coordinates cleanly, or click to inspect / trace path
      g.addEventListener("pointerdown", (ev: PointerEvent) => {
        // macOS Safari: ignore non-primary/right-button presses; preventDefault
        // stops the compat drag/select sequence so click-to-inspect still fires.
        if (ev.isPrimary === false || (ev.button !== undefined && ev.button !== 0)) return;
        ev.preventDefault();
        ev.stopPropagation();
        const startClientX = ev.clientX;
        const startClientY = ev.clientY;
        const startPos = { ...p };
        const scale = svgUniformScale(svgRoot, CANVAS_W / zoom, CANVAS_H / zoom);
        const scaleX = scale;
        const scaleY = scale;
        let moved = false;

        const onMove = (mv: PointerEvent) => {
          const dx = (mv.clientX - startClientX) * scaleX;
          const dy = (mv.clientY - startClientY) * scaleY;
          if (Math.hypot(mv.clientX - startClientX, mv.clientY - startClientY) > 4) moved = true;
          const nx = Math.max(30, Math.min(CANVAS_W - 30, startPos.x + dx));
          const ny = Math.max(24, Math.min(CANVAS_H - 24, startPos.y + dy));
          p.x = nx;
          p.y = ny;
          pinnedCoords.set(n.id, { x: nx, y: ny });
          g.setAttribute("transform", `translate(${nx.toFixed(1)}, ${ny.toFixed(1)})`);
          for (const e of subEdges) {
            const line = edgeDom.get(e);
            if (!line) continue;
            if (e.source === n.id) {
              line.setAttribute("x1", nx.toFixed(1));
              line.setAttribute("y1", ny.toFixed(1));
            } else if (e.target === n.id) {
              line.setAttribute("x2", nx.toFixed(1));
              line.setAttribute("y2", ny.toFixed(1));
            }
          }
        };
        function cleanup() {
          window.removeEventListener("pointermove", onMove);
          window.removeEventListener("pointerup", onUp);
          window.removeEventListener("pointercancel", onCancel);
        }
        function onCancel() { cleanup(); }
        const onUp = () => {
          cleanup();
          if (!moved) {
            if (pathFromId && pathFromId !== n.id && !pathToId) {
              pathToId = n.id;
              activePath = findConceptPath(graph, pathFromId, pathToId);
              renderPathBanner();
            }
            selectedNodeId = n.id;
            refreshAll();
          }
        };
        window.addEventListener("pointermove", onMove);
        window.addEventListener("pointerup", onUp);
        window.addEventListener("pointercancel", onCancel);
      });

      g.addEventListener("pointerenter", () => {
        if (hoveredNodeId !== n.id) {
          hoveredNodeId = n.id;
          for (const nodeEl of nodeLayer.children) nodeEl.classList.add("is-dim");
          g.classList.remove("is-dim");
          for (const [edge, line] of edgeDom) {
            const hit = edge.source === n.id || edge.target === n.id;
            line.setAttribute("stroke-opacity", hit ? "0.95" : "0.12");
            if (hit) {
              const otherId = edge.source === n.id ? edge.target : edge.source;
              for (const child of nodeLayer.children) {
                if (child.getAttribute("data-id") === otherId) child.classList.remove("is-dim");
              }
            }
          }
        }
      });
      g.addEventListener("pointerleave", () => {
        hoveredNodeId = null;
        for (const child of nodeLayer.children) {
          const cid = child.getAttribute("data-id") ?? "";
          child.classList.toggle("is-dim", !!selectedNodeId && cid !== selectedNodeId && !subEdges.some((e) => (e.source === selectedNodeId && e.target === cid) || (e.target === selectedNodeId && e.source === cid)));
        }
        for (const [edge, line] of edgeDom) {
          const eKey = `${edge.source}|${edge.relation}|${edge.target}`;
          const onPath = pathEdgeKeys.has(eKey);
          const connected = !selectedNodeId || edge.source === selectedNodeId || edge.target === selectedNodeId;
          line.setAttribute("stroke-opacity", onPath ? "1" : connected ? "0.72" : "0.16");
        }
      });
      g.setAttribute("data-id", n.id);
      nodeLayer.appendChild(g);
    }

    svgRoot.appendChild(edgeLayer);
    svgRoot.appendChild(nodeLayer);
    applyViewBox(svgRoot);

    // Background drag-to-pan and wheel-to-zoom
    svgRoot.addEventListener("pointerdown", (ev: PointerEvent) => {
      if (ev.target !== svgRoot) return;
      if (ev.isPrimary === false || (ev.button !== undefined && ev.button !== 0)) return;
      ev.preventDefault();
      const sx = ev.clientX;
      const sy = ev.clientY;
      const spx = panX;
      const spy = panY;
      const scale = svgUniformScale(svgRoot, CANVAS_W / zoom, CANVAS_H / zoom);
      const scaleX = scale;
      const scaleY = scale;
      const onMove = (mv: PointerEvent) => {
        panX = spx + (mv.clientX - sx) * scaleX;
        panY = spy + (mv.clientY - sy) * scaleY;
        applyViewBox(svgRoot);
      };
      function cleanup() {
        window.removeEventListener("pointermove", onMove);
        window.removeEventListener("pointerup", onUp);
        window.removeEventListener("pointercancel", onCancel);
      }
      function onCancel() { cleanup(); }
      const onUp = () => cleanup();
      window.addEventListener("pointermove", onMove);
      window.addEventListener("pointerup", onUp);
      window.addEventListener("pointercancel", onCancel);
    });
    svgRoot.addEventListener("wheel", (ev: WheelEvent) => {
      // Only ctrl/meta wheel zooms; plain wheel scrolls the sheet normally.
      if (!ev.ctrlKey && !ev.metaKey) return;
      ev.preventDefault();
      zoom = Math.max(0.55, Math.min(2.4, zoom * (ev.deltaY < 0 ? 1.12 : 0.9)));
      applyViewBox(svgRoot);
    }, { passive: false });

    const legend = h("div", { class: "sg-legend small muted" },
      ...ALL_KINDS.map((k) =>
        h("span", { class: "sg-legend-item" },
          h("i", { class: "sg-legend-dot", style: `background:${KIND_FILL[k]}` }),
          KIND_LABELS[k],
        ),
      ),
      h("span", { class: "sg-legend-hint" }, "Drag nodes to arrange · Drag background to pan · Ctrl/⌘+Scroll to zoom"),
    );

    canvasWrap.replaceChildren(svgRoot, legend);
  };

  const renderQueryResults = (q: string) => {
    const effectiveQuery = activeSubject && !q.trim() ? activeSubject : q.trim();
    clearBtn.hidden = q.trim().length === 0 && activeSubject === "";
    for (const btn of chipButtons) {
      const active = q.trim().toLowerCase() === (btn.textContent ?? "").trim().toLowerCase();
      btn.classList.toggle("on", active);
      btn.setAttribute("aria-pressed", String(active));
    }

    const res = queryStudyGraph(graph, effectiveQuery, 450);

    // Build filtered subgraph for interactive SVG + lists
    const keepNode = (n: StudyNode) =>
      activeKinds.has(n.kind) &&
      (!activeSubject || n.subject === activeSubject || n.label === activeSubject || (selectedNodeId === n.id));

    let visibleNodes = res.matchedNodes.filter(keepNode);
    if (!visibleNodes.length && activeSubject) {
      const subjNode = graph.nodes.find((n) => n.kind === "subject" && n.label === activeSubject);
      if (subjNode) visibleNodes = [subjNode, ...(graph.adj.get(subjNode.id) ?? []).map((x) => x.other).filter(keepNode)];
    }
    const visibleSet = new Set(visibleNodes.map((n) => n.id));

    // Optionally trim 2-hop when user picked 1-hop depth from selectedNodeId or top seeds
    let filteredEdges = res.edges.filter((e) => {
      if (provFilter !== "all" && e.confidence !== provFilter) return false;
      if (!visibleSet.has(e.source) || !visibleSet.has(e.target)) return false;
      if (hopDepth === 1 && selectedNodeId && visibleSet.has(selectedNodeId)) {
        return e.source === selectedNodeId || e.target === selectedNodeId;
      }
      return true;
    });

    if (activePath?.nodes.length) {
      for (const pn of activePath.nodes) {
        if (!visibleSet.has(pn.id)) {
          visibleNodes.push(pn);
          visibleSet.add(pn.id);
        }
      }
      for (const pe of activePath.edges) {
        if (!filteredEdges.includes(pe)) filteredEdges.push(pe);
      }
    }

    const canvasNodes = visibleNodes.slice(0, 28);
    const canvasIds = new Set(canvasNodes.map((n) => n.id));
    const canvasEdges = filteredEdges.filter((e) => canvasIds.has(e.source) && canvasIds.has(e.target));
    const anchorIds = new Set<string>(
      (selectedNodeId && canvasIds.has(selectedNodeId) ? [selectedNodeId] : canvasNodes.slice(0, 2).map((n) => n.id)),
    );

    lastVisibleNodes = visibleNodes;
    lastVisibleEdges = filteredEdges;

    queryMeta.textContent = `${res.tokensUsed} / 450 tokens · ${visibleNodes.length} node${visibleNodes.length === 1 ? "" : "s"} · ${filteredEdges.length} edge${filteredEdges.length === 1 ? "" : "s"}`;

    renderSvgCanvas(canvasNodes, canvasEdges, anchorIds);
    renderInspector();

    resultsHost.replaceChildren();
    if (graph.nodes.length === 0) {
      resultsHost.append(
        h("p", { class: "muted small" }, "Your knowledge graph has no tasks, worksheets, grades, or goals yet. Add work or sync Canvas to populate it."),
      );
      return;
    }

    const nodesBlock = h(
      "div",
      { class: "sg-subblock" },
      h("h4", null, effectiveQuery ? `Matched nodes (${visibleNodes.length})` : `Top salient nodes (${visibleNodes.length})`),
      visibleNodes.length
        ? h(
            "div",
            { class: "sg-node-grid" },
            visibleNodes.slice(0, 14).map((n) =>
              h(
                "button",
                {
                  type: "button",
                  class: `sg-node-chip kind-${n.kind}${selectedNodeId === n.id ? " is-selected" : ""}`,
                  title: n.detail ? `${n.label} — ${n.detail}` : n.label,
                  onclick: () => {
                    selectedNodeId = n.id;
                    renderInspector();
                    setQuery(n.label);
                  },
                },
                h("span", { class: `sg-kind-badge kind-${n.kind}` }, KIND_LABELS[n.kind]),
                h("span", { class: "sg-node-label" }, n.label),
                n.subject ? h("small", { class: "sg-node-subj" }, n.subject) : null,
              ),
            ),
          )
        : h("p", { class: "muted small" }, "No nodes matched that query & filter."),
    );

    const sortedEdges = [...filteredEdges].sort(
      (a, b) => (a.confidence === b.confidence ? 0 : a.confidence === "EXTRACTED" ? -1 : 1) || b.score - a.score,
    );
    const edgesBlock = h(
      "div",
      { class: "sg-subblock" },
      h("h4", null, `${hopDepth}-hop neighborhood edges (${filteredEdges.length})`),
      sortedEdges.length
        ? h(
            "ul",
            { class: "sg-edge-list" },
            sortedEdges.slice(0, 14).map((e) => {
              const src = nodeMap.get(e.source)?.label ?? e.source;
              const dst = nodeMap.get(e.target)?.label ?? e.target;
              const pct = Math.round(e.score * 100);
              return h(
                "li",
                { class: "sg-edge-row" },
                h("span", { class: `sg-prov ${e.confidence === "EXTRACTED" ? "extracted" : "inferred"}` }, e.confidence),
                h(
                  "span",
                  { class: "sg-edge-path" },
                  h("strong", null, src),
                  h("span", { class: "sg-edge-rel" }, ` —${RELATION_LABELS[e.relation] ?? e.relation}→ `),
                  h("strong", null, dst),
                ),
                h("span", { class: "sg-edge-score", title: `Confidence score ${e.score.toFixed(2)}` }, `${pct}%`),
              );
            }),
          )
        : h("p", { class: "muted small" }, "No connected edges match your current depth & provenance filters."),
    );

    const linesBlock = h(
      "div",
      { class: "sg-subblock" },
      h("h4", null, `GraphRAG context summary (${res.lines.length} line${res.lines.length === 1 ? "" : "s"})`),
      res.lines.length ? h("ul", { class: "sg-lines-list" }, res.lines.map(renderContextLine)) : h("p", { class: "muted small" }, "No summary lines generated for this query."),
    );

    resultsHost.append(nodesBlock, edgesBlock, linesBlock);
  };

  // Live hosts: KPI strip, bridges, and clusters re-render inside refreshAll()
  // so marking a task Done (or any graph rebuild) updates them immediately
  // instead of showing the initially-built snapshot forever.
  const kpiHost = h("div", { class: "sg-host" });
  const bridgesHost = h("div", { class: "sg-host" });
  const clustersHost = h("div", { class: "sg-host" });
  let renderLiveSections: (() => void) | null = null;

  const refreshAll = () => {
    rebuildGraph();
    if (selectedNodeId && !nodeMap.has(selectedNodeId)) selectedNodeId = graph.nodes[0]?.id ?? null;
    updateFiltersUI();
    renderPathBanner();
    renderQueryResults(searchInput.value);
    kpiHost.replaceChildren(renderKpiStrip(graph));
    renderLiveSections?.();
  };

  const setQuery = (next: string, scrollIntoView = false) => {
    searchInput.value = next;
    if (next === "" && activeSubject) activeSubject = "";
    refreshAll();
    if (scrollIntoView) {
      searchInput.scrollIntoView({ behavior: "smooth", block: "nearest" });
      searchInput.focus();
    }
  };

  searchInput.addEventListener("input", () => refreshAll());

  const bottlenecksHost = h("div", { class: "sg-host" });
  const renderBottlenecksSection = () => {
    if (!bottlenecks.length) { bottlenecksHost.replaceChildren(); return; }
    bottlenecksHost.replaceChildren(
    h(
        "section",
        { class: "sg-card" },
        h(
          "div",
          { class: "sg-section-head" },
          h("div", null, h("h3", null, "Study Bottlenecks & High-Impact Concepts"), h("p", { class: "muted small" }, "Skills combining the most weakness alerts and pending open assignments.")),
          h("span", { class: "pill" }, `${bottlenecks.length} bottleneck${bottlenecks.length === 1 ? "" : "s"}`),
        ),
        h(
          "div",
          { class: "sg-bottlenecks" },
          bottlenecks.map((bk) => {
            const act = bk.actionTask ? linkedTaskForNode(bk.actionTask) : null;
            return h(
              "div",
              { class: "sg-bottleneck-card" },
              h("div", { class: "sg-bottleneck-top" },
                h("strong", null, bk.node.label),
                h("span", { class: "sg-score-badge" }, `Impact ${bk.score.toFixed(1)}`),
              ),
              h("small", { class: "muted" }, `${bk.weaknessCount} weakness${bk.weaknessCount === 1 ? "" : "es"} · ${bk.openTaskCount} open task${bk.openTaskCount === 1 ? "" : "s"}`),
              h("div", { class: "row wrap", style: "gap:6px;margin-top:4px" },
                h("button", {
                  type: "button",
                  class: "btn ghost sm",
                  onclick: () => { selectedNodeId = bk.node.id; setQuery(bk.node.label, true); },
                }, "Inspect"),
                act && deps.onFocusTask
                  ? h("button", {
                      type: "button",
                      class: "btn primary sm",
                      onclick: () => { closeSheet(); deps.onFocusTask?.(act.taskId, act.bucket); },
                    }, svg(ICON.play), "Practice Top Task")
                  : null,
              ),
            );
          }),
        ),
      ));
  };

  const renderBridgesSection = () => {
    bridgesHost.replaceChildren(h(
    "section",
    { class: "sg-card" },
    h(
      "div",
      { class: "sg-section-head" },
      h("div", null, h("h3", null, "Weakness → Concept → Practice Bridges"), h("p", { class: "muted small" }, "Multi-hop chains connecting grade dips, missing work, problem gaps & slow splits to open practice.")),
      h("span", { class: "pill" }, `${graph.bridges.length} bridge${graph.bridges.length === 1 ? "" : "s"}`),
    ),
    graph.bridges.length
      ? h(
          "div",
          { class: "sg-bridges" },
          graph.bridges.slice(0, 12).map((b) => renderBridgeCard(b, deps, () => closeSheet(), (q) => setQuery(q, true), refreshAll)),
        )
      : h("div", { class: "sg-empty-inline muted small" }, "No weakness-to-practice bridges detected yet — slipping grades, missing flags, low-accuracy problem logs, or ≥12m review splits will surface linked worksheets and tasks here."),
    ));
  };

  const renderClustersSection = () => {
    clustersHost.replaceChildren(h(
    "section",
    { class: "sg-card" },
    h(
      "div",
      { class: "sg-section-head" },
      h("div", null, h("h3", null, "Subject Clusters Overview"), h("p", { class: "muted small" }, "Buckets and courses indexed with open tasks, worksheets, concepts, and weakness signals.")),
      h("span", { class: "pill" }, `${clusters.length} cluster${clusters.length === 1 ? "" : "s"}`),
    ),
    clusters.length
      ? h(
          "div",
          { class: "sg-clusters" },
          clusters.map((c) =>
            h(
              "article",
              { class: `sg-cluster-card accent-${c.color}` },
              h(
                "div",
                { class: "sg-cluster-head" },
                h("span", { class: `pill sg-subj-pill ${c.color}` }, c.node.label),
                h("button", {
                  type: "button",
                  class: "link sg-cluster-explore",
                  onclick: () => { activeSubject = c.node.label; selectedNodeId = c.node.id; setQuery(c.node.label, true); },
                }, "Focus Cluster"),
              ),
              h(
                "div",
                { class: "sg-cluster-metrics" },
                h("span", null, h("strong", null, String(c.openTasks)), " open task", c.openTasks === 1 ? "" : "s"),
                h("span", null, h("strong", null, String(c.worksheets)), " worksheet", c.worksheets === 1 ? "" : "s"),
                h("span", null, h("strong", null, String(c.concepts.length)), " concept", c.concepts.length === 1 ? "" : "s"),
                h("span", { class: c.weaknesses.length ? "sg-warn-text" : "" }, h("strong", null, String(c.weaknesses.length)), " weakness", c.weaknesses.length === 1 ? "" : "es"),
              ),
              c.concepts.length
                ? h(
                    "div",
                    { class: "sg-cluster-concepts" },
                    c.concepts.slice(0, 4).map((cn) =>
                      h("button", { type: "button", class: "sg-mini-tag", onclick: () => { selectedNodeId = cn.id; setQuery(cn.label, true); } }, cn.label),
                    ),
                  )
                : h("p", { class: "muted small" }, "No specific concepts tagged yet."),
              c.weaknesses.length ? h("p", { class: "sg-cluster-weak small" }, `Watch: ${c.weaknesses[0].label}`) : null,
            ),
          ),
        )
      : h("p", { class: "muted small" }, "No subject clusters indexed yet."),
    ));
  };
  renderLiveSections = () => { renderBridgesSection(); renderClustersSection(); renderBottlenecksSection(); };
  // Initial render happens only after every live section renderer (incl.
  // bottlenecks) is wired into renderLiveSections, so the first refreshAll()
  // paints KPI + Bridges + Clusters + Bottlenecks from the same graph state.
  refreshAll();

  const mapControls = h(
    "div",
    { class: "sg-canvas-toolbar" },
    h("div", { class: "row wrap", style: "gap:6px;align-items:center" },
      depthSeg,
      h("button", { type: "button", class: "btn ghost sm", onclick: () => { zoom = Math.min(2.4, zoom * 1.2); refreshAll(); } }, "+ Zoom"),
      h("button", { type: "button", class: "btn ghost sm", onclick: () => { zoom = Math.max(0.55, zoom / 1.2); refreshAll(); } }, "− Zoom"),
      zoomReadout,
      h("button", {
        type: "button",
        class: "btn ghost sm",
        onclick: () => { zoom = 1; panX = 0; panY = 0; pinnedCoords.clear(); refreshAll(); },
      }, "Reset Layout"),
    ),
    exportBriefBtn,
  );

  const querySection = h(
    "section",
    { class: "sg-card sg-query-card" },
    h("div", { class: "sg-section-head" }, h("h3", null, "Interactive Knowledge Graph Map & GraphRAG Explorer"), queryMeta),
    h("div", { class: "sg-search-row" }, searchInput, clearBtn),
    h("div", { class: "chips sg-topic-chips" }, chipButtons),
    clusterFilterRow,
    h("div", { class: "row wrap", style: "gap:8px;justify-content:space-between" }, kindFilterRow, provFilterRow),
    mapControls,
    pathBanner,
    h("div", { class: "sg-map-layout" }, canvasWrap, inspectorHost),
    resultsHost,
  );

  const body = h(
    "div",
    { class: "sg-sheet stack" },
    h("div", { class: "sg-topbar" }, h("p", { class: "muted small" }, "Interactive multi-hop Study Map: drag nodes, pan/zoom, trace prereq paths, isolate bottlenecks & launch practice."), syncBadge),
    kpiHost,
    querySection,
    bottlenecksHost,
    bridgesHost,
    clustersHost,
  );

  closeSheet = deps.sheet("Study Knowledge Graph", body, {
    wide: true,
    className: "sg-modal",
    focusSelector: ".sg-search-input",
  });

  void deps
    .api<ServerStudyGraphReport>("/api/study-graph")
    .then((rep) => {
      if (rep?.stats && typeof rep.stats.node_count === "number") {
        syncBadge.className = "sg-sync-pill ok small";
        const sn = rep.stats.node_count, se = rep.stats.edge_count ?? 0;
        syncBadge.textContent = sn === graph.stats.nodeCount && se === graph.stats.edgeCount
          ? `Relay verified · ${sn} nodes · ${se} edges`
          : `Relay verified · ${sn} server nodes · ${se} server edges (cards show local graph: ${graph.stats.nodeCount} nodes · ${graph.stats.edgeCount} edges)`;
      } else {
        syncBadge.className = "sg-sync-pill muted small";
        syncBadge.textContent = "Local graph ready";
      }
    })
    .catch(() => {
      syncBadge.className = "sg-sync-pill muted small";
      syncBadge.textContent = "Local graph (offline)";
    });
}
