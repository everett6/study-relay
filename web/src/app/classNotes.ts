// Class notes: live speech-to-text in class, saved as a Markdown file in Drive by the relay.
// Transcribing: Whisper through the relay (Groq, OpenRouter as backup) when it has a key,
// otherwise the browser's own free speech service (in Chrome that is Google's).
import { api } from "../core/store";
import type { ClassNoteNode } from "../core/types";
import { CONCEPT_RULES, matchConceptIds } from "../core/studyGraph";
import { h, sheet, toast } from "./dom";
import { speechSupported } from "./voice";

export type { ClassNoteNode };

type Res = ArrayLike<ArrayLike<{ transcript: string }> & { isFinal: boolean }>;
type Rec = {
  lang: string; continuous: boolean; interimResults: boolean;
  start(): void; stop(): void;
  onresult: ((e: { resultIndex: number; results: Res }) => void) | null;
  onend: (() => void) | null; onerror: ((e: { error: string }) => void) | null;
};

const DRAFT = "class_notes_draft";
const LAST_CLASS = "class_notes_class";
const NODES_DRAFT = "class_notes_nodes";

// ------------------------------------------------------------------ pure helpers (unit-tested)

export const CHUNK_OPTIONS = [
  { label: "30s", ms: 30_000 },
  { label: "60s", ms: 60_000 },
  { label: "3m", ms: 180_000 },
] as const;
export const DEFAULT_CHUNK_MS = 180_000;

export function normalizeChunkMs(value: unknown): number {
  const n = typeof value === "number" ? value : Number(value);
  return CHUNK_OPTIONS.some((o) => o.ms === n) ? n : DEFAULT_CHUNK_MS;
}

export function chunkLabel(ms: number): string {
  return CHUNK_OPTIONS.find((o) => o.ms === ms)?.label ?? "3m";
}

/** Elapsed recording time as MM:SS (minutes may exceed 59 for a long class). */
export function formatElapsedTime(totalSeconds: number): string {
  const s = Number.isFinite(totalSeconds) && totalSeconds > 0 ? Math.floor(totalSeconds) : 0;
  const mm = Math.floor(s / 60);
  const ss = s % 60;
  return `${String(mm).padStart(2, "0")}:${String(ss).padStart(2, "0")}`;
}

/** RMS microphone level (0..1) from time-domain analyser bytes centred on 128. Silence is 0. */
export function audioLevelFromBytes(data: ArrayLike<number>): number {
  if (!data.length) return 0;
  let sum = 0;
  for (let i = 0; i < data.length; i++) {
    const v = (data[i] - 128) / 128;
    sum += v * v;
  }
  return Math.min(1, Math.sqrt(sum / data.length));
}

export function audioLevelFromFloat(data: ArrayLike<number>): number {
  if (!data.length) return 0;
  let sum = 0;
  for (let i = 0; i < data.length; i++) sum += data[i] * data[i];
  return Math.min(1, Math.sqrt(sum / data.length));
}

/** Append a fresh transcript piece to what is already there (single-space join, trimmed). */
export function appendTranscriptText(existing: string, addition: string): string {
  const t = addition.trim();
  if (!t) return existing;
  return existing ? `${existing.replace(/\s*$/, " ")}${t}` : t;
}

/** Accepts a bare Drive folder ID or a drive.google.com folder URL; returns the ID or "". */
export function extractDriveFolderId(input: string): string {
  const s = input.trim();
  if (!s) return "";
  const urlMatch = s.match(/folders\/([A-Za-z0-9_-]{8,128})/);
  if (urlMatch) return urlMatch[1];
  if (/^[A-Za-z0-9_-]{8,128}$/.test(s)) return s;
  return "";
}

// ------------------------------------------------------------------ concept nodes (node-first context)

export const MAX_CLASS_NOTE_NODES = 200;
export const MAX_NODES_PER_CLASS = 60;
export const WHISPER_PROMPT_MAX = 400;

const NODE_KINDS = new Set(["concept", "term", "procedure", "example"]);
const NODE_SOURCES = new Set(["graph", "transcript", "distill", "manual", "server"]);

function nodeKey(label: string): string {
  return label.trim().toLowerCase().replace(/\s+/g, " ");
}

function clampStr(v: unknown, max: number): string {
  return typeof v === "string" ? v.trim().replace(/\s+/g, " ").slice(0, max) : "";
}

function nodeIdFor(label: string, _className = ""): string {
  const slug = label.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 48);
  return slug || `node-${Math.abs([...label].reduce((a, c) => a * 31 + c.charCodeAt(0), 7)) % 99999}`;
}

/** Defensive parse/clamp/dedupe of untrusted node payloads (server, localStorage, model output). */
export function normalizeClassNoteNodes(raw: unknown, fallbackClass = ""): ClassNoteNode[] {
  const list = Array.isArray(raw) ? raw
    : raw && typeof raw === "object" && Array.isArray((raw as { nodes?: unknown }).nodes)
      ? (raw as { nodes: unknown[] }).nodes : [];
  const byKey = new Map<string, ClassNoteNode>();
  for (const item of list) {
    if (typeof item === "string") {
      const label = clampStr(item, 80);
      if (!label) continue;
      const k = nodeKey(label);
      if (!byKey.has(k)) byKey.set(k, { id: nodeIdFor(label, fallbackClass), class_name: fallbackClass, label, source: "transcript", seen_count: 1 });
      continue;
    }
    const r = (item ?? {}) as Record<string, unknown>;
    const label = clampStr(r.label ?? r.title ?? r.name ?? r.concept, 80);
    if (!label) continue;
    const k = nodeKey(label);
    const seenRaw = Number(r.seen_count ?? r.seenCount ?? 1);
    const node: ClassNoteNode = {
      id: clampStr(r.id, 80) || nodeIdFor(label, fallbackClass),
      class_name: clampStr(r.class_name ?? r.className ?? r.class, 60) || fallbackClass,
      label,
      detail: clampStr(r.detail ?? r.definition ?? r.description, 240) || undefined,
      kind: NODE_KINDS.has(String(r.kind)) ? (r.kind as ClassNoteNode["kind"]) : "concept",
      subject: clampStr(r.subject, 60) || undefined,
      source: NODE_SOURCES.has(String(r.source)) ? (r.source as ClassNoteNode["source"]) : "transcript",
      seen_count: Number.isFinite(seenRaw) ? Math.max(1, Math.min(999, Math.round(seenRaw))) : 1,
      last_seen_at: clampStr(r.last_seen_at ?? r.lastSeenAt, 40) || undefined,
      updated_at: typeof r.updated_at === "number" && Number.isFinite(r.updated_at) ? r.updated_at : undefined,
    };
    const prev = byKey.get(k);
    if (!prev) byKey.set(k, node);
    else {
      prev.seen_count = Math.max(prev.seen_count ?? 1, node.seen_count ?? 1);
      if (node.detail && (!prev.detail || node.detail.length > prev.detail.length)) prev.detail = node.detail;
      if (!prev.last_seen_at && node.last_seen_at) prev.last_seen_at = node.last_seen_at;
    }
  }
  return [...byKey.values()];
}

