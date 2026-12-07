// Interactive Study Knowledge Graph Explorer UI (pure DOM, zero innerHTML).

import { h, ICON, svg } from "./dom";
import {
  buildStudyGraph,
  queryStudyGraph,
  type StudyBridge,
  type StudyEdge,
  type StudyGraph,
  type StudyNode,
  type StudyNodeKind,
} from "../core/studyGraph";
import { SCHOOL, type State } from "../core/types";

export interface StudyGraphSheetDeps {
  state: State;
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

const QUICK_TOPICS = ["AIME", "USAAIO", "PHYSICS", "Slipping grades", "Slow problems"] as const;

const BUCKET_COLORS: Record<string, string> = {
  AIME: "violet",
  USAAIO: "blue",
  RESEARCH: "green",
  ACT: "orange",
  PHYSICS: "pink",
  [SCHOOL]: "teal",
};
const PALETTE = ["violet", "blue", "green", "orange", "pink", "teal"] as const;

const KIND_LABELS: Record<StudyNodeKind, string> = {
  subject: "Subject",
  concept: "Concept",
  worksheet: "Worksheet",
  task: "Task",
  weakness: "Weakness",
  goal: "Goal",
  session: "Session",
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

function renderKpiStrip(graph: StudyGraph): HTMLElement {
  const { stats } = graph;
  const totalEdges = Math.max(0, stats.edgeCount);
  const extractedPct = totalEdges > 0 ? Math.round((stats.extractedEdges / totalEdges) * 100) : 0;

  return h(
    "section",
    { class: "sg-kpis", "aria-label": "Study graph statistics" },
    h(
      "div",
      { class: "sg-kpi-card" },
      h("span", { class: "sg-kpi-label" }, "Nodes"),
      h("strong", { class: "sg-kpi-value" }, String(stats.nodeCount)),
      h("small", { class: "muted" }, `${stats.clusterCount} subject cluster${stats.clusterCount === 1 ? "" : "s"}`),
    ),
    h(
      "div",
      { class: "sg-kpi-card" },
      h("span", { class: "sg-kpi-label" }, "Edges"),
      h("strong", { class: "sg-kpi-value" }, String(stats.edgeCount)),
      h("small", { class: "muted" }, `${stats.extractedEdges} extracted · ${stats.inferredEdges} inferred`),
      h(
        "div",
        { class: "sg-ratio-bar", title: `${extractedPct}% extracted vs ${100 - extractedPct}% inferred` },
        h("span", { class: "sg-ratio-extracted", style: `width:${extractedPct}%` }),
      ),
    ),
    h(
      "div",
      { class: "sg-kpi-card" },
      h("span", { class: "sg-kpi-label" }, "Concepts"),
      h("strong", { class: "sg-kpi-value" }, String(stats.conceptCount)),
      h("small", { class: "muted" }, "Indexed skills & prereqs"),
    ),
    h(
      "div",
      { class: "sg-kpi-card" },
      h("span", { class: "sg-kpi-label" }, "High-ROI Bridges"),
      h("strong", { class: "sg-kpi-value" }, String(graph.bridges.length)),
      h("small", { class: "muted" }, "Weakness → practice chains"),
    ),
    h(
      "div",
      { class: `sg-kpi-card ${stats.weaknessCount > 0 ? "has-warn" : ""}` },
      h("span", { class: "sg-kpi-label" }, "Weaknesses Linked"),
      h("strong", { class: "sg-kpi-value" }, String(stats.weaknessCount)),
      h("small", { class: "muted" }, "Grades, flags, logs & splits"),
    ),
  );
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

function renderBridgeCard(
  bridge: StudyBridge,
  deps: StudyGraphSheetDeps,
  closeSheet: () => void,
  onSelectQuery: (q: string) => void,
): HTMLElement {
  const color = subjectColor(bridge.subject);
  const trailNodes: (HTMLElement | string)[] = [];
  bridge.hops.forEach((hop, idx) => {
    if (idx > 0) {
      trailNodes.push(h("span", { class: "sg-trail-arrow", "aria-hidden": "true" }, "→"));
    }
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
    const bucket = resolveTaskBucket(deps.state, bridge.subject, taskId);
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
  const graph = buildStudyGraph(deps.state, deps.now());
  const nodeMap = new Map(graph.nodes.map((n) => [n.id, n]));
  const clusters = buildClusterSummaries(graph);

  const syncBadge = h("span", { class: "sg-sync-pill muted small", role: "status" }, "Local live graph · checking relay…");

  const searchInput = h("input", {
    type: "search",
    class: "sg-search-input",
    placeholder: "Query GraphRAG (e.g. modular arithmetic, momentum, AIME, slow splits…)",
    "aria-label": "Query Study Knowledge Graph",
  }) as HTMLInputElement;

  const clearBtn = h(
    "button",
    {
      type: "button",
      class: "btn ghost sm",
      hidden: true,
      onclick: () => setQuery(""),
    },
    "Clear",
  ) as HTMLButtonElement;

  const queryMeta = h("span", { class: "sg-query-meta muted small" });
  const resultsHost = h("div", { class: "sg-query-results stack tight" });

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

  const renderQueryResults = (q: string) => {
    const trimmed = q.trim();
    clearBtn.hidden = trimmed.length === 0;
    for (const btn of chipButtons) {
      const active = trimmed.toLowerCase() === (btn.textContent ?? "").trim().toLowerCase();
      btn.classList.toggle("on", active);
      btn.setAttribute("aria-pressed", String(active));
    }

    const res = queryStudyGraph(graph, trimmed, 450);
    queryMeta.textContent = `${res.tokensUsed} / 450 tokens · ${res.matchedNodes.length} matched node${res.matchedNodes.length === 1 ? "" : "s"} · ${res.edges.length} edge${res.edges.length === 1 ? "" : "s"}`;

    resultsHost.replaceChildren();

    if (graph.nodes.length === 0) {
      resultsHost.append(
        h(
          "p",
          { class: "muted small" },
          "Your knowledge graph has no tasks, worksheets, grades, or goals yet. Add work or sync Canvas to populate it.",
        ),
      );
      return;
    }

    // 1. Matched nodes
    const nodesBlock = h(
      "div",
      { class: "sg-subblock" },
      h("h4", null, trimmed ? `Matched nodes (${res.matchedNodes.length})` : `Top salient nodes (${res.matchedNodes.length})`),
      res.matchedNodes.length
        ? h(
            "div",
            { class: "sg-node-grid" },
            res.matchedNodes.slice(0, 12).map((n) =>
              h(
                "button",
                {
                  type: "button",
                  class: `sg-node-chip kind-${n.kind}`,
                  title: n.detail ? `${n.label} — ${n.detail}` : n.label,
                  onclick: () => setQuery(n.label),
                },
                h("span", { class: `sg-kind-badge kind-${n.kind}` }, KIND_LABELS[n.kind]),
                h("span", { class: "sg-node-label" }, n.label),
                n.subject ? h("small", { class: "sg-node-subj" }, n.subject) : null,
              ),
            ),
          )
        : h("p", { class: "muted small" }, "No nodes matched that query directly."),
    );

    // 2. 2-hop neighborhood edges with EXTRACTED/INFERRED + confidence score
    const sortedEdges = [...res.edges].sort(
      (a, b) =>
        (a.confidence === b.confidence ? 0 : a.confidence === "EXTRACTED" ? -1 : 1) ||
        b.score - a.score,
    );
    const edgesBlock = h(
      "div",
      { class: "sg-subblock" },
      h("h4", null, `2-hop neighborhood edges (${res.edges.length})`),
      sortedEdges.length
        ? h(
            "ul",
            { class: "sg-edge-list" },
            sortedEdges.slice(0, 16).map((e) => {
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
        : h("p", { class: "muted small" }, "No connected edges in the 2-hop neighborhood."),
    );

    // 3. Summarized GraphRAG context lines
    const linesBlock = h(
      "div",
      { class: "sg-subblock" },
      h("h4", null, `GraphRAG context summary (${res.lines.length} line${res.lines.length === 1 ? "" : "s"})`),
      res.lines.length
        ? h("ul", { class: "sg-lines-list" }, res.lines.map(renderContextLine))
        : h("p", { class: "muted small" }, "No summary lines generated for this query."),
    );

    resultsHost.append(nodesBlock, edgesBlock, linesBlock);
  };

  const setQuery = (next: string, scrollIntoView = false) => {
    searchInput.value = next;
    renderQueryResults(next);
    if (scrollIntoView) {
      searchInput.scrollIntoView({ behavior: "smooth", block: "nearest" });
      searchInput.focus();
    }
  };

  searchInput.addEventListener("input", () => {
    renderQueryResults(searchInput.value);
  });

  // Initial broad GraphRAG render
  renderQueryResults("");

  let closeSheet: () => void = () => {};

  const bridgesSection = h(
    "section",
    { class: "sg-card" },
    h(
      "div",
      { class: "sg-section-head" },
      h(
        "div",
        null,
        h("h3", null, "Weakness → Concept → Practice Bridges"),
        h("p", { class: "muted small" }, "Multi-hop chains connecting grade dips, missing work, problem gaps & slow splits to open practice."),
      ),
      h("span", { class: "pill" }, `${graph.bridges.length} bridge${graph.bridges.length === 1 ? "" : "s"}`),
    ),
    graph.bridges.length
      ? h(
          "div",
          { class: "sg-bridges" },
          graph.bridges.slice(0, 12).map((b) =>
            renderBridgeCard(
              b,
              deps,
              () => closeSheet(),
              (q) => setQuery(q, true),
            ),
          ),
        )
      : h(
          "div",
          { class: "sg-empty-inline muted small" },
          "No weakness-to-practice bridges detected yet — slipping grades, missing flags, low-accuracy problem logs, or ≥12m review splits will surface linked worksheets and tasks here.",
        ),
  );

  const clustersSection = h(
    "section",
    { class: "sg-card" },
    h(
      "div",
      { class: "sg-section-head" },
      h(
        "div",
        null,
        h("h3", null, "Subject Clusters Overview"),
        h("p", { class: "muted small" }, "Buckets and courses indexed with open tasks, worksheets, concepts, and weakness signals."),
      ),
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
                h(
                  "button",
                  {
                    type: "button",
                    class: "link sg-cluster-explore",
                    onclick: () => setQuery(c.node.label, true),
                  },
                  "Explore",
                ),
              ),
              h(
                "div",
                { class: "sg-cluster-metrics" },
                h("span", null, h("strong", null, String(c.openTasks)), " open task", c.openTasks === 1 ? "" : "s"),
                h("span", null, h("strong", null, String(c.worksheets)), " worksheet", c.worksheets === 1 ? "" : "s"),
                h("span", null, h("strong", null, String(c.concepts.length)), " concept", c.concepts.length === 1 ? "" : "s"),
                h(
                  "span",
                  { class: c.weaknesses.length ? "sg-warn-text" : "" },
                  h("strong", null, String(c.weaknesses.length)),
                  " weakness",
                  c.weaknesses.length === 1 ? "" : "es",
                ),
              ),
              c.concepts.length
                ? h(
                    "div",
                    { class: "sg-cluster-concepts" },
                    c.concepts.slice(0, 4).map((cn) =>
                      h(
                        "button",
                        {
                          type: "button",
                          class: "sg-mini-tag",
                          onclick: () => setQuery(cn.label, true),
                        },
                        cn.label,
                      ),
                    ),
                  )
                : h("p", { class: "muted small" }, "No specific concepts tagged yet."),
              c.weaknesses.length
                ? h("p", { class: "sg-cluster-weak small" }, `Watch: ${c.weaknesses[0].label}`)
                : null,
            ),
          ),
        )
      : h("p", { class: "muted small" }, "No subject clusters indexed yet."),
  );

  const querySection = h(
    "section",
    { class: "sg-card sg-query-card" },
    h(
      "div",
      { class: "sg-section-head" },
      h("h3", null, "Interactive GraphRAG Query"),
      queryMeta,
    ),
    h(
      "div",
      { class: "sg-search-row" },
      searchInput,
      clearBtn,
    ),
    h("div", { class: "chips sg-topic-chips" }, chipButtons),
    resultsHost,
  );

  const body = h(
    "div",
    { class: "sg-sheet stack" },
    h(
      "div",
      { class: "sg-topbar" },
      h("p", { class: "muted small" }, "Live Graphify-style multi-hop index across tasks, Drive worksheets, grades, problem logs & subtimer splits."),
      syncBadge,
    ),
    renderKpiStrip(graph),
    querySection,
    bridgesSection,
    clustersSection,
  );

  closeSheet = deps.sheet("Study Knowledge Graph", body, {
    wide: true,
    className: "sg-modal",
    focusSelector: ".sg-search-input",
  });

  // Optionally refresh server stats silently via GET /api/study-graph
  void deps
    .api<ServerStudyGraphReport>("/api/study-graph")
    .then((rep) => {
      if (rep?.stats && typeof rep.stats.node_count === "number") {
        syncBadge.className = "sg-sync-pill ok small";
        syncBadge.textContent = `Relay verified · ${rep.stats.node_count} nodes · ${rep.stats.edge_count ?? 0} edges`;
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
