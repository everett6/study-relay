import type { Track } from "../core/tracks";

/** A single problem within a worksheet. */
export interface WorksheetProblem {
  number?: number;
  prompt: string;
  hint?: string;
  answer?: string;
  points?: number;
}

/** A worksheet item (metadata + optional content/problems). */
export interface WorksheetItem {
  id: string;
  title: string;
  course?: string;
  track?: string;
  subtitle?: string;
  format?: string;
  mime_type?: string;
  content?: string;
  problems?: WorksheetProblem[];
  size_bytes?: number;
  local_ext?: string;
  has_pdf?: boolean;
  has_md?: boolean;
  has_html?: boolean;
  drive_folder_id?: string;
  drive_file_id?: string;
  drive_url?: string;
  drive_mod_time?: string;
  download_url?: string;
  sync_status?: string;
  sync_error?: string;
  assigned_task_id?: string;
  created_at?: string;
  updated_at?: string;
}

/** A Drive folder item used in sync reports. */
export interface DriveFolderItem {
  key: string;
  name: string;
  folder_id: string;
  drive_url?: string;
  last_sync?: string;
  error?: string;
  file_count?: number;
}

/** Drive status info returned from the server. */
export interface DriveStatusInfo {
  read: boolean;
  write: boolean;
  mode: string;
  folders?: DriveFolderItem[];
}

/** Report from a Drive sync operation. */
export interface DriveSyncReport {
  pushed: number;
  pulled: number;
  conflicts: number;
  errors: string[];
  folders: DriveFolderItem[];
  worksheets: WorksheetItem[];
}

/** Response from the worksheets list endpoint. */
export interface WorksheetsResponse {
  worksheets: WorksheetItem[];
  folders: DriveFolderItem[];
  status: DriveStatusInfo;
  last_sync?: string;
}

/** Input for creating or updating a worksheet. */
export interface CreateWorksheetInput {
  id?: string;
  title: string;
  course?: string;
  track?: string;
  subtitle?: string;
  content?: string;
  problems?: WorksheetProblem[];
  folder_id?: string;
  push_to_drive?: boolean;
  assign_task?: boolean;
  due_at?: string;
  estimated_minutes?: number;
  cognitive_load?: number;
}

/** Input for assigning a worksheet as a task. */
export interface AssignWorksheetInput {
  title?: string;
  course?: string;
  due_at?: string;
  estimated_minutes?: number;
  cognitive_load?: number;
}

const relayToken = (): string | null =>
  typeof localStorage !== "undefined" ? localStorage.getItem("relay_token") : null;

/** Build headers with the relay token from localStorage (browser-safe). */
export function relayHeaders(extra?: Record<string, string>): Record<string, string> {
  const headers: Record<string, string> = { "Content-Type": "application/json", ...extra };
  const token = relayToken();
  if (token) headers["X-Relay-Token"] = token;
  return headers;
}

/** Headers for FormData uploads: token only, NO Content-Type (browser must set multipart boundary). */
export function relayFormHeaders(): Record<string, string> {
  const token = relayToken();
  return token ? { "X-Relay-Token": token } : {};
}

const DRIVE_ID = "[A-Za-z0-9_-]{10,128}";
/** Extract a Drive folder ID from a URL or bare ID string. */
export function extractDriveFolderId(urlOrId: string): string | null {
  if (!urlOrId) return null;
  const m = urlOrId.match(new RegExp(`^(?:(${DRIVE_ID}))$|/folders/(${DRIVE_ID})|[?&]id=(${DRIVE_ID})`));
  return m?.slice(1).find(Boolean) ?? null;
}

/** Build a non-empty seed payload for track Drive folders. */
export function buildTrackDriveSeed(tracks: Track[]): { tracks: Record<string, { folder: string; files: Record<string, string>; days: Record<string, string> }> } {
  const seed: Record<string, { folder: string; files: Record<string, string>; days: Record<string, string> }> = {};
  for (const t of tracks) {
    if (!t.folder) continue;
    const days: Record<string, string> = {};
    for (const d of t.days) if (d.file) days[String(d.day)] = d.file;
    seed[t.key] = { folder: t.folder, files: { ...t.files }, days };
  }
  return { tracks: seed };
}