function sortNodes(nodes: ClassNoteNode[]): ClassNoteNode[] {
  return [...nodes].sort((a, b) =>
    (b.seen_count ?? 1) - (a.seen_count ?? 1)
    || String(b.last_seen_at ?? "").localeCompare(String(a.last_seen_at ?? ""))
    || a.label.localeCompare(b.label));
}

/** Merge incoming nodes into existing ones: case-insensitive dedupe, seen_count increments, caps enforced. */
export function mergeClassNoteNodes(
  existing: ClassNoteNode[],
  incoming: ClassNoteNode[],
  nowIso = new Date().toISOString(),
): ClassNoteNode[] {
  const byKey = new Map<string, ClassNoteNode>();
  for (const n of normalizeClassNoteNodes(existing)) byKey.set(nodeKey(n.label), { ...n });
  for (const n of normalizeClassNoteNodes(incoming)) {
    const k = nodeKey(n.label);
    const prev = byKey.get(k);
    if (!prev) {
      byKey.set(k, { ...n, seen_count: Math.max(1, n.seen_count ?? 1), last_seen_at: n.last_seen_at ?? nowIso });
    } else {
      prev.seen_count = (prev.seen_count ?? 1) + Math.max(1, n.seen_count ?? 1);
      prev.last_seen_at = nowIso;
      if (n.detail && (!prev.detail || n.detail.length > prev.detail.length)) prev.detail = n.detail;
      if (n.id && (!prev.id || prev.id.startsWith("node-"))) prev.id = n.id;
      if (!prev.subject && n.subject) prev.subject = n.subject;
      prev.updated_at = Date.now();
    }
  }
  let out = sortNodes([...byKey.values()]);
  // Per-class cap first (named classes only; unnamed nodes face only the global cap).
  if (out.length > MAX_NODES_PER_CLASS) {
    const perClass = new Map<string, number>();
    out = out.filter((n) => {
      const c = n.class_name || "";
      if (!c) return true;
      const count = (perClass.get(c) ?? 0) + 1;
      perClass.set(c, count);
      return count <= MAX_NODES_PER_CLASS;
    });
  }
  return out.slice(0, MAX_CLASS_NOTE_NODES);
}

/** Compact Whisper prompt (<=400 chars): node terms first (most seen/recent), then a short transcript tail. */
export function buildNodePrompt(nodes: ClassNoteNode[], className = "", transcriptTail = "", maxChars = WHISPER_PROMPT_MAX): string {
  const limit = Math.max(40, Math.min(WHISPER_PROMPT_MAX, Math.floor(maxChars) || WHISPER_PROMPT_MAX));
  const sorted = sortNodes(normalizeClassNoteNodes(nodes));
  const terms: string[] = [];
  for (const n of sorted) {
    const t = n.detail ? `${n.label} (${n.detail.slice(0, 60)})` : n.label;
    if (t) terms.push(t);
  }
  const head = className.trim() ? `Key terms for ${className.trim()}: ` : "Key terms: ";
  let prompt = terms.length ? head + terms.join(", ") : "";
  const tail = transcriptTail.trim().replace(/\s+/g, " ");
  if (tail) {
    const room = limit - prompt.length - (prompt ? 2 : 0);
    if (room > 20) prompt = (prompt ? `${prompt}. ${tail.slice(-room)}` : tail.slice(-limit)).trim();
  }
  if (prompt.length > limit) prompt = prompt.slice(-limit).trim();
  return prompt;
}

/** Back-compat: node prompt with transcript tail fallback (previous behaviour when no nodes yet). */
export function buildWhisperPrompt(opts: { nodes?: ClassNoteNode[]; className?: string; transcript?: string }): string {
  return buildNodePrompt(opts.nodes ?? [], opts.className ?? "", (opts.transcript ?? "").slice(-300));
}

const NODE_STOPWORDS = new Set([
  "the", "and", "for", "with", "this", "that", "have", "will", "your", "you", "are", "was", "were",
  "what", "when", "where", "which", "about", "there", "their", "them", "then", "than", "into",
  "from", "like", "just", "also", "some", "more", "other", "over", "under", "after", "before",
  "today", "class", "lecture", "going", "gonna", "right", "okay", "yeah", "thing", "things",
]);

/**
 * Lightweight offline extraction: known node labels mentioned in the text (seen++),
 * curated Study Graph concepts matched in the text, and repeated capitalised terms.
 * Deterministic and safe — no model call required.
 */
export function extractNodesFromText(text: string, existing: ClassNoteNode[], className = "", nowIso = new Date().toISOString()): ClassNoteNode[] {
  const clean = (text ?? "").trim();
  if (!clean) return normalizeClassNoteNodes(existing);
  const lower = clean.toLowerCase();
  const found = new Map<string, ClassNoteNode>();
  const bump = (n: ClassNoteNode) => {
    const k = nodeKey(n.label);
    const prev = found.get(k);
    if (prev) prev.seen_count = (prev.seen_count ?? 1) + 1;
    else found.set(k, { ...n, seen_count: Math.max(1, n.seen_count ?? 1), last_seen_at: nowIso });
  };
  // 1) Known nodes mentioned verbatim.
  for (const n of existing) {
    if (n.label && lower.includes(n.label.toLowerCase())) bump({ ...n, source: n.source ?? "transcript" });
  }
  // 2) Curated concept rules (shared with the Study Graph).
  const byId = new Map(CONCEPT_RULES.map((r) => [r.id, r]));
  for (const cid of matchConceptIds(clean)) {
    const rule = byId.get(cid);
    if (rule) bump({ id: nodeIdFor(rule.label, className), class_name: className, label: rule.label, kind: "concept", subject: rule.subject, source: "graph" });
  }
  // 3) Repeated capitalised terms (likely proper nouns / key terms Whisper mangles).
  // Tokenize capitalised runs and count every 1–3 word window, so adjacent repeats
  // ("Krebs Cycle Krebs Cycle") still register the two-word term.
  const counts = new Map<string, number>();
  const bumpTerm = (term: string) => counts.set(term, (counts.get(term) ?? 0) + 1);
  for (const m of clean.matchAll(/[A-Z][a-zA-Z]{2,}(?:\s+[A-Z][a-zA-Z]{2,})*/g)) {
    const words = m[0].split(/\s+/).filter((w) => !NODE_STOPWORDS.has(w.toLowerCase()));
    for (let i = 0; i < words.length; i++) {
      for (let len = 1; len <= 3 && i + len <= words.length; len++) {
        const term = words.slice(i, i + len).join(" ");
        if (/^(I|We|You|The|This|That|Today|So|And|But|Now|Okay|Yeah)$/.test(term)) continue;
        bumpTerm(term);
      }
    }
  }
  for (const [term, count] of counts) {
    if (count < 2) continue;
    if (NODE_STOPWORDS.has(term.split(/\s+/)[0].toLowerCase())) continue;
    bump({ id: nodeIdFor(term, className), class_name: className, label: term.slice(0, 80), kind: "term", source: "transcript" });
  }
  return mergeClassNoteNodes(existing, [...found.values()], nowIso);
}

