// Class notes: live speech-to-text in class, saved as a Markdown file in Drive by the relay.
// Transcribing: Whisper through the relay (Groq, OpenRouter as backup) when it has a key,
// otherwise the browser's own free speech service (in Chrome that is Google's).
import { api } from "../core/store";
import type { CalEvent, ClassNoteNode, CourseContext, TeacherClassProfile, VoiceSignature } from "../core/types";
import { CONCEPT_RULES, matchConceptIds } from "../core/studyGraph";
import { h, sheet, toast } from "./dom";
import { speechSupported } from "./voice";
import { pad } from "../core/time";
import { safeHref } from "../core/urls";

export type { CalEvent, ClassNoteNode, CourseContext, TeacherClassProfile, VoiceSignature };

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
  return `${pad(Math.floor(s / 60))}:${pad(s % 60)}`;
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
  teacherProfiles: TeacherClassProfile[];
  courseContexts: CourseContext[];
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
    teacherProfiles: normalizeTeacherClassProfiles(r.teacher_profiles ?? r.teacherProfiles ?? []),
    courseContexts: (Array.isArray(r.course_contexts) ? r.course_contexts
      : Array.isArray(r.courseContexts) ? r.courseContexts : []) as CourseContext[],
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

/** Free (:free) model IDs from a GET /api/llm/models payload. NEVER falls back to paid models:
 *  when the catalog has no :free model this returns [] and callers keep the
 *  "Default free model" option (the relay then picks its own free default). */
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
  return all.filter((m) => m.id.includes(":free") || m.id === "openrouter/free");
}