async function errorDetail(res: Response): Promise<string> {
  let detail = "";
  try {
    const text = typeof res.clone === "function" ? await res.clone().text() : typeof res.text === "function" ? await res.text() : "";
    try { const d = JSON.parse(text); detail = d.error || d.message || text; } catch { detail = text; }
  } catch {
    try { detail = await res.text(); } catch { /* fall through to json */ }
  }
  if (!detail && typeof res.json === "function") {
    try { const d = await res.json(); detail = d?.error || d?.message || ""; } catch { /* keep empty */ }
  }
  return detail;
}

/** Throw a descriptive Error on non-OK HTTP responses. Reads body text once (no double-read). */
async function throwOnError(res: Response): Promise<void> {
  if (!res.ok) throw new Error(`${res.status} ${res.statusText}: ${await errorDetail(res)}`);
}

async function requestJson<T>(path: string, init?: RequestInit): Promise<T> {
  // credentials:"same-origin" so the HttpOnly sf_session cookie authenticates
  // even when localStorage (relay_token) was wiped by Safari ITP/private mode.
  const res = await fetch(path, { credentials: "same-origin", ...init });
  await throwOnError(res);
  return res.json();
}

/** Fetch worksheets (with optional filters). */
export async function fetchWorksheets(opts?: {
  course?: string;
  track?: string;
  sync?: boolean;
}): Promise<WorksheetsResponse> {
  const params = new URLSearchParams();
  if (opts?.course) params.set("course", opts.course);
  if (opts?.track) params.set("track", opts.track);
  if (opts?.sync) params.set("sync", "true");
  const query = params.toString() ? `?${params.toString()}` : "";
  return requestJson<WorksheetsResponse>(`/api/worksheets${query}`, { headers: relayHeaders() });
}

/** Sync worksheets with Drive. */
export async function syncDriveWorksheets(opts?: {
  push?: boolean;
  pull?: boolean;
  force?: boolean;
}): Promise<DriveSyncReport> {
  return requestJson<DriveSyncReport>("/api/worksheets/sync", {
    method: "POST", headers: relayHeaders(),
    body: JSON.stringify({ push: opts?.push ?? true, pull: opts?.pull ?? true, force: opts?.force ?? false }),
  });
}

/** Create or update a worksheet. */
export async function createOrUpdateWorksheet(input: CreateWorksheetInput): Promise<WorksheetItem> {
  return requestJson<WorksheetItem>("/api/worksheets", { method: "POST", headers: relayHeaders(), body: JSON.stringify(input) });
}

/** Upload a worksheet file (multipart/form-data). */
export async function uploadWorksheetFile(
  file: File,
  opts?: {
    worksheet_id?: string;
    folder_id?: string;
    format?: string;
  }
): Promise<WorksheetItem> {
  const form = new FormData();
  form.append("file", file);
  if (opts?.worksheet_id) form.append("worksheet_id", opts.worksheet_id);
  if (opts?.folder_id) form.append("folder_id", opts.folder_id);
  if (opts?.format) form.append("format", opts.format);

  const res = await fetch("/api/worksheets/upload", {
    credentials: "same-origin",
    method: "POST",
    headers: relayFormHeaders(), // No Content-Type: let browser set boundary
    body: form,
  });
  await throwOnError(res);
  return res.json();
}

/** Assign a worksheet as a task. */
export async function assignWorksheetAsTask(id: string, input: AssignWorksheetInput): Promise<{ task_id: string; worksheet_id: string }> {
  return requestJson(`/api/worksheets/${id}/assign`, { method: "POST", headers: relayHeaders(), body: JSON.stringify(input) });
}

/** Delete a worksheet item. */
export async function deleteWorksheetItem(id: string): Promise<void> {
  await throwOnError(await fetch(`/api/worksheets/${id}`, { credentials: "same-origin", method: "DELETE", headers: relayHeaders() }));
}

/** Download a worksheet file (authenticated fetch -> blob -> temporary <a download>). */
export async function downloadWorksheetFile(
  id: string,
  format: "pdf" | "md" | "html" | "orig" = "pdf",
  fallbackName = "worksheet"
): Promise<void> {
  const res = await fetch(`/api/worksheets/${id}/download?format=${format}`, {
    credentials: "same-origin",
    headers: relayHeaders(),
  });
  await throwOnError(res);
  const blob = await res.blob();
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  // The server names the file (keeps .docx etc. for "orig").
  const named = /filename="([^"]+)"/.exec(res.headers.get("Content-Disposition") ?? "")?.[1];
  a.download = named ?? `${fallbackName}.${format === "orig" ? "bin" : format}`;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  setTimeout(() => URL.revokeObjectURL(url), 4000);
}