/** Convert a distill result's concepts into nodes. */
export function nodesFromDistill(res: { concepts?: string[] } | null | undefined, className = ""): ClassNoteNode[] {
  const concepts = Array.isArray(res?.concepts) ? res.concepts : [];
  return normalizeClassNoteNodes(concepts.map((c) => ({
    label: typeof c === "string" ? c : String((c as { label?: unknown })?.label ?? ""),
    source: "distill",
  })), className).map((n) => ({ ...n, class_name: n.class_name || className, source: "distill" as const }));
}

/** Parse "## Key Concepts" bullets from a Markdown distill (fallback when concepts[] is unavailable). */
export function parseDistilledConcepts(markdown: string): string[] {
  const out: string[] = [];
  let inConcepts = false;
  for (const line of (markdown ?? "").split(/\r?\n/)) {
    const heading = line.match(/^#{1,6}\s+(.*)$/);
    if (heading) {
      const t = heading[1].toLowerCase();
      inConcepts = t.includes("key concept") || t.includes("concepts");
      continue;
    }
    if (!inConcepts) continue;
    const bullet = line.match(/^\s*(?:[-*+]|\d+[.)])\s+(?:\[[ xX]\]\s*)?(.*)$/);
    if (!bullet) continue;
    const text = bullet[1].replace(/\*\*/g, "").replace(/__/g, "").replace(/`/g, "").trim();
    // "Label — definition" / "Label: definition" splits into label + detail handled by caller via nodesFromMarkdown.
    if (text) out.push(text.slice(0, 160));
  }
  return out.slice(0, 16);
}

export function nodesFromMarkdown(markdown: string, className = ""): ClassNoteNode[] {
  return normalizeClassNoteNodes(parseDistilledConcepts(markdown).map((raw) => {
    const split = raw.match(/^([^—:]{2,80})\s*[—:]\s*(.{3,240})$/);
    return split
      ? { label: split[1].trim(), detail: split[2].trim(), source: "distill" }
      : { label: raw, source: "distill" };
  }), className).map((n) => ({ ...n, class_name: n.class_name || className, source: "distill" as const }));
}

/** Markdown section persisted to Drive so notes are node-first, transcript second. */
export function serializeNodesMarkdown(nodes: ClassNoteNode[]): string {
  const clean = sortNodes(normalizeClassNoteNodes(nodes));
  if (!clean.length) return "";
  const lines = ["## Concept Nodes", ""];
  for (const n of clean) {
    const seen = n.seen_count && n.seen_count > 1 ? ` (seen ×${n.seen_count})` : "";
    lines.push(`- **${n.label}**${n.detail ? ` — ${n.detail}` : ""}${seen}`);
  }
  lines.push("");
  return lines.join("\n");
}

/** Nodes for one class, most-seen first (for priming + UI). */
export function nodesForClass(nodes: ClassNoteNode[], className: string): ClassNoteNode[] {
  const want = className.trim().toLowerCase();
  const clean = normalizeClassNoteNodes(nodes);
  if (!want) return sortNodes(clean);
  return sortNodes(clean.filter((n) => (n.class_name || "").toLowerCase() === want || (n.subject || "").toLowerCase() === want));
}

export interface ClassNoteHistoryItem {
  name: string;
  url: string;
  id: string;
  className: string;
  createdAt: string;
  audioUrl: string;
}

export interface ClassNotesStatus {
  transcriber: string;
  drive: boolean;
  folderId: string;
  saveAudio: boolean;
  history: ClassNoteHistoryItem[];
  nodes: ClassNoteNode[];
}

function historyItem(raw: unknown): ClassNoteHistoryItem {
  if (typeof raw === "string") return { name: raw, url: "", id: "", className: "", createdAt: "", audioUrl: "" };
  const r = (raw ?? {}) as Record<string, unknown>;
  const str = (...keys: string[]) => {
    for (const k of keys) if (typeof r[k] === "string" && r[k]) return r[k] as string;
    return "";
  };
  return {
    name: str("file_name", "name", "title", "class", "class_name") || "Saved class note",
    url: str("url", "webViewLink", "web_view_link", "link"),
    id: str("id", "file_id", "fileId"),
    className: str("class", "class_name", "className"),
    createdAt: str("created_at", "saved_at", "createdAt", "date"),
    audioUrl: str("audio_url", "audioUrl"),
  };
}

/** Normalises GET /api/class-notes/history (preferred) and GET /api/class-notes/status shapes. */
export function normalizeClassNotesStatus(raw: unknown): ClassNotesStatus {
  const r = (raw ?? {}) as Record<string, unknown>;
  const folderId = typeof r.folder_id === "string" ? r.folder_id
    : typeof r.folderId === "string" ? r.folderId : "";
  const historyRaw = Array.isArray(r.history) ? r.history
    : Array.isArray(r.recent) ? r.recent
    : Array.isArray(r.items) ? r.items : [];
  return {
    transcriber: typeof r.transcriber === "string" && r.transcriber ? r.transcriber
      : typeof r.mode === "string" && r.mode ? r.mode : "browser",
    drive: typeof r.drive === "boolean" ? r.drive : !!folderId,
    folderId,
    saveAudio: Boolean(r.save_audio ?? r.saveAudio ?? r.audio_backup ?? r.audioBackup ?? false),
    history: [...historyRaw].reverse().map(historyItem),
    nodes: normalizeClassNoteNodes(r.nodes ?? r.class_note_nodes ?? []),
  };
}

type ApiFn = <T = unknown>(path: string, body?: unknown) => Promise<T>;

/** GET /api/class-notes/history, falling back to GET /api/class-notes/status on older relays. */
export async function fetchClassNotesHistory(apiFn: ApiFn = api): Promise<ClassNotesStatus> {
  try {
    return normalizeClassNotesStatus(await apiFn("/api/class-notes/history"));
  } catch {
    return normalizeClassNotesStatus(await apiFn("/api/class-notes/status"));
  }
}

/** POST /api/class-notes/folder {folder_id} — accepts a pasted folder URL too. */
export async function setClassNotesFolder(folderIdOrUrl: string, apiFn: ApiFn = api): Promise<string> {
  const folderId = extractDriveFolderId(folderIdOrUrl);
  if (!folderId) throw new Error("Paste a Google Drive folder ID or folder link.");
  await apiFn("/api/class-notes/folder", { folder_id: folderId });
  return folderId;
}

/** POST /api/class-notes/audio — whether the raw recording is also backed up to Drive. */
export async function setClassNotesSaveAudio(enabled: boolean, apiFn: ApiFn = api): Promise<void> {
  await apiFn("/api/class-notes/audio", { save_audio: enabled, enabled, saveAudioToDrive: enabled });
}

export interface FreeModelOption { id: string; name: string }

/** Free (:free) model IDs from a GET /api/llm/models payload; falls back to every model listed. */
export function normalizeFreeModels(raw: unknown): FreeModelOption[] {
  const list = Array.isArray(raw) ? raw
    : Array.isArray((raw as { models?: unknown })?.models) ? (raw as { models: unknown[] }).models : [];
  const all: FreeModelOption[] = [];
  for (const m of list) {
    if (typeof m === "string" && m) { all.push({ id: m, name: m }); continue; }
    const r = (m ?? {}) as Record<string, unknown>;
    const id = typeof r.id === "string" ? r.id : "";
    if (id) all.push({ id, name: typeof r.name === "string" && r.name ? r.name : id });
  }
  const free = all.filter((m) => m.id.includes(":free"));
  return free.length ? free : all;
}

export async function fetchFreeModels(apiFn: ApiFn = api): Promise<FreeModelOption[]> {
  return normalizeFreeModels(await apiFn("/api/llm/models"));
}

/** Pulls the assistant text out of the relay's /api/llm/chat response shapes. */
export function extractChatText(raw: unknown): string {
  const r = (raw ?? {}) as Record<string, any>;
  const choice = Array.isArray(r.choices) ? r.choices[0] : undefined;
  const content = choice?.message?.content ?? choice?.text ?? r.content ?? r.text ?? r.output_text ?? r.message?.content;
  if (typeof content === "string") return content.trim();
  if (Array.isArray(content)) {
    return content.map((p) => (typeof p === "string" ? p : String(p?.text ?? ""))).join("").trim();
  }
  return "";
}

export function buildDistillPrompt(transcript: string, className = ""): string {
  return [
    `Distill this${className ? ` ${className}` : ""} lecture transcript into study notes.`,
    "Reply in Markdown with exactly these sections:",
    "# Summary",
    "## Key Concepts",
    "## Action Items / Homework",
    "Under Action Items / Homework, list every assignment, reading, problem set, quiz or deadline mentioned as a Markdown bullet list. If a due date is mentioned, write it as (due YYYY-MM-DD). Do not invent work that is not in the transcript.",
    "",
    "Transcript:",
    transcript.trim(),
  ].join("\n");
}

export interface ExtractedTask { title: string; course: string; due: string; note: string }

/** Bullets under an "Action Items" / "Homework" heading, with (due YYYY-MM-DD) parsed out. */
export function parseDistilledHomework(markdown: string, course = ""): ExtractedTask[] {
  const out: ExtractedTask[] = [];
  let inHw = false;
  for (const line of markdown.split(/\r?\n/)) {
    const heading = line.match(/^#{1,6}\s+(.*)$/);
    if (heading) {
      const t = heading[1].toLowerCase();
      inHw = t.includes("action item") || t.includes("homework");
      continue;
    }
    if (!inHw) continue;
    const bullet = line.match(/^\s*(?:[-*+]|\d+[.)])\s+(?:\[[ xX]\]\s*)?(.*)$/);
    if (!bullet) continue;
    let title = bullet[1].replace(/\*\*/g, "").replace(/__/g, "").replace(/`/g, "").trim();
    let due = "";
    const dueMatch = title.match(/\(?\bdue[:\s]*(\d{4}-\d{2}-\d{2})\)?/i);
    if (dueMatch) {
      due = dueMatch[1];
      title = title.replace(/\(?\bdue[:\s]*\d{4}-\d{2}-\d{2}\)?/i, "").replace(/[\s,;]+$/, "").trim();
    }
    title = title.replace(/\s+/g, " ").slice(0, 120).trim();
    if (title) out.push({ title, course, due, note: "" });
  }
  return out;
}

