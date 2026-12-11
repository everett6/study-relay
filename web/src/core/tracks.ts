// Built-in study session tracks (USAAIO, Physics rotation unit, AIME). Each track is an ordered list of
// sessions with a Drive link; blocks of the matching goal work through them in order.
// USAAIO progress stays in state.usaaio (older field); the others live in state.tracks[key].
import usaaio from "./usaaio-days.json";
import physics from "./physics-sessions.json";
import aime from "./aime-sessions.json";
import type { State } from "./types";

export interface TrackDay {
  day: number; theme: string; math: string; lab: string;
  problems?: number; drills?: string[]; mock?: boolean; file?: string; fileKey?: string;
}
export interface TrackPhase { days: [number, number]; name: string; goal: string }
export interface Progress { done: number[]; updated_at?: number }
export interface Track {
  key: string;            // goal (bucket) key whose blocks run this track
  name: string;           // short card title
  unit: "Day" | "Session";
  title: string;
  folder: string;         // Drive folder id ("" = none yet)
  files: Record<string, string>;
  labels: { math: string; lab: string };
  phases: TrackPhase[];
  days: TrackDay[];
  defaultDone: number[];
  color: string;
}

/** Private Drive ids live in a git-ignored file; without it the tracks simply have no links. */
type Ids = Record<string, { folder: string; files: Record<string, string>; days: Record<string, string> }>;
const IDS = Object.values(import.meta.glob<Ids>("./drive-ids.json", { eager: true, import: "default" }))[0];

type Raw = { title: string; folder: string; files: Record<string, string>; phases: unknown; days: unknown; labels?: { math: string; lab: string } };
const mk = (key: string, name: string, unit: Track["unit"], raw: Raw, defaultDone: number[], color: string): Track => ({
  key, name, unit, title: raw.title, folder: IDS?.[key]?.folder ?? raw.folder, files: IDS?.[key]?.files ?? raw.files,
  labels: raw.labels ?? { math: "Paper math", lab: "Colab lab" },
  phases: raw.phases as TrackPhase[], defaultDone, color,
  days: (raw.days as TrackDay[]).map((d) => ({ ...d, file: IDS?.[key]?.days[d.day] ?? d.file })),
});

export const TRACKS: Track[] = [
  // Rebuilt 2026-12-08: 10 weekly workbooks (2 ramp-up weeks, then the old 30-day content), from plain Python.
  mk("USAAIO", "USAAIO Round 1 · 10 weeks", "Session", usaaio as Raw, [], "blue"),
  mk("PHYSICS", "Physics · Rotation unit", "Session", physics as Raw, [], "pink"),
  mk("AIME", "Think Academy · AIME HW (2×5/wk)", "Session", aime as Raw, [], "violet"),
];
export const trackFor = (key: string | undefined): Track | undefined => TRACKS.find((t) => t.key === key);

/** Default problem count for a focus session (5 for AIME/Think Academy, or parsed #N–#M / N problems clamped 1..15). */
export function defaultProblemCount(titleOrBucket: string): number {
  const s = titleOrBucket ?? "";
  const range = s.match(/#(\d+)\s*[–—-]\s*#?(\d+)(?!\s*difficulty)/i);
  if (range) {
    const count = Math.abs(Number(range[2]) - Number(range[1])) + 1;
    return Math.max(1, Math.min(15, count));
  }
  const explicit = s.match(/\b(\d+)\s*problems?\b/i);
  if (explicit) {
    return Math.max(1, Math.min(15, Number(explicit[1])));
  }
  if (/\b(aime|think\s*academy)\b/i.test(s)) return 5;
  return 5;
}

export const driveFolderUrl = (t: Track): string | null => t.folder ? `https://drive.google.com/drive/folders/${t.folder}` : null;
export const driveFileUrl = (id: string): string => `https://drive.google.com/file/d/${id}/view`;
export const roadmapUrl = (t: Track): string | null => t.files.roadmap ? `https://docs.google.com/document/d/${t.files.roadmap}/edit` : null;

/** The Drive link for a session: its workbook if there is one, else the track's folder (null if neither). */
export function dayLink(t: Track, d: TrackDay): { url: string; label: string } | null {
  const id = d.file ?? (d.fileKey ? t.files[d.fileKey] : undefined);
  if (id) return { url: driveFileUrl(id), label: d.fileKey === "problems2026" ? "Open 2026 paper" : "Open workbook" };
  const f = driveFolderUrl(t);
  return f ? { url: f, label: "Open Drive folder" } : null;
}

type TrackState = Pick<State, "usaaio" | "tracks">;
const raw = (s: TrackState, t: Track): Progress | undefined => t.key === "USAAIO" ? s.usaaio : s.tracks?.[t.key];
export const doneDays = (s: TrackState, t: Track): number[] => raw(s, t)?.done ?? t.defaultDone;

/** The first session not done yet (null when all are done). */
export function currentDay(s: TrackState, t: Track): TrackDay | null {
  const done = new Set(doneDays(s, t));
  return t.days.find((d) => !done.has(d.day)) ?? null;
}
export const phaseOf = (t: Track, day: number) => t.phases.find((p) => day >= p.days[0] && day <= p.days[1]);

/** Mark a session done or not done (mutates the given draft state). */
export function setDone(s: State, t: Track, day: number, done: boolean, now = Date.now()): void {
  const set = new Set(doneDays(s, t));
  if (done) set.add(day); else set.delete(day);
  const p: Progress = { done: [...set].filter((d) => d >= 1 && d <= t.days.length).sort((a, b) => a - b), updated_at: now };
  if (t.key === "USAAIO") s.usaaio = p;
  else s.tracks = { ...(s.tracks ?? {}), [t.key]: p };
}

/** One line for the AI's context. */
export function trackLine(s: TrackState, t: Track): string {
  const cur = currentDay(s, t), n = doneDays(s, t).length, u = t.unit;
  if (!cur) return `${t.title}: all ${t.days.length} ${u.toLowerCase()}s done.`;
  return `${t.title}: ${n}/${t.days.length} done; the next ${t.key} block is ${u} ${cur.day} "${cur.theme}" ` +
    `(${t.labels.math.toLowerCase()}: ${cur.math.split(",").slice(0, 3).join(",")}; ${t.labels.lab.toLowerCase()}: ${cur.lab.split(",")[0]}). ` +
    `${t.key} blocks work through these ${u.toLowerCase()}s in order.`;
}