/** True when a model id is explicitly a :free variant, the openrouter/free auto-router, or empty = relay default. */
export function isFreeModelId(model: string): boolean {
  return !model || model.includes(":free") || model === "openrouter/free";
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

export function isChineseClass(className = ""): boolean {
  return /\b(chinese|mandarin|cantonese|ap chinese)\b|中文|汉语|漢語|华语|華語/i.test(className);
}

/** Detect an ISO-639-1 / BCP-47 language hint from a class name ("" = auto). */
export function detectClassLanguage(className = ""): { whisper: string; speech: string } {
  const c = className.trim();
  if (!c) return { whisper: "", speech: "" };
  if (isChineseClass(c)) return { whisper: "zh", speech: "zh-CN" };
  if (/\b(spanish|español)\b/i.test(c)) return { whisper: "es", speech: "es-ES" };
  if (/\b(french|français)\b/i.test(c)) return { whisper: "fr", speech: "fr-FR" };
  if (/\b(japanese|nihongo)\b|日本語/i.test(c)) return { whisper: "ja", speech: "ja-JP" };
  if (/\b(korean|hangul)\b|한국어/i.test(c)) return { whisper: "ko", speech: "ko-KR" };
  return { whisper: "", speech: "" };
}

export function buildDistillPrompt(transcript: string, className = ""): string {
  const chinese = isChineseClass(className);
  const sections = chinese
    ? [
        "# Summary",
        "## Vocabulary & Grammar",
        "## Key Concepts",
        "## Action Items / Homework",
      ]
    : [
        "# Summary",
        "## Key Concepts",
        "## Action Items / Homework",
      ];
  return [
    `Distill this${className ? ` ${className}` : ""} lecture transcript into study notes.`,
    "Reply in Markdown with exactly these sections:",
    ...sections,
    ...(chinese
      ? [
          "Keep Chinese characters (汉字) verbatim — do not drop or translate them away. Under Vocabulary & Grammar, list each key word/phrase as `- 汉字 (pīnyīn) — English meaning`, and list grammar patterns with a short example sentence (with pinyin and English).",
        ]
      : []),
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
  // Enforce :free — a paid model id must never be sent from this picker; the
  // empty model means "relay default" (which is itself a free model).
  const safeModel = isFreeModelId(model) ? model : "";
  const resp = await apiFn<{ choices?: unknown }>("/api/llm/chat", {
    ...(safeModel ? { model: safeModel } : {}),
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

// ------------------------------------------------------------------ acoustic voice features (pure, unit-tested)

/** Spectral centroid (Hz) of a magnitude spectrum; 0 for silence/junk. */
export function spectralCentroidHz(magnitudes: ArrayLike<number>, sampleRate: number, fftSize?: number): number {
  const n = magnitudes.length;
  if (!n || !(sampleRate > 0)) return 0;
  const size = fftSize && fftSize > 0 ? fftSize : n * 2;
  let weighted = 0;
  let total = 0;
  for (let i = 0; i < n; i++) {
    const m = Number(magnitudes[i]);
    if (!Number.isFinite(m) || m <= 0) continue;
    weighted += (i * sampleRate / size) * m;
    total += m;
  }
  return total > 0 ? weighted / total : 0;
}

/** Zero-crossing rate (0..1) of a time-domain frame; 0 for empty frames. */
export function zeroCrossingRate(samples: ArrayLike<number>): number {
  if (samples.length < 2) return 0;
  let crossings = 0;
  let prev = Number(samples[0]) || 0;
  for (let i = 1; i < samples.length; i++) {
    const v = Number(samples[i]) || 0;
    if ((prev < 0 && v >= 0) || (prev >= 0 && v < 0)) crossings++;
    prev = v;
  }
  return crossings / (samples.length - 1);
}

/** Fraction of spectral energy at/above `cutoffHz` (0..1); 0 for silence/junk. */
export function highBandEnergyRatio(magnitudes: ArrayLike<number>, sampleRate: number, cutoffHz = 3000, fftSize?: number): number {
  const n = magnitudes.length;
  if (!n || !(sampleRate > 0)) return 0;
  const size = fftSize && fftSize > 0 ? fftSize : n * 2;
  let hi = 0;
  let total = 0;
  for (let i = 0; i < n; i++) {
    const m = Number(magnitudes[i]);
    if (!Number.isFinite(m) || m <= 0) continue;
    const e = m * m;
    total += e;
    if (i * sampleRate / size >= cutoffHz) hi += e;
  }
  return total > 0 ? Math.min(1, hi / total) : 0;
}

// Minimal real FFT (iterative Cooley–Tukey, power-of-two sizes only).
function fftMagnitudes(signal: Float32Array): Float64Array {
  const n = signal.length;
  const re = new Float64Array(n);
  const im = new Float64Array(n);
  for (let i = 0; i < n; i++) re[i] = signal[i];
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) { const t = re[i]; re[i] = re[j]; re[j] = t; }
  }
  for (let len = 2; len <= n; len <<= 1) {
    const ang = -2 * Math.PI / len;
    const wr = Math.cos(ang);
    const wi = Math.sin(ang);
    for (let i = 0; i < n; i += len) {
      let cwr = 1;
      let cwi = 0;
      for (let k = 0; k < len / 2; k++) {
        const ur = re[i + k];
        const ui = im[i + k];
        const vr = re[i + k + len / 2] * cwr - im[i + k + len / 2] * cwi;
        const vi = re[i + k + len / 2] * cwi + im[i + k + len / 2] * cwr;
        re[i + k] = ur + vr; im[i + k] = ui + vi;
        re[i + k + len / 2] = ur - vr; im[i + k + len / 2] = ui - vi;
        const nwr = cwr * wr - cwi * wi;
        cwi = cwr * wi + cwi * wr;
        cwr = nwr;
      }
    }
  }
  const mags = new Float64Array(n / 2);
  for (let i = 0; i < n / 2; i++) mags[i] = Math.hypot(re[i], im[i]);
  return mags;
}

/**
 * Voice signature from raw PCM frames: only voiced frames (RMS above the noise
 * floor — the 20th-percentile frame RMS, with a small absolute floor) vote, so
 * silence and room noise don't drag the teacher's centroid around. `energy` is
 * the mean high-band ratio; `samples` counts voiced frames. Null when nothing
 * is voiced (silence, junk, or every frame below the floor).
 */
export function voiceSignatureFromSamples(
  samples: ArrayLike<number>,
  sampleRate: number,
  frameSize = 1024,
): VoiceSignature | null {
  const n = samples.length;
  // FFT below requires a power-of-two frame; round down (min 64).
  const rawSize = Math.max(64, Math.floor(frameSize));
  let size = 64;
  while (size * 2 <= rawSize) size *= 2;
  if (!n || !(sampleRate > 0)) return null;
  const frameCount = Math.floor(n / size);
  if (!frameCount) return null;
  const rmsOf = (start: number) => {
    let s = 0;
    for (let i = start; i < start + size; i++) { const v = Number(samples[i]) || 0; s += v * v; }
    return Math.sqrt(s / size);
  };
  const rmsList: number[] = [];
  for (let f = 0; f < frameCount; f++) rmsList.push(rmsOf(f * size));
  const sorted = [...rmsList].sort((a, b) => a - b);
  const maxRms = sorted[sorted.length - 1] ?? 0;
  // Noise floor: calibrated above quiet-room hum. The 20th-percentile frame is
  // room tone in a real class; require voiced frames to clear it by 1.8x (and
  // an absolute 0.008 RMS) so constant mic hiss/RMS ~0.005 is not "voiced" at
  // 60fps. Capped at 60% of the loudest frame so a uniformly loud recording
  // (every frame voiced) still passes.
  const p20 = sorted[Math.floor(0.2 * (sorted.length - 1))] ?? 0;
  const noiseFloor = Math.max(0.008, Math.min(p20 * 1.8, maxRms * 0.6));
  let centroidSum = 0;
  let zcrSum = 0;
  let energySum = 0;
  let voiced = 0;
  const frame = new Float32Array(size);
  for (let f = 0; f < frameCount; f++) {
    if (rmsList[f] <= noiseFloor) continue;
    const start = f * size;
    for (let i = 0; i < size; i++) {
      const v = Number(samples[start + i]) || 0;
      frame[i] = v * (0.5 - 0.5 * Math.cos(2 * Math.PI * i / (size - 1))); // Hann window
    }
    const mags = fftMagnitudes(frame);
    centroidSum += spectralCentroidHz(mags, sampleRate, size);
    energySum += highBandEnergyRatio(mags, sampleRate, 3000, size);
    let signs = 0;
    let prev = Number(samples[start]) || 0;
    for (let i = 1; i < size; i++) {
      const v = Number(samples[start + i]) || 0;
      if ((prev < 0 && v >= 0) || (prev >= 0 && v < 0)) signs++;
      prev = v;
    }
    zcrSum += signs / (size - 1);
    voiced++;
  }
  if (!voiced) return null;
  return {
    centroid_hz: centroidSum / voiced,
    zcr: zcrSum / voiced,
    energy: energySum / voiced,
    samples: voiced,
  };
}

/**
 * Best-effort voice signature for a recorded chunk via OfflineAudioContext.
 * Returns null where decoding/audio is unavailable (tests, older browsers,
 * undecodable formats) — classification simply runs without the voice signal.
 */
export async function analyzeAudioBlobVoice(blob: Blob): Promise<VoiceSignature | null> {
  try {
    const g = globalThis as unknown as {
      OfflineAudioContext?: typeof OfflineAudioContext;
      webkitOfflineAudioContext?: typeof OfflineAudioContext;
      AudioContext?: typeof AudioContext;
      webkitAudioContext?: typeof AudioContext;
    };
    const Ctor = g.OfflineAudioContext ?? g.webkitOfflineAudioContext;
    if (!Ctor || !blob || typeof blob.arrayBuffer !== "function") return null;
    const buf = await blob.arrayBuffer();
    if (!buf.byteLength) return null;
    // OfflineAudioContext(1, 16000, 16000) is the only valid construction;
    // never fall back to `new AudioContext(1, 16000, 16000)` (invalid args throw).
    const ctx = new Ctor(1, 16000, 16000);
    const audio = await ctx.decodeAudioData(buf.slice(0));
    const channel = audio.getChannelData(0);
    if (!channel?.length) return null;
    return voiceSignatureFromSamples(channel, audio.sampleRate);
  } catch {
    return null;
  }
}

/** Merge two voice signatures sample-weighted (a's samples dominate as it grows). */
export function mergeVoiceSignatures(a: VoiceSignature | undefined | null, b: VoiceSignature | null | undefined): VoiceSignature | undefined {
  const clean = (v: VoiceSignature | null | undefined): VoiceSignature | null => {
    if (!v || !Number.isFinite(v.centroid_hz) || !Number.isFinite(v.zcr)) return null;
    return {
      centroid_hz: Math.max(0, v.centroid_hz),
      zcr: Math.min(1, Math.max(0, v.zcr)),
      energy: Number.isFinite(v.energy) ? Math.min(1, Math.max(0, v.energy)) : 0,
      samples: Math.max(0, Math.floor(Number(v.samples) || 0)),
    };
  };
  const x = clean(a);
  const y = clean(b);
  if (!x) return y ?? undefined;
  if (!y) return x;
  const total = x.samples + y.samples;
  if (!total) return { centroid_hz: (x.centroid_hz + y.centroid_hz) / 2, zcr: (x.zcr + y.zcr) / 2, energy: (x.energy + y.energy) / 2, samples: 0 };
  const w = (p: number, q: number) => (p * x.samples + q * y.samples) / total;
  return { centroid_hz: w(x.centroid_hz, y.centroid_hz), zcr: w(x.zcr, y.zcr), energy: w(x.energy, y.energy), samples: total };
}

// ------------------------------------------------------------------ teacher/class learning + classifier

export const MAX_TEACHER_PROFILES = 40;
export const MAX_PROFILE_KEYWORDS = 60;
export const AUTO_SEND_KEY = "class_notes_auto_send";
export const PROFILES_KEY = "teacher_profiles";
export const PENDING_SEND_KEY = "class_notes_pending_send";

const CLASSIFY_STOPWORDS = new Set([
  ...NODE_STOPWORDS,
  "mr", "mrs", "ms", "dr", "teacher", "professor", "said", "says", "tell", "told", "ask", "asked",
  "know", "think", "want", "need", "make", "made", "take", "took", "get", "got", "one", "two",
  "first", "second", "now", "then", "here", "there", "lets", "let", "us", "page", "chapter",
]);

/** Lowercased content tokens (length >= 3, stopwords stripped) for keyword learning/scoring. */
export function tokenizeForKeywords(text: string): string[] {
  const out: string[] = [];
  for (const m of (text ?? "").toLowerCase().matchAll(/[a-z][a-z0-9'-]{2,}/g)) {
    const tok = m[0].replace(/^'+|'+$/g, "");
    if (tok.length >= 3 && !CLASSIFY_STOPWORDS.has(tok)) out.push(tok);
  }
  return out;
}

function finiteNonNeg(v: unknown): number {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

function cleanVoice(v: unknown): VoiceSignature | undefined {
  if (!v || typeof v !== "object") return undefined;
  const r = v as Record<string, unknown>;
  const centroid = Number(r.centroid_hz);
  const zcr = Number(r.zcr);
  if (!Number.isFinite(centroid) || centroid <= 0 || !Number.isFinite(zcr)) return undefined;
  return {
    centroid_hz: centroid,
    zcr: Math.min(1, Math.max(0, zcr)),
    energy: Number.isFinite(Number(r.energy)) ? Math.min(1, Math.max(0, Number(r.energy))) : 0,
    samples: Math.max(0, Math.floor(finiteNonNeg(r.samples))),
  };
}

/** Defensive parse/clamp of untrusted profiles (server, localStorage). Caps keywords at 60, histograms at 24/7. */
export function normalizeTeacherClassProfiles(raw: unknown): TeacherClassProfile[] {
  const list = Array.isArray(raw) ? raw
    : raw && typeof raw === "object" && Array.isArray((raw as { profiles?: unknown }).profiles)
      ? (raw as { profiles: unknown[] }).profiles : [];
  const out: TeacherClassProfile[] = [];
  const seen = new Set<string>();
  for (const item of list) {
    const r = (item ?? {}) as Record<string, unknown>;
    const className = clampStr(r.class_name ?? r.className ?? r.class, 60);
    if (!className) continue;
    const key = `${className.toLowerCase()}|${clampStr(r.teacher, 60).toLowerCase()}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const kwRaw = (r.keywords && typeof r.keywords === "object") ? r.keywords as Record<string, unknown> : {};
    const keywords: Record<string, number> = {};
    for (const [k, v] of Object.entries(kwRaw)) {
      const tok = k.trim().toLowerCase().slice(0, 40);
      const score = finiteNonNeg(v);
      if (tok && score > 0) keywords[tok] = score;
    }
    const trimmedKw = Object.fromEntries(
      Object.entries(keywords).sort((a, b) => b[1] - a[1]).slice(0, MAX_PROFILE_KEYWORDS),
    );
    const hoursRaw = Array.isArray(r.hours) ? r.hours : [];
    const hours = Array.from({ length: 24 }, (_, i) => finiteNonNeg(hoursRaw[i]));
    const weekdaysRaw = Array.isArray(r.weekdays) ? r.weekdays : [];
    const weekdays = Array.from({ length: 7 }, (_, i) => finiteNonNeg(weekdaysRaw[i]));
    const profile: TeacherClassProfile = {
      class_name: className,
      teacher: clampStr(r.teacher, 60) || undefined,
      subject: clampStr(r.subject, 60) || undefined,
      keywords: trimmedKw,
      hours,
      weekdays,
      voice: cleanVoice(r.voice),
      note_count: Math.max(0, Math.floor(finiteNonNeg(r.note_count ?? r.noteCount))),
      confirmed_count: Math.max(0, Math.floor(finiteNonNeg(r.confirmed_count ?? r.confirmedCount))),
      updated_at: clampStr(r.updated_at ?? r.updatedAt, 40) || "",
    };
    out.push(profile);
    if (out.length >= MAX_TEACHER_PROFILES) break;
  }
  return out;
}

/** Normalize a class name for dedupe/matching (case + whitespace insensitive). */
export function normalizedClassKey(className: string): string {
  return (className || "").trim().toLowerCase().replace(/\s+/g, " ");
}

function profileMatchKey(className: string, teacher = ""): string {
  return `${normalizedClassKey(className)}|${teacher.trim().toLowerCase()}`;
}
void profileMatchKey;

/** Index by class name (lowercased) for schedule matching; first profile wins per class. */
function profilesByClass(profiles: TeacherClassProfile[]): Map<string, TeacherClassProfile> {
  const map = new Map<string, TeacherClassProfile>();
  for (const p of profiles) {
    const k = (p.class_name || "").trim().toLowerCase();
    if (k && !map.has(k)) map.set(k, p);
  }
  return map;
}

function keywordCounts(text: string, nodes?: ClassNoteNode[]): Map<string, number> {
  const counts = new Map<string, number>();
  const bump = (tok: string, w: number) => counts.set(tok, (counts.get(tok) ?? 0) + w);
  for (const tok of tokenizeForKeywords(text)) bump(tok, 1);
  for (const n of nodes ?? []) {
    for (const tok of tokenizeForKeywords(`${n.label} ${n.detail ?? ""}`)) bump(tok, 2);
  }
  return counts;
}

function courseKeywordSet(ctx: CourseContext): Set<string> {
  const parts = [
    ctx.course, ctx.teacher ?? "", ctx.current_unit ?? "",
    ...(ctx.modules ?? []), ...(ctx.announcements ?? []),
    (ctx.syllabus ?? "").slice(0, 2000),
  ];
  return new Set(tokenizeForKeywords(parts.join(" ")));
}

function voiceDistance(a: VoiceSignature, b: VoiceSignature): number {
  const dc = Math.abs(Math.log2(Math.max(1, a.centroid_hz) / Math.max(1, b.centroid_hz)));
  const dz = Math.abs(a.zcr - b.zcr) * 4;
  return Math.hypot(dc, dz);
}

export interface ClassCandidate {
  className: string;
  teacher: string;
  score: number;
}

export interface ClassificationResult {
  className: string;
  teacher: string;
  confidence: number;
  reasons: string[];
  candidates: ClassCandidate[];
}

export interface ClassifyOpts {
  text: string;
  voice?: VoiceSignature | null;
  when?: Date;
  profiles: TeacherClassProfile[];
  nodes?: ClassNoteNode[];
  courseContexts?: CourseContext[];
  classes?: string[];
  events?: CalEvent[];
}

/**
 * Classify a transcript chunk to a teacher/class. Signals: learned keyword
 * scores + teacher-name mentions + course-context overlap, hour/weekday
 * histograms + calendar-event matching, and normalized voice distance.
 * Weights renormalize over available signals; confidence is capped by the
 * amount of evidence seen so far (a profile with one note can't claim 0.99),
 * so confidence grows steadily instead of overfitting a single chunk.
 */
export function classifyTeacherClass(opts: ClassifyOpts): ClassificationResult {
  const text = opts.text ?? "";
  const when = opts.when ?? new Date();
  const hour = when.getHours();
  const weekday = (when.getDay() + 6) % 7; // Mon=0 .. Sun=6
  const profiles = normalizeTeacherClassProfiles(opts.profiles ?? []);
  const byClass = profilesByClass(profiles);
  const counts = keywordCounts(text, opts.nodes);
  const lowerText = text.toLowerCase();
  const contexts = opts.courseContexts ?? [];
  const ctxByCourse = new Map<string, CourseContext>();
  for (const c of contexts) {
    const k = (c.course || "").trim().toLowerCase();
    if (k && !ctxByCourse.has(k)) ctxByCourse.set(k, c);
  }
  const ctxKeywords = new Map<string, Set<string>>();
  for (const c of contexts) {
    const k = (c.course || "").trim().toLowerCase();
    if (k) ctxKeywords.set(k, courseKeywordSet(c));
  }

  // Candidate universe: learned profiles first, then calendar/context/class names.
  // DEDUPLICATED BY NORMALIZED CLASS NAME (not class|teacher): the same class
  // arriving via profiles/classes/contexts/events must be ONE candidate, with
  // teacher hints merged — otherwise duplicates split/double-count evidence.
  const universe = new Map<string, { className: string; teacher: string }>();
  const addCandidate = (className: string, teacher = "") => {
    const cn = (className || "").trim();
    if (!cn) return;
    const k = cn.toLowerCase().replace(/\s+/g, " ");
    const existing = universe.get(k);
    if (!existing) universe.set(k, { className: cn, teacher: teacher.trim() });
    else if (!existing.teacher && teacher.trim()) existing.teacher = teacher.trim();
  };
  for (const p of profiles) addCandidate(p.class_name, p.teacher ?? "");
  for (const c of opts.classes ?? []) addCandidate(c);
  for (const c of contexts) addCandidate(c.course, c.teacher ?? "");
  const whenMs = when.getTime();
  for (const ev of opts.events ?? []) {
    const start = Date.parse(ev.start);
    const end = Date.parse(ev.end);
    if (Number.isFinite(start) && Number.isFinite(end) && whenMs >= start && whenMs <= end) addCandidate(ev.title);
  }

  const scored: ClassCandidate[] = [];
  const reasonsByKey = new Map<string, string[]>();

  for (const cand of universe.values()) {
    const key = cand.className.trim().toLowerCase().replace(/\s+/g, " ");
    const profile = byClass.get(cand.className.trim().toLowerCase());
    const ctx = ctxByCourse.get(cand.className.trim().toLowerCase());
    const teacher = cand.teacher || profile?.teacher || ctx?.teacher || "";
    const reasons: string[] = [];
    let weighted = 0;
    let weightTotal = 0;

    // (b) lexical: learned keywords + node labels + teacher mention + course context.
    let lex = 0;
    let lexMax = 0;
    if (profile) {
      for (const [tok, score] of Object.entries(profile.keywords ?? {})) {
        lexMax += score;
        const hits = counts.get(tok) ?? 0;
        if (hits) lex += score * Math.min(1, hits / 3);
      }
    }
    // Saturate on the RAW weighted hit sum (before any lexMax normalization):
    // lexMax (sum of up to 60 keyword weights) dilutes a short chunk to ~0 even
    // on a perfect match, so a few strong hits must already score meaningfully.
    // Audit #524 #2: dividing by lexMax first and saturating again double-shrank
    // partial matches to ~0.06 and capped the score at 0.4.
    const lexSat = profile && lexMax > 0 ? Math.min(1, lex / (lex + 1.5)) : 0;
    let nodeScore = 0;
    const classNodes = (opts.nodes ?? []).filter((n) => (n.class_name || "").toLowerCase() === cand.className.trim().toLowerCase());
    if (classNodes.length) {
      const hits = classNodes.filter((n) => lowerText.includes(n.label.toLowerCase())).length;
      nodeScore = hits / classNodes.length;
    }
    let teacherScore = 0;
    const teacherName = (teacher || profile?.teacher || ctx?.teacher || "").trim();
    if (teacherName) {
      const parts = teacherName.toLowerCase().split(/[^a-z]+/).filter((p) => p.length >= 3);
      if (parts.length && parts.every((p) => lowerText.includes(p))) teacherScore = 1;
      else if (parts.some((p) => lowerText.includes(p))) teacherScore = 0.5;
    }
    let ctxScore = 0;
    const kwSet = ctxKeywords.get(cand.className.trim().toLowerCase());
    if (kwSet && kwSet.size) {
      let hits = 0;
      for (const tok of counts.keys()) if (kwSet.has(tok)) hits++;
      ctxScore = Math.min(1, hits / 8);
    }
    const lexParts: Array<[number, number]> = [];
    if (profile && lexMax > 0) lexParts.push([0.55, lexSat]);
    if (classNodes.length) lexParts.push([0.2, nodeScore]);
    if (teacherName) lexParts.push([0.15, teacherScore]);
    if (kwSet) lexParts.push([0.1, ctxScore]);
    if (lexParts.length) {
      const wSum = lexParts.reduce((s, [w]) => s + w, 0);
      const lexScore = lexParts.reduce((s, [w, v]) => s + w * v, 0) / wSum;
      weighted += 0.45 * lexScore;
      weightTotal += 0.45;
      if (lexScore >= 0.3) reasons.push(`vocabulary matches ${cand.className}`);
      if (teacherScore >= 0.5) reasons.push(`mentions ${teacherName}`);
      if (ctxScore >= 0.3) reasons.push(`matches ${cand.className} syllabus/unit`);
    }

    // (a) schedule: learned hour/weekday histograms + calendar events.
    let sched = 0;
    let schedAvail = false;
    if (profile) {
      const hTotal = (profile.hours ?? []).reduce((s, v) => s + v, 0);
      const wTotal = (profile.weekdays ?? []).reduce((s, v) => s + v, 0);
      if (hTotal > 0 || wTotal > 0) {
        schedAvail = true;
        const hShare = hTotal > 0 ? ((profile.hours ?? [])[hour] ?? 0) / hTotal : 0;
        const wShare = wTotal > 0 ? ((profile.weekdays ?? [])[weekday] ?? 0) / wTotal : 0;
        const parts: number[] = [];
        if (hTotal > 0) parts.push(hShare * 4); // peak hour share ~0.25+ -> ~1
        if (wTotal > 0) parts.push(wShare * 3);
        sched = parts.length ? Math.min(1, parts.reduce((s, v) => s + v, 0) / parts.length) : 0;
      }
    }
    let eventScore = 0;
    for (const ev of opts.events ?? []) {
      if (ev.title.trim().toLowerCase() !== cand.className.trim().toLowerCase()) continue;
      const start = Date.parse(ev.start);
      const end = Date.parse(ev.end);
      if (Number.isFinite(start) && Number.isFinite(end) && whenMs >= start && whenMs <= end) eventScore = 1;
    }
    if (eventScore) schedAvail = true;
    if (schedAvail) {
      const schedScore = Math.max(sched, eventScore);
      weighted += 0.25 * schedScore;
      weightTotal += 0.25;
      if (eventScore) reasons.push(`calendar has ${cand.className} now`);
      else if (sched >= 0.5) reasons.push(`usually meets around this time`);
    }

    // (c) voice: normalized distance to the learned signature.
    const obsVoice = cleanVoice(opts.voice ?? undefined);
    if (obsVoice && profile?.voice) {
      const d = voiceDistance(obsVoice, profile.voice);
      const voiceScore = Math.max(0, 1 - d / 1.5);
      weighted += 0.3 * voiceScore;
      weightTotal += 0.3;
      if (voiceScore >= 0.6) reasons.push(`voice sounds like ${teacher || cand.className}`);
    }

    // Cold-start prior: a candidate known ONLY from a bare classes[]/events[]
    // name (no profile, no context) has no lexical/voice/schedule evidence of
    // its own. Its renormalized score would be 0/0 -> 0, but a context-only or
    // event-only rival can still win on a single weak signal. Give bare
    // candidates a small floor prior ONLY when nothing learned exists at all;
    // when learned profiles/contexts exist, bare entries get no prior so they
    // cannot outrank a learned profile on short text.
    const hasLearned = profiles.length > 0 || contexts.length > 0;
    const isBare = !profile && !ctx;
    const prior = isBare && !hasLearned ? 0.05 : 0;
    const score = weightTotal > 0 ? weighted / weightTotal : prior;
    scored.push({ className: cand.className, teacher, score });
    reasonsByKey.set(key, reasons);
  }

  scored.sort((a, b) => b.score - a.score || a.className.localeCompare(b.className));
  const top = scored[0];
  if (!top) return { className: "", teacher: "", confidence: 0, reasons: [], candidates: [] };
  // Per-class evidence (NOT a global sum across unrelated classes): only the
  // winning class's own profile note_count + its nodes + a context/event hit
  // count toward its confidence cap. A mature unrelated profile must not
  // inflate confidence for a bare cold-start winner.
  const topProfile = byClass.get(top.className.trim().toLowerCase());
  const topNodes = (opts.nodes ?? []).filter((n) => (n.class_name || "").toLowerCase() === top.className.trim().toLowerCase()).length;
  const topCtx = ctxByCourse.has(top.className.trim().toLowerCase());
  const evidence = (topProfile ? Math.max(1, topProfile.note_count || 0) : 0) + topNodes + (topCtx ? 1 : 0);
  const evidenceCap = Math.min(0.95, 0.35 + 0.6 * (1 - Math.exp(-evidence / 6)));
  const confidence = Math.round(Math.min(1, Math.max(0, top.score)) * evidenceCap * 1000) / 1000;
  return {
    className: top.className,
    teacher: top.teacher,
    confidence,
    reasons: reasonsByKey.get(top.className.trim().toLowerCase().replace(/\s+/g, " ")) ?? [],
    candidates: scored.slice(0, 5),
  };
}

export interface ProfileUpdate {
  className: string;
  teacher?: string;
  subject?: string;
  text: string;
  nodes?: ClassNoteNode[];
  voice?: VoiceSignature | null;
  when?: Date;
  confirmed?: boolean;
}

/**
 * Slowly adapt one profile: decayed keyword weights (top 60 kept), hour/weekday
 * counts, and a conservative rolling voice mean (`1 / min(20, prevSamples+1)`),
 * so profiles evolve gradually over weeks instead of chasing one chunk.
 */
export function updateTeacherClassProfile(
  profiles: TeacherClassProfile[],
  update: ProfileUpdate,
): TeacherClassProfile[] {
  const className = (update.className || "").trim().slice(0, 60);
  if (!className) return normalizeTeacherClassProfiles(profiles ?? []);
  const when = update.when ?? new Date();
  const hour = when.getHours();
  const weekday = (when.getDay() + 6) % 7;
  const list = normalizeTeacherClassProfiles(profiles ?? []);
  const teacher = (update.teacher ?? "").trim().slice(0, 60);
  const idx = list.findIndex((p) =>
    p.class_name.toLowerCase() === className.toLowerCase()
    && (!teacher || !(p.teacher || "").trim() || (p.teacher || "").toLowerCase() === teacher.toLowerCase()));
  const prev: TeacherClassProfile = idx >= 0 ? list[idx] : {
    class_name: className,
    teacher: teacher || undefined,
    subject: (update.subject ?? "").trim().slice(0, 60) || undefined,
    keywords: {},
    hours: Array(24).fill(0),
    weekdays: Array(7).fill(0),
    note_count: 0,
    confirmed_count: 0,
    updated_at: "",
  };

  // Keywords: decay old weights slightly, add this chunk's terms, keep top 60.
  const keywords: Record<string, number> = {};
  for (const [k, v] of Object.entries(prev.keywords)) keywords[k] = v * 0.97;
  const counts = keywordCounts(update.text ?? "", update.nodes);
  for (const [tok, c] of counts) keywords[tok] = (keywords[tok] ?? 0) + Math.min(3, c) * 0.5;
  if (teacher) {
    for (const tok of tokenizeForKeywords(teacher)) keywords[tok] = (keywords[tok] ?? 0) + 1;
  }
  const topKeywords = Object.fromEntries(
    Object.entries(keywords).filter(([, v]) => v >= 0.05).sort((a, b) => b[1] - a[1]).slice(0, MAX_PROFILE_KEYWORDS),
  );

  const hours = [...prev.hours];
  hours[hour] = (hours[hour] ?? 0) + 1;
  const weekdays = [...prev.weekdays];
  weekdays[weekday] = (weekdays[weekday] ?? 0) + 1;

  // Voice: conservative rolling mean (step shrinks as samples accumulate, capped at 1/20).
  let voice = prev.voice;
  const obs = cleanVoice(update.voice ?? undefined);
  if (obs) {
    if (!voice) {
      voice = obs;
    } else {
      const step = 1 / Math.min(20, (voice.samples || 0) + 1);
      voice = {
        centroid_hz: voice.centroid_hz + step * (obs.centroid_hz - voice.centroid_hz),
        zcr: voice.zcr + step * (obs.zcr - voice.zcr),
        energy: voice.energy + step * (obs.energy - voice.energy),
        samples: (voice.samples || 0) + Math.max(1, obs.samples || 1),
      };
    }
  }

  const next: TeacherClassProfile = {
    class_name: prev.class_name || className,
    teacher: teacher || prev.teacher,
    subject: (update.subject ?? "").trim().slice(0, 60) || prev.subject,
    keywords: topKeywords,
    hours,
    weekdays,
    voice,
    note_count: (prev.note_count || 0) + 1,
    confirmed_count: (prev.confirmed_count || 0) + (update.confirmed ? 1 : 0),
    updated_at: when.toISOString(),
  };
  const out = idx >= 0 ? [...list.slice(0, idx), next, ...list.slice(idx + 1)] : [next, ...list];
  return out.slice(0, MAX_TEACHER_PROFILES);
}

const defaultStorage = (): Storage | null => (typeof localStorage !== "undefined" ? localStorage : null);

/** Persisted profiles (localStorage), falling back to [] when storage is unavailable/corrupt. */
export function loadTeacherProfiles(storage?: Pick<Storage, "getItem"> | null): TeacherClassProfile[] {
  try {
    const store = storage ?? defaultStorage();
    const raw = store?.getItem(PROFILES_KEY);
    return raw ? normalizeTeacherClassProfiles(JSON.parse(raw)) : [];
  } catch {
    return [];
  }
}

export function saveTeacherProfiles(
  profiles: TeacherClassProfile[],
  storage?: Pick<Storage, "setItem"> | null,
): void {
  try {
    const store = storage ?? defaultStorage();
    store?.setItem(PROFILES_KEY, JSON.stringify(normalizeTeacherClassProfiles(profiles ?? [])));
  } catch { /* quota / private mode: profiles are best-effort */ }
}

/** Auto-send toggle (ON by default, persisted). */
export function loadAutoSendEnabled(storage?: Pick<Storage, "getItem"> | null): boolean {
  try {
    const store = storage ?? defaultStorage();
    const raw = store?.getItem(AUTO_SEND_KEY);
    return raw === null || raw === undefined ? true : raw !== "0";
  } catch {
    return true;
  }
}

export function saveAutoSendEnabled(
  enabled: boolean,
  storage?: Pick<Storage, "setItem"> | null,
): void {
  try {
    const store = storage ?? defaultStorage();
    store?.setItem(AUTO_SEND_KEY, enabled ? "1" : "0");
  } catch { /* best-effort */ }
}

// ------------------------------------------------------------------ end-of-class cloud pipeline

export interface PendingClassNotePayload {
  class: string;
  teacher?: string;
  classification_confidence?: number;
  auto_sent: true;
  summary?: string;
  nodes?: ClassNoteNode[];
  teacher_profile?: TeacherClassProfile;
  text: string;
  seconds?: number;
  folder_id?: string;
  queued_at: string;
  /** Retry attempts already made against this payload (capped so poison payloads are discarded). */
  attempts?: number;
  /** Client-generated idempotency key so a retry after a lost response doesn't double-post. */
  client_id?: string;
}

export const MAX_PENDING_SEND_ATTEMPTS = 5;
const MAX_PENDING_PAYLOADS = 5;

/** Minimum classifier confidence before finishClassAndSendToCloud learns into a teacher profile (audit #524 #6). */
export const PROFILE_LEARN_CONFIDENCE = 0.5;

/** Transcript distiller shared by the end-of-class pipeline and the notes modal. */
export type DistillTranscriptFn = (transcript: string, opts: { model: string; className: string }) => Promise<string | { markdown: string; concepts?: string[] }>;

export interface EndOfClassInput {
  text: string;
  className?: string;
  /**
   * True only when `className` was typed/set by the user (or restored from the
   * last-class draft) — NOT when the sheet copied its own prediction into the
   * input. Callers that auto-fill the predicted class must pass false so the
   * profile-learn gate judges the classifier's confidence, not the copy
   * (audit #524 #6 / verify-r3 BUG:4). Defaults to true when className is set
   * (direct API callers pass an explicit class).
   */
  classNameExplicit?: boolean;
  teacher?: string;
  confirmedClass?: boolean;
  voice?: VoiceSignature | null;
  when?: Date;
  profiles?: TeacherClassProfile[];
  nodes?: ClassNoteNode[];
  courseContexts?: CourseContext[];
  classes?: string[];
  events?: CalEvent[];
  seconds?: number;
  folderId?: string;
  model?: string;
  /** Idempotency key (generated when omitted); a retry with the same key reuses the queued payload. */
  clientId?: string;
  apiFn?: ApiFn;
  onDistillTranscript?: DistillTranscriptFn;
  onProfilesChanged?: (profiles: TeacherClassProfile[]) => void;
  onNodesChanged?: (nodes: ClassNoteNode[]) => void;
  storage?: Pick<Storage, "getItem" | "setItem" | "removeItem"> | null;
}

export interface EndOfClassResult {
  ok: boolean;
  payload: PendingClassNotePayload;
  classification: ClassificationResult;
  profiles: TeacherClassProfile[];
  nodes: ClassNoteNode[];
  summary: string;
  distilled: boolean;
  queued: boolean;
  error?: string;
}

/** Offline Markdown summary (used when the free cloud model is unreachable). */
export function buildOfflineSummary(text: string, nodes: ClassNoteNode[], className = ""): string {
  const clean = (text ?? "").trim();
  const head = className.trim() ? `# ${className.trim()} — class notes` : "# Class notes";
  const firstSentences = clean
    ? clean.split(/(?<=[.!?])\s+/).slice(0, 3).join(" ").trim()
    : "";
  const lines = [head, "", "## Summary", "", firstSentences || "(No transcript captured.)", ""];
  let top = sortNodes(normalizeClassNoteNodes(nodes)).slice(0, 12);
  if (!top.length && clean) {
    // No nodes yet: surface the most frequent content tokens as concepts.
    const freq = new Map<string, number>();
    for (const tok of tokenizeForKeywords(clean)) freq.set(tok, (freq.get(tok) ?? 0) + 1);
    top = [...freq.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).slice(0, 12)
      .map(([label]) => ({ id: nodeIdFor(label, className), class_name: className, label, source: "transcript" as const }));
  }
  if (top.length) {
    lines.push("## Key Concepts", "");
    for (const n of top) lines.push(`- **${n.label}**${n.detail ? ` — ${n.detail}` : ""}`);
    lines.push("");
  }
  lines.push("## Action Items / Homework", "", "(Offline summary — check the transcript for assignments.)", "");
  return lines.join("\n");
}

type PendingStorage = Pick<Storage, "getItem" | "setItem" | "removeItem">;

function pendingStore(storage?: PendingStorage | Pick<Storage, "getItem"> | Pick<Storage, "setItem" | "removeItem"> | null) {
  return (storage ?? defaultStorage()) as PendingStorage | null;
}

function parsePendingPayload(r: Record<string, unknown>): PendingClassNotePayload | null {
  if (typeof r.text !== "string" || !r.text.trim()) return null;
  return {
    class: clampStr(r.class, 60),
    teacher: clampStr(r.teacher, 60) || undefined,
    classification_confidence: Number.isFinite(Number(r.classification_confidence)) ? Number(r.classification_confidence) : undefined,
    auto_sent: true,
    summary: typeof r.summary === "string" ? r.summary : undefined,
    nodes: normalizeClassNoteNodes(r.nodes ?? []),
    teacher_profile: normalizeTeacherClassProfiles(r.teacher_profile ? [r.teacher_profile] : [])[0],
    text: r.text,
    seconds: finiteNonNeg(r.seconds) || undefined,
    folder_id: clampStr(r.folder_id, 128) || undefined,
    queued_at: clampStr(r.queued_at, 40) || new Date().toISOString(),
    attempts: Math.max(0, Math.floor(finiteNonNeg(r.attempts))),
    client_id: clampStr(r.client_id, 80) || undefined,
  };
}

/** All queued unsent payloads (oldest first); tolerates the legacy single-object shape. */
export function loadPendingClassNotes(
  storage?: Pick<Storage, "getItem"> | null,
): PendingClassNotePayload[] {
  try {
    const raw = pendingStore(storage)?.getItem(PENDING_SEND_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as unknown;
    const list = Array.isArray(parsed) ? parsed : [parsed];
    const out: PendingClassNotePayload[] = [];
    for (const item of list) {
      const p = item && typeof item === "object" ? parsePendingPayload(item as Record<string, unknown>) : null;
      if (p) out.push(p);
    }
    return out.slice(0, MAX_PENDING_PAYLOADS);
  } catch {
    return [];
  }
}

/** Oldest queued payload, or null (back-compat single-payload accessor). */
export function loadPendingClassNote(
  storage?: Pick<Storage, "getItem"> | null,
): PendingClassNotePayload | null {
  return loadPendingClassNotes(storage)[0] ?? null;
}

function writePendingClassNotes(
  list: PendingClassNotePayload[],
  storage?: Pick<Storage, "setItem" | "removeItem"> | null,
): void {
  const store = pendingStore(storage);
  if (!store) return;
  try {
    if (!list.length) store.removeItem(PENDING_SEND_KEY);
    else store.setItem(PENDING_SEND_KEY, JSON.stringify(list.slice(0, MAX_PENDING_PAYLOADS)));
  } catch { /* best-effort: the transcript draft still survives */ }
}

/** Queue an unsent end-of-class payload (appended; replaces same client_id; oldest dropped past the cap). */
export function queuePendingClassNote(
  payload: PendingClassNotePayload,
  storage?: Pick<Storage, "getItem" | "setItem" | "removeItem"> | null,
): void {
  const list = loadPendingClassNotes(storage).filter((p) =>
    !(payload.client_id && p.client_id === payload.client_id));
  list.push(payload);
  writePendingClassNotes(list.slice(-MAX_PENDING_PAYLOADS), storage);
}

export function clearPendingClassNote(storage?: Pick<Storage, "getItem" | "setItem" | "removeItem"> | null): void {
  writePendingClassNotes([], storage);
}

/** Drop one queued payload (by client_id, or the oldest when omitted). */
export function discardPendingClassNote(
  clientId?: string,
  storage?: Pick<Storage, "getItem" | "setItem" | "removeItem"> | null,
): void {
  const list = loadPendingClassNotes(storage);
  const idx = clientId ? list.findIndex((p) => p.client_id === clientId) : 0;
  if (idx < 0) return;
  list.splice(idx, 1);
  writePendingClassNotes(list, storage);
}

/**
 * POST every queued payload; each success (or same client_id already sent)
 * clears its slot. Payloads that exhaust MAX_PENDING_SEND_ATTEMPTS are
 * discarded so a poison payload can't retry forever. Returns how many sent.
 */
export async function retryPendingClassNotes(
  apiFn: ApiFn = api,
  storage?: Pick<Storage, "getItem" | "setItem" | "removeItem"> | null,
): Promise<number> {
  let sent = 0;
  // Work on a mutable copy tracked BY INDEX: legacy payloads have no
  // client_id, and `p === payload` is always false after JSON.parse, so the
  // old reference-equality update never incremented their attempts (infinite
  // retry loop). Index tracking makes legacy entries respect the cap too.
  const working = loadPendingClassNotes(storage);
  let i = 0;
  while (i < working.length) {
    const payload = working[i];
    try {
      await apiFn("/api/class-notes", payload);
      working.splice(i, 1);
      sent++;
      // do not advance i: the next payload shifted into this slot
    } catch {
      const attempts = (payload.attempts ?? 0) + 1;
      if (attempts >= MAX_PENDING_SEND_ATTEMPTS) {
        working.splice(i, 1);
      } else {
        working[i] = { ...payload, attempts };
        i++;
      }
    }
    writePendingClassNotes(working, storage);
  }
  return sent;
}

/** POST the oldest queued payload; clears it on success. */
export async function retryPendingClassNote(
  apiFn: ApiFn = api,
  storage?: Pick<Storage, "getItem" | "setItem" | "removeItem"> | null,
): Promise<boolean> {
  const payload = loadPendingClassNote(storage);
  if (!payload) return false;
  try {
    await apiFn("/api/class-notes", payload);
  } catch {
    const attempts = (payload.attempts ?? 0) + 1;
    if (attempts >= MAX_PENDING_SEND_ATTEMPTS) discardPendingClassNote(payload.client_id, storage);
    else {
      const list = loadPendingClassNotes(storage).map((p, i) => (i === 0 ? { ...p, attempts } : p));
      writePendingClassNotes(list, storage);
    }
    throw new Error(`Couldn't send the queued class notes (attempt ${attempts} of ${MAX_PENDING_SEND_ATTEMPTS}).`);
  }
  discardPendingClassNote(payload.client_id, storage);
  return true;
}
/**
 * End-of-class pipeline: classify (when the class is blank), distill with the
 * free cloud model (offline node summary on failure), learn into profiles +
 * nodes, then POST /api/class-notes with auto_sent. On cloud failure the
 * payload is queued in localStorage for one-click retry — never lost.
 */
export async function finishClassAndSendToCloud(input: EndOfClassInput): Promise<EndOfClassResult> {
  const apiFn = input.apiFn ?? api;
  const storage = input.storage ?? null;
  const when = input.when ?? new Date();
  const text = (input.text ?? "").trim();
  const profiles = normalizeTeacherClassProfiles(input.profiles ?? []);
  const nodes = normalizeClassNoteNodes(input.nodes ?? []);

  let className = (input.className ?? "").trim();
  let teacher = (input.teacher ?? "").trim();
  let classification: ClassificationResult;
  // A non-explicit className (the sheet copied its own prediction into the input)
  // must be judged by the classifier's real confidence, not the synthetic
  // explicit-class confidence below (verify-r3 BUG:4).
  const nonExplicitClass = Boolean(className) && input.classNameExplicit === false;
  if (className && !nonExplicitClass) {
    const match = profiles.find((p) => p.class_name.toLowerCase() === className.toLowerCase());
    classification = {
      className,
      teacher: teacher || match?.teacher || "",
      confidence: match ? Math.min(0.95, 0.4 + 0.1 * Math.min(5, match.note_count || 0)) : 0.5,
      reasons: match ? ["class already set"] : [],
      candidates: [{ className, teacher: teacher || match?.teacher || "", score: 1 }],
    };
    if (!teacher && match?.teacher) teacher = match.teacher;
  } else {
    classification = classifyTeacherClass({
      text, voice: input.voice ?? null, when, profiles, nodes,
      courseContexts: input.courseContexts ?? [], classes: input.classes ?? [], events: input.events ?? [],
    });
    // Keep the caller's (possibly predicted) label as the display class, but judge
    // learning by the classifier's confidence for that same class.
    className = nonExplicitClass ? className : classification.className;
    teacher = teacher || classification.teacher;
  }

  let summary = "";
  let distilled = false;
  let distillNodes: ClassNoteNode[] = [];
  if (text) {
    try {
      const result = input.onDistillTranscript
        ? await input.onDistillTranscript(text, { model: input.model ?? "", className })
        : await distillTranscriptWithModel(text, input.model ?? "", className, apiFn);
      summary = (typeof result === "string" ? result : result.markdown).trim();
      distilled = summary.length > 0;
      distillNodes = typeof result === "string"
        ? nodesFromMarkdown(summary, className)
        : (nodesFromDistill(result, className).length ? nodesFromDistill(result, className) : nodesFromMarkdown(summary, className));
    } catch {
      summary = "";
      distilled = false;
    }
  }
  if (!summary) summary = buildOfflineSummary(text, nodes, className);

  const mergedNodes = mergeClassNoteNodes(nodes, distillNodes.length ? distillNodes : extractNodesFromText(text, nodes, className, when.toISOString()));
  if (!distilled) summary = buildOfflineSummary(text, mergedNodes, className);
  // Confidence gate (audit #524 #6 / verify-r3 BUG:4): a low-confidence
  // auto-classification must not train the teacher profile — learning
  // keywords/hours/voice from a guess poisons the wrong class permanently.
  // Learn only when the class was confirmed by the user, explicitly set by the
  // user (classNameExplicit — the sheet copies its own prediction into the class
  // input, so a bare className proves nothing), the classifier is confident
  // enough, or a course context for the class matched the text (real syllabus
  // evidence, not a bare classes[] name — cold-start confidence is
  // evidence-capped low by design). Otherwise keep the prior profiles untouched
  // (the payload still carries the best-guess class label, just no learned
  // teacher_profile).
  const confirmed = input.confirmedClass === true;
  const explicitClass = input.classNameExplicit === false
    ? false
    : Boolean((input.className ?? "").trim());
  const contextMatched = classification.reasons.some((r) => /syllabus\/unit/.test(r))
    || (input.courseContexts ?? []).some((c) => c.course.trim().toLowerCase() === className.trim().toLowerCase()
      && tokenizeForKeywords(text).some((tok) => courseKeywordSet(c).has(tok)));
  const learnable = confirmed || explicitClass || contextMatched
    || classification.confidence >= PROFILE_LEARN_CONFIDENCE;
  const learned = className && learnable
    ? updateTeacherClassProfile(profiles, {
        className, teacher: teacher || undefined, text, nodes: mergedNodes,
        voice: input.voice ?? null, when, confirmed,
      })
    : profiles;
  const teacherProfile = className && learnable
    ? learned.find((p) => p.class_name.toLowerCase() === className.toLowerCase())
    : undefined;

  const payload: PendingClassNotePayload = {
    class: className,
    ...(teacher ? { teacher } : {}),
    classification_confidence: classification.confidence,
    auto_sent: true,
    ...(summary ? { summary } : {}),
    ...(mergedNodes.length ? { nodes: mergedNodes } : {}),
    ...(teacherProfile ? { teacher_profile: teacherProfile } : {}),
    text,
    ...(input.seconds && input.seconds > 0 ? { seconds: Math.round(input.seconds) } : {}),
    ...(input.folderId ? { folder_id: input.folderId } : {}),
    queued_at: when.toISOString(),
    client_id: input.clientId || `cn-${when.getTime()}-${Math.random().toString(36).slice(2, 10)}`,
  };

  try { input.onNodesChanged?.(mergedNodes); } catch { /* best-effort */ }
  // Persist learned profiles only once the cloud POST succeeds (or when the class
  // was confirmed — the student vouched for it, so learning stands even offline).
  // A rejected/queued send must not leave a poisoned profile behind (#524 #6).
  const persistProfiles = () => {
    try { input.onProfilesChanged?.(learned); } catch { /* best-effort */ }
    saveTeacherProfiles(learned, storage);
  };

  try {
    await apiFn("/api/class-notes", payload);
    persistProfiles();
    discardPendingClassNote(payload.client_id, storage);
    return { ok: true, payload, classification, profiles: learned, nodes: mergedNodes, summary, distilled, queued: false };
  } catch (e) {
    if (confirmed) persistProfiles();
    queuePendingClassNote(payload, storage);
    return {
      // Return the PRIOR profiles on failure (unless confirmed, where persistProfiles
      // already stored the learned ones): callers assign result.profiles back into
      // their session state, and handing back unlearned-but-unpersisted profiles
      // would let the next finish in the same session learn on top of a guess
      // (verify-r3 RISK:8).
      ok: false, payload, classification, profiles: confirmed ? learned : profiles, nodes: mergedNodes, summary, distilled,
      queued: true, error: (e as Error).message,
    };
  }
}

/** Cap on reservoir-retained voiced frames across a whole class (not just the last second). */
export const MAX_VOICED_FRAMES = 2000;

/**
 * Reservoir-sample one voiced frame into `reservoir` (Algorithm R): keeps a
 * uniform sample of up to `cap` frames over the ENTIRE stream instead of only
 * the most recent frames. `seen` is the running count of voiced frames.
 * `rand` is injectable for tests. Returns the new seen count.
 */
export function reservoirAddFrame(
  reservoir: VoiceSignature[], seen: number, frame: VoiceSignature,
  cap = MAX_VOICED_FRAMES, rand: () => number = Math.random,
): number {
  const n = seen + 1;
  const c = Math.max(1, Math.floor(cap));
  if (reservoir.length < c) reservoir.push(frame);
  else {
    const j = Math.floor(rand() * n);
    if (j < c) reservoir[j] = frame;
  }
  return n;
}

/** Decimated running average over reservoir frames (sample-weighted merge). */
export function reservoirVoiceSignature(frames: VoiceSignature[]): VoiceSignature | null {
  let acc: VoiceSignature | undefined;
  for (const f of frames) acc = mergeVoiceSignatures(acc, f);
  return acc ?? null;
}

/** Live mic level via AudioContext + AnalyserNode; silently inert where unsupported (tests, old browsers). */
export class AudioLevelMeter {
  private ctx: AudioContext | null = null;
  private analyser: AnalyserNode | null = null;
  private source: MediaStreamAudioSourceNode | null = null;
  private raf = 0;
  private timer: ReturnType<typeof setInterval> | null = null;
  private running = false;
  private generation = 0;
  private voiceFrames: VoiceSignature[] = [];
  private voiceFramesSeen = 0;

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
      // 1024 (not 256): ~21ms frames at 48kHz give a usable spectrum/ZCR and
      // don't pass constant mic noise as voiced at 60fps.
      this.analyser.fftSize = 1024;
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

  /**
   * One live voice sample from the analyser (spectral centroid + ZCR over a
   * voiced frame). Returns null when detached, silent, or unsupported.
   * Samples accumulate internally; call `voiceSignature()` for the average.
   */
  sampleVoice(): VoiceSignature | null {
    if (!this.analyser || !this.ctx) return null;
    try {
      const time = new Float32Array(this.analyser.fftSize);
      this.analyser.getFloatTimeDomainData(time);
      const sig = voiceSignatureFromSamples(time, this.ctx.sampleRate, this.analyser.fftSize);
      if (sig) {
        // Reservoir-sample across the ENTIRE class (cap 2000), not just the
        // last ~1s (60 frames) which is usually silence/rustling before Stop.
        this.voiceFramesSeen = reservoirAddFrame(this.voiceFrames, this.voiceFramesSeen, sig);
      }
      return sig;
    } catch {
      return null;
    }
  }

  /** Average of the live voice samples gathered so far this session. */
  voiceSignature(): VoiceSignature | null {
    return reservoirVoiceSignature(this.voiceFrames);
  }

  /** Number of reservoir-retained voiced frames (diagnostics/tests). */
  get voicedFrameCount(): number { return this.voiceFrames.length; }

  start(onLevel: (level: number) => void): void {
    this.stopLoop();
    if (!this.analyser) return;
    this.running = true;
    const tick = () => {
      if (!this.running) return;
      onLevel(this.level());
      this.sampleVoice();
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
    this.voiceFrames = [];
    this.voiceFramesSeen = 0;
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

/** MIME candidates in preference order; Safari only supports audio/mp4, Chrome prefers webm/opus. */
export const RECORDER_MIME_CANDIDATES = ["audio/mp4", "audio/webm;codecs=opus", "audio/webm", "audio/ogg;codecs=opus", "audio/ogg"] as const;

/** First candidate the browser's MediaRecorder actually supports (isTypeSupported), or "" for "no options". */
export function pickRecorderMimeType(
  isSupported: ((mime: string) => boolean) | undefined,
  userAgent = typeof navigator !== "undefined" ? navigator.userAgent : "",
): string {
  if (isSupported) {
    for (const m of RECORDER_MIME_CANDIDATES) { try { if (isSupported(m)) return m; } catch { /* keep probing */ } }
    return "";
  }
  // No isTypeSupported (very old Safari): guess from UA — Safari records MP4.
  return /Safari/.test(userAgent) && !/Chrome|Chromium|CriOS|FxiOS/.test(userAgent) ? "audio/mp4" : "";
}

/**
 * Infer a chunk's real container from its MIME type (blob.type || recorder
 * mimeType). Safari often reports "" — then fall back to UA (Safari => mp4).
 * Returns the extension + canonical type so Whisper gets a correctly-named file.
 */
export function inferAudioFileInfo(
  mimeType: string,
  userAgent = typeof navigator !== "undefined" ? navigator.userAgent : "",
): { ext: string; type: string } {
  const t = (mimeType || "").toLowerCase();
  if (t.includes("mp4") || t.includes("aac") || t.includes("m4a") || t.includes("x-m4a")) return { ext: "m4a", type: "audio/mp4" };
  if (t.includes("ogg")) return { ext: "ogg", type: "audio/ogg" };
  if (t.includes("wav")) return { ext: "wav", type: "audio/wav" };
  if (t.includes("mpeg") || t.includes("mp3")) return { ext: "mp3", type: "audio/mpeg" };
  if (t.includes("webm")) return { ext: "webm", type: "audio/webm" };
  if (t.includes("flac")) return { ext: "flac", type: "audio/flac" };
  // Empty/unknown (Safari): Safari's MediaRecorder produces MP4/AAC.
  if (/Safari/.test(userAgent) && !/Chrome|Chromium|CriOS|FxiOS/.test(userAgent)) return { ext: "m4a", type: "audio/mp4" };
  return { ext: "webm", type: "audio/webm" };
}

/** Wrap raw recorder parts in a Blob whose type reflects the recorder's actual mimeType (never ""). */
export function chunkBlobFromParts(parts: Blob[], recorderMimeType: string, userAgent?: string): Blob {
  const info = inferAudioFileInfo(recorderMimeType || parts[0]?.type || "", userAgent);
  return new Blob(parts, { type: info.type });
}

/** Filename for a chunk/upload blob, inferred from blob.type when it has no File name. */
export function audioBlobFilename(b: Blob, base: string): string {
  const named = b as File;
  if (typeof named.name === "string" && named.name) return named.name;
  return `${base}.${inferAudioFileInfo(b.type || "").ext}`;
}

/**
 * Filename for one numbered audio-backup part (audit #524 #3). Each ChunkRecorder
 * piece is a standalone recording, so parts upload as separate files — concatenating
 * them into one Blob makes an unplayable MP4 on Safari (the moov atom describes only
 * the first chunk). A single part keeps the plain `recording.<ext>` name.
 */
export function audioPartFilename(b: Blob, partIndex?: number, partCount?: number): string {
  const base = audioBlobFilename(b, "recording");
  if (partIndex == null || !partCount || partCount <= 1) return base;
  const dot = base.lastIndexOf(".");
  const stem = dot > 0 ? base.slice(0, dot) : base;
  const ext = dot > 0 ? base.slice(dot) : "";
  return `${stem}-part${pad(partIndex + 1)}${ext}`;
}

/**
 * Upload every recorded chunk as its own numbered audio part (audit #524 #3) —
 * never one concatenated Blob. Returns the uploaded names; throws on the first
 * failed part so the caller can warn (earlier parts may already be saved).
 */
export async function uploadClassAudioParts(
  chunks: Blob[],
  className: string,
  folderId = "",
  upload: (b: Blob, className: string, folderId: string, partIndex: number, partCount: number) => Promise<{ name: string; url: string }> = uploadClassAudioBlob,
): Promise<string[]> {
  const names: string[] = [];
  for (let i = 0; i < chunks.length; i++) {
    const r = await upload(chunks[i], className, folderId, i, chunks.length);
    names.push(r.name);
  }
  return names;
}

/** Keeps listening until stopped: browsers end a session after silence, so it restarts itself. */
export class Dictation {
  private rec: Rec | null = null;
  private on = false;
  private starting = false;
  /** Latched fatal error: Safari fires onend after onerror; don't fire onStop twice / auto-finish. */
  private fatalError = "";
  private stopNotified = false;
  private restartCount = 0;
  private restartTimer: ReturnType<typeof setTimeout> | null = null;
  private stoppedPromise: Promise<void> | null = null;
  private resolveStopped: (() => void) | null = null;
  private stoppedTimer: ReturnType<typeof setTimeout> | null = null;
  /** Bumped on every start/stop cycle; stale recognizer callbacks check it. */
  private generation = 0;
  constructor(
    private onFinal: (t: string) => void,
    private onInterim: (t: string) => void,
    private onStop: (err?: string) => void,
    private getLang: () => string = () => "",
  ) {}

  private notifyStop(err?: string): void {
    if (this.stopNotified) return;
    this.stopNotified = true;
    if (err) this.fatalError = err;
    if (this.stoppedTimer) { clearTimeout(this.stoppedTimer); this.stoppedTimer = null; }
    try { this.onStop(err); } finally { this.resolveStopped?.(); this.resolveStopped = null; this.stoppedPromise = null; }
  }

  start(): void {
    if (this.on || this.starting) return;
    this.starting = true;
    const gen = ++this.generation;
    this.fatalError = "";
    this.stopNotified = false;
    this.restartCount = 0;
    this.stoppedPromise = null;
    this.resolveStopped = null;
    if (this.stoppedTimer) { clearTimeout(this.stoppedTimer); this.stoppedTimer = null; }
    const w = window as unknown as Record<string, new () => Rec>;
    const Ctor = w.SpeechRecognition ?? w.webkitSpeechRecognition;
    if (!Ctor) { this.starting = false; this.notifyStop("Speech recognition needs Chrome, Edge or Safari."); return; }
    this.on = true;
    const makeRec = (): Rec => {
      const rec = new Ctor();
      rec.lang = this.getLang() || navigator.language || "en-US";
      rec.continuous = true;
      rec.interimResults = true;
      rec.onresult = (e) => {
        if (gen !== this.generation) return; // stale recognizer from a prior session
        this.restartCount = 0;
        let interim = "";
        for (let i = e.resultIndex; i < e.results.length; i++) {
          const r = e.results[i];
          if (r.isFinal) this.onFinal(r[0].transcript.trim()); else interim += r[0].transcript;
        }
        this.onInterim(interim.trim());
      };
      rec.onerror = (e) => {
        if (gen !== this.generation) return; // stale recognizer from a prior session
        if (e.error === "no-speech" || e.error === "aborted") return; // onend restarts (with backoff)
        if (!this.on || this.fatalError) return; // already stopped cleanly; ignore trailing events
        this.on = false; this.starting = false;
        if (this.restartTimer) { clearTimeout(this.restartTimer); this.restartTimer = null; }
        // Latch BEFORE notifying so Safari's following onend cannot re-fire onStop/finishClass.
        this.notifyStop(e.error === "not-allowed" || e.error === "service-not-allowed"
          ? "Microphone permission was denied."
          : `Voice error: ${e.error}`);
      };
      rec.onend = () => {
        if (gen !== this.generation) return; // stale recognizer: must not restart/notify the new session
        this.onInterim("");
        this.starting = false;
        if (this.fatalError || this.stopNotified) return; // latched: no second onStop
        if (!this.on) { this.notifyStop(); return; }
        // Restart with exponential backoff on a FRESH recognizer (Safari tight-loops otherwise).
        this.restartCount++;
        const delay = Math.min(2000, 150 * 2 ** Math.min(4, this.restartCount - 1));
        if (this.restartTimer) clearTimeout(this.restartTimer);
        this.restartTimer = setTimeout(() => {
          this.restartTimer = null;
          if (gen !== this.generation || !this.on || this.fatalError) return;
          try {
            const fresh = makeRec();
            this.rec = fresh;
            fresh.start();
            this.starting = false;
          } catch {
            this.on = false;
            this.notifyStop("Voice error: could not start recognition.");
          }
        }, delay);
      };
      return rec;
    };
    const rec = makeRec();
    this.rec = rec;
    try { rec.start(); this.starting = false; } catch { this.starting = false; this.on = false; this.notifyStop("Voice error: could not start recognition."); }
  }

  stop(): void {
    // NOTE: generation is bumped in start() (not here) so this session's own
    // trailing onend can still settle via notifyStop, while a late onend from
    // a PREVIOUS session (gen mismatch after a new start) is ignored.
    this.on = false;
    this.starting = false;
    if (this.restartTimer) { clearTimeout(this.restartTimer); this.restartTimer = null; }
    try { this.rec?.stop(); } catch { /* already stopped */ }
    // No recognizer / already notified: settle any stopAndFlush waiter now.
    if (!this.rec || this.stopNotified) this.notifyStop();
  }

  /** Resolves once onend/onStop has settled (or immediately if not listening). */
  stopAndFlush(): Promise<void> {
    if (!this.on && !this.rec) return Promise.resolve();
    if (!this.stoppedPromise) {
      this.stoppedPromise = new Promise<void>((resolve) => { this.resolveStopped = resolve; });
      // Safety: never hang Save/Finish forever if onend never fires. On expiry
      // latch stopNotified (via notifyStop) so a late onend cannot restart or
      // re-notify; the generation guard in onend/onerror covers a new session.
      const p = this.stoppedPromise;
      this.stoppedTimer = setTimeout(() => {
        this.stoppedTimer = null;
        if (this.stoppedPromise === p) {
          this.on = false;
          this.notifyStop();
        }
      }, 3000);
    }
    this.stop();
    // If notifyStop already fired (fatal latch), resolve right away.
    if (this.stopNotified) {
      if (this.stoppedTimer) { clearTimeout(this.stoppedTimer); this.stoppedTimer = null; }
      this.resolveStopped?.(); this.resolveStopped = null; this.stoppedPromise = null;
    }
    return this.stoppedPromise ?? Promise.resolve();
  }

  get listening(): boolean { return this.on; }
  get isStarting(): boolean { return this.starting; }
  get error(): string { return this.fatalError; }
}

/** Records the mic in standalone pieces (a new MediaRecorder per piece, so each file plays on its own). */
export class ChunkRecorder {
  private stream: MediaStream | null = null;
  private rec: MediaRecorder | null = null;
  private on = false;
  private starting = false;
  private generation = 0;
  private timer = 0;
  /** Serializes stop: resolves after the final chunk's onstop has been delivered. */
  private stoppingPromise: Promise<void> | null = null;
  private resolveStopping: (() => void) | null = null;
  private stoppingTimer: ReturnType<typeof setTimeout> | null = null;
  private stopNotified = false;
  private startPromise: Promise<void> | null = null;
  constructor(
    private onChunk: (b: Blob) => void,
    private onStop: (err?: string) => void,
    private chunkMs = DEFAULT_CHUNK_MS,
    private onStream?: (stream: MediaStream) => void,
  ) {}

  /** Length of the next pieces (30s / 60s / 3m); the piece in flight keeps its length. */
  setChunkMs(ms: number): void { this.chunkMs = normalizeChunkMs(ms); }
  get chunkMsValue(): number { return this.chunkMs; }

  private notifyStop(err?: string): void {
    if (this.stopNotified) return;
    this.stopNotified = true;
    if (this.stoppingTimer) { clearTimeout(this.stoppingTimer); this.stoppingTimer = null; }
    try { this.onStop(err); } finally { this.resolveStopping?.(); this.resolveStopping = null; this.stoppingPromise = null; }
  }

  private cleanupStream(): void {
    clearTimeout(this.timer);
    try { this.stream?.getTracks().forEach((t) => t.stop()); } catch { /* already gone */ }
    this.stream = null;
    this.rec = null;
  }

  async start(): Promise<void> {
    // Serialize against an in-flight stop: a quick Pause->Resume must never
    // spawn a 2nd concurrent recorder/stream before r.onstop finishes.
    if (this.stoppingPromise) { try { await this.stoppingPromise; } catch { /* settled below */ } }
    if (this.on || this.starting) return this.startPromise ?? Promise.resolve();
    this.starting = true;
    this.stopNotified = false;
    this.stoppingPromise = null;
    this.resolveStopping = null;
    const gen = ++this.generation;
    const run = (async () => {
      let stream: MediaStream;
      try { stream = await navigator.mediaDevices.getUserMedia({ audio: true }); }
      catch {
        if (gen === this.generation) { this.starting = false; this.notifyStop("Microphone permission was denied."); }
        return;
      }
      // stop() (or a newer start) during the permission prompt cancels this start:
      // release the mic immediately instead of orphaning a live recorder.
      if (gen !== this.generation) {
        stream.getTracks().forEach((t) => t.stop());
        return;
      }
      this.starting = false;
      this.stream = stream;
      this.on = true;
      try { this.onStream?.(stream); } catch { /* meter attach is best-effort */ }
      this.next();
    })();
    this.startPromise = run;
    try { await run; } finally { if (this.startPromise === run) this.startPromise = null; }
  }

  private makeRecorder(): MediaRecorder | null {
    if (!this.stream) return null;
    const MR = (globalThis as unknown as { MediaRecorder?: typeof MediaRecorder }).MediaRecorder;
    if (!MR) return null;
    const isSupported = typeof MR.isTypeSupported === "function"
      ? (m: string) => MR.isTypeSupported(m) : undefined;
    const mime = pickRecorderMimeType(isSupported);
    const attempts: Array<() => MediaRecorder> = [];
    if (mime) attempts.push(() => new MR(this.stream!, { mimeType: mime, audioBitsPerSecond: 24000 }));
    attempts.push(() => new MR(this.stream!, { audioBitsPerSecond: 24000 }));
    attempts.push(() => new MR(this.stream!)); // bare: Safari rejects bitrate/mimeType options
    let lastErr: unknown = null;
    for (const attempt of attempts) {
      try { return attempt(); } catch (e) { lastErr = e; }
    }
    void lastErr;
    return null;
  }

  private next(): void {
    if (!this.stream || !this.on) return;
    const r = this.makeRecorder();
    if (!r) {
      // Total failure: stop tracks & report cleanly instead of leaking the mic.
      this.on = false;
      this.cleanupStream();
      this.notifyStop("Recording isn't supported in this browser (try Chrome, Edge or Safari with microphone access).");
      return;
    }
    const parts: Blob[] = [];
    const gen = this.generation;
    r.ondataavailable = (e) => { if (e.data?.size) parts.push(e.data); };
    r.onerror = () => {
      if (parts.length) { try { this.onChunk(chunkBlobFromParts(parts, r.mimeType || "")); } catch { /* ignore */ } }
      // Superseded by a newer start cycle: don't tear down the new stream.
      if (gen !== this.generation && this.on) return;
      this.on = false;
      clearTimeout(this.timer);
      this.cleanupStream();
      this.notifyStop("Recording failed (microphone error).");
    };
    r.onstop = () => {
      if (parts.length) this.onChunk(chunkBlobFromParts(parts, r.mimeType || ""));
      // Continue recording only if this cycle is still current and wanted.
      if (this.on && gen === this.generation) { this.next(); return; }
      // Superseded by a newer start (on=true, gen changed): leave its stream alone.
      if (this.on && gen !== this.generation) return;
      // Stopping (stop() bumped generation, so gen mismatch is expected here):
      // tear down and settle any stopAndFlush() waiter.
      this.cleanupStream();
      this.notifyStop();
    };
    this.rec = r;
    try { r.start(); } catch {
      this.on = false;
      this.cleanupStream();
      this.notifyStop("Recording failed to start (try Chrome, Edge or Safari).");
      return;
    }
    const timerTarget = r;
    const setT = typeof window !== "undefined" ? window.setTimeout.bind(window) : setTimeout;
    this.timer = setT(() => { try { if (timerTarget.state === "recording") timerTarget.stop(); } catch { /* already stopped */ } }, this.chunkMs) as unknown as number;
  }

  stop(): void {
    this.generation++; // cancels any in-flight start() still awaiting getUserMedia
    this.on = false;
    this.starting = false;
    clearTimeout(this.timer);
    try { if (this.rec?.state === "recording") this.rec.stop(); } catch { /* already stopped */ }
    // If nothing was recording, settle immediately.
    if (!this.rec) this.notifyStop();
  }

  /**
   * Stop and resolve only AFTER the final chunk's onstop has pushed its blob
   * via onChunk — so Save/Finish can drain knowing the tail chunk is queued.
   */
  stopAndFlush(): Promise<void> {
    if (this.stoppingPromise) return this.stoppingPromise;
    if (!this.on && !this.rec && !this.starting) return Promise.resolve();
    this.stoppingPromise = new Promise<void>((resolve) => { this.resolveStopping = resolve; });
    const p = this.stoppingPromise;
    this.stop();
    if (this.stopNotified) { this.resolveStopping?.(); this.resolveStopping = null; this.stoppingPromise = null; if (this.stoppingTimer) { clearTimeout(this.stoppingTimer); this.stoppingTimer = null; } return Promise.resolve(); }
    // Safety timeout: a wedged recorder must not deadlock Save/Finish.
    this.stoppingTimer = setTimeout(() => {
      this.stoppingTimer = null;
      if (this.stoppingPromise === p) {
        this.cleanupStream();
        this.notifyStop();
      }
    }, 5000);
    return p;
  }

  get listening(): boolean { return this.on; }
  get isStarting(): boolean { return this.starting; }
}

/** POST with an abort timeout so a stalled relay can't wedge the chunk drain forever. */
async function fetchWithTimeout(url: string, init: RequestInit, timeoutMs = 90_000): Promise<Response> {
  const ctrl = typeof AbortController !== "undefined" ? new AbortController() : null;
  const timer = ctrl ? setTimeout(() => ctrl.abort(), timeoutMs) : null;
  try {
    return await fetch(url, ctrl ? { ...init, signal: ctrl.signal } : init);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export async function transcribeAudioBlob(b: Blob, prompt: string, language = ""): Promise<string> {
  const fd = new FormData();
  const name = audioBlobFilename(b, "chunk");
  fd.append("file", b, name);
  fd.append("prompt", prompt);
  if (language) fd.append("language", language);
  const t = typeof localStorage !== "undefined" ? localStorage.getItem("relay_token") : null;
  const r = await fetchWithTimeout("/api/class-notes/transcribe", { method: "POST", credentials: "same-origin", body: fd, headers: t ? { "X-Relay-Token": t } : {} });
  const j = await r.json().catch(() => ({})) as { text?: string; error?: string };
  if (!r.ok) throw new Error(j.error ?? `transcriber ${r.status}`);
  return j.text ?? "";
}

/** Upload raw lecture audio next to the transcript in Google Drive when backup is enabled. */
export async function uploadClassAudioBlob(
  b: Blob,
  className: string,
  folderId = "",
  partIndex?: number,
  partCount?: number,
): Promise<{ name: string; url: string }> {
  const fd = new FormData();
  const name = audioPartFilename(b, partIndex, partCount);
  fd.append("file", b, name);
  fd.append("class", className || "Class");
  if (folderId) fd.append("folder_id", folderId);
  const t = typeof localStorage !== "undefined" ? localStorage.getItem("relay_token") : null;
  const r = await fetchWithTimeout("/api/class-notes/audio", { method: "POST", credentials: "same-origin", body: fd, headers: t ? { "X-Relay-Token": t } : {} });
  const j = await r.json().catch(() => ({})) as { name?: string; url?: string; error?: string };
  if (!r.ok) throw new Error(j.error ?? `audio upload ${r.status}`);
  return { name: j.name ?? name, url: j.url ?? "" };
}

// ------------------------------------------------------------------ modal

export interface ClassNotesDeps {
  /** Add the homework extracted by Summarize & Extract HW as real tasks (wired in main.ts). */
  onAddTasks?: (tasks: ExtractedTask[]) => void | Promise<void>;
  /** Custom distillation; defaults to /api/llm/models + /api/llm/chat via the relay. May also return structured concepts. */
  onDistillTranscript?: DistillTranscriptFn;
  apiFn?: ApiFn;
  /** Graph-primed + persisted nodes for this session (wired in main.ts); merged with server nodes. */
  initialNodes?: ClassNoteNode[];
  /** Persist merged session nodes back into shared State (wired in main.ts via store.update). */
  onNodesChanged?: (nodes: ClassNoteNode[]) => void;
  /** Learned teacher/class profiles (wired in main.ts from State.teacher_profiles); merged with localStorage/server profiles. */
  initialProfiles?: TeacherClassProfile[];
  /** Persist learned profiles back into shared State (wired in main.ts via store.update). */
  onProfilesChanged?: (profiles: TeacherClassProfile[]) => void;
  /** Syllabus/teacher/unit snapshots per course (wired in main.ts from State.course_contexts) for classification. */
  initialCourseContexts?: CourseContext[];
  /** Calendar events used for schedule matching in classification (wired in main.ts). */
  initialEvents?: CalEvent[];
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
  const keep = () => {
    if (typeof localStorage !== "undefined") localStorage.setItem(DRAFT, text.value);
    // Editing after a successful finish starts a fresh send (new client_id).
    if (finishDoneForText && finishDoneForText !== text.value) {
      finishDoneForText = "";
      finishClientId = "";
      finishBtn.disabled = false;
    }
  };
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
  const whisperPrompt = () => {
    const base = buildWhisperPrompt({ nodes: nodesForClass(sessionNodes, cls.value.trim()), className: cls.value.trim(), transcript: text.value });
    if (!isChineseClass(cls.value.trim())) return base;
    const hint = "中文/English mixed lecture; keep 汉字 in simplified Chinese and English in English.";
    return base ? `${hint} ${base}`.slice(0, WHISPER_PROMPT_MAX) : hint;
  };
  const learnFromText = (chunkText: string) => {
    if (!chunkText.trim()) return;
    sessionNodes = extractNodesFromText(chunkText, sessionNodes, cls.value.trim());
    persistNodes();
  };
  cls.addEventListener("change", renderNodes);
  renderNodes();

  // Learned teacher/class profiles + syllabus contexts (seeded from deps, server status, localStorage).
  let sessionProfiles: TeacherClassProfile[] = normalizeTeacherClassProfiles([
    ...loadTeacherProfiles(),
    ...(deps?.initialProfiles ?? []),
    ...(status?.teacherProfiles ?? []),
  ]);
  const courseContexts: CourseContext[] = deps?.initialCourseContexts ?? status?.courseContexts ?? [];
  const calEvents: CalEvent[] = deps?.initialEvents ?? [];
  let autoSendOn = loadAutoSendEnabled();
  let finishing = false;
  let sending = false;
  let finishClientId = "";
  let finishDoneForText = "";
  let sheetClosed = false;
  let autoSuppressed = false;
  let capturedVoice: VoiceSignature | null = null;
  let finishClass: () => Promise<void> = async () => undefined;
  let prediction: ClassificationResult | null = null;
  let predictionConfirmed = false;
  // Whether cls.value was typed/restored by the user vs copied from our own
  // prediction — only the former counts as an explicit class for the
  // profile-learn gate (verify-r3 BUG:4). Restored from LAST_CLASS at open = user-set.
  let classExplicit = Boolean(cls.value.trim());

  const teacherInput = h("input", {
    class: "class-notes-teacher-input",
    placeholder: "Teacher (optional)",
    "aria-label": "Teacher name",
  }) as HTMLInputElement;
  const predictChip = h("div", { class: "class-notes-predict muted small", hidden: true }) as HTMLDivElement;
  const predictConfirmBtn = h("button", { type: "button", class: "btn sm class-notes-predict-confirm-btn" }, "Confirm") as HTMLButtonElement;
  const predictSwitchBtn = h("button", { type: "button", class: "btn sm class-notes-predict-switch-btn" }, "Switch") as HTMLButtonElement;
  const renderPrediction = () => {
    if (!prediction?.className) { predictChip.hidden = true; predictChip.replaceChildren(); return; }
    const label = prediction.teacher ? `${prediction.className} — ${prediction.teacher}` : prediction.className;
    predictChip.hidden = false;
    predictChip.replaceChildren(
      h("span", { class: "class-notes-predict-text" },
        `Looks like ${label} (${Math.round(prediction.confidence * 100)}%)${prediction.reasons.length ? ` — ${prediction.reasons.join("; ")}` : ""}`),
      " ", predictConfirmBtn, " ", predictSwitchBtn);
  };
  predictConfirmBtn.onclick = () => {
    if (!prediction?.className) return;
    predictionConfirmed = true;
    sessionProfiles = updateTeacherClassProfile(sessionProfiles, {
      className: prediction.className, teacher: prediction.teacher || undefined,
      text: text.value, nodes: sessionNodes, voice: capturedVoice, confirmed: true,
    });
    saveTeacherProfiles(sessionProfiles);
    try { deps?.onProfilesChanged?.(sessionProfiles); } catch { /* best-effort */ }
    toast(`Confirmed ${prediction.className} — profile updated.`, "ok");
  };
  predictSwitchBtn.onclick = () => {
    if (!prediction || prediction.candidates.length < 2) { cls.focus(); return; }
    const idx = prediction.candidates.findIndex((c) => c.className.toLowerCase() === cls.value.trim().toLowerCase());
    const next = prediction.candidates[(idx + 1) % prediction.candidates.length];
    cls.value = next.className;
    classExplicit = false; // still the classifier's pick, just a different candidate
    if (next.teacher && !teacherInput.value.trim()) teacherInput.value = next.teacher;
    predictionConfirmed = false;
    renderNodes();
  };
  cls.addEventListener("input", () => {
    // Typing in the class field is the user setting the class themselves.
    classExplicit = Boolean(cls.value.trim());
    if (predictionConfirmed && prediction && cls.value.trim().toLowerCase() !== prediction.className.toLowerCase()) {
      predictionConfirmed = false;
    }
  });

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
    if (sheetClosed) return;
    if (err) stoppedError = err;
    startBtn.textContent = "Start";
    startBtn.disabled = false;
    startBtn.classList.add("primary");
    stopTimer();
    const voice = levelMeter.voiceSignature();
    if (voice) capturedVoice = voice;
    levelMeter.stop();
    meterFill.style.width = "0%";
    chunkSelect.disabled = false;
    if (!pending.length) live.textContent = "";
    if (stoppedError) toast(stoppedError, "warn");
    // End-of-class auto-send: when recording stops with captured text and the
    // toggle is ON, run the finish pipeline once (guarded against re-entry).
    // A latched error (Dictation onerror followed by onend) suppresses it.
    if (!stoppedError && autoSendOn && !autoSuppressed && !sheetClosed && text.value.trim()) {
      void finishClass();
    }
  };
  // Pieces wait here until the relay answers; retry a chunk up to 3 times, then drop it (poison chunk) so Save never deadlocks.
  const pending: Array<{ blob: Blob; attempts: number }> = [];
  const recordedChunks: Blob[] = [];
  let stoppedError = "";
  let drainPromise: Promise<void> | null = null;
  const MAX_CHUNK_ATTEMPTS = 3;
  const drain = (maxAttempts: number = MAX_CHUNK_ATTEMPTS): Promise<void> => {
    if (drainPromise) return drainPromise;
    drainPromise = (async () => {
      while (pending.length) {
        if (sheetClosed) return;
        live.textContent = `Transcribing ${pending.length} piece${pending.length > 1 ? "s" : ""}…`;
        const head = pending[0];
        let lastErr: Error | null = null;
        let done = false;
        // Retry transient failures with backoff up to maxAttempts (3) IN THIS
        // drain — never abort on attempt 1 and leave Save/Finish to force-drop.
        while (head.attempts < maxAttempts) {
          try {
            // Node-primed prompt (rebuilt per attempt, so retries benefit from fresher context).
            // For Chinese classes, keep Whisper in auto-detect with the bilingual 中文/English prompt
            // so English explanations aren't forced into Chinese script.
            const classVal = cls.value.trim();
            const whisperLang = isChineseClass(classVal) ? "" : detectClassLanguage(classVal).whisper;
            const txt = await transcribeAudioBlob(head.blob, whisperPrompt(), whisperLang);
            if (sheetClosed) return;
            add(txt);
            learnFromText(txt);
            recordedChunks.push(head.blob);
            done = true;
            break;
          } catch (e) {
            lastErr = e as Error;
            head.attempts++;
            if (head.attempts >= maxAttempts) break;
            const backoff = Math.min(4000, 500 * 2 ** (head.attempts - 1));
            live.textContent = `Couldn't transcribe yet (${lastErr.message}); retrying…`;
            await new Promise((r) => setTimeout(r, backoff));
            // The sheet may have closed during the backoff wait: stop touching the DOM.
            if (sheetClosed) return;
          }
        }
        if (done) { pending.shift(); continue; }
        // Keep the failed blob for the audio backup (when enabled): the transcript
        // drops it, but the recording itself must not silently vanish (#524 #3).
        if (saveAudioBox.checked) recordedChunks.push(head.blob);
        pending.shift();
        const msg = `Dropped a recording piece that failed to transcribe after ${maxAttempts} tries (${lastErr?.message ?? "unknown error"}). The rest of the lecture is unaffected.`;
        live.textContent = msg;
        toast(msg, "warn");
      }
    })();
    void drainPromise.finally(() => { drainPromise = null; });
    return drainPromise;
  };
  const recorder = relay
    ? new ChunkRecorder((b) => { if (sheetClosed) return; pending.push({ blob: b, attempts: 0 }); void drain(); }, stopped, DEFAULT_CHUNK_MS, (stream) => {
        void levelMeter.attach(stream).then((ok) => {
          if (ok) levelMeter.start((lvl) => { meterFill.style.width = `${Math.round(Math.min(1, lvl) * 100)}%`; });
        });
      })
    : null;
  const dict: ChunkRecorder | Dictation = recorder ?? new Dictation(
    add,
    (t) => { live.textContent = t ? `… ${t}` : ""; },
    stopped,
    () => detectClassLanguage(cls.value.trim()).speech,
  );
  chunkSelect.onchange = () => { recorder?.setChunkMs(normalizeChunkMs(chunkSelect.value)); };

  startBtn.onclick = async () => {
    if (dict.listening) {
      autoSuppressed = true;
      // Serialize Pause: wait for the recorder flush so Resume (next click)
      // can never spawn a 2nd concurrent stream before r.onstop finishes.
      try { await (dict as ChunkRecorder).stopAndFlush?.(); } catch { /* best-effort */ }
      try { await (dict as Dictation).stopAndFlush?.(); } catch { /* best-effort */ }
      dict.stop();
      return;
    }
    autoSuppressed = false;
    stoppedError = "";
    if (dict.isStarting || startBtn.disabled) return;
    // NOTE: elapsedBaseMs is NOT reset here — Pause folds elapsed into it and
    // Resume must continue from there (only a successful send resets the clock).
    startBtn.disabled = true;
    try { await dict.start(); } finally { startBtn.disabled = false; }
    // The sheet may have closed while start() awaited (permission prompt, mic handshake):
    // never touch the timer/live UI afterwards.
    if (sheetClosed) return;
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
      if (sheetClosed) return;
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
      const safeUrl = it.url ? safeHref(it.url) : null;
      const link = safeUrl
        ? h("a", { href: safeUrl, target: "_blank", rel: "noopener", class: "class-notes-history-link" }, label)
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
      if (s.teacherProfiles.length) {
        sessionProfiles = normalizeTeacherClassProfiles([...sessionProfiles, ...s.teacherProfiles]);
        saveTeacherProfiles(sessionProfiles);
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
    // Keep "Default free model" as the first option; append only :free models.
    // (normalizeFreeModels never returns paid models, so an empty list simply
    // leaves the default option in place for the relay to resolve.)
    modelSelect.replaceChildren(
      h("option", { value: "" }, "Default free model"),
      ...models.map((m) => h("option", { value: m.id }, m.name)),
    );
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
      // The sheet may have closed during the (slow) distill round-trip: never
      // touch distilled.value / sessionNodes / persistNodes() afterwards.
      if (sheetClosed) return;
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
      live.textContent = `Couldn't distill the transcript: ${(e as Error).message}`;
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
    if (sheetClosed) return;
    if (sending || finishing) { toast("A send is already in progress — wait for it to finish.", "warn"); return; }
    sending = true;
    autoSuppressed = true;
    // Flush the recorder FIRST: await r.onstop so the final chunk is pushed
    // (and then transcribed by drain) before we snapshot the transcript.
    try { await (dict as ChunkRecorder).stopAndFlush?.(); } catch { /* Dictation has its own */ }
    try { await (dict as Dictation).stopAndFlush?.(); } catch { /* best-effort */ }
    if (sheetClosed) return;
    try {
    if (pending.length) {
      await drain(MAX_CHUNK_ATTEMPTS);
      // drain() drops chunks after 3 attempts; force-drop any remainder so Save never deadlocks.
      if (pending.length) {
        const dropped = pending.length;
        // Preserve force-dropped pieces for the audio backup when enabled (#524 #3).
        if (saveAudioBox.checked) for (const p of pending) recordedChunks.push(p.blob);
        pending.length = 0;
        const msg = `Dropped ${dropped} recording piece(s) that couldn't be transcribed. Saving what transcribed successfully.`;
        live.textContent = msg; toast(msg, "warn");
      }
    }
    if (!text.value.trim()) { toast("Nothing to save yet.", "warn"); return; }
    if (sheetClosed) return;
    saveBtn.disabled = true; saveBtn.textContent = "Saving…";
    try {
      if (typeof localStorage !== "undefined") localStorage.setItem(LAST_CLASS, cls.value.trim());
      const folderId = extractDriveFolderId(folderInput.value);
      const totalSeconds = Math.round((elapsedBaseMs + (startedAt ? Date.now() - startedAt : 0)) / 1000);
      const teacherVal = teacherInput.value.trim();
      const r = await apiFn<{ name: string; url: string }>("/api/class-notes", {
        class: cls.value, text: text.value,
        ...(teacherVal ? { teacher: teacherVal } : {}),
        ...(prediction && !predictionConfirmed ? { classification_confidence: prediction.confidence } : {}),
        ...(distilled.value.trim() ? { summary: distilled.value.trim() } : {}),
        ...(sessionNodes.length ? { nodes: sessionNodes } : {}),
        ...(totalSeconds > 0 ? { seconds: totalSeconds } : {}),
        ...(folderId ? { folder_id: folderId } : {}),
      });
      let audioMsg = "";
      if (saveAudioBox.checked && recordedChunks.length) {
        // Upload each standalone chunk as its own numbered part — concatenating
        // Safari MP4 chunks into one Blob yields an unplayable file (#524 #3).
        await uploadClassAudioParts(recordedChunks, cls.value, folderId).then((names) => {
          audioMsg = names.length > 1 ? ` + audio (${names.length} parts)` : names[0] ? ` + audio (${names[0]})` : " + audio";
        }).catch((err) => {
          toast(`Transcript saved, but audio upload failed: ${(err as Error).message}`, "warn");
        });
      }
      recordedChunks.length = 0;
      elapsedBaseMs = 0;
      finishDoneForText = "";
      finishClientId = "";
      // Clear the draft/transcript even when the sheet closed while the save was
      // in flight: the note is already on Drive, so leaving DRAFT behind would
      // re-post it on the next open. Only the UI updates below need the guard.
      if (typeof localStorage !== "undefined") localStorage.removeItem(DRAFT);
      text.value = "";
      if (sheetClosed) return;
      toast(`Saved to Drive: ${r.name}${audioMsg}`, "ok");
      const safeRUrl = r.url ? safeHref(r.url) : null;
      if (safeRUrl) live.replaceChildren(h("a", { href: safeRUrl, target: "_blank", rel: "noopener" }, "Open it in Drive"));
      void refreshHistory();
    } catch (e) {
      if (sheetClosed) return;
      // Queue for one-click retry (same PENDING_SEND_KEY path as finishClass)
      // so a failed Save is never lost — the transcript draft also survives.
      try {
        const folderId2 = extractDriveFolderId(folderInput.value);
        const totalSeconds2 = Math.round((elapsedBaseMs + (startedAt ? Date.now() - startedAt : 0)) / 1000);
        queuePendingClassNote({
          class: cls.value.trim(),
          ...(teacherInput.value.trim() ? { teacher: teacherInput.value.trim() } : {}),
          auto_sent: true,
          text: text.value,
          ...(distilled.value.trim() ? { summary: distilled.value.trim() } : {}),
          ...(sessionNodes.length ? { nodes: sessionNodes } : {}),
          ...(totalSeconds2 > 0 ? { seconds: totalSeconds2 } : {}),
          ...(folderId2 ? { folder_id: folderId2 } : {}),
          queued_at: new Date().toISOString(),
          client_id: finishClientId || `cn-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`,
        });
        refreshRetryBtn();
      } catch { /* best-effort queueing */ }
      toast(`Not saved (queued for retry — your notes are kept here): ${(e as Error).message}`, "warn");
    } finally { sending = false; saveBtn.disabled = false; saveBtn.textContent = "Save to Drive"; }
    } catch (e) {
      sending = false;
      toast(`Not saved (your notes are kept here): ${(e as Error).message}`, "warn");
    }
  };

  // Auto cloud summary after each class + Finish button + queued retry.
  const autoSendBox = h("input", {
    type: "checkbox", class: "class-notes-auto-send", checked: autoSendOn,
  }) as HTMLInputElement;
  autoSendBox.onchange = () => {
    autoSendOn = autoSendBox.checked;
    saveAutoSendEnabled(autoSendOn);
    toast(autoSendOn ? "After each class ends, notes will auto-summarize and send to the cloud." : "Auto-send after class is off.", "ok");
  };
  const finishBtn = h("button", { type: "button", class: "btn primary class-notes-finish-btn" }, "Finish class & send to cloud") as HTMLButtonElement;
  const retryBtn = h("button", { type: "button", class: "btn sm class-notes-retry-btn", hidden: !loadPendingClassNote() }, "Retry unsent class notes") as HTMLButtonElement;
  const discardBtn = h("button", { type: "button", class: "btn sm class-notes-discard-btn", hidden: !loadPendingClassNote() }, "Discard unsent") as HTMLButtonElement;
  const refreshRetryBtn = () => {
    const has = loadPendingClassNotes().length > 0;
    retryBtn.hidden = !has;
    discardBtn.hidden = !has;
  };
  retryBtn.onclick = async () => {
    retryBtn.disabled = true;
    try {
      const sent = await retryPendingClassNotes(apiFn);
      refreshRetryBtn();
      const left = loadPendingClassNotes().length;
      toast(sent ? `Sent ${sent} queued class note${sent > 1 ? "s" : ""}.` : "Nothing sent — still queued for later.", sent ? "ok" : "warn");
      if (left) live.textContent = `${left} class note${left > 1 ? "s" : ""} still queued (auto-discarded after ${MAX_PENDING_SEND_ATTEMPTS} tries).`;
    } catch (e) {
      toast(`Still couldn't send: ${(e as Error).message}`, "warn");
    } finally { retryBtn.disabled = false; }
  };
  discardBtn.onclick = () => {
    clearPendingClassNote();
    refreshRetryBtn();
    toast("Discarded queued unsent class notes.", "warn");
  };

  finishClass = async () => {
    if (finishing || sending || sheetClosed) return;
    finishing = true;
    sending = true;
    finishBtn.disabled = true;
    autoSuppressed = true;
    try {
      // Flush recorder/dictation FIRST so the final chunk/result lands before draining.
      try { await (dict as ChunkRecorder).stopAndFlush?.(); } catch { /* best-effort */ }
      try { await (dict as Dictation).stopAndFlush?.(); } catch { /* best-effort */ }
      if (sheetClosed) return;
      // Await the in-flight drain to completion (drain() returns the running
      // promise) so the tail chunk's text lands BEFORE the payload snapshot;
      // only then force-drop anything still stuck after 3 attempts.
      await drain(MAX_CHUNK_ATTEMPTS);
      if (sheetClosed) return;
      if (pending.length) {
        const dropped = pending.length;
        // Preserve force-dropped pieces for the audio backup when enabled (#524 #3).
        if (saveAudioBox.checked) for (const p of pending) recordedChunks.push(p.blob);
        pending.length = 0;
        const msg = `Dropped ${dropped} recording piece(s) that couldn't be transcribed. Sending what transcribed successfully.`;
        live.textContent = msg; toast(msg, "warn");
      }
      if (!text.value.trim()) { toast("Nothing to send yet — record or upload audio first.", "warn"); return; }
      // Idempotency: same transcript text -> same client_id, so a re-click or a
      // retry after a lost response reuses the queued payload instead of
      // double-posting (the server dedupes on client_id when present).
      if (finishDoneForText !== text.value) {
        finishDoneForText = text.value;
        finishClientId = `cn-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
      }
      // Classify when the class is blank (or refresh the prediction chip).
      if (!cls.value.trim() || !prediction) {
        prediction = classifyTeacherClass({
          text: text.value, voice: capturedVoice, profiles: sessionProfiles,
          nodes: sessionNodes, courseContexts, classes, events: calEvents,
        });
        predictionConfirmed = false;
        if (prediction.className && !cls.value.trim()) {
          // Auto-filled from our own prediction: NOT an explicit user choice, so
          // the learn gate must judge confidence/confirmed, not this copy.
          cls.value = prediction.className;
          classExplicit = false;
          if (prediction.teacher && !teacherInput.value.trim()) teacherInput.value = prediction.teacher;
        }
        renderPrediction();
      }
      const totalSeconds = Math.round((elapsedBaseMs + (startedAt ? Date.now() - startedAt : 0)) / 1000);
      const result = await finishClassAndSendToCloud({
        text: text.value,
        className: cls.value.trim(),
        classNameExplicit: classExplicit,
        teacher: teacherInput.value.trim() || undefined,
        confirmedClass: predictionConfirmed,
        voice: capturedVoice,
        profiles: sessionProfiles,
        nodes: sessionNodes,
        courseContexts, classes, events: calEvents,
        seconds: totalSeconds > 0 ? totalSeconds : undefined,
        folderId: extractDriveFolderId(folderInput.value) || undefined,
        model: modelSelect.value,
        clientId: finishClientId || undefined,
        apiFn,
        onDistillTranscript: deps?.onDistillTranscript,
        onProfilesChanged: (p) => { sessionProfiles = p; try { deps?.onProfilesChanged?.(p); } catch { /* best-effort */ } },
        onNodesChanged: (n) => { sessionNodes = n; persistNodes(); },
      });
      if (sheetClosed) return;
      sessionProfiles = result.profiles;
      sessionNodes = result.nodes;
      persistNodes();
      distilled.value = result.summary;
      addHwBtn.disabled = parseDistilledHomework(result.summary, cls.value.trim()).length === 0;
      refreshRetryBtn();
      if (result.ok) {
        // Audio backup (same as Save) — the auto-send path must not skip it.
        let audioMsg = "";
        if (saveAudioBox.checked && recordedChunks.length) {
          // Upload each standalone chunk as its own numbered part (#524 #3).
          await uploadClassAudioParts(recordedChunks, cls.value, extractDriveFolderId(folderInput.value)).then((names) => {
            audioMsg = names.length > 1 ? ` + audio (${names.length} parts)` : names[0] ? ` + audio (${names[0]})` : " + audio";
          }).catch((err) => {
            toast(`Notes sent, but audio upload failed: ${(err as Error).message}`, "warn");
          });
        }
        recordedChunks.length = 0;
        elapsedBaseMs = 0;
        // Keep the transcript visible (it stays the draft until the user edits),
        // but latch this exact text as sent so a re-click can't double-post.
        finishBtn.disabled = true;
        if (typeof localStorage !== "undefined") {
          localStorage.removeItem(DRAFT);
          localStorage.setItem(LAST_CLASS, cls.value.trim());
        }
        toast(`Class finished${result.distilled ? " and summarized" : " (offline summary)"} — sent to the cloud${audioMsg}.`, "ok");
        void refreshHistory();
      } else {
        toast(`Couldn't reach the cloud (${result.error ?? "unknown error"}) — notes queued for one-click retry.`, "warn");
      }
    } catch (e) {
      toast(`Couldn't finish the class: ${(e as Error).message}`, "warn");
    } finally {
      finishing = false;
      sending = false;
      if (!finishDoneForText || finishDoneForText !== text.value) finishBtn.disabled = false;
      // Only clear autoSuppressed after finishClass has settled AND the text
      // is non-empty/sent. If text stayed empty after an error/abort, keep it
      // latched so a trailing Dictation onend can't re-trigger finishClass
      // mid-lecture with an empty transcript.
      if (text.value.trim()) autoSuppressed = false;
    }
  };
  finishBtn.onclick = () => { void finishClass(); };

  sheet("Class notes", h("div", { class: "stack" },
    h("label", null, "Class", cls), list,
    h("label", null, "Teacher", teacherInput),
    predictChip,
    h("div", { class: "row wrap class-notes-controls" },
      startBtn,
      h("label", { class: "class-notes-chunk-label" }, "Chunk ", chunkSelect),
      timerEl, meter),
    text, live,
    h("div", { class: "stack tight class-notes-nodes" },
      h("h3", null, "Concept nodes"),
      nodesMeta, nodesList),
    h("div", { class: "row wrap end class-notes-actions" }, uploadLabel, distillBtn, addHwBtn, saveBtn),
    h("div", { class: "row wrap end class-notes-finish-actions" },
      h("label", { class: "class-notes-auto-send-label" }, autoSendBox, " Auto-summarize & send to cloud after each class"),
      finishBtn, retryBtn, discardBtn),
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
  { wide: true, focusSelector: "button.primary", onClose: () => { sheetClosed = true; autoSuppressed = true; dict.stop(); levelMeter.stop(); if (timerId) clearInterval(timerId); persistNodes(); saveTeacherProfiles(sessionProfiles); } });
}