/** Default distillation: POST /api/llm/chat with the chosen (free) model. */
export async function distillTranscriptWithModel(
  transcript: string, model: string, className = "", apiFn: ApiFn = api,
): Promise<string> {
  const resp = await apiFn<{ choices?: unknown }>("/api/llm/chat", {
    ...(model ? { model } : {}),
    messages: [
      { role: "system", content: "You turn lecture transcripts into concise Markdown study notes." },
      { role: "user", content: buildDistillPrompt(transcript, className) },
    ],
    temperature: 0.2,
    max_tokens: 1400,
  });
  const text = extractChatText(resp);
  if (!text) throw new Error("The model came back empty. Try again or pick another free model.");
  return text;
}

// ------------------------------------------------------------------ live audio level

/** Live mic level via AudioContext + AnalyserNode; silently inert where unsupported (tests, old browsers). */
export class AudioLevelMeter {
  private ctx: AudioContext | null = null;
  private analyser: AnalyserNode | null = null;
  private source: MediaStreamAudioSourceNode | null = null;
  private raf = 0;
  private timer: ReturnType<typeof setInterval> | null = null;
  private running = false;
  private generation = 0;

  async attach(stream: MediaStream): Promise<boolean> {
    if (typeof window === "undefined") return false;
    const AC = window.AudioContext
      ?? (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!AC) return false;
    const gen = ++this.generation;
    // Close prior ctx before creating a new one (avoid leaking suspended contexts).
    this.stopLoop();
    try { this.source?.disconnect(); } catch { /* already gone */ }
    this.source = null; this.analyser = null;
    const prior = this.ctx; this.ctx = null;
    if (prior) { try { await prior.close(); } catch { /* already closed */ } }
    if (gen !== this.generation) return false;
    try {
      const ctx = new AC();
      if (gen !== this.generation) { void ctx.close().catch(() => undefined); return false; }
      this.ctx = ctx;
      try { await ctx.resume(); } catch { /* resume may reject if not allowed; analyser still usable */ }
      if (gen !== this.generation) { this.stop(); return false; }
      this.source = ctx.createMediaStreamSource(stream);
      this.analyser = ctx.createAnalyser();
      this.analyser.fftSize = 256;
      this.source.connect(this.analyser);
      return true;
    } catch {
      if (gen === this.generation) this.stop();
      return false;
    }
  }

  level(): number {
    if (!this.analyser) return 0;
    const data = new Uint8Array(this.analyser.frequencyBinCount);
    this.analyser.getByteTimeDomainData(data);
    return audioLevelFromBytes(data);
  }

  start(onLevel: (level: number) => void): void {
    this.stopLoop();
    if (!this.analyser) return;
    this.running = true;
    const tick = () => {
      if (!this.running) return;
      onLevel(this.level());
      if (typeof requestAnimationFrame !== "undefined") this.raf = requestAnimationFrame(tick);
    };
    if (typeof requestAnimationFrame !== "undefined") this.raf = requestAnimationFrame(tick);
    else this.timer = setInterval(tick, 100);
  }

  private stopLoop(): void {
    this.running = false;
    if (this.raf) cancelAnimationFrame(this.raf);
    this.raf = 0;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  stop(): void {
    this.generation++;
    this.stopLoop();
    try { this.source?.disconnect(); } catch { /* already gone */ }
    this.source = null;
    this.analyser = null;
    const ctx = this.ctx;
    this.ctx = null;
    if (ctx) void ctx.close().catch(() => undefined);
  }
}

// ------------------------------------------------------------------ recorders

/** Keeps listening until stopped: browsers end a session after silence, so it restarts itself. */
export class Dictation {
  private rec: Rec | null = null;
  private on = false;
  private starting = false;
  constructor(private onFinal: (t: string) => void, private onInterim: (t: string) => void, private onStop: (err?: string) => void) {}

  start(): void {
    if (this.on || this.starting) return;
    this.starting = true;
    const w = window as unknown as Record<string, new () => Rec>;
    const Ctor = w.SpeechRecognition ?? w.webkitSpeechRecognition;
    if (!Ctor) { this.starting = false; this.onStop("Speech recognition needs Chrome, Edge or Safari."); return; }
    this.on = true;
    const rec = new Ctor();
    rec.lang = navigator.language || "en-US";
    rec.continuous = true;
    rec.interimResults = true;
    rec.onresult = (e) => {
      let interim = "";
      for (let i = e.resultIndex; i < e.results.length; i++) {
        const r = e.results[i];
        if (r.isFinal) this.onFinal(r[0].transcript.trim()); else interim += r[0].transcript;
      }
      this.onInterim(interim.trim());
    };
    rec.onerror = (e) => {
      if (e.error === "no-speech" || e.error === "aborted") return; // onend restarts
      this.on = false; this.starting = false;
      this.onStop(e.error === "not-allowed" ? "Microphone permission was denied." : `Voice error: ${e.error}`);
    };
    rec.onend = () => {
      this.onInterim("");
      this.starting = false;
      if (this.on) { try { rec.start(); this.starting = true; return; } catch { this.on = false; } }
      this.onStop();
    };
    this.rec = rec;
    try { rec.start(); this.starting = false; } catch { this.starting = false; this.on = false; this.onStop("Voice error: could not start recognition."); }
  }

  stop(): void { this.on = false; this.starting = false; this.rec?.stop(); }
  get listening(): boolean { return this.on; }
  get isStarting(): boolean { return this.starting; }
}

/** Records the mic in standalone pieces (a new MediaRecorder per piece, so each file plays on its own). */
export class ChunkRecorder {
  private stream: MediaStream | null = null;
  private rec: MediaRecorder | null = null;
  private on = false;
  private starting = false;
  private timer = 0;
  constructor(
    private onChunk: (b: Blob) => void,
    private onStop: (err?: string) => void,
    private chunkMs = DEFAULT_CHUNK_MS,
    private onStream?: (stream: MediaStream) => void,
  ) {}

  /** Length of the next pieces (30s / 60s / 3m); the piece in flight keeps its length. */
  setChunkMs(ms: number): void { this.chunkMs = normalizeChunkMs(ms); }
  get chunkMsValue(): number { return this.chunkMs; }

  async start(): Promise<void> {
    if (this.on || this.starting) return;
    this.starting = true;
    try { this.stream = await navigator.mediaDevices.getUserMedia({ audio: true }); }
    catch { this.starting = false; this.onStop("Microphone permission was denied."); return; }
    this.starting = false;
    this.on = true;
    this.onStream?.(this.stream);
    this.next();
  }

  private next(): void {
    if (!this.stream) return;
    const r = new MediaRecorder(this.stream, { audioBitsPerSecond: 24000 });
    const parts: Blob[] = [];
    r.ondataavailable = (e) => { if (e.data.size) parts.push(e.data); };
    r.onstop = () => {
      if (parts.length) this.onChunk(new Blob(parts, { type: r.mimeType }));
      if (this.on) { this.next(); return; }
      this.stream?.getTracks().forEach((t) => t.stop());
      this.stream = null;
      this.onStop();
    };
    r.start();
    this.rec = r;
    this.timer = window.setTimeout(() => r.state === "recording" && r.stop(), this.chunkMs);
  }

  stop(): void { this.on = false; this.starting = false; clearTimeout(this.timer); if (this.rec?.state === "recording") this.rec.stop(); }
  get listening(): boolean { return this.on; }
  get isStarting(): boolean { return this.starting; }
}

export async function transcribeAudioBlob(b: Blob, prompt: string): Promise<string> {
  const fd = new FormData();
  const named = b as File;
  const name = typeof named.name === "string" && named.name ? named.name
    : b.type.includes("mp4") ? "chunk.m4a" : "chunk.webm";
  fd.append("file", b, name);
  fd.append("prompt", prompt);
  const t = typeof localStorage !== "undefined" ? localStorage.getItem("relay_token") : null;
  const r = await fetch("/api/class-notes/transcribe", { method: "POST", body: fd, headers: t ? { "X-Relay-Token": t } : {} });
  const j = await r.json().catch(() => ({})) as { text?: string; error?: string };
  if (!r.ok) throw new Error(j.error ?? `transcriber ${r.status}`);
  return j.text ?? "";
}

/** Upload raw lecture audio next to the transcript in Google Drive when backup is enabled. */
export async function uploadClassAudioBlob(
  b: Blob,
  className: string,
  folderId = "",
): Promise<{ name: string; url: string }> {
  const fd = new FormData();
  const named = b as File;
  const name = typeof named.name === "string" && named.name ? named.name
    : b.type.includes("mp4") ? "recording.m4a"
    : b.type.includes("ogg") ? "recording.ogg"
    : b.type.includes("mpeg") || b.type.includes("mp3") ? "recording.mp3"
    : "recording.webm";
  fd.append("file", b, name);
  fd.append("class", className || "Class");
  if (folderId) fd.append("folder_id", folderId);
  const t = typeof localStorage !== "undefined" ? localStorage.getItem("relay_token") : null;
  const r = await fetch("/api/class-notes/audio", { method: "POST", body: fd, headers: t ? { "X-Relay-Token": t } : {} });
  const j = await r.json().catch(() => ({})) as { name?: string; url?: string; error?: string };
  if (!r.ok) throw new Error(j.error ?? `audio upload ${r.status}`);
  return { name: j.name ?? name, url: j.url ?? "" };
}

// ------------------------------------------------------------------ modal

export interface ClassNotesDeps {
  /** Add the homework extracted by Summarize & Extract HW as real tasks (wired in main.ts). */
  onAddTasks?: (tasks: ExtractedTask[]) => void | Promise<void>;
  /** Custom distillation; defaults to /api/llm/models + /api/llm/chat via the relay. May also return structured concepts. */
  onDistillTranscript?: (transcript: string, opts: { model: string; className: string }) => Promise<string | { markdown: string; concepts?: string[] }>;
  apiFn?: ApiFn;
  /** Graph-primed + persisted nodes for this session (wired in main.ts); merged with server nodes. */
  initialNodes?: ClassNoteNode[];
  /** Persist merged session nodes back into shared State (wired in main.ts via store.update). */
  onNodesChanged?: (nodes: ClassNoteNode[]) => void;
}

export async function openClassNotes(classes: string[], deps?: ClassNotesDeps): Promise<void> {
  const apiFn = deps?.apiFn ?? api;
  const status = await fetchClassNotesHistory(apiFn).catch(() => null);
  const mode = status?.transcriber ?? "browser";
  const relay = mode !== "browser" && typeof MediaRecorder !== "undefined";
  if (!relay && !speechSupported()) { toast("Voice notes need Chrome, Edge or Safari's speech recognition.", "warn"); return; }

  const list = h("datalist", { id: "class-notes-classes" }, ...classes.map((c) => h("option", { value: c })));
  const cls = h("input", {
    class: "class-notes-class-input",
    value: typeof localStorage !== "undefined" ? localStorage.getItem(LAST_CLASS) ?? "" : "",
    placeholder: "Which class? e.g. AP Bio", list: "class-notes-classes",
  }) as HTMLInputElement;
  const text = h("textarea", {
    class: "class-notes-transcript", rows: "12",
    placeholder: "Press Start and the words show up here. You can fix them before saving.",
  }) as HTMLTextAreaElement;
  text.value = typeof localStorage !== "undefined" ? localStorage.getItem(DRAFT) ?? "" : "";
  const live = h("p", { class: "muted small class-notes-live", "aria-live": "polite" });
  const keep = () => { if (typeof localStorage !== "undefined") localStorage.setItem(DRAFT, text.value); };
  text.addEventListener("input", keep);

  // Concept nodes: seeded from graph priming + server-persisted nodes + local draft, then
  // grown chunk-by-chunk. They prime the next Whisper prompt and are the primary saved artifact.
  let sessionNodes: ClassNoteNode[] = normalizeClassNoteNodes([
    ...(deps?.initialNodes ?? []),
    ...(status?.nodes ?? []),
  ]);
  try {
    const draftNodes = typeof localStorage !== "undefined" ? localStorage.getItem(NODES_DRAFT) : null;
    if (draftNodes) sessionNodes = mergeClassNoteNodes(sessionNodes, normalizeClassNoteNodes(JSON.parse(draftNodes)));
  } catch { /* corrupt draft: start from graph/server nodes */ }
  const nodesList = h("ul", { class: "class-notes-nodes-list" });
  const nodesMeta = h("p", { class: "muted small class-notes-nodes-meta" });
  const renderNodes = () => {
    const forClass = cls.value.trim() ? nodesForClass(sessionNodes, cls.value.trim()) : sortNodes(sessionNodes);
    const shown = forClass.slice(0, 24);
    nodesList.replaceChildren(...shown.map((n) =>
      h("li", { class: "class-notes-node-chip" },
        h("strong", null, n.label),
        n.detail ? h("span", { class: "muted" }, ` — ${n.detail}`) : null,
        (n.seen_count ?? 1) > 1 ? h("span", { class: "muted small" }, ` ×${n.seen_count}`) : null)));
    nodesMeta.textContent = sessionNodes.length
      ? `${sessionNodes.length} concept node${sessionNodes.length > 1 ? "s" : ""} tracking this class — they prime transcription and save with the notes.`
      : "No concept nodes yet — they build automatically as the lecture is transcribed.";
  };
  const persistNodes = () => {
    try { if (typeof localStorage !== "undefined") localStorage.setItem(NODES_DRAFT, JSON.stringify(sessionNodes)); } catch { /* quota */ }
    try { deps?.onNodesChanged?.(sessionNodes); } catch { /* persistence is best-effort here; Save also sends nodes */ }
    renderNodes();
  };
  const whisperPrompt = () =>
    buildWhisperPrompt({ nodes: nodesForClass(sessionNodes, cls.value.trim()), className: cls.value.trim(), transcript: text.value });
  const learnFromText = (chunkText: string) => {
    if (!chunkText.trim()) return;
    sessionNodes = extractNodesFromText(chunkText, sessionNodes, cls.value.trim());
    persistNodes();
  };
  cls.addEventListener("change", renderNodes);
  renderNodes();

  // Recording controls: Start/Pause, chunk length, elapsed timer, live level bar.
  const startBtn = h("button", { type: "button", class: "btn primary class-notes-start-btn" }, "Start") as HTMLButtonElement;
  const chunkSelect = h("select", { class: "class-notes-chunk-select", "aria-label": "Transcription chunk length" },
    ...CHUNK_OPTIONS.map((o) => h("option", { value: String(o.ms), selected: o.ms === DEFAULT_CHUNK_MS ? true : undefined }, o.label)),
  ) as HTMLSelectElement;
  const timerEl = h("span", { class: "class-notes-timer", "aria-label": "Recording elapsed time" }, "00:00");
  const meterFill = h("div", { class: "class-notes-meter-fill" });
  const meter = h("div", { class: "class-notes-meter", role: "meter", "aria-label": "Microphone level", "aria-valuemin": "0", "aria-valuemax": "100" }, meterFill);
  const levelMeter = new AudioLevelMeter();
  let elapsedBaseMs = 0;
  let startedAt: number | null = null;
  let timerId: ReturnType<typeof setInterval> | null = null;
  const renderTimer = () => {
    const ms = elapsedBaseMs + (startedAt ? Date.now() - startedAt : 0);
    timerEl.textContent = formatElapsedTime(ms / 1000);
  };
  const startTimer = () => {
    startedAt = Date.now();
    renderTimer();
    if (timerId) clearInterval(timerId);
    timerId = setInterval(renderTimer, 250);
  };
  const stopTimer = () => {
    if (startedAt) elapsedBaseMs += Date.now() - startedAt;
    startedAt = null;
    if (timerId) clearInterval(timerId);
    timerId = null;
    renderTimer();
  };

  // Audio file upload & transcribe.
  const fileInput = h("input", { type: "file", accept: "audio/*", class: "class-notes-file-input", hidden: true }) as HTMLInputElement;
  const uploadLabel = h("label", { class: "btn class-notes-upload-btn" }, "Upload audio to transcribe", fileInput);

  const saveBtn = h("button", { type: "button", class: "btn class-notes-save-btn" }, "Save to Drive") as HTMLButtonElement;
  const add = (t: string) => {
    text.value = appendTranscriptText(text.value, t);
    keep(); text.scrollTop = text.scrollHeight;
  };
  const stopped = (err?: string) => {
    startBtn.textContent = "Start";
    startBtn.disabled = false;
    startBtn.classList.add("primary");
    stopTimer();
    levelMeter.stop();
    meterFill.style.width = "0%";
    chunkSelect.disabled = false;
    if (!pending.length) live.textContent = "";
    if (err) toast(err, "warn");
  };
  // Pieces wait here until the relay answers; retry a chunk up to 3 times, then drop it (poison chunk) so Save never deadlocks.
  const pending: Array<{ blob: Blob; attempts: number }> = [];
  const recordedChunks: Blob[] = [];
  let busy = false;
  const MAX_CHUNK_ATTEMPTS = 3;
  const drain = async () => {
    if (busy) return;
    busy = true;
    try {
      while (pending.length) {
        live.textContent = `Transcribing ${pending.length} piece${pending.length > 1 ? "s" : ""}…`;
        const head = pending[0];
        try {
          // Node-primed prompt (rebuilt per attempt, so retries benefit from fresher context).
          const txt = await transcribeAudioBlob(head.blob, whisperPrompt());
          add(txt);
          learnFromText(txt);
          recordedChunks.push(head.blob);
          pending.shift();
        } catch (e) {
          head.attempts++;
          if (head.attempts >= MAX_CHUNK_ATTEMPTS) {
            pending.shift();
            const msg = `Dropped a recording piece that failed to transcribe after ${MAX_CHUNK_ATTEMPTS} tries (${(e as Error).message}). The rest of the lecture is unaffected.`;
            live.textContent = msg;
            toast(msg, "warn");
            continue;
          }
          live.textContent = `Couldn't transcribe yet (${(e as Error).message}); trying again with the next piece.`;
          break;
        }
      }
    } finally {
      busy = false;
      if (!pending.length) live.textContent = dict.listening ? `Listening… text arrives every ${chunkLabel(normalizeChunkMs(chunkSelect.value))}.` : "";
    }
  };
  const recorder = relay
    ? new ChunkRecorder((b) => { pending.push({ blob: b, attempts: 0 }); void drain(); }, stopped, DEFAULT_CHUNK_MS, (stream) => {
        void levelMeter.attach(stream).then((ok) => {
          if (ok) levelMeter.start((lvl) => { meterFill.style.width = `${Math.round(Math.min(1, lvl) * 100)}%`; });
        });
      })
    : null;
  const dict: ChunkRecorder | Dictation = recorder ?? new Dictation(
    add, (t) => { live.textContent = t ? `… ${t}` : ""; }, stopped);
  chunkSelect.onchange = () => { recorder?.setChunkMs(normalizeChunkMs(chunkSelect.value)); };

  startBtn.onclick = async () => {
    if (dict.listening) { dict.stop(); return; }
    if (dict.isStarting || startBtn.disabled) return;
    if (!startedAt) elapsedBaseMs = 0;
    startBtn.disabled = true;
    try { await dict.start(); } finally { startBtn.disabled = false; }
    if (dict.listening) {
      startBtn.textContent = "Pause";
      startBtn.classList.remove("primary");
      chunkSelect.disabled = true;
      startTimer();
      if (relay) live.textContent = `Listening… text arrives every ${chunkLabel(normalizeChunkMs(chunkSelect.value))}.`;
    } else {
      stopTimer();
    }
  };

  fileInput.onchange = async () => {
    const file = fileInput.files?.[0];
    if (!file) return;
    const MAX_UPLOAD_BYTES = 20 * 1024 * 1024;
    if (file.size > MAX_UPLOAD_BYTES) {
      const msg = `That file is ${(file.size / 1024 / 1024).toFixed(1)} MB — uploads are limited to 20 MB. Split the recording or record in shorter chunks.`;
      toast(msg, "warn"); live.textContent = msg; fileInput.value = ""; return;
    }
    live.textContent = "Transcribing uploaded audio…";
    try {
      const txt = await transcribeAudioBlob(file, whisperPrompt());
      add(txt);
      learnFromText(txt);
      recordedChunks.push(file); // only after successful transcribe
      toast("Uploaded audio transcribed and appended.", "ok");
    } catch (e) {
      toast(`Couldn't transcribe that file: ${(e as Error).message}`, "warn");
      live.textContent = "";
    } finally {
      fileInput.value = "";
    }
  };

  // Google Drive folder + audio backup + recent history.
  const folderInput = h("input", {
    class: "class-notes-folder-input",
    placeholder: "Google Drive folder ID or folder link",
    value: status?.folderId ?? "",
    "aria-label": "Google Drive folder ID",
  }) as HTMLInputElement;
  const folderSaveBtn = h("button", { type: "button", class: "btn sm class-notes-folder-save-btn" }, "Save folder") as HTMLButtonElement;
  const saveAudioBox = h("input", {
    type: "checkbox", class: "class-notes-save-audio", checked: status?.saveAudio ?? false,
  }) as HTMLInputElement;
  const historyList = h("ul", { class: "class-notes-history-list" });
  const renderHistory = (items: ClassNoteHistoryItem[]) => {
    historyList.replaceChildren(...items.slice(0, 10).map((it) => {
      const label = [it.className, it.name].filter(Boolean).join(" — ");
      const link = it.url
        ? h("a", { href: it.url, target: "_blank", rel: "noopener", class: "class-notes-history-link" }, label)
        : h("span", { class: "class-notes-history-name" }, label);
      return h("li", { class: "class-notes-history-item" }, link,
        it.createdAt ? h("span", { class: "muted small class-notes-history-date" }, ` ${it.createdAt}`) : null);
    }));
  };
  renderHistory(status?.history ?? []);
  const refreshHistory = async () => {
    try {
      const s = await fetchClassNotesHistory(apiFn);
      if (s.folderId && !folderInput.value) folderInput.value = s.folderId;
      saveAudioBox.checked = s.saveAudio;
      renderHistory(s.history);
      if (s.nodes.length) {
        sessionNodes = mergeClassNoteNodes(sessionNodes, s.nodes);
        persistNodes();
      }
    } catch { /* older relay without history: keep what is on screen */ }
  };
  folderSaveBtn.onclick = async () => {
    folderSaveBtn.disabled = true;
    try {
      const id = await setClassNotesFolder(folderInput.value, apiFn);
      folderInput.value = id;
      toast("Class notes will be saved to that Drive folder.", "ok");
    } catch (e) {
      toast(`Couldn't set that folder: ${(e as Error).message}`, "warn");
    } finally { folderSaveBtn.disabled = false; }
  };
  saveAudioBox.onchange = async () => {
    try {
      await setClassNotesSaveAudio(saveAudioBox.checked, apiFn);
      toast(saveAudioBox.checked ? "Audio recordings will also be saved to Drive." : "Audio backup to Drive is off.", "ok");
    } catch (e) {
      saveAudioBox.checked = !saveAudioBox.checked;
      toast(`Couldn't change the audio backup setting: ${(e as Error).message}`, "warn");
    }
  };

  // Free-model distillation.
  const modelSelect = h("select", { class: "class-notes-model-select", "aria-label": "Free distillation model" },
    h("option", { value: "" }, "Default free model")) as HTMLSelectElement;
  void fetchFreeModels(apiFn).then((models) => {
    if (!models.length) return;
    modelSelect.replaceChildren(...models.map((m) => h("option", { value: m.id }, m.name)));
  }).catch(() => { /* keep the default-model option */ });
  const distilled = h("textarea", {
    class: "class-notes-distilled", rows: "8", readonly: true,
    placeholder: "Summarize & Extract HW puts the summary, key concepts and homework here.",
  }) as HTMLTextAreaElement;
  const distillBtn = h("button", { type: "button", class: "btn class-notes-distill-btn" }, "Summarize & Extract HW") as HTMLButtonElement;
  const addHwBtn = h("button", { type: "button", class: "btn class-notes-add-hw-btn", disabled: true }, "Add extracted HW tasks") as HTMLButtonElement;
  distillBtn.onclick = async () => {
    if (!text.value.trim()) { toast("Nothing to summarize yet — record or upload audio first.", "warn"); return; }
    distillBtn.disabled = true;
    live.textContent = "Distilling the lecture with a free model…";
    try {
      const result = deps?.onDistillTranscript
        ? await deps.onDistillTranscript(text.value, { model: modelSelect.value, className: cls.value.trim() })
        : await distillTranscriptWithModel(text.value, modelSelect.value, cls.value.trim(), apiFn);
      const md = typeof result === "string" ? result : result.markdown;
      distilled.value = md;
      // Fold distilled concepts into persistent nodes (structured concepts first, Markdown bullets as fallback).
      const structured = typeof result === "string" ? [] : nodesFromDistill(result, cls.value.trim());
      const fromMd = nodesFromMarkdown(md, cls.value.trim());
      sessionNodes = mergeClassNoteNodes(sessionNodes, structured.length ? structured : fromMd);
      persistNodes();
      addHwBtn.disabled = parseDistilledHomework(md, cls.value.trim()).length === 0;
      live.textContent = "";
      toast("Lecture distilled below.", "ok");
    } catch (e) {
      toast(`Couldn't distill the transcript: ${(e as Error).message}`, "warn");
      live.textContent = "";
    } finally { distillBtn.disabled = false; }
  };
  addHwBtn.onclick = async () => {
    const tasks = parseDistilledHomework(distilled.value, cls.value.trim());
    if (!tasks.length) { toast("No homework was extracted from that summary.", "warn"); return; }
    if (!deps?.onAddTasks) {
      toast("Wire onAddTasks in main.ts to add these as tasks — they're listed in the summary for now.", "warn");
      return;
    }
    addHwBtn.disabled = true;
    try {
      await deps.onAddTasks(tasks);
      toast(`Added ${tasks.length} homework task${tasks.length > 1 ? "s" : ""}.`, "ok");
    } catch (e) {
      toast(`Couldn't add the homework tasks: ${(e as Error).message}`, "warn");
    } finally { addHwBtn.disabled = false; }
  };

  saveBtn.onclick = async () => {
    dict.stop();
    if (pending.length) {
      await drain();
      // drain() drops chunks after 3 attempts; if still pending (busy/other), force-drop remaining so Save never deadlocks.
      if (pending.length) {
        const dropped = pending.length;
        pending.length = 0;
        const msg = `Dropped ${dropped} recording piece(s) that couldn't be transcribed. Saving what transcribed successfully.`;
        live.textContent = msg; toast(msg, "warn");
      }
    }
    if (!text.value.trim()) { toast("Nothing to save yet.", "warn"); return; }
    saveBtn.disabled = true; saveBtn.textContent = "Saving…";
    try {
      if (typeof localStorage !== "undefined") localStorage.setItem(LAST_CLASS, cls.value.trim());
      const folderId = extractDriveFolderId(folderInput.value);
      const totalSeconds = Math.round((elapsedBaseMs + (startedAt ? Date.now() - startedAt : 0)) / 1000);
      const r = await apiFn<{ name: string; url: string }>("/api/class-notes", {
        class: cls.value, text: text.value,
        ...(distilled.value.trim() ? { summary: distilled.value.trim() } : {}),
        ...(sessionNodes.length ? { nodes: sessionNodes } : {}),
        ...(totalSeconds > 0 ? { seconds: totalSeconds } : {}),
        ...(folderId ? { folder_id: folderId } : {}),
      });
      let audioMsg = "";
      if (saveAudioBox.checked && recordedChunks.length) {
        const audioBlob = recordedChunks.length === 1
          ? recordedChunks[0]
          : new Blob(recordedChunks, { type: recordedChunks[0].type || "audio/webm" });
        await uploadClassAudioBlob(audioBlob, cls.value, folderId).then((au) => {
          audioMsg = au.name ? ` + audio (${au.name})` : " + audio";
        }).catch((err) => {
          toast(`Transcript saved, but audio upload failed: ${(err as Error).message}`, "warn");
        });
      }
      recordedChunks.length = 0;
      if (typeof localStorage !== "undefined") localStorage.removeItem(DRAFT);
      text.value = "";
      toast(`Saved to Drive: ${r.name}${audioMsg}`, "ok");
      if (r.url) live.replaceChildren(h("a", { href: r.url, target: "_blank", rel: "noopener" }, "Open it in Drive"));
      void refreshHistory();
    } catch (e) {
      toast(`Not saved (your notes are kept here): ${(e as Error).message}`, "warn");
    } finally { saveBtn.disabled = false; saveBtn.textContent = "Save to Drive"; }
  };

  sheet("Class notes", h("div", { class: "stack" },
    h("label", null, "Class", cls), list,
    h("div", { class: "row wrap class-notes-controls" },
      startBtn,
      h("label", { class: "class-notes-chunk-label" }, "Chunk ", chunkSelect),
      timerEl, meter),
    text, live,
    h("div", { class: "stack tight class-notes-nodes" },
      h("h3", null, "Concept nodes"),
      nodesMeta, nodesList),
    h("div", { class: "row wrap end class-notes-actions" }, uploadLabel, distillBtn, addHwBtn, saveBtn),
    h("label", { class: "class-notes-model-label" }, "Distillation model ", modelSelect),
    distilled,
    h("div", { class: "stack tight class-notes-drive" },
      h("h3", null, "Google Drive"),
      h("div", { class: "row wrap" }, folderInput, folderSaveBtn),
      h("label", { class: "class-notes-save-audio-label" }, saveAudioBox, " Also save audio recording to Drive"),
      h("div", { class: "class-notes-history" },
        h("p", { class: "muted small" }, "Recent saved recordings"),
        historyList)),
    h("p", { class: "muted small" }, `${relay ? `Transcribed by ${mode === "groq" ? "Groq" : "OpenRouter"} Whisper (a few cents per hour of class).` : "Transcribed by your browser (free)."} Keep this screen open while it listens. Check your school's rules before recording a class.`)),
  { wide: true, focusSelector: "button.primary", onClose: () => { dict.stop(); levelMeter.stop(); if (timerId) clearInterval(timerId); persistNodes(); } });
}
