import "./styles.css";
import type { Block, InboxItem, State, Subtimer, Task, WorkMode } from "./core/types";
import { SCHOOL } from "./core/types";
import { addDays, fmtDate, fmtLocal, hm12, isoDow, minutesBetween, parseLocal, startOfDay } from "./core/time";
import { cushion, customTitle, fixedSpans, isDoTodayTask, isHiddenHold, isManualDay, isPianoItem, REVIEW, scheduleQuality } from "./core/schedule";
import { DEFAULT_TARGET, subjectFocus, type FocusLevel } from "./core/grades";
import { Store, api, httpTransport } from "./core/store";
import { fetchGrades, mergeTasks, proxyFetcher, syncCanvas, syncICS } from "./core/canvas";
import { DEVICE_OK, LLMClient, MODELS, checkWebGPU, contextSections, type LLMStatus } from "./ai/llmClient";
import { BUDGETS, MCP_SAID, fitContext, goalPace, trendLines, type Depth } from "./ai/context";
import { rankOpenRouterFreeModels, type OpenRouterFreeModel } from "./ai/openRouterModels";
import { heuristicEstimate, TASK_TYPE } from "./ai/heuristics";
import { CfCScheduler } from "./ai/cfcScheduler";
import { MODE_COPY, recentRecord } from "./ai/momentum";
import { Engine, TRACE_ACTIONS, uid, workKey, type Reply } from "./app/engine";
import { CLASSWORK_QUAD, CW_CUTOFF, EFFORT_IMPACT, QUADRANT, rankClasswork, rankTasks, type ClassworkEval, type ClassworkQuad, type TaskRank } from "./core/matrix";
import { MatrixMapView, detachMatrixKeyboard } from "./app/matrixView";
import { checkRange, dayCapacity, describeDayCapacity, durationPresetLabel, DURATION_PRESETS, findAutoSlot, freeWindows, goalRemainingMin, hmAdd, isAuthErrorText, isClickJitter, manualSuggestions, nextFreeSlotForBlock, parsePairingToken, pickBestSlot, type ManualSuggestion } from "./app/blocks";
import { Voice, speechSupported } from "./app/voice";
import { extractItems, fileFromClipboard, readImage, type Found } from "./app/screenshot";
import { ICON, btn, closeTopSheet, confetti, confirmSheet, h, hasOpenSheet, ring, sheet, svg, toast } from "./app/dom";
import { TRACKS, currentDay, dayLink, doneDays, driveFolderUrl, phaseOf, roadmapUrl, setDone, trackFor, type Track, type TrackDay } from "./core/tracks";
import { renderTaskWorksheetBar, renderWorksheetEditorForm, renderWorksheetsPanel } from "./app/worksheetsView";
import { assignWorksheetAsTask, buildTrackDriveSeed, createOrUpdateWorksheet, deleteWorksheetItem, downloadWorksheetFile, extractDriveFolderId, fetchWorksheets, syncDriveWorksheets, uploadWorksheetFile, type DriveFolderItem, type DriveStatusInfo, type WorksheetItem } from "./app/worksheetsApi";
import type { ClassNoteNode } from "./app/classNotes";
import { safeHref } from "./core/urls";
import { buildStudyGraph } from "./core/studyGraph";
import { linkedAccountsSection } from "./app/linkedAccountsView";
import { distillHomeworkWithFreeModel, distillTranscriptWithFreeModel, fetchFreeDistillModels } from "./ai/distill";
import type { Quadrant } from "./core/matrix";

type View = "today" | "week" | "board" | "tasks" | "inbox";

// ------------------------------------------------------------------ worksheets (Google Drive vault)
let tasksMode: "list" | "matrix" | "classwork" | "worksheets" = "list";
let wsQuery = "", wsTrack = "", wsBusy = false, wsLoaded = false, wsFoldersLoaded = false;
let wsWorksheets: WorksheetItem[] = [], wsFolders: DriveFolderItem[] = [];
let wsStatus: DriveStatusInfo | null = null, wsLastSync: string | undefined;
let wsRefreshSeq = 0;

/** Pull the worksheet list from the relay (falls back to relay-pushed state). */
async function refreshWorksheets(sync = false): Promise<void> {
  const seq = ++wsRefreshSeq;
  wsBusy = true;
  render();
  try {
    const res = await fetchWorksheets(sync ? { sync: true } : undefined);
    if (seq !== wsRefreshSeq) return; // a newer refresh superseded this one
    wsWorksheets = res.worksheets ?? [];
    wsFolders = res.folders ?? [];
    wsStatus = res.status ?? null;
    wsLastSync = res.last_sync;
    wsLoaded = true;
    wsFoldersLoaded = true;
  } catch (err) {
    if (seq !== wsRefreshSeq) return;
    toast(`Worksheets unavailable: ${(err as Error).message}`, "warn");
  } finally {
    if (seq === wsRefreshSeq) { wsBusy = false; render(); }
  }
}

/** Run a worksheet mutation, then refresh the list and the synced state. */
async function worksheetAction(label: string, fn: () => Promise<unknown>, opts: { pull?: boolean } = {}): Promise<boolean> {
  wsBusy = true;
  render();
  try {
    await fn();
    toast(label, "ok");
    if (opts.pull !== false) await store.pull();
    await refreshWorksheets();
    return true;
  } catch (err) {
    toast(`${label} failed: ${(err as Error).message}`, "warn");
    wsBusy = false;
    render();
    return false;
  }
}

/** Download a worksheet in the requested format ("orig" = whatever the file is). */
async function worksheetDownload(w: WorksheetItem, format: "pdf" | "md" | "html" | "orig"): Promise<void> {
  try {
    await downloadWorksheetFile(w.id, format, w.title || "worksheet");
  } catch (err) {
    toast(`Download failed: ${(err as Error).message}`, "warn");
  }
}

/** Download by worksheet id when no full WorksheetItem (or download_url) is at hand (#523 #13). */
async function worksheetDownloadById(worksheetId: string, title?: string, fallbackUrl?: string): Promise<void> {
  try {
    await downloadWorksheetFile(worksheetId, "pdf", title || "worksheet");
  } catch (err) {
    if (fallbackUrl) { const safe = safeHref(fallbackUrl); if (safe) { window.open(safe, "_blank", "noopener"); return; } }
    toast(`Download failed: ${(err as Error).message}`, "warn");
  }
}

/** Relay-pushed worksheets win once loaded (even when genuinely empty); the fetched cache is
 *  only a fallback before the first successful fetch, so an empty server list never
 *  resurrects stale cached entries (#523 #12). */
const relayWorksheets = (): WorksheetItem[] =>
  (wsLoaded ? wsWorksheets : (store.state.worksheets?.length ? store.state.worksheets : wsWorksheets));
const relayFolders = (): DriveFolderItem[] =>
  (wsFoldersLoaded ? wsFolders : (store.state.drive_folders?.length ? store.state.drive_folders : wsFolders));

/** Seed the relay's track Drive folders once per session (safe when offline/unconfigured). */
let trackSeedDone = false;
async function seedTrackDriveFolders(): Promise<void> {
  if (trackSeedDone) return;
  trackSeedDone = true;
  const seed = buildTrackDriveSeed(TRACKS);
  if (!Object.keys(seed.tracks).length) return;
  try { await api("/api/worksheets/seed", seed); }
  catch { /* offline or Drive not configured: the panel still works from the local vault */ }
}

/** The compact worksheet bar for a task (or null when the task has no worksheet). */
function taskWorksheetBar(t: Task): HTMLElement | null {
  return renderTaskWorksheetBar({
    title: t.title,
    worksheetId: t.worksheet_id,
    downloadUrl: t.download_url,
    driveUrl: t.drive_url,
    onDownload: () => {
      const w = relayWorksheets().find((x) => x.id === t.worksheet_id);
      if (w) void worksheetDownload(w, "pdf");
      else if (t.worksheet_id) void worksheetDownloadById(t.worksheet_id, t.title, t.download_url);
      else if (t.download_url) { const safe = safeHref(t.download_url); if (safe) window.open(safe, "_blank", "noopener"); }
    },
  });
}

/** The Worksheets tab inside Tasks. */
function WorksheetsPanel(_s: State): HTMLElement {
  const worksheets = relayWorksheets().filter((w) =>
    (!wsQuery || `${w.title} ${w.subtitle ?? ""} ${w.course ?? ""} ${w.track ?? ""}`.toLowerCase().includes(wsQuery.toLowerCase()))
    && (!wsTrack || w.track === wsTrack));
  const allWs = relayWorksheets();
  const allTracks = [...new Set(allWs.map((w) => w.track).filter(Boolean) as string[])];
  return renderWorksheetsPanel({
    worksheets,
    allWorksheets: allWs,
    allTracks,
    folders: relayFolders(),
    status: wsStatus,
    lastSync: wsLastSync,
    query: wsQuery,
    trackFilter: wsTrack,
    busy: wsBusy,
    // worksheetsView filters its .ws-list-host in place per keystroke; only sync
    // main.ts state here (no full render() — that would detach the search input).
    onQueryChange: (q) => { wsQuery = q; },
    onTrackChange: (tr) => { wsTrack = tr; },
    onSync: () => void worksheetAction("Drive sync finished.", () => syncDriveWorksheets({ push: true, pull: true })),
    onUpload: (file) => void worksheetAction(`Uploaded “${file.name}”.`, () => uploadWorksheetFile(file)),
    onOpenNew: () => openWorksheetEditor(),
    onLinkFolder: () => void openLinkDriveFolder(),
    onDownload: (w, fmt) => void worksheetDownload(w, fmt),
    onEdit: (w) => openWorksheetEditor(w),
    onAssign: (w, input) => void worksheetAction(`Assigned “${w.title}” as a task.`, () => assignWorksheetAsTask(w.id, input)),
    onDelete: (w) => {
      void confirmSheet(`Remove “${w.title}”?`, "Its file stays in Google Drive; only the Study Flow copy is removed.", "Remove").then(async (yes) => {
        if (yes) await worksheetAction("Worksheet removed.", () => deleteWorksheetItem(w.id));
      });
    },
  });
}

/** Create-or-edit sheet for a worksheet. */
function openWorksheetEditor(w?: WorksheetItem): void {
  const close = sheet(w ? "Edit worksheet" : "New worksheet", h("div", { class: "stack" },
    renderWorksheetEditorForm({
      initial: w,
      folders: relayFolders(),
      onSubmit: (input) => {
        // Close only on success; on failure keep the sheet open so the input isn't lost.
        void worksheetAction(w ? "Worksheet saved." : "Worksheet created.", () => createOrUpdateWorksheet(input))
          .then((ok) => { if (ok) close(); });
      },
      onCancel: () => close(),
    })), { wide: true });
}

/** Link a Drive folder (URL or bare ID) to the worksheet vault. */
async function openLinkDriveFolder(): Promise<void> {
  const url = h("input", { placeholder: "https://drive.google.com/drive/folders/… or folder ID" }) as HTMLInputElement;
  const name = h("input", { placeholder: "Name, e.g. AIME worksheets" }) as HTMLInputElement;
  const close = sheet("Link Drive folder", h("form", { class: "stack", onsubmit: (e: Event) => {
    e.preventDefault();
    const id = extractDriveFolderId(url.value.trim());
    if (!id) { toast("That doesn't look like a Drive folder link or ID.", "warn"); return; }
    void worksheetAction("Folder linked.", () => api("/api/worksheets/folders", {
      folder_id: id, name: name.value.trim() || undefined,
    })).then((ok) => { if (ok) close(); });
  } },
    h("label", null, "Folder link or ID", url),
    h("label", null, "Name (optional)", name),
    h("button", { class: "btn primary", type: "submit" }, "Link folder")));
}
// ------------------------------------------------------------------ end worksheets

const store = new Store(httpTransport());
let llmStatus: LLMStatus;
let relayModelName = "";
let relayFallbackActive = false;
let modelSheetRefresh: (() => void) | null = null;
let manualBuilderRefresh: (() => void) | null = null;
const llm = new LLMClient((s) => { llmStatus = s; renderModelChip(); modelSheetRefresh?.(); });
llmStatus = llm.status;
const engine = new Engine(store, llm);
const voice = new Voice();
let view: View = (location.hash.slice(1) as View) || "today";
if (!["today", "week", "board", "tasks", "inbox"].includes(view)) view = "today";
{
  const q = new URLSearchParams(location.search);
  const qv = q.get("view") as View | null;
  if (qv && ["today", "week", "board", "tasks", "inbox"].includes(qv)) view = qv;
  const qm = q.get("mode");
  if (qm && ["list", "matrix", "classwork", "worksheets"].includes(qm)) tasksMode = qm as typeof tasksMode;
}
let lastView: View | null = null;
let lastRenderedRevision = -1;
let bootPending = true;
let preservedWeekScrollLeft: number | null = null;
let preservedBoardScrollLeft: number | null = null;
let preservedDoneListOpen: boolean | null = null;
let integrations: Record<string, unknown> = {};

const COLORS: Record<string, string> = { AIME: "violet", USAAIO: "blue", RESEARCH: "green", ACT: "orange", PHYSICS: "pink", [SCHOOL]: "teal" };
const color = (b: Pick<Block, "bucket">) => COLORS[b.bucket] ?? "teal";
const mins = (b: Block) => Math.round((parseLocal(b.end).getTime() - parseLocal(b.start).getTime()) / 60000);
const now = () => engine.clock();
let askInFlight = false;
/** Inbox item pre-filled into the ask box via "Event"; marked accepted only once that ask
 *  actually succeeds with a change (#523 #8). Cleared when the draft is cleared/edited away. */
let pendingInboxAcceptId: string | null = null;
function clearPendingInboxAccept(): void { pendingInboxAcceptId = null; }

function updateAskPrompts() {
  const prompts = document.getElementById("ask-prompts");
  const input = document.getElementById("ask") as HTMLInputElement | null;
  if (prompts && input) prompts.hidden = input.value.trim().length > 0;
}

function setAskPrompt(prompt: string) {
  const input = document.getElementById("ask") as HTMLInputElement | null;
  if (!input) return;
  input.value = prompt;
  updateAskPrompts();
  input.focus();
}

// ------------------------------------------------------------------ shell
const app = document.getElementById("app")!;
app.append(
  h("header", { class: "top" },
    h("div", { class: "hello" }, h("div", { class: "greet", id: "greet" }), h("div", { class: "date", id: "date" })),
    h("div", { class: "top-actions" },
      h("span", { class: "sync-dot", id: "sync", title: "Sync status" }),
      h("button", { class: "icon-btn", id: "music-btn", "aria-label": "Focus Music (Spotify)", title: "Focus Music (Spotify)", onclick: () => toggleSpotifyDock() }, svg(ICON.music)),
      h("button", { class: "chip model", id: "model-chip", onclick: openModelSheet }),
      h("button", { class: "icon-btn", "aria-label": "Settings", onclick: openSettings }, svg(ICON.gear)))),
  h("nav", { class: "tabs", "aria-label": "Views" },
    ...([["today", "Today", ICON.sun], ["week", "Week", ICON.week], ["board", "Board", ICON.board], ["tasks", "Tasks", ICON.tasks], ["inbox", "Inbox", ICON.inbox]] as const)
      .map(([k, label, ico]) => h("button", { class: "tab", type: "button", "data-view": k, "aria-label": label, onclick: () => go(k) }, svg(ico), h("span", null, label),
        k === "inbox" ? h("b", { class: "badge", id: "inbox-badge" }) : null))),
  h("main", { id: "view", tabindex: "-1" }),
  h("div", { class: "dock" },
    h("div", { id: "thinking-box", hidden: true, role: "status", "aria-live": "polite" }),
    h("div", { id: "attach-box", hidden: true }),
    h("div", { class: "ask-prompts", id: "ask-prompts", "aria-label": "Try asking" },
      ...["What's due this week?", "What should I work on next?", "Help me plan my week"]
        .map((prompt) => h("button", {
          type: "button",
          class: "ask-prompt",
          onclick: () => setAskPrompt(prompt),
        }, prompt))),
    h("form", { class: "ask", onsubmit: (e: Event) => { e.preventDefault(); void ask(); } },
      h("button", { type: "button", class: "icon-btn", "aria-label": "Attach an image", title: "Attach an image (or paste / drag one in)", onclick: pickImage }, svg(ICON.camera)),
      h("input", { id: "ask", placeholder: "Ask your coach or tell it what to change…", autocomplete: "off", "aria-label": "Message", oninput: () => { updateAskPrompts(); if (pendingInboxAcceptId && !(document.getElementById("ask") as HTMLInputElement).value.trim()) clearPendingInboxAccept(); } }),
      h("button", { type: "button", class: "icon-btn mic", "aria-label": "Voice mode", title: "Talk to it", onclick: openVoice }, svg(ICON.mic)),
      h("button", { type: "submit", class: "icon-btn send", "aria-label": "Send" }, svg(ICON.send)))),
  h("div", { id: "spotify-dock", class: "spotify-dock card", hidden: true, "aria-label": "Focus Music" }),
  h("div", { id: "toasts", "aria-live": "polite" }),
  h("div", { id: "overlay" }),
  h("input", { type: "file", id: "file", accept: "image/*", hidden: true, onchange: (e: Event) => {
    const f = (e.target as HTMLInputElement).files?.[0]; if (f) attachImage(f); (e.target as HTMLInputElement).value = "";
  } }),
);

const SPOTIFY_PRESETS: readonly [string, string][] = [
  ["Lofi", "https://open.spotify.com/playlist/37i9dQZF1DWWQRwui0ExPn"],
  ["Deep Focus", "https://open.spotify.com/playlist/37i9dQZF1DWZeKCadgRdKQ"],
  ["Classical", "https://open.spotify.com/playlist/37i9dQZF1DX8NTLI22lK6Q"],
  ["Ambient", "https://open.spotify.com/playlist/37i9dQZF1DX3Ogo9pFvBkY"],
];

function toSpotifyEmbed(raw: string): string | null {
  const s = raw.trim();
  const uri = /^spotify:(playlist|album|track|artist|episode|show):([A-Za-z0-9]+)/i.exec(s);
  if (uri) return `https://open.spotify.com/embed/${uri[1].toLowerCase()}/${uri[2]}?utm_source=generator&theme=0`;
  const url = /open\.spotify\.com\/(?:intl-[a-z-]+\/)?(playlist|album|track|artist|episode|show)\/([A-Za-z0-9]+)/i.exec(s);
  if (url) return `https://open.spotify.com/embed/${url[1].toLowerCase()}/${url[2]}?utm_source=generator&theme=0`;
  return null;
}

let spotifyReady = false;
function initSpotifyDock() {
  if (spotifyReady) return;
  spotifyReady = true;
  const dock = document.getElementById("spotify-dock")!;
  const saved = localStorage.getItem("relay_spotify_url") || SPOTIFY_PRESETS[0][1];
  const frame = h("iframe", {
    title: "Spotify Focus Player",
    src: toSpotifyEmbed(saved) ?? toSpotifyEmbed(SPOTIFY_PRESETS[0][1])!,
    allow: "autoplay; clipboard-write; encrypted-media; fullscreen; picture-in-picture",
    loading: "lazy",
  }) as HTMLIFrameElement;
  const urlIn = h("input", { type: "url", placeholder: "Paste Spotify playlist or track link…", value: saved }) as HTMLInputElement;
  const loadUrl = (raw: string) => {
    const embed = toSpotifyEmbed(raw);
    if (!embed) { toast("Paste a valid Spotify playlist, album, or track link.", "warn"); return; }
    urlIn.value = raw.trim();
    localStorage.setItem("relay_spotify_url", raw.trim());
    frame.src = embed;
    document.getElementById("music-btn")?.classList.add("on");
  };
  dock.replaceChildren(
    h("div", { class: "spotify-head" },
      h("b", null, "Focus Music"),
      btn("btn ghost sm", () => toggleSpotifyDock(false) , "Hide")),
    h("div", { class: "chips spotify-presets" },
      ...SPOTIFY_PRESETS.map(([name, url]) =>
        h("button", { type: "button", class: "chip", onclick: () => loadUrl(url) }, name))),
    h("form", { class: "spotify-form", onsubmit: (e: Event) => { e.preventDefault(); loadUrl(urlIn.value); } },
      urlIn,
      h("button", { type: "submit", class: "btn ghost sm" }, "Play")),
    frame);
}

function toggleSpotifyDock(force?: boolean) {
  initSpotifyDock();
  const dock = document.getElementById("spotify-dock")!;
  const show = force !== undefined ? force : Boolean(dock.hidden);
  dock.hidden = !show;
  document.getElementById("music-btn")?.classList.toggle("on", show || Boolean(localStorage.getItem("relay_spotify_url")));
}

// the Back button and links to #week / #tasks / #inbox switch tabs too
addEventListener("hashchange", () => {
  // Same-tab #pair= navigation (tab already loaded): sign in + close the dialog.
  if (parsePairingToken(location.hash)) { void applyPairingHash(true); return; }
  const v = location.hash.slice(1) as View;
  if (["today", "week", "board", "tasks", "inbox"].includes(v) && v !== view) { detachMatrixKeyboard(); view = v; render(); }
});
function go(v: View) { if (view !== v) detachMatrixKeyboard(); view = v; location.hash = v; render(); (document.getElementById("view") as HTMLElement).focus({ preventScroll: true }); scrollTo({ top: 0 }); }

// ------------------------------------------------------------------ render
let renderQueued = false;
const deferredBlurEls = new WeakSet<Element>();

function renderChrome() {
  const s = store.state;
  const t = now();
  const hr = t.getHours();
  document.getElementById("greet")!.textContent = hr < 12 ? "Good morning" : hr < 18 ? "Good afternoon" : "Good evening";
  document.getElementById("date")!.textContent = t.toLocaleDateString("en-US", { weekday: "long", month: "long", day: "numeric" });
  const dot = document.getElementById("sync")!;
  dot.className = `sync-dot ${store.status}`;
  dot.title = store.status === "synced" ? "Synced with relay" : store.status === "offline" ? `Offline: changes are saved and will sync (${store.lastError})` : store.status === "error" ? `The relay refused the last save: ${store.lastError}` : "Syncing…";
  const newCount = s.inbox.filter((i) => i.status === "new").length + s.drafts.filter((d) => d.status === "draft" || d.status === "failed").length;
  const badge = document.getElementById("inbox-badge")!;
  badge.textContent = newCount ? String(newCount) : "";
  badge.hidden = !newCount;
  for (const b of document.querySelectorAll<HTMLElement>(".tab")) { b.classList.toggle("on", b.dataset.view === view); if (b.dataset.view === view) b.setAttribute("aria-current", "page"); else b.removeAttribute("aria-current"); }
  renderModelChip();
  renderFocus();
  if (store.offline && !offlineAsked) askOffline();
}

let offlineAsked = false;
function askOffline(): void {
  offlineAsked = true;
  let settled = false;
  const pick = (use: boolean) => { settled = true; store.settleOffline(use); close(); };
  const close = sheet("Changes that never reached the relay", h("div", { class: "stack" },
    h("p", { class: "muted" }, "This device has changes made offline, and the relay changed too. Which copy do you want to keep? Closing this asks again next time."),
    h("div", { class: "row end" },
      btn("btn ghost", () => pick(false) , "Keep the relay's"),
      btn("btn primary", () => pick(true) , "Use this device's"))),
    // #523 #6: X/Escape/scrim dismiss leaves it unsettled — re-ask next render.
    { onClose: () => { if (!settled) offlineAsked = false; } });
}

function render() {
  if (renderQueued) return;
  renderQueued = true;
  requestAnimationFrame(() => {
    renderQueued = false;
    const main = document.getElementById("view")!;
    renderChrome();
    // Matrix keyboard is document-level: detach whenever we're not on Matrix.
    if (view !== "tasks" || tasksMode !== "matrix") detachMatrixKeyboard();
    if (bootPending) {
      main.replaceChildren(h("div", { class: "page" },
        h("section", { class: "card pad stack", style: "--i:0", "aria-busy": "true" },
          h("h1", null, "Loading your schedule…"),
          h("p", { class: "muted" }, "Syncing with your relay — one moment."))));
      return;
    }
    if (isAuthErrorText(store.lastError) || (!store.hasSynced && store.version === 0)) {
      // Never wipe the view blank: the schedule is safe on the relay, this device just isn't signed in.
      // (Also covers the pre-load flash: version 0 + never synced = don't paint defaultState().)
      main.replaceChildren(h("div", { class: "page" },
        h("section", { class: "card pad stack", style: "--i:0" },
          h("h1", null, "Sign in to load your schedule"),
          h("p", { class: "muted" }, "Your schedule is saved on the relay — sign in or paste your pair link to load it. Nothing was changed on this device."),
          h("div", { class: "row wrap" },
            btn("btn primary", () => openLoginSheet() , "Sign in"),
            btn("btn ghost", () => openLoginSheet(true) , "Paste pairing link")))));
      if (!tokenHintShown) {
        tokenHintShown = true;
        openLoginSheet();
      }
      return;
    }
    const active = document.activeElement as (HTMLInputElement & HTMLSelectElement & HTMLTextAreaElement) | null;
    const isLiveFilter = !!(active && main.contains(active) && (
      active.classList?.contains("mx-search-input")
      || (active as HTMLInputElement).type === "search"));
    let focusRestore: { cls: string; tag: string; selStart: number | null; selEnd: number | null; value: string } | null = null;
    if (active && main.contains(active) && /INPUT|TEXTAREA|SELECT/.test(active.tagName) && (active as HTMLInputElement).type !== "checkbox" && lastView === view && !isLiveFilter) {
      if (!deferredBlurEls.has(active)) {
        deferredBlurEls.add(active);
        active.addEventListener("blur", () => render(), { once: true });
      }
      return; // don't yank the field out from under the user
    }
    if (isLiveFilter && active) {
      let ss: number | null = null, se: number | null = null;
      try { ss = active.selectionStart ?? null; se = active.selectionEnd ?? null; } catch { /* SELECT has no selection */ }
      focusRestore = { cls: active.className ?? "", tag: active.tagName, selStart: ss, selEnd: se, value: (active as HTMLInputElement).value ?? "" };
    }
    const s = store.state;
    const sameView = lastView === view;
    const prevScrollY = sameView ? window.scrollY : 0;
    if (sameView) {
      const wk = main.querySelector<HTMLElement>(".week"); if (wk) preservedWeekScrollLeft = wk.scrollLeft;
      const bd = main.querySelector<HTMLElement>(".board"); if (bd) preservedBoardScrollLeft = bd.scrollLeft;
      const dl = main.querySelector<HTMLDetailsElement>("details.done-list"); if (dl) preservedDoneListOpen = dl.open;
    }
    const body = view === "today" ? Today(s) : view === "week" ? Week(s) : view === "board" ? Board(s) : view === "tasks" ? Tasks(s) : Inbox(s);
    const wrap = h("div", { class: `page ${!sameView ? "enter" : ""}` }, body);
    main.replaceChildren(wrap);
    if (sameView) {
      if (preservedWeekScrollLeft != null) { const wk = main.querySelector<HTMLElement>(".week"); if (wk) wk.scrollLeft = preservedWeekScrollLeft; }
      if (preservedBoardScrollLeft != null) { const bd = main.querySelector<HTMLElement>(".board"); if (bd) bd.scrollLeft = preservedBoardScrollLeft; }
      if (preservedDoneListOpen != null) { const dl = main.querySelector<HTMLDetailsElement>("details.done-list"); if (dl) dl.open = preservedDoneListOpen; }
    }
    if (focusRestore) {
      const sel = focusRestore.tag === "SELECT" ? "select" : focusRestore.cls.includes("mx-search-input") ? ".mx-search-input" : 'input[type="search"], select';
      const target = main.querySelector<HTMLInputElement & HTMLSelectElement>(sel);
      if (target) {
        try {
          target.focus({ preventScroll: true });
          if ("value" in target && target.value !== focusRestore.value) target.value = focusRestore.value;
          if (focusRestore.selStart != null && typeof (target as HTMLInputElement).setSelectionRange === "function")
            (target as HTMLInputElement).setSelectionRange(focusRestore.selStart, focusRestore.selEnd ?? focusRestore.selStart);
        } catch { /* element gone */ }
      }
    }
    lastView = view;
    lastRenderedRevision = store.revision;
    if (sameView && prevScrollY > 0 && window.scrollY !== prevScrollY) {
      window.scrollTo({ top: prevScrollY });
    }
  });
}

function relayPoolSummary(): { mode: "auto" | "fallback" | "pinned"; pool: string[]; short: string; detail: string } {
  const rawMode = String(integrations.local_llm_auto_route ?? "");
  const mode: "auto" | "fallback" | "pinned" = rawMode === "fallback" || rawMode === "pinned" ? rawMode : "auto";
  const pool = String(integrations.local_llm_fallbacks ?? "").split(",").map((s) => s.trim()).filter(Boolean);
  if (mode === "pinned" || !pool.length) return { mode, pool, short: "", detail: "" };
  const short = mode === "auto" ? `Auto (+${pool.length})` : `Fallback (+${pool.length})`;
  const detail = mode === "auto"
    ? `Auto-route pool (+${pool.length}): ${pool.join(", ")}`
    : `Fallback pool (+${pool.length}): ${pool.join(", ")}`;
  return { mode, pool, short, detail };
}

function modelDisplayName(id?: string, label?: string): string {
  if (label) return label;
  if (id === "native") return relayModelName || "Relay AI";
  return MODELS.find((m) => m.id === id)?.label ?? (id ? id : "Smart AI");
}

/** Last real round-trip to the model: proves it is actually connected, not just "loaded". */
let aiConn: { ok: boolean; ms: number; error?: string; at: number } | null = null;
async function pingAI(): Promise<void> {
  if (!llm.ready) { aiConn = null; renderModelChip(); return; }
  const r = await llm.ping();
  aiConn = { ...r, at: Date.now() };
  renderModelChip();
  if (!r.ok) toast(`AI not connecting: ${r.error}`, "warn");
}

function renderModelChip() {
  const c = document.getElementById("model-chip");
  if (!c) return;
  const { state: st } = llmStatus;
  const requestedModel = llmStatus.model ?? localStorage.getItem("llm_model") ?? undefined;
  const name = modelDisplayName(requestedModel, llmStatus.modelLabel);
  const isRelayDefault = requestedModel === "native";
  const routing = isRelayDefault ? relayPoolSummary() : null;
  const conn = st === "ready" && aiConn ? (aiConn.ok ? "online" : "offline") : "";
  c.className = `chip model ${st} ${conn}`;
  const routingTip = routing?.detail ? ` · ${routing.detail}` : "";
  const fallbackTip = isRelayDefault && relayFallbackActive ? " · Cloud fallback active" : "";
  c.title = `${llmStatus.provider ? `${llmStatus.provider} · ` : ""}${name} · ${llmStatus.text}` +
    routingTip + fallbackTip +
    (aiConn ? (aiConn.ok ? ` · connected (${(aiConn.ms / 1000).toFixed(1)}s round-trip)` : ` · NOT connecting: ${aiConn.error}`) : "");
  c.setAttribute("aria-label", `AI model: ${name}${routing?.short ? ` (${routing.short})` : ""}. ${llmStatus.text}. Click to switch models.`);
  const dotColor = conn === "online" ? "#22c55e" : conn === "offline" ? "#ef4444" : st === "loading" || (st === "ready" && !aiConn) ? "#f59e0b" : "#9ca3af";
  const readyLabel = isRelayDefault && relayFallbackActive ? "Cloud fallback"
    : routing?.short ? routing.short : "Active";
  const stateText = st === "ready" ? readyLabel : st === "loading" ? `Loading ${Math.round(llmStatus.progress * 100)}%`
    : st === "unsupported" ? "Unavailable" : st === "error" ? "Load failed" : "Off";
  c.replaceChildren(
    h("span", { style: `display:inline-block;width:8px;height:8px;border-radius:50%;background:${dotColor};margin-right:4px` }),
    svg(ICON.spark),
    h("span", { class: "model-name" }, st === "off" && !requestedModel ? "Smart AI off" : name),
    ...(st === "off" && !requestedModel ? [] : [h("small", { class: "model-status" }, stateText)]));
}

// ------------------------------------------------------------------ Today
let tunnelVision = localStorage.getItem("tunnel_vision") === "1";

function timeUntilHardStop(s: State, t: Date): string {
  const fixed = fixedSpans(s.rules, startOfDay(t), s.events)
    .filter((f) => (f.kind === "dinner" || f.kind === "sleep" || f.kind === "event") && f.s > t)
    .sort((a, b) => a.s.getTime() - b.s.getTime())[0];
  if (!fixed) return "";
  const m = Math.max(1, Math.round((fixed.s.getTime() - t.getTime()) / 60000));
  const label = fixed.kind === "sleep" ? `${hm12(fmtLocal(fixed.s))} cutoff` : fixed.title;
  return `${fmtMins(m)} left before ${label}`;
}

function winsTodayCount(s: State, today: string): number {
  const doneBlocks = s.blocks.filter((b) => b.date === today && b.status === "done").length;
  const doneSteps = s.tasks.filter((x) => x.first_step_done).length;
  const doneSess = s.sessions.filter((se) => se.ended_at?.startsWith(today)).length;
  return doneBlocks + doneSteps + doneSess;
}

/** Screens only some visits need are downloaded when first opened, so the app itself loads sooner. */
const later = <T,>(part: Promise<T>, open: (m: T) => unknown): void =>
  void part.then(open, () => toast("Couldn't open that. Check your connection and reload the page.", "warn"));

function openClassNotesModal(): void {
  // Seed concept nodes from the Study Graph (curated concepts + persisted lecture nodes)
  // so the first Whisper chunk already knows the class vocabulary.
  let initialNodes: ClassNoteNode[] = [];
  try {
    const graph = buildStudyGraph(store.state, new Date());
    initialNodes = graph.nodes
      .filter((n) => n.kind === "concept")
      .sort((a, b) => b.weight - a.weight)
      .slice(0, 40)
      .map((n) => ({
        id: n.id.replace(/^concept:/, "").replace(/^classnote:/, ""),
        class_name: typeof n.meta?.className === "string" ? n.meta.className : (n.subject ?? ""),
        label: n.label,
        detail: n.detail,
        kind: "concept" as const,
        subject: n.subject,
        source: n.meta?.source === "class_notes" ? "server" as const : "graph" as const,
        seen_count: typeof n.meta?.seenCount === "number" ? n.meta.seenCount : 1,
        last_seen_at: typeof n.meta?.lastSeenAt === "string" ? n.meta.lastSeenAt : undefined,
      }));
  } catch { /* graph priming is best-effort; server nodes still load in the sheet */ }
  later(import("./app/classNotes"), ({ openClassNotes, distillTranscriptWithModel }) => openClassNotes(classNames(store.state), {
    initialNodes,
    // Knowledge wiring (optional deps; harmless if the sheet doesn't support them yet).
    initialProfiles: store.state.teacher_profiles ?? [],
    initialCourseContexts: store.state.course_contexts ?? [],
    initialEvents: store.state.events,
    onProfilesChanged: (profiles) => {
      store.update((st) => { st.teacher_profiles = profiles; });
    },
    onNodesChanged: (nodes) => {
      // Graph-seeded priming nodes (source "graph") must never pollute persisted
      // class_note_nodes — only real lecture/server nodes are saved back.
      const persisted = nodes.filter((n) => n.source !== "graph");
      store.update((st) => { st.class_note_nodes = persisted; });
    },
    onAddTasks: (items) => {
      const created = items.map((it) => newTask(
        it.title,
        it.course,
        it.due ? `${it.due}T21:00` : null,
        "class-notes",
      ));
      if (created.length) engine.addTasks(created);
    },
    onDistillTranscript: async (transcript, opts) => {
      try {
        const res = await distillTranscriptWithFreeModel(opts.className, transcript, opts.model, api);
        if (res.markdown) return { markdown: res.markdown, concepts: res.concepts };
      } catch { /* fall back to direct markdown prompt */ }
      return distillTranscriptWithModel(transcript, opts.model, opts.className, api);
    },
  }));
}

async function openHomeworkDistillSheet(t: Task): Promise<void> {
  const models = await fetchFreeDistillModels(api);
  const sel = h("select", { class: "mx-distill-model-select" },
    ...models.map((m) => h("option", { value: m.id }, `${m.name}`)),
  ) as HTMLSelectElement;
  const body = h("div", { class: "stack" },
    h("p", { class: "muted small" }, "Uses a zero-cost OpenRouter :free model to estimate minutes, cognitive load, key concepts, and concrete steps."),
  );
  const runBtn = h("button", { type: "button", class: "btn primary" }, "Run free-model distill") as HTMLButtonElement;
  let lastResult: Awaited<ReturnType<typeof distillHomeworkWithFreeModel>> | null = null;
  const applyBtn = h("button", { type: "button", class: "btn primary", hidden: true }, "Apply to task & replan") as HTMLButtonElement;

  const close = sheet(`AI Distill: ${t.title}`, h("div", { class: "stack" },
    h("label", null, "Free model", sel),
    h("div", { class: "row wrap" }, runBtn, applyBtn),
    body,
  ), { wide: true });

  runBtn.onclick = async () => {
    runBtn.disabled = true;
    runBtn.textContent = "Distilling…";
    try {
      const res = await distillHomeworkWithFreeModel(t, store.state, now(), sel.value, api);
      lastResult = res;
      applyBtn.hidden = false;
      const nodes: HTMLElement[] = [
        h("div", { class: "row wrap" },
          h("span", { class: "pill" }, `~${res.est_minutes} min`),
          h("span", { class: "pill" }, `Load ${res.cognitive_load}/5`),
          ...res.concepts.slice(0, 6).map((c) => h("span", { class: "pill subtle" }, c)),
        ),
      ];
      if (res.first_step) nodes.push(h("p", null, h("b", null, "First step: "), res.first_step));
      if (res.steps.length) nodes.push(h("ol", { class: "steps" }, ...res.steps.map((st) => h("li", null, `${st.title} · ${st.minutes} min (L${st.load})`))));
      if (res.tip) nodes.push(h("p", { class: "muted small" }, `Tip: ${res.tip}`));
      body.replaceChildren(...nodes);
    } catch (err) {
      toast(`Distill failed: ${(err as Error).message}`, "warn");
    } finally {
      runBtn.disabled = false;
      runBtn.textContent = "Run free-model distill";
    }
  };
  applyBtn.onclick = () => {
    if (!lastResult) return;
    engine.applyHomeworkDistill(t.id, lastResult);
    close();
    editToast(`Distilled “${t.title}” (~${lastResult.est_minutes}m) and replanned.`);
  };
}

/** Break the task into ordered steps (the model reads the assignment's directions; a template
 *  when it can't), save them, and show the first one not done yet. */
async function breakDownTask(t: Task): Promise<void> {
  const left = Math.max(15, (t.human_minutes ?? t.estimated_minutes) - t.logged_minutes);
  const { steps } = await llm.breakDown(t, left, t.cognitive_load, store.state.rules.min_block_min);
  store.update((st) => {
    const tk = st.tasks.find((x) => x.id === t.id);
    if (!tk) return;
    tk.steps = [...(tk.steps ?? []).filter((x) => x.done), ...steps];
    const next = tk.steps.find((x) => !x.done);
    tk.first_step = next ? `${next.title} (${next.minutes} min)` : undefined;
    tk.first_step_done = false;
  });
}

/** Tick the shown step; the next step (if any) takes its place. */
let lastTick = { id: "", at: 0 };
function tickStep(taskId: string): boolean {
  let finished = false;
  store.update((st) => {
    const tk = st.tasks.find((x) => x.id === taskId);
    if (!tk) return;
    // a double-click's second click lands on the next step's box; ignore it (the update still redraws the box)
    if (lastTick.id === taskId && Date.now() - lastTick.at < 500) return;
    lastTick = { id: taskId, at: Date.now() };
    const step = tk.steps?.find((x) => !x.done && tk.first_step?.startsWith(x.title));
    if (!step || tk.first_step_done) { tk.first_step_done = !tk.first_step_done; finished = !!tk.first_step_done; return; }
    step.done = true;
    finished = true;
    const next = tk.steps!.find((x) => !x.done);
    if (next) tk.first_step = `${next.title} (${next.minutes} min)`;
    else tk.first_step_done = true;
  });
  return finished;
}

function StepList(t: Task) {
  if (!t.steps?.length || t.steps.length < 2) return null;
  return h("ol", { class: "steps muted small" }, t.steps.map((x) =>
    h("li", { class: x.done ? "done" : "" }, `${x.title} · ${x.minutes} min`)));
}

function Today(s: State) {
  const t = now();
  const m = s.momentum;
  const mode = m?.mode ?? "steady";
  const copy = MODE_COPY[mode];
  const rec = m ? recentRecord(m) : { hits: 0, total: 0 };
  const today = fmtDate(t);
  const blocks = s.blocks.filter((b) => b.date === today).sort((a, b) => a.start.localeCompare(b.start));
  const next = s.blocks.filter((b) => b.status === "planned" && parseLocal(b.end) > t).sort((a, b) => a.start.localeCompare(b.start))[0];
  const live = next && parseLocal(next.start) <= t;
  const hardStop = timeUntilHardStop(s, t);
  const wins = winsTodayCount(s, today);
  const fixed = fixedSpans(s.rules, startOfDay(t), s.events).filter((f) => !isHiddenHold(f));
  // Only what's still ahead (plus what's already done today). Slipped blocks were re-planned, so they're noise here.
  const shown = blocks.filter((b) => b.status === "done" || (b.status === "planned" && parseLocal(b.end) > t));
  const items: { at: string; node: HTMLElement }[] = [];
  for (let i = 0; i < shown.length; i++) {
    const b = shown[i];
    items.push({ at: b.start, node: BlockRow(b, next?.id === b.id) });
    const nxt = shown[i + 1];
    if (nxt && b.status === "planned" && nxt.status === "planned") {
      const gap = Math.round((parseLocal(nxt.start).getTime() - parseLocal(b.end).getTime()) / 60000);
      if (gap >= 5 && gap <= 20) {
        items.push({ at: b.end, node: h("li", { class: "transition-buf" }, `Break · ${gap} min (water, stretch)`) });
      }
    }
  }
  for (const f of fixed) if (f.e > t && f.kind !== "break")
    items.push({ at: fmtLocal(f.s), node: h("li", { class: `fixed ${f.kind}` },
      // an all-day event (a trip, skiing) has no start time worth showing
      h("time", null, f.e.getTime() - f.s.getTime() >= 23 * 3600e3 ? "All day" : hm12(fmtLocal(f.s))), h("span", null, fixedLabel(f.kind, f.title))) });
  items.sort((a, b) => a.at.localeCompare(b.at));
  const goals = s.buckets.filter((b) => b.key !== SCHOOL && b.target_hours > 0);
  const missedToday = blocks.filter((b) => b.status === "missed").length;
  const left = shown.filter((b) => b.status === "planned").reduce((a, b) => a + mins(b), 0);
  const risks = s.meta.at_risk;
  const inClass = fixed.some((f) => f.kind === "school" && f.s <= t && t < f.e);

  const tunnelBtn = h("button", {
    type: "button",
    class: `btn sm ${tunnelVision ? "primary" : "ghost"}`,
    onclick: () => { tunnelVision = !tunnelVision; localStorage.setItem("tunnel_vision", tunnelVision ? "1" : "0"); render(); },
  }, tunnelVision ? "Show full day" : "Just this block");

  if (tunnelVision) {
    const linkedTask = next?.task_id ? s.tasks.find((x) => x.id === next.task_id) : undefined;
    const totalM = next ? mins(next) : 25;
    const elapsedM = live && next ? Math.max(0, (t.getTime() - parseLocal(next.start).getTime()) / 60000) : 0;
    const remM = Math.max(0, Math.round(totalM - elapsedM));
    const frac = Math.min(1, elapsedM / Math.max(1, totalM));
    return [
      h("div", { class: "row", style: "justify-content:space-between;align-items:center" },
        h("div", { class: "row wrap" },
          hardStop ? h("span", { class: "hard-stop" }, hardStop) : null,
          h("span", { class: "wins-pill" }, `${wins} win${wins === 1 ? "" : "s"} today`)),
        tunnelBtn),
      next ? h("section", { class: `card now-only ${color(next)}` },
        h("span", { class: "pill", style: "justify-self:center" }, live ? "One thing right now" : `Next up · ${relTime(parseLocal(next.start), t)}`),
        h("h1", { style: "margin:0" }, next.title),
        h("div", { class: "now-only-ring" },
          ring(frac, 150, 11),
          h("div", { class: "now-only-time" }, `${remM}m`)),
        linkedTask?.first_step ? h("label", { class: `first-step ${linkedTask.first_step_done ? "done" : ""}` },
          h("input", { type: "checkbox", checked: !!linkedTask.first_step_done, onchange: () => {
            if (tickStep(linkedTask.id)) { navigator.vibrate?.([30, 40, 60]); confetti(); }
          } }),
          h("span", null, linkedTask.first_step)) : null,
        h("div", { class: "row center wrap" },
          h("button", { class: "btn primary big", onclick: () => engine.timerStart({ blockId: next.id, minutes: 5 }) }, svg(ICON.play), "Start 5-Min Micro-Start"),
          h("button", { class: "btn ghost big", onclick: async () => {
            if (!linkedTask) { openBlock(next); return; }
            await breakDownTask(linkedTask);
          } }, "Stuck / Break Down"))) :
        h("section", { class: "card now-only" },
          h("h2", null, "Nothing else queued today"),
          h("p", { class: "muted" }, "Take the rest of the evening guilt-free.")),
    ];
  }

  return [
    h("section", { class: `card status ${mode}`, style: "--i:0", title: copy.line },
      h("span", { class: "status-ico", "aria-hidden": "true" }, svg(MODE_ICON[mode])),
      h("div", { class: "status-text" },
        h("b", null, copy.title),
        h("small", null, missedToday ? `${missedToday} block${missedToday > 1 ? "s" : ""} rolled over. Adjusted later for you.`
          : rec.total ? `${Number.isInteger(rec.hits) ? rec.hits : rec.hits.toFixed(1)} of your last ${rec.total} blocks done` : copy.line)),
      h("div", { class: "row wrap", style: "gap:6px;align-items:center" },
        h("span", { class: "wins-pill" }, `${wins} win${wins === 1 ? "" : "s"} today`),
        hardStop ? h("span", { class: "hard-stop" }, hardStop) : null,
        h("button", { type: "button", class: `btn sm ${inClass ? "primary" : "ghost"}`, onclick: openClassNotesModal }, svg(ICON.mic), "Class notes"),
        tunnelBtn),
      h("div", { class: "mood", role: "group", "aria-label": "How are you feeling?" },
        ...["😫", "😕", "🙂", "😊", "🤩"].map((e, i) => h("button", { class: "emoji", title: ["Rough", "Meh", "Okay", "Good", "Great"][i], "aria-label": `Feeling ${["rough", "meh", "okay", "good", "great"][i]}`,
          onclick: () => { engine.checkIn(i + 1); toast(i < 2 ? "Thanks. I lightened things up a bit." : "Nice! Keeping the plan rolling.", "ok"); } }, e)))),
    AttentionCard(s, 3),
    next ? h("section", { class: `card next ${color(next)}`, style: "--i:1" },
      h("div", { class: "next-meta" }, h("span", { class: "pill" }, live ? "Now" : `Up next · ${relTime(parseLocal(next.start), t)}`),
        h("span", { class: "muted" }, `${hm12(next.start)} – ${hm12(next.end)} · ${mins(next)} min`)),
      h("h2", null, next.title),
      (() => { const t = next.kind === "bucket" ? trackFor(next.bucket) : undefined; return t ? TrackSession(s, t) : null; })(),
      h("div", { class: "row" },
        h("button", { class: "btn primary big", onclick: () => engine.timerStart({ blockId: next.id }) }, svg(ICON.play), "Start focus"),
        btn("btn ghost", () => openBlock(next) , "Change"))) :
      h("section", { class: "card next empty", style: "--i:1" }, h("h2", null, "Nothing else planned today"), h("p", { class: "muted" }, "Enjoy the free time, or tell me what's coming up.")),
    risks.length ? h("section", { class: "card risk", style: "--i:2" },
      h("b", null, "Heads up: "),
      h("span", null, risks.slice(0, 2).map((r) => `${r.title} (${r.minutes} min short)`).join(" · ")),
      risks.length > 2 ? h("span", { class: "muted" }, ` and ${risks.length - 2} more`) : null) : null,
    h("section", { class: "card", style: "--i:3" },
      h("div", { class: "card-head" }, h("h3", null, "Rest of today"),
        h("div", { class: "row", style: "flex-wrap:wrap" },
          h("span", { class: "muted", style: "white-space:nowrap" }, left ? `${fmtMins(left)} of work left` : "All done"),
          addBlockButton("btn sm"),
          btn("btn ghost sm", () => clearDayWithConfirm(today), "Clear today"),
          btn("btn ghost sm", () => openManualDayBuilder(fmtDate(addDays(t, 1))), "Plan tomorrow"),
          btn("btn ghost sm", openDailyReview, "Daily review"))),
      h("p", { class: "muted small" }, describeDayCapacity(dayCapacity(s, today, t))),
      isManualDay(s.rules, today) ? h("div", { class: "manual-banner", role: "status" },
        h("span", { class: "manual-banner-text" },
          h("span", { class: "manual-pill" }, "Manual day"),
          " Auto-plan is paused so your blocks stay put."),
        h("div", { class: "row wrap", style: "gap:6px" },
          btn("btn sm", () => openManualDayBuilder(today), "Build manually"),
          btn("btn ghost sm", () => { engine.resumeAutoDay(today); editToast("Auto-plan resumed for today."); }, "Resume auto-plan"))) : null,
      items.length ? h("ol", { class: "timeline" }, items.map((x) => x.node)) : h("p", { class: "muted" }, isManualDay(s.rules, today) ? "Manual day — tap Build manually or + Add block to plan it your way." : "Nothing left on today's plan.")),
    goals.length ? h("section", { class: "card", style: "--i:4" },
      h("div", { class: "card-head" }, h("h3", null, "This week's goals"), h("button", { class: "link", onclick: openSettings }, "Edit")),
      h("div", { class: "goals" }, goals.map((b) => {
        const f = Math.min(1, b.logged_minutes / (b.target_hours * 60));
        return h("div", { class: `goal ${COLORS[b.key] ?? "teal"}` },
          h("span", null, bucketShort(b.key)),
          h("div", { class: "bar", role: "img", "aria-label": `${Math.round(f * 100)}% of goal` }, h("i", { style: `width:${Math.round(f * 100)}%` })),
          h("small", null, `${(b.logged_minutes / 60).toFixed(1).replace(/\.0$/, "")}/${b.target_hours}h`));
      }))) : null,
    ...TRACKS.filter((t) => s.buckets.some((b) => b.key === t.key)).map((t, i) => TrackCard(s, t, 5 + i)),
  ];
}

// ---------------------------------------------------------------- built-in session tracks (USAAIO, Physics, AIME)
const extLink = (url: string, label: string, cls = "btn ghost sm") =>
  h("a", { class: cls, href: url, target: "_blank", rel: "noopener noreferrer" }, label);

function markDay(t: Track, day: number, done: boolean): void {
  store.update((st) => setDone(st, t, day, done));
  if (done) {
    navigator.vibrate?.([30, 40, 60]); confetti();
    toast(`${t.key} ${t.unit} ${day} done. ${day < t.days.length ? `${t.unit} ${day + 1} is next.` : `All ${t.days.length} finished!`}`, "ok");
  }
}

/** Links for one session: its workbook (or folder), plus the folder when the first is a file. */
function trackLinks(t: Track, d: TrackDay) {
  const link = dayLink(t, d), folder = driveFolderUrl(t);
  return [link ? extLink(link.url, link.label) : null,
    link && folder && link.label !== "Open Drive folder" ? extLink(folder, "Drive folder") : null];
}

const AIME_CADENCE = "2 sessions/wk · 5 problems/session · spaced ≥1d apart";

/** The track's next session, shown inside a block of that goal. */
function TrackSession(s: State, t: Track) {
  const d = currentDay(s, t);
  if (!d) return h("p", { class: "muted" }, `All ${t.days.length} ${t.key} ${t.unit.toLowerCase()}s are done. Use this block for past papers and review.`);
  return h("div", { class: "usaaio-session" },
    h("div", { class: "usaaio-day" },
      h("b", null, `${t.unit} ${d.day} · ${d.theme}`),
      d.mock ? h("span", { class: "pill" }, "Timed") : null,
      t.key === "AIME" ? h("span", { class: "pill violet" }, AIME_CADENCE) : null),
    h("p", { class: "small" }, h("b", null, `${t.labels.math}: `), d.math),
    h("p", { class: "small" }, h("b", null, `${t.labels.lab}: `), d.lab),
    d.drills?.length ? h("ul", { class: "small usaaio-drills" }, d.drills.map((x) => h("li", null, x))) : null,
    h("div", { class: "row wrap" }, ...trackLinks(t, d),
      btn("btn ghost sm", () => markDay(t, d.day, true) , `${t.unit} ${d.day} done ✓`)));
}

/** Progress card on Today: where the student is in the track. */
function TrackCard(s: State, t: Track, i: number) {
  const done = doneDays(s, t).length, d = currentDay(s, t), n = t.days.length;
  const f = done / n;
  return h("section", { class: "card usaaio-card", style: `--i:${i}` },
    h("div", { class: "card-head" }, h("h3", null, t.name),
      h("button", { class: "link", onclick: () => openTrack(t) }, `All ${t.unit.toLowerCase()}s`)),
    t.key === "AIME" ? h("div", { class: "row wrap" }, h("span", { class: "pill violet" }, AIME_CADENCE)) : null,
    h("div", { class: `goal ${t.color}` }, h("span", null, `${t.unit === "Day" ? "Day" : "S"} ${d?.day ?? n}`),
      h("div", { class: "bar", role: "img", "aria-label": `${done} of ${n} done` }, h("i", { style: `width:${Math.round(f * 100)}%` })),
      h("small", null, `${done}/${n}`)),
    d ? h("p", { class: "small" }, h("b", null, d.theme), h("span", { class: "muted" }, ` · ${phaseOf(t, d.day)?.name ?? ""}`)) : h("p", { class: "small" }, "All done."),
    d ? h("div", { class: "row wrap" }, ...trackLinks(t, d),
      btn("btn ghost sm", () => markDay(t, d.day, true) , "Mark done ✓")) : null);
}

/** Every session of a track with links and done toggles. */
function openTrack(t: Track): void {
  const body = h("div", { class: "stack usaaio-list" });
  const draw = () => {
    const st = store.state, done = new Set(doneDays(st, t)), cur = currentDay(st, t)?.day;
    const row = (d: TrackDay) => {
      const link = dayLink(t, d);
      return h("li", { class: `usaaio-row ${done.has(d.day) ? "done" : ""} ${d.day === cur ? "current" : ""}` },
        h("label", { class: "row" },
          h("input", { type: "checkbox", checked: done.has(d.day), onchange: (e: Event) => { markDay(t, d.day, (e.target as HTMLInputElement).checked); draw(); } }),
          h("b", null, `${t.unit} ${d.day}`), h("span", null, d.theme), d.mock ? h("span", { class: "pill" }, "Timed") : null),
        h("p", { class: "small muted" }, `${t.labels.math}: ${d.math}`),
        h("p", { class: "small muted" }, `${t.labels.lab}: ${d.lab}`),
        link ? extLink(link.url, link.label, "link small") : null);
    };
    const folder = driveFolderUrl(t), roadmap = roadmapUrl(t);
    body.replaceChildren(
      ...(folder || roadmap ? [h("div", { class: "row wrap" }, folder ? extLink(folder, "Open Drive folder") : null, roadmap ? extLink(roadmap, "Roadmap doc") : null)] : []),
      ...t.phases.map((p) => h("div", null, h("h4", null, p.name), h("p", { class: "small muted" }, p.goal),
        h("ol", { class: "usaaio-days" }, t.days.filter((d) => d.day >= p.days[0] && d.day <= p.days[1]).map(row)))));
  };
  draw();
  sheet(t.title, body, { wide: true });
}

const BUCKET_SHORT: Record<string, string> = { RESEARCH: "Research", PHYSICS: "Physics", [SCHOOL]: "School" };
const bucketShort = (k: string) => BUCKET_SHORT[k] ?? k;
const fmtMins = (m: number) => (m < 60 ? `${m} min` : `${Math.floor(m / 60)}h${m % 60 ? ` ${m % 60}m` : ""}`);
/** Short label for small spaces: the bucket name, or the course without "/AP…" plus the assignment. */
function shortTitle(b: Block, courseOnly = false): string {
  if (b.kind === "bucket") return b.title.startsWith(REVIEW) ? (courseOnly ? `Review ${b.title.slice(REVIEW.length).split(/[/(]/)[0]}` : b.title) : customTitle(b, store.state.buckets) ?? bucketShort(b.bucket);
  const k = b.title.indexOf(": ");
  if (k < 0) return b.title;
  const course = b.title.slice(0, k).split(/[/(]/)[0].trim();
  return courseOnly ? course : `${course} · ${b.title.slice(k + 2)}`;
}

const MODE_ICON: Record<keyof typeof MODE_COPY, string> = { thriving: ICON.rocket, steady: ICON.waves, stretched: ICON.cloudSun, overloaded: ICON.heart };

function fixedLabel(kind: string, title: string): (HTMLElement | string)[] {
  const m: Record<string, [string, string]> = { school: [ICON.school, "School"], break: [ICON.cup, "Break"], dinner: [ICON.utensils, "Dinner"],
    sleep: [ICON.moon, "Wind down & sleep"], event: [ICON.ticket, title] };
  const [ico, text] = m[kind] ?? (title.startsWith("Get ready") ? [ICON.shirt, title] : ["", title]);
  return ico ? [svg(ico), text] : [text];
}

function relTime(d: Date, t: Date) {
  const m = Math.round((d.getTime() - t.getTime()) / 60000);
  if (m < 60) return `in ${m} min`;
  if (fmtDate(d) === fmtDate(t)) return `at ${hm12(fmtLocal(d))}`;
  if (fmtDate(d) === fmtDate(addDays(t, 1))) return `tomorrow ${hm12(fmtLocal(d))}`;
  const days = Math.round((startOfDay(d).getTime() - startOfDay(t).getTime()) / 86400000);
  if (days > 1 && days < 7) return `${d.toLocaleDateString("en-US", { weekday: "long" })} ${hm12(fmtLocal(d))}`;
  return `${d.toLocaleDateString("en-US", { month: "short", day: "numeric" })} · ${hm12(fmtLocal(d))}`;
}

function BlockRow(b: Block, isNext = false) {
  const t = now();
  const sT = parseLocal(b.start).getTime(), eT = parseLocal(b.end).getTime();
  const draining = b.status === "planned" && sT <= t.getTime() && eT > t.getTime();
  const fill = draining ? Math.max(0, Math.min(1, (t.getTime() - sT) / Math.max(1, eT - sT))) : 0;
  const quick = b.status === "planned" ? h("div", { class: "row wrap", style: "gap:4px" },
    btn("btn ghost sm", (e: Event) => { e.stopPropagation(); engine.timerStart({ blockId: b.id }); }, "Start Focus"),
    h("button", { type: "button", class: "btn ghost sm", title: "Move to the next free slot", onclick: (e: Event) => {
      e.stopPropagation();
      const slot = nextFreeSlotForBlock(store.state, b.id, now());
      if ("error" in slot) { toast(slot.error, "warn"); return; }
      const err = engine.moveBlock(b.id, slot.date, slot.start);
      if (err) toast(err, "warn"); else editToast(`Moved to ${slot.date} ${hm12(`${slot.date}T${slot.start}`)} (${slot.note}).`);
    } }, "Next free slot"),
    b.locked
      ? btn("btn ghost sm", (e: Event) => { e.stopPropagation(); const err = engine.editBlock(b.id, { pinned: false }); if (err) toast(err, "warn"); else editToast("Unpinned."); }, "Unpin")
      : btn("btn ghost sm", (e: Event) => { e.stopPropagation(); const err = engine.editBlock(b.id, { pinned: true }); if (err) toast(err, "warn"); else editToast("Pinned."); }, "Pin"),
    btn("btn ghost sm", (e: Event) => {
      e.stopPropagation();
      // Complete through the engine (logs planned minutes, trains CfC, never clobbers
      // another block's running timer). Falls back to a backdated timer if the engine
      // build without completeBlock is running.
      const eng = engine as Engine & { completeBlock?: (id: string, actualMinutes?: number) => void };
      if (typeof eng.completeBlock === "function") {
        eng.completeBlock(b.id, mins(b));
      } else {
        const running = store.state.timer;
        if (running.state !== "idle" && running.block_id && running.block_id !== b.id) {
          toast("A focus timer is already running — finish it first, then mark this done.", "warn");
          return;
        }
        engine.timerStart({ blockId: b.id });
        store.update((st) => {
          if (st.timer.state === "running" && st.timer.block_id === b.id) {
            st.timer.started_at = new Date(Date.now() - mins(b) * 60000).toISOString();
          }
        });
        engine.finishSession({ energy: "med", outcome: "done" });
      }
      editToast("Done.");
    } , "Done")) : null;
  return h("li", { class: `blk ${color(b)} ${b.status} ${isNext ? "is-next" : ""} ${draining ? "draining" : ""}`, style: draining ? `--fill:${fill.toFixed(3)}` : undefined, tabindex: "0", title: b.title, onclick: () => openBlock(b), onkeydown: (e: KeyboardEvent) => { if (e.key === "Enter") openBlock(b); } },
    h("time", null, hm12(b.start)),
    h("div", { class: "blk-body" },
      h("b", null, shortTitle(b)),
      h("small", null, `${mins(b)} min${b.locked ? " · kept" : ""}`),
      quick),
    b.status === "done" ? h("span", { class: "tick" }, svg(ICON.check)) : null);
}

function moveBlockWithPrompt(id: string, title: string, date: string, time: string, onMoved?: () => void) {
  const conflict = engine.previewMoveConflict(id, date, time);
  if (!conflict) {
    const err = engine.moveBlock(id, date, time);
    if (err) toast(err, "warn"); else { onMoved?.(); editToast("Moved and pinned."); }
    return;
  }
  if (conflict.reason === "block must start and end on the same day") {
    toast(conflict.reason, "warn");
    return;
  }
  const closePrompt = sheet("Override protected time?", h("div", { class: "stack" },
    h("p", null, `${title} at ${hm12(`${date}T${time}`)} ${conflict.reason}. Override it or shorten the block to fit?`),
    h("div", { class: "row end" },
      h("button", { class: "btn ghost", type: "button", onclick: () => closePrompt() }, "Cancel"),
      conflict.fitMin >= 15
        ? h("button", { class: "btn", type: "button", onclick: () => {
            closePrompt();
            const err = engine.moveBlock(id, date, time, { durationMin: conflict.fitMin });
            if (err) toast(err, "warn"); else { onMoved?.(); editToast(`Shortened to ${conflict.fitMin} min and pinned.`); }
          } }, `Shorten to ${conflict.fitMin} min`)
        : null,
      h("button", { class: "btn primary", type: "button", onclick: () => {
        closePrompt();
        const err = engine.moveBlock(id, date, time);
        if (err) toast(err, "warn"); else { onMoved?.(); editToast("Moved and pinned (overridden)."); }
      } }, "Override & move anyway"))));
}

/** Say what a hand edit did, with a way back. */
function editToast(text: string) {
  const id = engine.lastManual;
  toast(text, "ok", 8000, id ? { label: "Undo", run: () => {
    const label = engine.undoManual(id);
    toast(label ? `Undid: ${label}.` : "Something else changed after that; undo it from chat (“undo that”).", label ? "ok" : "warn");
  } } : undefined);
}

const fmtDurCompact = (m: number): string => {
  const r = Math.max(1, Math.round(m));
  if (r < 60) return `${r}m`;
  const hrs = Math.floor(r / 60), rem = r % 60;
  return rem ? `${hrs}h${rem}m` : `${hrs}h`;
};

function dayShortLabel(date: string, ref: Date = now()): string {
  const todayStr = fmtDate(ref);
  const tomorrowStr = fmtDate(addDays(ref, 1));
  if (date === todayStr) return "Today";
  if (date === tomorrowStr) return "Tomorrow";
  return parseLocal(`${date}T12:00`).toLocaleDateString("en-US", { weekday: "short", month: "short", day: "numeric" });
}

function taskDueCompact(dueAt: string | null | undefined, todayStr: string, tomorrowStr: string): string {
  if (!dueAt) return "";
  const d = parseLocal(dueAt);
  if (!Number.isFinite(d.getTime())) return "";
  const ds = fmtDate(d);
  if (ds < todayStr) return "Overdue";
  if (ds === todayStr) return "Due today";
  if (ds === tomorrowStr) return "Due tomorrow";
  return `Due ${d.toLocaleDateString("en-US", { weekday: "short" })}`;
}

/** Clear a day's planned blocks so the user can plan manually. Never deletes done blocks or piano. */
function clearDayWithConfirm(date: string, onDone?: () => void): void {
  const label = dayShortLabel(date);
  const planned = store.state.blocks.filter((b) => !b.deleted_at && b.date === date && b.status === "planned" && !isPianoItem(b));
  const autoCount = planned.filter((b) => !b.locked).length;
  const pinnedCount = planned.filter((b) => b.locked).length;
  if (pinnedCount === 0) {
    const res = engine.clearDay(date);
    editToast(res.cleared
      ? `Cleared ${res.cleared} block${res.cleared === 1 ? "" : "s"}. ${label} is ready for manual planning.`
      : `${label} is now a manual day (auto-plan paused).`);
    onDone?.();
    return;
  }
  const total = autoCount + pinnedCount;
  let close = () => {};
  const run = (includePinned: boolean) => {
    close();
    const res = engine.clearDay(date, { includePinned });
    const keptMsg = res.keptPinned ? ` (kept ${res.keptPinned} pinned)` : "";
    editToast(res.cleared
      ? `Cleared ${res.cleared} block${res.cleared === 1 ? "" : "s"}${keptMsg}. ${label} is paused for manual planning.`
      : `${label} is paused for manual planning${keptMsg}.`);
    onDone?.();
  };
  close = sheet(`Clear ${label}?`, h("div", { class: "stack" },
    h("p", { class: "muted" },
      `${label} has ${pinnedCount} pinned/manual block${pinnedCount === 1 ? "" : "s"}${autoCount ? ` and ${autoCount} auto-planned block${autoCount === 1 ? "" : "s"}` : ""}. Completed blocks and piano are never removed.`),
    h("div", { class: "row end wrap" },
      btn("btn ghost", () => close(), "Cancel"),
      btn("btn", () => run(false), autoCount ? `Clear unpinned only (${autoCount})` : "Keep pinned & pause auto"),
      btn("btn primary danger", () => run(true), `Clear all planned (${total})`))));
}

type SlotKind = "study" | "busy" | "event";
interface SlotForm { title?: string; kind?: SlotKind; goal?: string; taskId?: string; date: string; start: string; end: string; auto?: boolean; durationMin?: number }
type SlotSaveValue = { title: string; kind: SlotKind; goal: string; taskId: string; date: string; start: string; end: string; dates: string[]; auto: boolean; durationMin: number; previewSummary: string };

/** The one form for adding and editing a block or event. `save` returns an error, or null when done. */
function slotForm(init: SlotForm, opts: {
  kinds: SlotKind[];
  also?: boolean;
  allowAuto?: boolean;
  ignore?: string[];
  action: string;
  save: (v: SlotSaveValue) => string | null;
  done: () => void;
  onAddAnother?: (v: SlotSaveValue) => void;
}) {
  const s = store.state;
  const nowDate = now();
  const todayStr = fmtDate(nowDate);
  const tomorrowStr = fmtDate(addDays(nowDate, 1));
  let kind: SlotKind = init.kind ?? "study";
  let autoMode = !!init.auto;
  let manualModeChosen = false;
  let exactTimes = false;
  let selectedGoal = init.goal && init.goal !== SCHOOL ? init.goal : "";
  let selectedTaskId = init.taskId ?? "";
  let whatMode: "goal" | "task" | "custom" = selectedTaskId ? "task" : selectedGoal ? "goal" : init.title ? "custom" : "goal";
  let assignPickerOpen = !selectedTaskId;
  let assignQuery = "";
  let durationMin = Math.max(5, init.durationMin ?? (init.start && init.end ? minutesBetween(parseLocal(`${init.date}T${init.start}`), parseLocal(`${init.date}T${init.end}`)) : s.rules.block_min || 45));
  let previewSummary = "";

  const goals = s.buckets.filter((b) => b.key !== SCHOOL);
  const openTasks = () => store.state.tasks
    .filter((t) => !t.deleted_at && t.status === "open" && t.work_mode !== "classwork" && !isPianoItem(t))
    .sort((a, b) => (a.due_at ?? "9").localeCompare(b.due_at ?? "9"));

  const title = h("input", {
    value: init.title ?? "",
    maxlength: "80",
    placeholder: kind === "event" ? "Event name (e.g. Orchestra, Dentist)" : kind === "busy" ? "What is blocked off?" : "Optional label (e.g. Chapter 4)",
    "aria-label": "Name",
  }) as HTMLInputElement;
  const titleLabelText = h("span", null, "Name");
  const titleLabel = h("label", null, titleLabelText, title);

  const kindRow = h("div", { class: "chips", role: "group", "aria-label": "Type" });

  // --- "What it's for" centerpiece ---
  const whatBadge = h("span", { class: "muted small" });
  const goalChips = h("div", { class: "goal-chips", role: "group", "aria-label": "What it's for" });
  const selectedPill = h("div", { class: "selected-what-pill", hidden: true });
  const assignSearch = h("input", {
    type: "search",
    class: "assignment-search",
    placeholder: "Search assignments or courses…",
    "aria-label": "Search assignments",
    autocomplete: "off",
  }) as HTMLInputElement;
  const assignList = h("div", { class: "assignment-list", role: "listbox", "aria-label": "Assignments" });
  const assignWrap = h("div", { class: "assignment-picker", hidden: true }, assignSearch, assignList);
  const customNoteHost = h("div", { class: "what-custom-host" });
  const whatSection = h("div", { class: "slot-section what-picker" },
    h("div", { class: "slot-section-head" }, h("span", { class: "slot-section-title" }, "What it's for"), whatBadge),
    goalChips,
    selectedPill,
    assignWrap,
    customNoteHost);
  const nonStudyTitleHost = h("div", { class: "slot-nonstudy-title" });

  // --- "When" section ---
  const date = h("input", { type: "date", value: init.date, "aria-label": "Date" }) as HTMLInputElement;
  const dateQuickRow = h("div", { class: "date-quick-row", role: "group", "aria-label": "Quick date" });
  const modeRow = h("div", { class: "mode-seg", role: "group", "aria-label": "Scheduling mode" });
  const start = h("input", { type: "time", value: init.start, step: "300" }) as HTMLInputElement;
  const end = h("input", { type: "time", value: init.end, step: "300" }) as HTMLInputElement;
  const startSel = h("select", { "aria-label": "Select start time" }) as HTMLSelectElement;
  const startSelLabel = h("label", null, "Start time", startSel);
  const durInput = h("input", { type: "number", min: "5", max: "480", step: "5", value: String(durationMin), "aria-label": "Duration in minutes" }) as HTMLInputElement;
  const durField = h("label", null, "Minutes", durInput);
  const durChips = h("div", { class: "chips", role: "group", "aria-label": "Duration presets" });
  const durWrap = h("div", { class: "stack tight" }, durChips);
  const timeDurRow = h("div", { class: "field-row slot-time-dur" }, startSelLabel, durField);
  const freeRow = h("div", { class: "chips free-windows-row", role: "group", "aria-label": "Open windows" });
  const freeWrap = h("div", { class: "stack tight" }, h("span", { class: "muted small" }, "Open windows"), freeRow);
  const startLabel = h("label", null, "Start", start);
  const endLabel = h("label", null, "End", end);
  const exactWrap = h("div", { class: "field-row" }, startLabel, endLabel);
  const bestSlotBtn = h("button", { type: "button", class: "btn ghost sm" }, "✦ Pick best free slot");
  const exactToggle = btn("btn ghost sm", () => { exactTimes = !exactTimes; drawModes(); }, "Exact HH:MM");
  const auxRow = h("div", { class: "slot-aux-row" }, bestSlotBtn, exactToggle);
  const bestSlotNote = h("p", { class: "muted small slot-best-note", role: "status", "aria-live": "polite", hidden: true });
  const note = h("p", { class: "slot-note small", role: "status", "aria-live": "polite" });
  const also = new Set<string>();
  const alsoRow = h("div", { class: "chips" });
  const go = h("button", { type: "button", class: "btn primary" }, opts.action);
  const goAnother = opts.onAddAnother ? h("button", { type: "button", class: "btn" }, "Save & add another") : null;

  const actionLabel = () => {
    if (!opts.allowAuto) return opts.action;
    if (kind === "event") return "Add event";
    if (kind === "busy") return "Add busy time";
    return "Add block";
  };

  const syncEndFromStartAndDur = () => {
    if (start.value) end.value = hmAdd(start.value, durationMin) ?? "23:59";
  };

  const shortCourse = (c: string) => c.split(/[/(]/)[0].trim();

  const fitDurationToTask = (taskId: string) => {
    const tk = store.state.tasks.find((x) => x.id === taskId);
    const rem = tk ? Math.max(15, (tk.human_minutes ?? tk.estimated_minutes) - tk.logged_minutes) : 0;
    if (rem >= 5) {
      durationMin = Math.min(store.state.rules.block_min || 60, Math.round(rem / 5) * 5);
      durInput.value = String(durationMin);
      if (!autoMode) syncEndFromStartAndDur();
      drawDurChips();
    }
  };

  const selectedTarget = () => {
    if (kind !== "study") return { goal: "", taskId: "" };
    if (whatMode === "task" && selectedTaskId) return { goal: "", taskId: selectedTaskId };
    if (whatMode === "goal" && selectedGoal) return { goal: selectedGoal, taskId: "" };
    return { goal: "", taskId: "" };
  };

  const placeTitleInput = () => {
    if (kind !== "study") {
      titleLabelText.textContent = kind === "event" ? "Event name" : "What is blocked off?";
      title.placeholder = kind === "event" ? "Event name (e.g. Orchestra, Dentist)" : "What is blocked off?";
      nonStudyTitleHost.hidden = false;
      customNoteHost.hidden = true;
      if (!nonStudyTitleHost.contains(titleLabel)) nonStudyTitleHost.append(titleLabel);
      return;
    }
    nonStudyTitleHost.hidden = true;
    customNoteHost.hidden = false;
    titleLabelText.textContent = whatMode === "custom" ? "Block name" : "Optional label";
    title.placeholder = whatMode === "custom" ? "What will you study?" : "Optional label (e.g. Chapter 4)";
    if (!customNoteHost.contains(titleLabel)) customNoteHost.append(titleLabel);
  };

  const drawAssignList = () => {
    const q = assignQuery.trim().toLowerCase();
    const matches = openTasks().filter((t) =>
      !q || `${t.course} ${t.title}`.toLowerCase().includes(q));
    if (!matches.length) {
      assignList.replaceChildren(h("div", { class: "assignment-empty muted small" }, q ? `No assignments match “${assignQuery.trim()}”.` : "No open assignments."));
      return;
    }
    assignList.replaceChildren(...matches.slice(0, 40).map((t) => {
      const rem = Math.max(0, (t.human_minutes ?? t.estimated_minutes) - t.logged_minutes);
      const due = taskDueCompact(t.due_at, todayStr, tomorrowStr);
      const active = selectedTaskId === t.id;
      return h("button", {
        type: "button",
        role: "option",
        "aria-selected": String(active),
        class: `assignment-row ${active ? "on" : ""}`,
        onclick: () => {
          selectedTaskId = t.id;
          selectedGoal = "";
          whatMode = "task";
          assignPickerOpen = false;
          assignQuery = "";
          assignSearch.value = "";
          if (autoMode) fitDurationToTask(t.id);
          drawWhat();
          check();
        },
      },
        h("div", { class: "assignment-row-main" },
          h("div", { class: "assignment-row-top" },
            t.course ? h("span", { class: "assignment-course" }, shortCourse(t.course)) : null,
            due ? h("span", { class: `assignment-due ${due === "Overdue" ? "late" : ""}` }, due) : null),
          h("span", { class: "assignment-title" }, t.title)),
        rem > 0 ? h("span", { class: "assignment-rem" }, `${fmtDurCompact(rem)} left`) : null);
    }));
  };

  const drawWhat = () => {
    whatSection.hidden = kind !== "study";
    placeTitleInput();
    if (kind !== "study") return;

    goalChips.replaceChildren(
      ...goals.map((b) => {
        const c = COLORS[b.key] ?? "teal";
        const active = whatMode === "goal" && selectedGoal === b.key;
        return h("button", {
          type: "button",
          class: `goal-chip ${c} ${active ? "on" : ""}`,
          "aria-pressed": String(active),
          onclick: () => {
            if (active) {
              selectedGoal = "";
            } else {
              whatMode = "goal";
              selectedGoal = b.key;
              selectedTaskId = "";
            }
            drawWhat();
            check();
          },
        }, h("i", { class: "goal-dot", "aria-hidden": "true" }), h("span", null, bucketShort(b.key)));
      }),
      h("button", {
        type: "button",
        class: `goal-chip special ${whatMode === "task" ? "on" : ""}`,
        "aria-pressed": String(whatMode === "task"),
        onclick: () => {
          whatMode = "task";
          selectedGoal = "";
          assignPickerOpen = !selectedTaskId;
          drawWhat();
          if (assignPickerOpen) requestAnimationFrame(() => assignSearch.focus());
          check();
        },
      }, h("span", null, "Assignment")),
      h("button", {
        type: "button",
        class: `goal-chip special ${whatMode === "custom" ? "on" : ""}`,
        "aria-pressed": String(whatMode === "custom"),
        onclick: () => {
          whatMode = "custom";
          selectedGoal = "";
          selectedTaskId = "";
          drawWhat();
          requestAnimationFrame(() => title.focus());
          check();
        },
      }, h("span", null, "Custom")));

    if (whatMode === "goal" && selectedGoal) {
      const b = goals.find((x) => x.key === selectedGoal);
      const c = COLORS[selectedGoal] ?? "teal";
      const rem = b && b.target_hours > 0 ? Math.max(0, goalRemainingMin(store.state, b, date.value || init.date)) : 0;
      whatBadge.textContent = b?.name ?? selectedGoal;
      selectedPill.hidden = false;
      selectedPill.className = `selected-what-pill ${c}`;
      selectedPill.replaceChildren(
        h("i", { class: "goal-dot", "aria-hidden": "true" }),
        h("span", { class: "selected-what-text" },
          h("b", null, b?.name ?? selectedGoal),
          rem > 0 ? h("small", null, ` · ${fmtDurCompact(rem)} left this week`) : null),
        btn("link sm-link", () => { selectedGoal = ""; drawWhat(); check(); }, "Clear"));
    } else if (whatMode === "task" && selectedTaskId) {
      const tk = store.state.tasks.find((x) => x.id === selectedTaskId);
      const rem = tk ? Math.max(0, (tk.human_minutes ?? tk.estimated_minutes) - tk.logged_minutes) : 0;
      whatBadge.textContent = "Assignment";
      selectedPill.hidden = false;
      selectedPill.className = "selected-what-pill teal";
      selectedPill.replaceChildren(
        h("i", { class: "goal-dot", "aria-hidden": "true" }),
        h("span", { class: "selected-what-text" },
          h("b", null, tk ? `${tk.course ? `${shortCourse(tk.course)}: ` : ""}${tk.title}` : "Assignment"),
          rem > 0 ? h("small", null, ` · ${fmtDurCompact(rem)} left`) : null),
        h("div", { class: "selected-what-actions" },
          btn("link sm-link", () => { assignPickerOpen = !assignPickerOpen; drawWhat(); if (assignPickerOpen) requestAnimationFrame(() => assignSearch.focus()); }, assignPickerOpen ? "Hide" : "Change"),
          btn("link sm-link", () => { selectedTaskId = ""; assignPickerOpen = true; drawWhat(); check(); }, "Clear")));
    } else {
      whatBadge.textContent = whatMode === "task" ? "Pick one below" : whatMode === "custom" ? "Freeform" : "";
      selectedPill.hidden = true;
      selectedPill.replaceChildren();
    }

    const showAssign = whatMode === "task" && (assignPickerOpen || !selectedTaskId);
    assignWrap.hidden = !showAssign;
    if (showAssign) drawAssignList();
  };

  assignSearch.addEventListener("input", () => {
    assignQuery = assignSearch.value;
    drawAssignList();
  });

  const drawDateQuick = () => {
    const cur = date.value || init.date;
    dateQuickRow.replaceChildren(
      h("button", {
        type: "button",
        class: `chip ${cur === todayStr ? "on" : "off"}`,
        "aria-pressed": String(cur === todayStr),
        onclick: () => applyDateChange(todayStr, true),
      }, "Today"),
      h("button", {
        type: "button",
        class: `chip ${cur === tomorrowStr ? "on" : "off"}`,
        "aria-pressed": String(cur === tomorrowStr),
        onclick: () => applyDateChange(tomorrowStr, true),
      }, "Tomorrow"),
      date);
  };

  const applyDateChange = (nextDate: string, snapFree: boolean) => {
    date.value = nextDate;
    if (snapFree && opts.allowAuto && !autoMode && !exactTimes) {
      const wins = freeWindows(store.state, nextDate, now());
      if (wins.length) {
        start.value = wins[0].start;
        syncEndFromStartAndDur();
      }
    }
    drawDateQuick();
    drawWhat();
    drawAlso();
    drawTimeChoices();
    drawModes();
    check();
  };

  const drawTimeChoices = () => {
    const wins = freeWindows(store.state, date.value || init.date, now());
    const inFree = (hhmm: string) => wins.some((w) => hhmm >= w.start && hhmm < w.end);
    const times: string[] = [];
    for (let m = 6 * 60; m <= 23 * 60 + 30; m += 15) {
      const hhmm = hmAdd("00:00", m);
      if (hhmm) times.push(hhmm);
    }
    if (start.value && !times.includes(start.value)) {
      times.push(start.value);
      times.sort();
    }
    startSel.replaceChildren(...times.map((tm) => {
      const label = inFree(tm) ? `${hm12(`2026-01-01T${tm}`)} · free` : hm12(`2026-01-01T${tm}`);
      return h("option", { value: tm }, label);
    }));
    startSel.value = start.value;

    freeWrap.hidden = autoMode || !wins.length;
    freeRow.replaceChildren(...wins.slice(0, 6).map((w) => {
      const active = start.value === w.start;
      return h("button", {
        type: "button",
        class: `chip ${active ? "on" : "off"}`,
        "aria-pressed": String(active),
        onclick: () => {
          start.value = w.start;
          startSel.value = w.start;
          const fitDur = w.minutes >= durationMin ? durationMin : Math.max(15, Math.floor(w.minutes / 5) * 5);
          durationMin = fitDur;
          durInput.value = String(fitDur);
          syncEndFromStartAndDur();
          drawTimeChoices();
          drawDurChips();
          check();
        },
      }, `${hm12(`2026-01-01T${w.start}`)}–${hm12(`2026-01-01T${w.end}`)} · ${fmtDurCompact(w.minutes)}`);
    }));
  };

  const drawModes = () => {
    modeRow.hidden = !opts.allowAuto;
    startSelLabel.hidden = autoMode || exactTimes;
    exactWrap.hidden = autoMode || !exactTimes;
    exactToggle.hidden = autoMode;
    exactToggle.textContent = exactTimes ? "Use time list" : "Exact HH:MM";
    timeDurRow.hidden = !autoMode && exactTimes;
    durField.hidden = !autoMode && exactTimes;
    durWrap.hidden = !autoMode && exactTimes;
    freeWrap.hidden = autoMode || !freeRow.childElementCount;
    if (!opts.allowAuto) return;
    modeRow.replaceChildren(
      h("button", {
        type: "button",
        class: `mode-seg-btn ${!autoMode ? "on" : ""}`,
        "aria-pressed": String(!autoMode),
        onclick: () => { manualModeChosen = true; autoMode = false; drawTimeChoices(); drawModes(); check(); },
      }, "Select time"),
      h("button", {
        type: "button",
        class: `mode-seg-btn ${autoMode ? "on" : ""}`,
        "aria-pressed": String(autoMode),
        onclick: () => { manualModeChosen = true; autoMode = true; drawModes(); check(); },
      }, "Auto free slot"));
  };

  const drawDurChips = () => {
    durChips.replaceChildren(...DURATION_PRESETS.map((m) =>
      h("button", {
        type: "button",
        class: `chip ${durationMin === m ? "on" : "off"}`,
        "aria-pressed": String(durationMin === m),
        onclick: () => {
          durationMin = m;
          durInput.value = String(m);
          if (!autoMode) syncEndFromStartAndDur();
          drawDurChips();
          check();
        },
      }, durationPresetLabel(m))));
  };

  const drawKinds = () => {
    kindRow.replaceChildren(...opts.kinds.map((k) =>
      h("button", {
        type: "button",
        class: `chip ${k === kind ? "on" : "off"}`,
        "aria-pressed": String(k === kind),
        onclick: () => {
          kind = k;
          if (opts.allowAuto && !manualModeChosen) {
            autoMode = kind === "study" && init.start == null;
          }
          drawKinds(); drawWhat(); drawTimeChoices(); drawModes(); check();
        },
      }, { study: "Study", busy: "Busy", event: "Event" }[k])));
    kindRow.hidden = opts.kinds.length < 2;
  };

  const drawAlso = () => {
    const d0 = parseLocal(`${date.value || init.date}T00:00`);
    also.delete(date.value);
    alsoRow.replaceChildren(...Array.from({ length: 6 }, (_, i) => fmtDate(addDays(d0, i + 1))).map((d) =>
      h("button", {
        type: "button",
        class: `chip ${also.has(d) ? "on" : "off"}`,
        "aria-pressed": String(also.has(d)),
        onclick: () => { if (!also.delete(d)) also.add(d); drawAlso(); check(); },
      }, parseLocal(`${d}T00:00`).toLocaleDateString("en-US", { weekday: "short", day: "numeric" }))));
  };

  const check = () => {
    const days = [date.value, ...also];
    const btnText = actionLabel();
    if (autoMode) {
      const { goal, taskId } = selectedTarget();
      const slots = days.map((d) => ({ d, res: findAutoSlot(store.state, d, durationMin, { goal: goal || undefined, taskId: taskId || undefined, kind, now: now() }) }));
      const err = slots.find((x) => "error" in x.res);
      if (err && "error" in err.res) {
        previewSummary = "";
        note.className = "slot-note small warn";
        note.textContent = err.res.error;
        (go as HTMLButtonElement).disabled = true;
        if (goAnother) (goAnother as HTMLButtonElement).disabled = true;
        go.textContent = btnText;
        return false;
      }
      const okSlots = slots as { d: string; res: { start: string; end: string; quiet: boolean; note: string } }[];
      if (okSlots.length === 1) {
        const s0 = okSlots[0].res;
        previewSummary = `${hm12(`${okSlots[0].d}T${s0.start}`)}–${hm12(`${okSlots[0].d}T${s0.end}`)}`;
        note.className = `slot-note small ${s0.note.includes("soft buffer") ? "warn" : "ok"}`;
        note.textContent = `Auto-places at ${previewSummary} (${s0.note}).`;
      } else {
        previewSummary = okSlots.map((x) => `${parseLocal(`${x.d}T12:00`).toLocaleDateString("en-US", { weekday: "short" })} ${hm12(`${x.d}T${x.res.start}`)}–${hm12(`${x.d}T${x.res.end}`)}`).join(", ");
        note.className = "slot-note small ok";
        note.textContent = `Auto-places: ${previewSummary}.`;
      }
      (go as HTMLButtonElement).disabled = false;
      if (goAnother) (goAnother as HTMLButtonElement).disabled = false;
      go.textContent = btnText;
      return true;
    }
    const res = days.map((d) => checkRange(store.state, d, start.value, end.value, new Set(opts.ignore ?? [])));
    const error = res.find((r) => r.error)?.error ?? null;
    const hits = [...new Set(res.flatMap((r) => r.overlaps))];
    previewSummary = start.value && end.value ? `${hm12(`2026-01-01T${start.value}`)}–${hm12(`2026-01-01T${end.value}`)}` : "";
    note.className = `slot-note small ${error || hits.length ? "warn" : "ok"}`;
    note.textContent = error ?? (hits.length
      ? `${previewSummary} overlaps ${hits.slice(0, 3).join(", ")}${hits.length > 3 ? ` and ${hits.length - 3} more` : ""}. You can still save it.`
      : `${previewSummary} is free.`);
    (go as HTMLButtonElement).disabled = !!error;
    if (goAnother) (goAnother as HTMLButtonElement).disabled = !!error;
    go.textContent = !error && hits.length ? "Save anyway" : btnText;
    return !error;
  };

  const resetForAnother = () => {
    title.value = "";
    selectedGoal = "";
    selectedTaskId = "";
    whatMode = "goal";
    assignPickerOpen = true;
    assignQuery = "";
    assignSearch.value = "";
    also.clear();
    bestSlotNote.textContent = "";
    bestSlotNote.hidden = true;
    const wins = freeWindows(store.state, date.value || init.date, now());
    if (wins.length) {
      start.value = wins[0].start;
      syncEndFromStartAndDur();
    }
    drawWhat();
    drawTimeChoices();
    drawAlso();
    check();
    requestAnimationFrame(() => (kind === "study" ? goalChips.querySelector<HTMLElement>("button") : title)?.focus());
  };

  const currentValue = (): SlotSaveValue => {
    const { goal, taskId } = selectedTarget();
    return {
      title: title.value.trim(),
      kind,
      goal,
      taskId,
      date: date.value,
      start: start.value,
      end: end.value,
      dates: [date.value, ...also],
      auto: autoMode,
      durationMin,
      previewSummary,
    };
  };

  bestSlotBtn.addEventListener("click", () => {
    manualModeChosen = true;
    autoMode = false;
    const { goal, taskId } = selectedTarget();
    const pick = pickBestSlot(store.state, date.value || init.date, durationMin, { goal: goal || undefined, taskId: taskId || undefined, kind, now: now(), ignoreBlockIds: opts.ignore });
    bestSlotNote.hidden = false;
    if ("error" in pick) { bestSlotNote.textContent = pick.error; return; }
    start.value = pick.start;
    end.value = pick.end;
    startSel.value = pick.start;
    const warn = pick.warnings.length ? ` ⚠ ${pick.warnings.join(" ")}` : "";
    bestSlotNote.textContent = `Best slot ${hm12(`${pick.date}T${pick.start}`)}–${hm12(`${pick.date}T${pick.end}`)} (${pick.note}). ${pick.balanceNote}${warn}`;
    drawTimeChoices(); drawModes(); check();
  });
  startSel.addEventListener("change", () => {
    start.value = startSel.value;
    syncEndFromStartAndDur();
    drawTimeChoices();
    check();
  });
  start.addEventListener("input", () => {
    syncEndFromStartAndDur();
    drawTimeChoices();
    check();
  });
  end.addEventListener("input", () => {
    if (start.value && end.value > start.value) {
      const refDate = date.value || init.date;
      durationMin = Math.max(5, minutesBetween(parseLocal(`${refDate}T${start.value}`), parseLocal(`${refDate}T${end.value}`)));
      durInput.value = String(durationMin);
      drawDurChips();
    }
    check();
  });
  date.addEventListener("input", () => { drawDateQuick(); drawWhat(); drawAlso(); drawTimeChoices(); drawModes(); check(); });
  durInput.addEventListener("input", () => {
    const v = Number(durInput.value);
    if (Number.isFinite(v) && v >= 5) {
      durationMin = Math.round(v);
      if (!autoMode) syncEndFromStartAndDur();
    }
    drawDurChips();
    check();
  });
  go.addEventListener("click", () => {
    if (!check()) return;
    const v = currentValue();
    const err = opts.save(v);
    if (err) { note.className = "slot-note small warn"; note.textContent = err; return; }
    opts.done();
  });
  goAnother?.addEventListener("click", () => {
    if (!check()) return;
    const v = currentValue();
    const err = opts.save(v);
    if (err) { note.className = "slot-note small warn"; note.textContent = err; return; }
    opts.onAddAnother?.(v);
    resetForAnother();
  });

  drawKinds(); drawWhat(); drawDateQuick(); drawTimeChoices(); drawModes(); drawDurChips(); drawAlso(); check();

  const whenSection = h("div", { class: "slot-section" },
    h("div", { class: "slot-section-head" }, h("span", { class: "slot-section-title" }, "When")),
    dateQuickRow,
    modeRow,
    freeWrap,
    timeDurRow,
    exactWrap,
    durWrap,
    auxRow,
    bestSlotNote,
    note);

  const alsoSection = opts.also
    ? h("div", { class: "slot-section slot-also" },
      h("div", { class: "slot-section-head" }, h("span", { class: "slot-section-title" }, "Also add on")),
      alsoRow)
    : null;

  const body = h("div", { class: "stack slot-form" },
    kindRow,
    nonStudyTitleHost,
    whatSection,
    whenSection,
    alsoSection);

  return { body, go, goAnother };
}

/** Add a block or event: Study defaults to auto-placing by duration; Event/Busy defaults to selecting a free time. */
function openAddBlock(at: Partial<SlotForm> = {}) {
  const t = now();
  const date = at.date ?? fmtDate(t);
  const hasExplicitTime = at.start != null && at.end != null;
  const kind: SlotKind = at.kind ?? "study";
  const defaultAuto = at.auto ?? (!hasExplicitTime && kind === "study");
  const wins = freeWindows(store.state, date, t);
  let start = at.start ?? "";
  if (!start) {
    if (wins.length) start = wins[0].start;
    else {
      const m = date === fmtDate(t) ? Math.ceil((t.getHours() * 60 + t.getMinutes() + 1) / 15) * 15 : 16 * 60;
      start = hmAdd("00:00", Math.min(m, 23 * 60)) ?? "16:00";
    }
  }
  const dur = at.durationMin ?? (kind === "event" ? 60 : store.state.rules.block_min ?? 45);
  const form: SlotForm = { ...at, kind, date, start, end: at.end ?? hmAdd(start, dur) ?? "23:59",
    auto: defaultAuto, durationMin: dur };
  let summary = "";
  const saveFn = (v: SlotSaveValue) => {
    const label = v.title || (v.taskId ? store.state.tasks.find((x) => x.id === v.taskId)?.title : "") || (v.goal ? store.state.buckets.find((b) => b.key === v.goal)?.name : "") || (v.kind === "event" ? "event" : "block");
    summary = v.previewSummary ? `${label} (${v.previewSummary})` : label;
    if (v.auto) return engine.addAutoBlock({ kind: v.kind, title: v.title, goal: v.goal || undefined, taskId: v.taskId || undefined, dates: v.dates, durationMin: v.durationMin });
    return engine.addBlock({ kind: v.kind, title: v.title, goal: v.goal || undefined, taskId: v.taskId || undefined, dates: v.dates, start: v.start, end: v.end });
  };
  const f = slotForm(form, {
    kinds: ["study", "busy", "event"],
    also: true,
    allowAuto: true,
    action: kind === "event" ? "Add event" : "Add block",
    save: saveFn,
    done: () => { close(); editToast(`Added ${summary}.`); },
    onAddAnother: () => { editToast(`Added ${summary}.`); },
  });
  const close = sheet(
    kind === "event" ? "Add an event" : "Add a block",
    h("div", { class: "stack" }, f.body, h("div", { class: "row end wrap" }, f.goAnother, f.go)),
    { focusSelector: ".goal-chip, input" },
  );
}

/** Dedicated zero-AI manual day builder sheet (uses only local rules — $0). */
function openManualDayBuilder(initialDate: string = fmtDate(now())): void {
  let date = initialDate;
  const body = h("div", { class: "stack manual-builder" });
  const dateInput = h("input", {
    type: "date",
    value: date,
    "aria-label": "Choose day",
    onchange: () => {
      if (dateInput.value) { date = dateInput.value; draw(); }
    },
  }) as HTMLInputElement;

  const draw = () => {
    const st = store.state;
    const t = now();
    const todayStr = fmtDate(t);
    const tomorrowStr = fmtDate(addDays(t, 1));
    const prevDate = fmtDate(addDays(parseLocal(`${date}T12:00`), -1));
    const manual = isManualDay(st.rules, date);
    dateInput.value = date;

    const blocks = st.blocks
      .filter((b) => !b.deleted_at && b.date === date && b.status !== "missed")
      .sort((a, b) => a.start.localeCompare(b.start));
    const wins = freeWindows(st, date, t);
    const suggestions: ManualSuggestion[] = manualSuggestions(st, date, t);

    const dayBar = h("div", { class: "mb-day-bar", role: "group", "aria-label": "Pick a day" },
      h("button", {
        type: "button",
        class: `chip ${date === todayStr ? "on" : "off"}`,
        "aria-pressed": String(date === todayStr),
        onclick: () => { date = todayStr; draw(); },
      }, "Today"),
      h("button", {
        type: "button",
        class: `chip ${date === tomorrowStr ? "on" : "off"}`,
        "aria-pressed": String(date === tomorrowStr),
        onclick: () => { date = tomorrowStr; draw(); },
      }, "Tomorrow"),
      dateInput);

    const statusBar = h("div", { class: "mb-status" },
      h("div", { class: "mb-status-meta" },
        h("span", { class: `pill ${manual ? "manual-pill" : ""}` }, manual ? "Manual · auto-plan paused" : "Auto-planned"),
        h("span", { class: "muted small" }, describeDayCapacity(dayCapacity(st, date, t)))),
      h("div", { class: "row wrap", style: "gap:6px" },
        btn("btn primary sm", () => openAddBlock({ date, auto: false }), "+ Add block"),
        btn("btn ghost sm", () => clearDayWithConfirm(date), "Clear day"),
        btn("btn ghost sm", () => {
          const res = engine.copyDayBlocks(prevDate, date);
          if (res.error) { toast(res.error, "warn"); return; }
          if (!res.copied && !res.skipped) { toast(`No blocks to copy from ${dayShortLabel(prevDate)}.`, "info"); return; }
          editToast(`Copied ${res.copied} block${res.copied === 1 ? "" : "s"}${res.skipped ? ` (${res.skipped} skipped)` : ""} from ${dayShortLabel(prevDate)}.`);
        }, `Copy from ${dayShortLabel(prevDate)}`),
        manual ? btn("btn ghost sm", () => {
          engine.resumeAutoDay(date);
          editToast(`Auto-plan resumed for ${dayShortLabel(date)}.`);
        }, "Resume auto-plan") : null));

    const blocksSection = h("div", { class: "slot-section" },
      h("div", { class: "slot-section-head" },
        h("span", { class: "slot-section-title" }, `Your blocks on ${dayShortLabel(date)}`),
        h("span", { class: "muted small" }, blocks.length ? `${blocks.length} block${blocks.length === 1 ? "" : "s"}` : "Empty")),
      blocks.length
        ? h("ul", { class: "mb-blocks" }, blocks.map((b) => {
          const statusLabel = b.status === "done" ? "Done" : b.locked ? "Pinned" : "Auto";
          return h("li", { class: `mb-block-row ${color(b)} ${b.status === "done" ? "done" : ""}` },
            h("div", { class: "mb-block-time" },
              h("span", null, `${hm12(b.start)}–${hm12(b.end)}`),
              h("small", { class: "muted" }, fmtDurCompact(mins(b)))),
            h("div", { class: "mb-block-main" },
              h("i", { class: "goal-dot", "aria-hidden": "true" }),
              h("b", null, shortTitle(b)),
              h("span", { class: `mb-state-pill ${b.status === "done" ? "done" : b.locked ? "pinned" : "auto"}` }, statusLabel)),
            h("div", { class: "mb-block-actions" },
              btn("btn ghost sm", () => openBlock(b), "Edit"),
              b.status === "planned"
                ? btn("btn ghost sm", () => {
                  const err = engine.editBlock(b.id, { pinned: !b.locked });
                  if (err) toast(err, "warn");
                  else editToast(b.locked ? "Unpinned." : "Pinned.");
                }, b.locked ? "Unpin" : "Pin")
                : null,
              btn("btn ghost sm danger", () => {
                engine.deleteBlock(b.id);
                editToast("Removed.");
              }, "Remove")));
        }))
        : h("p", { class: "muted small mb-empty" }, "No blocks yet — tap an open free window or a quick-add suggestion below."));

    const freeSection = h("div", { class: "slot-section" },
      h("div", { class: "slot-section-head" },
        h("span", { class: "slot-section-title" }, "Open free windows"),
        h("span", { class: "muted small" }, "Tap to add a block")),
      wins.length
        ? h("div", { class: "mb-free-row" }, wins.map((w) => {
          const dur = Math.min(45, Math.max(w.minutes >= 15 ? 15 : 5, Math.floor(w.minutes / 5) * 5));
          return h("button", {
            type: "button",
            class: "chip off mb-free-chip",
            onclick: () => openAddBlock({ date, start: w.start, durationMin: dur, auto: false }),
          }, `${hm12(`2026-01-01T${w.start}`)}–${hm12(`2026-01-01T${w.end}`)} · ${fmtDurCompact(w.minutes)}`);
        }))
        : h("p", { class: "muted small" }, "No open windows left on this day."));

    const openSugCustom = (sug: ManualSuggestion) => {
      openAddBlock({
        kind: "study",
        goal: sug.goal,
        taskId: sug.taskId,
        title: sug.kind === "task" ? "" : sug.title,
        date,
        durationMin: sug.minutes,
        auto: false,
      });
    };

    const sugSection = h("div", { class: "slot-section" },
      h("div", { class: "slot-section-head" },
        h("span", { class: "slot-section-title" }, "Quick-add suggestions"),
        h("span", { class: "muted small" }, "Local rules · $0")),
      suggestions.length
        ? h("ul", { class: "mb-suggestions" }, suggestions.map((sug) => {
          const c = sug.goal ? (COLORS[sug.goal] ?? "teal") : "teal";
          return h("li", { class: `mb-sug-row ${c}` },
            h("div", { class: "mb-sug-main" },
              h("div", { class: "mb-sug-title-line" },
                h("i", { class: "goal-dot", "aria-hidden": "true" }),
                h("b", null, sug.title),
                sug.urgent ? h("span", { class: "pill warm mb-urgent" }, "Urgent") : null),
              h("small", { class: "muted" }, sug.subtitle)),
            h("div", { class: "mb-sug-actions" },
              h("span", { class: "mb-dur-tag" }, fmtDurCompact(sug.minutes)),
              btn("btn primary sm", () => {
                const err = engine.addAutoBlock({
                  kind: "study",
                  goal: sug.goal,
                  taskId: sug.taskId,
                  title: sug.kind === "task" ? "" : sug.title,
                  dates: [date],
                  durationMin: sug.minutes,
                });
                if (err) {
                  toast(err, "warn");
                  openSugCustom(sug);
                  return;
                }
                editToast(`Slotted ${sug.title} (${fmtDurCompact(sug.minutes)}).`);
              }, "+ Slot"),
              h("button", {
                type: "button",
                class: "btn ghost sm mb-sug-more",
                title: `Customize time for ${sug.title}`,
                "aria-label": `Customize time for ${sug.title}`,
                onclick: () => openSugCustom(sug),
              }, "…")));
        }))
        : h("p", { class: "muted small" }, "Everything due or behind target is already covered. Use + Add block for anything else."));

    body.replaceChildren(
      h("div", { class: "mb-intro" },
        h("span", { class: "zero-cost-pill" }, "No AI used · $0"),
        h("span", { class: "muted small" }, "Build your day with local scheduling rules only.")),
      dayBar,
      statusBar,
      blocksSection,
      freeSection,
      sugSection);
  };

  draw();
  manualBuilderRefresh = draw;
  sheet("Manual day builder", body, {
    wide: true,
    onClose: () => { if (manualBuilderRefresh === draw) manualBuilderRefresh = null; },
  });
}

const addBlockButton = (cls = "btn sm", at?: Partial<SlotForm>) =>
  h("button", { type: "button", class: cls, onclick: () => openAddBlock(at) }, "+ Add block");

function openEvent(id: string) {
  const ev = store.state.events.find((x) => x.id === id);
  if (!ev) { openProtectedBlocks(); return; }
  const oneDay = ev.start.slice(0, 10) === ev.end.slice(0, 10);
  const remove = h("button", { class: "btn ghost danger", type: "button", onclick: () => { close(); engine.deleteEvent(ev.id); editToast(`Deleted “${ev.title}” and replanned.`); } }, svg(ICON.trash), "Delete");
  const all = h("button", { class: "btn ghost", type: "button", onclick: () => { close(); openProtectedBlocks(); } }, "All protected blocks");
  let body: HTMLElement, go: HTMLElement;
  if (oneDay) {
    const f = slotForm({ title: ev.title, kind: ev.kind === "event" ? "event" : "busy", date: ev.start.slice(0, 10), start: ev.start.slice(11), end: ev.end.slice(11) },
      { kinds: ["busy", "event"], ignore: [ev.id], action: "Save",
        save: (v) => engine.editEvent(ev.id, { title: v.title, kind: v.kind === "event" ? "event" : "blackout", start: `${v.date}T${v.start}`, end: `${v.date}T${v.end}` }),
        done: () => { close(); editToast(`Saved “${ev.title}”.`); } });
    ({ body, go } = f);
  } else {
    const title = h("input", { value: ev.title, maxlength: "80" });
    const from = h("input", { type: "datetime-local", value: ev.start }), to = h("input", { type: "datetime-local", value: ev.end });
    const note = h("p", { class: "slot-note small warn", role: "status" });
    go = btn("btn primary", () => {
      const err = engine.editEvent(ev.id, { title: title.value, start: from.value.slice(0, 16), end: to.value.slice(0, 16) });
      if (err) { note.textContent = err; return; }
      close(); editToast(`Saved “${ev.title}”.`);
    } , "Save");
    body = h("div", { class: "stack slot-form" }, h("label", null, "Name", title), h("label", null, "From", from), h("label", null, "To", to), note);
  }
  const close = sheet(ev.title, h("div", { class: "stack" }, body, h("div", { class: "row end wrap" }, all, remove, go)), { focusSelector: ".sheet-head button" });
}

function openSpan(f: { s: Date; e: Date; title: string; kind: string; id?: string }) {
  const ev = (f.id ? store.state.events.find((x) => x.id === f.id) : undefined)
    ?? store.state.events.find((x) =>
      x.title === f.title && parseLocal(x.start).getTime() === f.s.getTime() && parseLocal(x.end).getTime() === f.e.getTime())
    ?? store.state.events.find((x) => x.title === f.title && parseLocal(x.start) < f.e && parseLocal(x.end) > f.s);
  if (ev) openEvent(ev.id); else openProtectedBlocks();
}

/** Several blocks drawn as one card: choose which to open. */
function openRun(run: Block[]) {
  if (run.length === 1) { openBlock(run[0]); return; }
  const close = sheet(shortTitle(run[0]), h("div", { class: "stack" },
    h("p", { class: "muted small" }, `${run.length} blocks with breaks. Pick one to change it.`),
    ...run.map((b) => h("button", { type: "button", class: "btn ghost run-pick", onclick: () => { close(); openBlock(b); } },
      `${hm12(b.start)}–${hm12(b.end)}`, h("span", { class: "muted small" }, `${shortTitle(b)}${b.status === "done" ? " · done" : ""}`)))));
}

function openBlock(b: Block) {
  let close = () => {};
  const own = b.kind === "bucket" ? customTitle(b, store.state.buckets) : null;
  const del = h("button", { type: "button", class: "btn ghost danger", onclick: () => { close(); engine.deleteBlock(b.id); editToast("Removed."); } }, svg(ICON.trash), "Delete");
  const dup = btn("btn ghost", () => {
    close();
    const dur = mins(b);
    const slot = nextFreeSlotForBlock(store.state, b.id, now());
    if (!("error" in slot)) {
      openAddBlock({ title: own ?? (b.task_id ? "" : b.bucket === SCHOOL ? b.title : ""), goal: b.bucket, taskId: b.task_id, date: slot.date, start: slot.start, end: slot.end });
    } else {
      // Fall back to just after the original block's end on the same day.
      const endMin = parseLocal(b.end).getHours() * 60 + parseLocal(b.end).getMinutes();
      const startStr = hmOf(Math.min(endMin, 24 * 60 - 1));
      const endStr = hmOf(Math.min(endMin + dur, 24 * 60 - 1));
      openAddBlock({ title: own ?? (b.task_id ? "" : b.bucket === SCHOOL ? b.title : ""), goal: b.bucket, taskId: b.task_id, date: b.date, start: startStr, end: endStr });
    }
  } , "Duplicate");
  if (b.status !== "planned") {
    close = sheet(b.title, h("div", { class: "stack" },
      h("p", { class: "muted" }, `${new Date(b.date + "T00:00").toLocaleDateString("en-US", { weekday: "long", month: "short", day: "numeric" })} · ${hm12(b.start)}–${hm12(b.end)} · ${b.status}`),
      h("div", { class: "row end" }, del)));
    return;
  }
  const tk = b.task_id ? store.state.tasks.find((x) => x.id === b.task_id) : undefined;
  const f = slotForm({ title: own ?? (b.task_id || b.bucket === SCHOOL || b.title.startsWith(REVIEW) ? b.title : ""), kind: "study", goal: b.bucket, taskId: b.task_id, date: b.date, start: b.start.slice(11), end: b.end.slice(11) },
    { kinds: ["study"], ignore: [b.id], action: "Save",
      save: (v) => {
        const swap = (v.taskId && v.taskId !== b.task_id) || (v.goal && (v.goal !== b.bucket || !!b.task_id));
        // the old name goes with the old work, unless the student typed a new one
        const title = swap && v.title === (own ?? b.title) ? undefined : v.title || (own ? store.state.buckets.find((x) => x.key === b.bucket)?.name : undefined);
        return engine.editBlock(b.id, { title, date: v.date, start: v.start, end: v.end, goal: swap && v.goal ? v.goal : undefined, taskId: swap && v.taskId ? v.taskId : undefined });
      },
      done: () => { close(); editToast("Saved and pinned."); } });
  close = sheet(shortTitle(b), h("div", { class: "stack" },
    h("button", { type: "button", class: "btn primary big", onclick: () => { close(); engine.timerStart({ blockId: b.id }); } }, svg(ICON.play), "Start focus now"),
    tk ? taskWorksheetBar(tk) : null,
    tk ? StepList(tk) : null,
    f.body,
    h("div", { class: "row end wrap" }, del,
      h("button", { type: "button", class: "btn ghost", title: "Remove and keep this time open", onclick: () => { close(); engine.removeBlock(b.id); editToast("Removed."); } }, "Skip slot"),
      b.locked ? h("button", { type: "button", class: "btn ghost", title: "Let the planner move it again", onclick: () => {
        const err = engine.editBlock(b.id, { pinned: false });
        if (err) toast(err, "warn"); else { close(); editToast("Unpinned. The planner may move it."); }
      } }, "Unpin") : null,
      dup, f.go)), { focusSelector: ".sheet-head button" });
}

// ------------------------------------------------------------------ Board (the week as tasks, no times)
interface BoardCard { key: string; title: string; label: string; color: string; planned: number; done: number; steps: string[]; due: boolean; first?: Block; task?: Task }

function Board(s: State) {
  const t = now();
  const days = Array.from({ length: 7 }, (_, i) => addDays(startOfDay(t), i));
  const taskById = new Map(s.tasks.map((x) => [x.id, x]));
  const work = (x: Task) => x.status === "open" && !isPianoItem(x) && !(x.source === "assistant" && x.course === "College Planning");
  const cardsFor = (key: string): BoardCard[] => {
    const cards = new Map<string, BoardCard>();
    for (const b of s.blocks.filter((x) => x.date === key && x.status !== "missed").sort((a, z) => a.start.localeCompare(z.start))) {
      const [base, step] = b.title.split(" — ");
      const task = b.task_id ? taskById.get(b.task_id) : undefined;
      const k = task?.id ?? `${b.bucket}|${base}`;
      const c = cards.get(k) ?? { key: k, title: task?.title ?? (b.kind === "bucket" ? shortTitle(b) : base.replace(/^[^:]+:\s*/, "")),
        label: task?.course ?? (b.kind === "bucket" ? s.buckets.find((x) => x.key === b.bucket)?.name ?? b.bucket : base.split(": ")[0]),
        color: color(b), planned: 0, done: 0, steps: [], due: false, task };
      if (b.status === "done") c.done += mins(b); else { c.planned += mins(b); c.first ??= b; }
      if (step && !c.steps.includes(step)) c.steps.push(step);
      cards.set(k, c);
    }
    // work due this day shows up even when none of it is planned for the day
    for (const x of s.tasks.filter((x) => work(x) && x.due_at?.slice(0, 10) === key)) {
      const c = cards.get(x.id);
      if (c) { c.due = true; continue; }
      cards.set(x.id, { key: x.id, title: x.title, label: x.course, color: "teal", planned: 0, done: 0, steps: [], due: true, task: x });
    }
    return [...cards.values()];
  };
  const planned = new Set(s.blocks.filter((b) => b.task_id && b.status === "planned" && parseLocal(b.end) > t).map((b) => b.task_id));
  const loose = s.tasks.filter((x) => work(x) && !planned.has(x.id) && (x.human_minutes ?? x.estimated_minutes) > x.logged_minutes);
  const planIt = async (x: Task) => {
    toast((await engine.planTask(x.id)).slice(0, 160), "ok");
  };
  const Card = (c: BoardCard) => {
    const allDone = c.done > 0 && !c.planned;
    const open = () => {
      if (c.first) openBlock(c.first);
      else if (c.task) { openTaskId = c.task.id; go("tasks"); }
      else go("tasks");
    };
    return h("li", { class: `bcard ${c.color} ${allDone ? "done" : ""}`, tabindex: "0", title: c.title, onclick: open,
      onkeydown: (e: KeyboardEvent) => { if (e.key === "Enter") open(); } },
      h("small", { class: "bcard-label" }, c.label),
      h("b", null, c.title),
      c.steps.length ? h("ul", { class: "bcard-steps" }, c.steps.map((x) => h("li", null, x))) : null,
      h("div", { class: "bcard-meta" },
        c.planned ? h("span", null, fmtMins(c.planned)) : null,
        c.done ? h("span", { class: "ok" }, `${fmtMins(c.done)} done`) : null,
        c.due ? h("span", { class: "due" }, "Due") : null,
        !c.planned && !c.done && c.due ? h("span", { class: "muted" }, "not planned this day") : null));
  };
  const weekHasAny = days.some((d) => cardsFor(fmtDate(d)).length > 0);
  return [
    h("div", { class: "card-head pad" },
      h("div", null, h("h1", null, "This week's tasks"), h("span", { class: "muted" }, "What you're working on each day")),
      h("div", { class: "row wrap" },
        h("button", { type: "button", class: "btn primary sm", onclick: () => openAddTask() }, "+ Add task"),
        h("button", { type: "button", class: "btn sm", onclick: () => openAddBlock({ kind: "event" }) }, "+ Add event"),
        addBlockButton())),
    !weekHasAny ? h("p", { class: "muted small pad bcol-empty", style: "padding:0 16px 12px" }, "Nothing planned this week yet — add a task or a block to get started.") : null,
    h("div", { class: "board card", style: "--i:0" }, ...days.map((d, i) => {
      const key = fmtDate(d);
      const cards = cardsFor(key);
      const total = cards.reduce((n, c) => n + c.planned + c.done, 0);
      const dayFocus = s.rules.day_focus?.[String(isoDow(d))] ?? "";
      return h("section", { class: `bcol ${i === 0 ? "today" : ""}`, "aria-label": d.toLocaleDateString("en-US", { weekday: "long" }) },
        h("div", { class: "bcol-head" },
          h("b", null, `${d.toLocaleDateString("en-US", { weekday: "short" })} ${d.getDate()}`),
          h("small", null, total ? fmtMins(total) : "free"),
          dayFocus ? h("span", { class: "bcol-focus", title: dayFocus }, dayFocus) : null,
          h("button", { type: "button", class: "btn ghost sm bcol-add-btn", title: `Add a block on ${d.toLocaleDateString("en-US", { weekday: "long" })}`, "aria-label": `Add block on ${key}`,
            onclick: () => openAddBlock({ date: key }) }, "+")),
        cards.length ? h("ul", { class: "bcards" }, cards.map(Card)) : h("p", { class: "muted small bcol-empty" }, "Nothing planned"));
    })),
    loose.length ? h("section", { class: "card pad loose" },
      h("h2", null, "Not on the calendar yet"),
      h("ul", { class: "loose-list" }, loose.map((x) => h("li", null,
        h("div", null, h("b", null, x.title), h("small", { class: "muted" }, ` ${x.course}${x.due_at ? ` · due ${parseLocal(x.due_at).toLocaleDateString("en-US", { weekday: "short", month: "short", day: "numeric" })}` : ""}`)),
        btn("btn ghost sm", () => void planIt(x) , "Plan it"))))) : null,
  ];
}

// ------------------------------------------------------------------ Week (drag and drop)
const DAY_START = 8 * 60, DAY_END = 23 * 60, PX = 1;
let selectedWeekDay = "";
/** Back-to-back blocks of the same subject (only a break between them) drawn as one card. */
function weekRuns(blocks: Block[], breakMin: number): Block[][] {
  const runs: Block[][] = [];
  for (const b of [...blocks].sort((x, y) => x.start.localeCompare(y.start))) {
    const prev = runs[runs.length - 1]?.at(-1);
    const gap = prev ? minutesBetween(parseLocal(prev.end), parseLocal(b.start)) : Infinity;
    if (prev && shortTitle(prev, true) === shortTitle(b, true) && gap >= 0 && gap <= Math.max(breakMin, 15) + 5) runs[runs.length - 1].push(b);
    else runs.push([b]);
  }
  return runs;
}
let justResized = false;
const hmOf = (m: number) => `${String(Math.floor(m / 60)).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`;

/** Drag the bottom edge to change when a block ends (15-minute steps). */
function resizeHandle(el: HTMLElement, b: Block): HTMLElement {
  const grip = h("i", { class: "wblk-grip", title: "Drag to change the length", "aria-hidden": "true" });
  // the card itself is draggable; a drag that starts on the grip must not move it.
  // (No draggable=true: HTML5 dragstart on the grip can swallow the pointer sequence in Safari.)
  grip.addEventListener("dragstart", (e) => { e.preventDefault(); e.stopPropagation(); });
  grip.addEventListener("click", (e) => e.stopPropagation());
  grip.addEventListener("pointerdown", (e) => {
    if (e.button !== 0) return;
    const prevDraggable = el.draggable;
    el.draggable = false;
    // macOS trackpads: only capture the pointer once the drag is deliberate (>=6px),
    // so tiny sub-6px jitters stay a normal click-to-open instead of a swallowed resize.
    const startY = e.clientY;
    let captured = false;
    const startMin = parseLocal(b.start).getHours() * 60 + parseLocal(b.start).getMinutes();
    const endMin = startMin + mins(b), h0 = el.offsetHeight;
    let next = endMin;
    const move = (ev: PointerEvent) => {
      if (!captured && Math.abs(ev.clientY - startY) < 6) return;
      if (!captured) { captured = true; try { grip.setPointerCapture(e.pointerId); } catch { /* already released */ } }
      next = Math.max(startMin + 15, Math.min(24 * 60 - 1, Math.round((endMin + (ev.clientY - startY) / PX) / 15) * 15));
      el.style.height = `${Math.max(16, h0 + (next - endMin) * PX)}px`;
      el.classList.add("resizing");
    };
    const cleanup = () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("pointercancel", onUp);
    };
    const stop = (save: boolean) => {
      cleanup();
      el.draggable = prevDraggable;
      el.classList.remove("resizing");
      el.style.height = `${h0}px`;
      justResized = true;
      setTimeout(() => { justResized = false; }, 0);
      if (!save || !captured || next === endMin) return;
      const err = engine.editBlock(b.id, { end: hmOf(next) });
      if (err) toast(err, "warn");
      else {
        const hits = checkRange(store.state, b.date, b.start.slice(11), hmOf(next), new Set([b.id])).overlaps;
        editToast(`Now ${hm12(b.start)}–${hm12(`${b.date}T${hmOf(next)}`)}.${hits.length ? ` It overlaps ${hits.slice(0, 2).join(", ")}.` : ""}`);
      }
    };
    const onUp = (ev: PointerEvent) => stop(ev.type === "pointerup");
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", onUp);
    window.addEventListener("pointercancel", onUp);
  });
  return grip;
}

/** Click or drag on empty calendar time to add a block there. */
function pickTime(bodyEl: HTMLElement, date: string) {
  bodyEl.addEventListener("pointerdown", (e) => {
    if (e.button !== 0 || e.target !== bodyEl) return;
    const isTouch = e.pointerType === "touch";
    const at = (y: number, round: (n: number) => number) => {
      const top = bodyEl.getBoundingClientRect().top;
      return Math.max(DAY_START, Math.min(DAY_END, round((DAY_START + (y - top) / PX) / 15) * 15));
    };
    const from = at(e.clientY, Math.floor);
    const ghost = h("div", { class: "wblk-ghost", style: `top:${(from - DAY_START) * PX}px;height:${15 * PX}px` });
    let to = from;
    let ghostShown = false;
    const startX = e.clientX, startY = e.clientY;
    const move = (ev: PointerEvent) => {
      // Touch: a deliberate drag (past the jitter threshold) engages drag-select; a plain
      // tap/scroll never shows the ghost and still opens the add-block sheet on release.
      // (#523 #16 — the old `isTouch && !ghostShown` guard ran before ghostShown could ever
      // be set for touch, so touch drag-select was dead.)
      if (!ghostShown && isClickJitter(ev.clientX - startX, ev.clientY - startY)) return;
      if (!ghostShown) { ghostShown = true; bodyEl.append(ghost); }
      to = at(ev.clientY, Math.ceil);
      const a = Math.min(from, to), z = Math.max(from + 15, to);
      ghost.style.top = `${(a - DAY_START) * PX}px`;
      ghost.style.height = `${(z - a) * PX}px`;
    };
    const end = (ev: PointerEvent) => {
      document.removeEventListener("pointermove", move);
      document.removeEventListener("pointerup", end);
      document.removeEventListener("pointercancel", end);
      ghost.remove();
      if (ev.type === "pointercancel") return;
      const dragged = ghostShown && Math.abs(to - from) >= 15 && !isClickJitter(ev.clientX - startX, ev.clientY - startY);
      void isTouch; // touch and mouse now share the same movement-threshold path above
      const a = dragged ? Math.min(from, to) : from, z = dragged ? Math.max(from, to) : from + 60;
      openAddBlock({ date, start: hmOf(a), end: hmOf(Math.min(z, 24 * 60 - 1)) });
    };
    document.addEventListener("pointermove", move);
    document.addEventListener("pointerup", end);
    document.addEventListener("pointercancel", end);
  });
}

function Week(s: State) {
  const t = now();
  const days = Array.from({ length: 7 }, (_, i) => addDays(startOfDay(t), i));
  const dayKeys = days.map(fmtDate);
  if (!dayKeys.includes(selectedWeekDay)) selectedWeekDay = dayKeys[0];
  const selectedDay = days.find((d) => fmtDate(d) === selectedWeekDay)!;
  const selectedFixed = fixedSpans(s.rules, selectedDay, s.events).filter((f) => f.kind !== "break" && !isHiddenHold(f));
  const selectedBlocks = s.blocks.filter((b) => b.date === selectedWeekDay && b.status !== "missed");
  // a whole day taken by one thing (a trip, skiing): its name, so the day doesn't read as "free"
  const allDayTitle = (d: Date) => s.events.find((e) => parseLocal(e.start) <= d && parseLocal(e.end).getTime() >= d.getTime() + 23 * 3600e3)?.title ?? "";
  const daySummary = (key: string) => {
    const blocks = s.blocks.filter((b) => b.date === key);
    const planned = blocks.filter((b) => b.status === "planned").reduce((sum, b) => sum + mins(b), 0);
    const done = blocks.filter((b) => b.status === "done").reduce((sum, b) => sum + mins(b), 0);
    return [
      planned ? `${fmtMins(planned)} planned` : "",
      done ? `${fmtMins(done)} done` : "",
    ].filter(Boolean).join(" · ");
  };
  const studyMin = (key: string) => s.blocks.filter((b) => b.date === key && b.status !== "missed").reduce((sum, b) => sum + mins(b), 0);
  const loads = dayKeys.map(studyMin);
  const loadMax = Math.max(240, ...loads);
  const weekTotal = loads.reduce((a, b) => a + b, 0);
  const busy = loads.indexOf(Math.max(...loads)), light = loads.indexOf(Math.min(...loads));
  const dname = (i: number) => days[i].toLocaleDateString("en-US", { weekday: "short" });
  const balance = weekTotal ? `${fmtMins(weekTotal)} of study this week · busiest ${dname(busy)} (${fmtMins(loads[busy])})${loads[light] < loads[busy] ? ` · lightest ${dname(light)}${loads[light] ? ` (${fmtMins(loads[light])})` : ""}` : ""}` : "";
  const selectDay = (index: number) => {
    const key = dayKeys[index];
    selectedWeekDay = key;
    render();
    requestAnimationFrame(() => document.getElementById(`week-day-${key}`)?.focus());
  };
  const agenda: { start: Date; end: Date; title: string; kind: string; block?: Block; open?: () => void }[] = [
    ...selectedFixed.map((f) => ({ start: f.s, end: f.e, title: f.title, kind: `fixed ${f.kind}`,
      open: f.kind === "event" || f.kind === "blackout" ? () => openSpan(f) : undefined })),
    ...selectedBlocks.map((b) => ({ start: parseLocal(b.start), end: parseLocal(b.end), title: b.title, open: () => openBlock(b),
      kind: `${color(b)} ${b.status}`, block: b })),
  ].sort((a, b) => a.start.getTime() - b.start.getTime());
  const hours = Array.from({ length: (DAY_END - DAY_START) / 60 + 1 }, (_, i) => DAY_START / 60 + i);
  const selectedIsManual = isManualDay(s.rules, selectedWeekDay);
  const selectedClearLabel = `Clear ${selectedWeekDay === dayKeys[0] ? "today" : dname(dayKeys.indexOf(selectedWeekDay))}`;
  return [
    h("div", { class: "card-head pad" },
      h("h1", null, "Next 7 days"),
      h("div", { class: "row", style: "gap:8px;align-items:center;flex-wrap:wrap" },
        h("span", { class: "muted", style: "flex:1 1 240px" }, balance || "Move a block to change the plan"),
        addBlockButton("btn sm", { date: selectedWeekDay === dayKeys[0] ? undefined : selectedWeekDay }),
        btn("btn ghost sm", () => openManualDayBuilder(selectedWeekDay), "Build manually"),
        btn("btn ghost sm", () => clearDayWithConfirm(selectedWeekDay), selectedClearLabel),
        btn("btn ghost sm", openProtectedBlocks, "Protected blocks"))),
    h("p", { class: "muted small" }, `${describeDayCapacity(dayCapacity(s, selectedWeekDay, t))} · ${scheduleQuality(s, s.blocks, t).summary}`),
    selectedIsManual ? h("div", { class: "manual-banner compact", role: "status" },
      h("span", { class: "manual-banner-text" },
        h("span", { class: "manual-pill" }, "Manual day"),
        ` ${dayShortLabel(selectedWeekDay)} · auto-plan paused so your blocks stay put.`),
      btn("btn ghost sm", () => {
        engine.resumeAutoDay(selectedWeekDay);
        editToast(`Auto-plan resumed for ${dayShortLabel(selectedWeekDay)}.`);
      }, "Resume auto")) : null,
    h("section", { class: "week-mobile card", "aria-label": "Daily schedule" },
      h("div", { class: "week-day-picker", role: "tablist", "aria-label": "Choose a day" },
        ...days.map((d, i) => {
          const key = fmtDate(d);
          const active = key === selectedWeekDay;
          const isMan = isManualDay(s.rules, key);
          return h("button", { class: `week-day-choice ${active ? "on" : ""} ${isMan ? "manual" : ""}`, type: "button", role: "tab",
            id: `week-day-${key}`, "aria-controls": "week-day-panel", "aria-selected": String(active),
            tabindex: active ? "0" : "-1", onclick: () => selectDay(i),
            onkeydown: (e: KeyboardEvent) => {
              if (e.key === "ArrowRight") { e.preventDefault(); selectDay((i + 1) % days.length); }
              else if (e.key === "ArrowLeft") { e.preventDefault(); selectDay((i + days.length - 1) % days.length); }
              else if (e.key === "Home") { e.preventDefault(); selectDay(0); }
              else if (e.key === "End") { e.preventDefault(); selectDay(days.length - 1); }
            } },
            h("small", null, d.toLocaleDateString("en-US", { weekday: "short" })),
            h("b", null, String(d.getDate())),
            isMan ? h("span", { class: "manual-pill mini" }, "Manual") : null,
            h("span", { class: "load-bar", "aria-hidden": "true" }, h("i", { style: `--v:${Math.min(1, studyMin(key) / loadMax)}` })));
        })),
      h("div", { id: "week-day-panel", role: "tabpanel", tabindex: "0", "aria-labelledby": `week-day-${selectedWeekDay}` },
        h("div", { class: "agenda-date" },
          h("h2", null, selectedDay.toLocaleDateString("en-US", { weekday: "long", month: "long", day: "numeric" })),
          h("span", { class: "muted small" }, daySummary(selectedWeekDay) || "No study blocks")),
        agenda.length
          ? h("ol", { class: "agenda-list" }, ...agenda.map((item) => {
            const block = item.block;
            const content = h("div", { class: "agenda-entry" },
              h("b", null, item.title),
              h("span", { class: "agenda-duration" }, block
                ? `${block.status === "done" ? "Done · " : ""}${mins(block)} min`
                : `until ${hm12(fmtLocal(item.end))}`));
            return h("li", { class: `agenda-item ${item.kind}` },
              h("time", null, hm12(fmtLocal(item.start))),
              item.open
                ? h("button", { class: "agenda-button", type: "button", onclick: item.open }, content)
                : content);
          }))
          : h("div", { class: "agenda-empty" },
            h("b", null, selectedIsManual ? "Manual day" : "A clear day"),
            h("p", { class: "muted small" }, selectedIsManual ? "Manual day — add blocks to build it your way." : "No blocks planned. Keep the free time or add a task."),
            selectedIsManual ? addBlockButton("btn primary sm", { date: selectedWeekDay, auto: false }) : null))),
    h("div", { class: "week card", style: "--i:0" },
      h("div", { class: "hours" }, hours.map((x) => h("span", { style: `top:${(x * 60 - DAY_START) * PX}px` }, `${x % 12 || 12}${x < 12 ? "a" : "p"}`))),
      ...days.map((d, i) => {
        const key = fmtDate(d);
        type Item = { a: number; z: number; col: number; cols: number; el: HTMLElement };
        const items: Item[] = [];
        const allDaySpans: HTMLElement[] = [];
        for (const f of fixedSpans(s.rules, d, s.events).filter((x) => x.kind !== "break" && !isHiddenHold(x))) {
          const a = Math.max(DAY_START, f.s.getHours() * 60 + f.s.getMinutes());
          const z = Math.min(DAY_END, f.e.getDate() !== f.s.getDate() ? DAY_END : f.e.getHours() * 60 + f.e.getMinutes());
          if (z <= a) continue;
          const allDay = f.e.getTime() - f.s.getTime() >= 23 * 3600e3;
          if (allDay) {
            allDaySpans.push(h("div", { class: `span all-day ${f.kind}`, title: f.title, role: "button", tabindex: "0",
              style: "cursor:pointer", onclick: () => openSpan(f),
              onkeydown: (e: KeyboardEvent) => { if (e.key === "Enter") openSpan(f); } }, f.title));
            continue;
          }
          const label = fixedLabel(f.kind, f.title).filter((x) => typeof x === "string");
          const el = h("div", { class: `span ${f.kind}`, title: f.title,
            style: `top:${Math.max(0, (a - DAY_START) * PX)}px;height:${Math.max(18, Math.min(DAY_END - a, z - a) * PX - 2)}px;cursor:pointer;overflow:hidden`,
            onclick: () => openSpan(f) }, z - a >= 20 ? label : "");
          items.push({ a, z, col: 0, cols: 1, el });
        }
        for (const run of weekRuns(s.blocks.filter((b) => b.date === key && b.status !== "missed"), s.rules.break_min)) {
          const b = run[0], last = run[run.length - 1];
          const st = parseLocal(b.start), a = st.getHours() * 60 + st.getMinutes();
          const span = minutesBetween(st, parseLocal(last.end));
          const study = run.reduce((sum, x) => sum + mins(x), 0);
          const allDone = run.every((x) => x.status === "done");
          const tip = `${b.title} · ${hm12(b.start)}–${hm12(last.end)}${run.length > 1 ? ` · ${run.length} blocks with breaks` : ""}`;
          const clampedA = Math.max(DAY_START, a);
          const clampedSpan = Math.max(15, Math.min(DAY_END, a + span) - clampedA);
          const el = h("div", { class: `wblk ${color(b)} ${allDone ? "done" : "planned"} ${run.length > 1 ? "run" : ""}`,
            draggable: b.status === "planned" ? "true" : "false", "data-id": b.id,
            style: `top:${(clampedA - DAY_START) * PX}px;height:${Math.max(22, clampedSpan * PX - 3)}px;overflow:hidden`, title: tip,
            onclick: () => { if (!justResized) openRun(run); } },
            h("b", null, shortTitle(b, true)),
            span >= 35 ? h("small", null, `${hm12(b.start)} · ${fmtMins(study)}${run.length > 1 ? ` · ${run.length}×` : ""}`) : null,
            ...(run.length > 1 ? run.slice(1).map((x) => h("i", { class: "wblk-cut", style: `top:${minutesBetween(st, parseLocal(x.start)) * PX - 2}px` })) : []));
          el.addEventListener("dragstart", (e) => { e.dataTransfer!.setData("text/plain", b.id); e.dataTransfer!.effectAllowed = "move"; el.classList.add("dragging"); });
          el.addEventListener("dragend", () => el.classList.remove("dragging"));
          if (last.status === "planned") el.append(resizeHandle(el, last));
          items.push({ a: clampedA, z: clampedA + clampedSpan, col: 0, cols: 1, el });
        }
        // Assign side-by-side lanes whenever two blocks/events overlap so nothing covers anything else
        items.sort((x, y) => x.a - y.a || x.z - y.z);
        let cluster: Item[] = [];
        let clusterEnd = -1;
        const flushCluster = () => {
          if (!cluster.length) return;
          const ends: number[] = [];
          for (const it of cluster) {
            let lane = ends.findIndex((e) => e <= it.a);
            if (lane === -1) { lane = ends.length; ends.push(it.z); }
            else ends[lane] = it.z;
            it.col = lane;
          }
          const cols = Math.max(1, ends.length);
          for (const it of cluster) {
            it.cols = cols;
            if (cols > 1) {
              it.el.style.left = `calc(${(it.col / cols) * 100}% + 2px)`;
              it.el.style.right = "auto";
              it.el.style.width = `calc(${100 / cols}% - 4px)`;
            }
          }
          cluster = [];
        };
        for (const it of items) {
          if (it.a >= clusterEnd) flushCluster();
          cluster.push(it);
          clusterEnd = Math.max(clusterEnd, it.z);
        }
        flushCluster();
        const nowMin = t.getHours() * 60 + t.getMinutes();
        const nowLine = i === 0 && nowMin >= DAY_START && nowMin <= DAY_END
          ? h("div", { class: "now-line", style: `top:${(nowMin - DAY_START) * PX}px` }, h("i", { class: "now-dot" }))
          : null;
        const isManCol = isManualDay(s.rules, key);
        const colHasStudy = s.blocks.some((b) => !b.deleted_at && b.date === key && b.status !== "missed");
        const col = h("div", { class: `day ${i === 0 ? "today" : ""} ${isManCol ? "manual" : ""}`, "data-date": key, style: `--i:${i}` },
          h("div", { class: "day-head" },
            h("div", { class: "day-title" },
              h("span", { class: "day-dow" }, d.toLocaleDateString("en-US", { weekday: "short" })),
              h("b", { class: "day-num" }, String(d.getDate())),
              isManCol ? h("span", { class: "manual-pill mini" }, "Manual") : null),
            h("small", null, daySummary(key) || allDayTitle(d) || (isManCol ? "Manual day" : "")),
            ...allDaySpans),
          h("div", { class: "day-body", style: `height:${(DAY_END - DAY_START) * PX}px;overflow:hidden` },
            ...items.map((x) => x.el),
            isManCol && !colHasStudy ? h("div", { class: "day-manual-hint" }, "Manual day — click to add blocks") : null,
            nowLine));
        const bodyEl = col.querySelector(".day-body") as HTMLElement;
        pickTime(bodyEl, key);
        bodyEl.addEventListener("dragover", (e) => { e.preventDefault(); bodyEl.classList.add("over"); });
        bodyEl.addEventListener("dragleave", (e) => {
          if (e.relatedTarget && bodyEl.contains(e.relatedTarget as Node)) return;
          bodyEl.classList.remove("over");
        });
        bodyEl.addEventListener("drop", (e) => {
          e.preventDefault();
          bodyEl.classList.remove("over");
          const id = e.dataTransfer!.getData("text/plain");
          if (!id || !s.blocks.some((x) => x.id === id)) return;
          const y = e.clientY - bodyEl.getBoundingClientRect().top;
          const m = Math.round((DAY_START + y / PX) / 15) * 15;
          const hmStr = `${String(Math.floor(m / 60)).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`;
          const blk = s.blocks.find((x) => x.id === id);
          moveBlockWithPrompt(id, blk?.title ?? "Block", key, hmStr);
        });
        return col;
      })),
  ];
}

function estimationInsights(s: State): HTMLElement | null {
  if (s.sessions.length < 2) return null;
  const byType = new Map<string, { planned: number; actual: number; n: number }>();
  const taskMap = new Map(s.tasks.map((t) => [t.id, t]));
  for (const se of s.sessions) {
    if (se.planned_min <= 0 || se.actual_min <= 0) continue;
    const t = se.task_id ? taskMap.get(se.task_id) : undefined;
    const key = t?.task_type ?? "Goal";
    const cur = byType.get(key) ?? { planned: 0, actual: 0, n: 0 };
    cur.planned += se.planned_min;
    cur.actual += se.actual_min;
    cur.n++;
    byType.set(key, cur);
  }
  // 3+ sessions: one odd session gave nonsense like "0.03×" or "1396% longer"
  const rows = [...byType.entries()].filter(([, v]) => v.n >= 3).map(([k, v]) => {
    const ratio = v.actual / v.planned;
    const pct = Math.round((ratio - 1) * 100);
    const label = Math.abs(pct) <= 8 ? "about as planned" : ratio >= 2 ? `${ratio.toFixed(1)}× as long as planned`
      : pct > 0 ? `${pct}% longer than planned` : `${Math.abs(pct)}% quicker than planned`;
    return h("span", { class: `pill ${pct > 15 ? "warm" : ""}` }, `${k}: ${label} (${v.n} sessions)`);
  });
  return rows.length ? h("section", { class: "card", style: "--i:1" },
    h("div", { class: "card-head" }, h("h3", null, "How long work really takes"), h("span", { class: "muted small" }, "From your timed sessions")),
    h("div", { class: "chips" }, rows)) : null;
}

const needsDueCheck = (t: Task): boolean =>
  t.source !== "manual" && (!t.due_at || t.due_at.endsWith("23:59"));

function openDailyReview() {
  const s = store.state;
  const today = fmtDate(now());
  const checkTasks = s.tasks.filter((t) => t.status === "open" && needsDueCheck(t)).slice(0, 6);
  const todayBlocks = s.blocks.filter((b) => b.date === today && b.status === "planned").sort((a, b) => a.start.localeCompare(b.start));
  const todaySessions = s.sessions.filter((se) => se.ended_at?.startsWith(today));
  const close = sheet("Daily 30-second review", h("div", { class: "stack" },
    h("h3", null, "1. Imported deadlines to verify"),
    checkTasks.length
      ? h("div", { class: "stack tight" }, checkTasks.map((t) =>
          h("div", { class: "row wrap", style: "justify-content:space-between" },
            h("span", { class: "small", style: "min-width:0;flex:1 1 180px" }, h("strong", null, t.course || "Task"), `: ${t.title} `, h("span", { class: "muted" }, t.due_at ? `(${t.due_at.replace("T", " ")})` : "(no due date)")),
            h("div", { class: "row" },
              btn("btn ghost sm", () => { engine.correctEstimate(t.id, (t.human_minutes ?? t.estimated_minutes) + 15); close(); openDailyReview(); } , "+15m"),
              h("button", { class: "btn ghost sm ok", onclick: () => { engine.markDone(t.id); close(); openDailyReview(); } }, "Done")))))
      : h("p", { class: "muted small" }, "All open deadlines look verified."),
    h("h3", null, "2. Today's planned blocks"),
    todayBlocks.length
      ? h("div", { class: "stack tight" }, todayBlocks.map((b) =>
          h("div", { class: "row wrap", style: "justify-content:space-between" },
            h("span", { class: "small", style: "min-width:0;flex:1 1 180px" }, `${hm12(b.start)}–${hm12(b.end)} · `, h("strong", null, b.title)),
            h("button", { class: "btn ghost sm danger", onclick: () => { engine.removeBlock(b.id); close(); openDailyReview(); } }, "Drop"))))
      : h("p", { class: "muted small" }, "No study blocks remaining today."),
    ...(todaySessions.length ? [
      h("h3", null, "3. Today's completed sessions"),
      h("div", { class: "stack tight" }, todaySessions.map((se) => {
        const label = se.task_id ? (s.tasks.find((x) => x.id === se.task_id)?.title ?? se.bucket) : se.bucket;
        const splits = formatSplitsText(se.subtimers);
        return h("div", { class: "review-sess-row" },
          h("div", { class: "review-sess-head" },
            h("span", { class: "small" }, h("strong", null, label), se.note ? h("span", { class: "muted" }, ` · ${se.note}`) : null),
            h("span", { class: "muted small" }, `${se.actual_min}m`)),
          splits ? h("span", { class: "review-splits-pill" }, splits) : null);
      })),
    ] : []),
    h("div", { class: "row end" },
      btn("btn ghost", () => { close(); openAddTask(); } , "Add task"),
      btn("btn primary", () => { close(); toast("Today's plan accepted.", "ok"); } , "Accept today's plan")),
  ));
}

// ------------------------------------------------------------------ matrices
let classworkThreshold = 0.6;
const CW_QUAD_ORDER: ClassworkQuad[] = ["check-class", "skip-home", "do-home", "home-queue"];
function QuadPill(r: TaskRank) {
  return h("span", { class: `qpill q-${r.quadrant}`, title: r.why }, QUADRANT[r.quadrant].label);
}
function ClassworkPill(t: Task, cw?: ClassworkEval) {
  if (t.work_mode === "classwork") return h("span", { class: "qpill cw-pill", title: "Done in class — skipped in home study blocks" }, "Classwork");
  if (!t.work_mode && cw && cw.prob >= CW_CUTOFF) {
    return h("span", { class: "qpill cw-guess", title: `Estimated ${Math.round(cw.prob * 100)}% chance this is classwork (${cw.reasons.join(", ") || "inferred"})` },
      `${Math.round(cw.prob * 100)}% CW?`);
  }
  return null;
}
/** Probabilistic Classwork vs. Homework selection matrix (threshold slider + 2x2 probability x urgency grid). */
function ClassworkMatrix(evals: ClassworkEval[]) {
  const pct = Math.round(classworkThreshold * 100);
  const above = evals.filter((e) => e.prob >= classworkThreshold);
  const confirmedCW = evals.filter((e) => e.task.work_mode === "classwork").length;
  const pctLabel = h("b", null, `Count as classwork from ≥${pct}%`);
  const aboveLabel = h("span", { class: "muted small" },
    `${above.length} of ${evals.length} above cutoff · ${confirmedCW} confirmed classwork`);
  const slider = h("input", {
    type: "range", min: "30", max: "90", step: "5", value: String(pct),
    "aria-label": "Classwork probability cutoff",
    // live label updates while dragging: a full render() is skipped while the slider keeps focus
    oninput: (e: Event) => {
      classworkThreshold = Number((e.target as HTMLInputElement).value) / 100;
      pctLabel.textContent = `Count as classwork from ≥${Math.round(classworkThreshold * 100)}%`;
      aboveLabel.textContent = `${evals.filter((x) => x.prob >= classworkThreshold).length} of ${evals.length} above cutoff · ${confirmedCW} confirmed classwork`;
    },
    onchange: () => render(),
  });
  return h("section", { class: "card matrix-card", style: "--i:1" },
    h("div", { class: "cw-bar" },
      h("div", { class: "stack", style: "gap:4px;flex:1;min-width:210px" },
        h("div", { class: "row", style: "justify-content:space-between;align-items:center" },
          pctLabel,
          aboveLabel),
        h("div", { class: "row", style: "gap:8px;align-items:center" },
          slider,
          ...[50, 65, 80].map((v) => h("button", {
            type: "button",
            class: `chip ${pct === v ? "on" : "off"}`,
            onclick: () => { classworkThreshold = v / 100; render(); },
          }, `${v}%`)))),
      h("div", { class: "row wrap", style: "gap:6px" },
        h("button", {
          type: "button", class: "btn primary sm",
          title: "Set tasks >= cutoff to Classwork and the rest to Homework",
          onclick: () => {
            const res = engine.applyClassworkThreshold(classworkThreshold, true);
            editToast(`Selected ≥${pct}%: ${res.classwork} classwork, ${res.homework} homework.`);
          },
        }, `Apply cutoff (${above.length} CW)`),
        h("button", {
          type: "button", class: "btn ghost sm",
          title: "Mark tasks >= cutoff as Classwork without changing the rest",
          onclick: () => {
            const res = engine.applyClassworkThreshold(classworkThreshold, false);
            editToast(`Marked ${res.classwork} task${res.classwork === 1 ? "" : "s"} ≥${pct}% as classwork.`);
          },
        }, `Mark ≥${pct}% as classwork`))),
    h("div", { class: "matrix-axes" },
      h("span", { class: "axis-y" }, "Chance it's classwork ↑"),
      h("div", { class: "matrix-grid cw-grid" }, ...CW_QUAD_ORDER.map((q) => {
        const list = evals.filter((e) => e.quad === q);
        return h("div", { class: `quad cw-${q}` },
          h("header", null, h("b", null, CLASSWORK_QUAD[q].label), h("small", null, String(list.length))),
          h("p", { class: "muted small quad-hint" }, CLASSWORK_QUAD[q].hint),
          list.length ? h("ul", null, ...list.slice(0, 8).map((ev) => {
            const p = Math.round(ev.prob * 100);
            const selected = ev.prob >= classworkThreshold;
            const modeLbl = ev.confirmed ? (ev.mode === "classwork" ? "Confirmed CW" : "Confirmed HW") : (ev.mode === "classwork" ? "Auto CW?" : "Likely HW");
            return h("li", null,
              h("button", {
                type: "button",
                class: `qchip ${courseColor(ev.task.course || "x")}${selected ? " cw-selected" : ""}`,
                title: `${ev.task.course || "Personal"} · ${p}% classwork probability${ev.reasons.length ? ` (${ev.reasons.join(", ")})` : ""}. Click to toggle Homework / Classwork.`,
                onclick: () => {
                  const next: WorkMode = ev.mode === "classwork" ? "homework" : "classwork";
                  engine.setTaskWorkMode(ev.task.id, next);
                  editToast(`Marked “${ev.task.title}” as ${next}.`);
                },
              },
              h("span", null, ev.task.title),
              h("small", null, `${p}% CW · ${modeLbl}${ev.reasons[0] ? ` · ${ev.reasons[0]}` : ""}`)));
          }), list.length > 8 ? h("li", { class: "muted small" }, `+${list.length - 8} more`) : null)
            : h("p", { class: "muted small" }, "Nothing here"));
      })),
      h("span", { class: "axis-x" }, "Home Pressure →")),
    h("p", { class: "muted small" }, "Click any item to flip between Classwork (skipped in home study blocks) and Homework, or adjust the probability slider to bulk-select likely classwork."));
}
/** Interactive Urgent x Important 2x2 Map + 2D Scatter Explorer. */
function MatrixGrid(tasks: Task[], s: State, t0: Date) {
  const freeMin = freeWindows(s, fmtDate(t0), t0).reduce((a, w) => a + w.minutes, 0);
  return MatrixMapView({
    state: s,
    tasks,
    now: t0,
    freeTodayMinutes: freeMin,
    courseColor,
    fmtMins,
    dueText,
    render,
    toast,
    onFocusTask: (taskId) => {
      engine.timerStart({ taskId, bucket: SCHOOL });
    },
    onPlanTask: async (taskId) => {
      const msg = await engine.planTask(taskId);
      editToast(msg.slice(0, 140));
    },
    onMarkDone: (taskId) => {
      navigator.vibrate?.([30, 40, 60]);
      engine.markDone(taskId);
      confetti();
      editToast("Marked done.");
    },
    onMoveQuadrant: (taskId, q) => {
      engine.moveTaskToQuadrant(taskId, q);
      editToast(`Moved to ${QUADRANT[q].label} and replanned.`);
    },
    onSetPriority: (taskId, priority) => {
      engine.setTaskPriority(taskId, priority);
      editToast(`Priority set to ${priority}.`);
    },
    onSetDoToday: (taskId, doToday) => {
      engine.setTaskDoToday(taskId, doToday);
      editToast(doToday ? "Pinned to Today's schedule." : "Unpinned from Today.");
    },
    onSetLoad: (taskId, load) => {
      engine.setTaskLoad(taskId, load);
    },
    onSetEstimate: (taskId, minutes) => {
      engine.correctEstimate(taskId, minutes);
    },
    onBatchUpdate: (ids, patch) => {
      const n = engine.batchUpdateTasks(ids, patch);
      if (patch.done && n > 0) confetti();
      editToast(`Updated ${n} task${n === 1 ? "" : "s"} and replanned.`);
    },
    onOpenInList: (taskId) => {
      tasksMode = "list";
      openTaskId = taskId;
      render();
    },
    api,
    onApplyDistill: (items) => {
      const n = engine.applyMatrixDistill(items);
      editToast(`AI distilled ${n} task${n === 1 ? "" : "s"} and replanned.`);
    },
    onQuickAddInQuadrant: (q: Quadrant) => {
      openAddTask(undefined, {
        priority: q === "do" || q === "schedule" ? "high" : "low",
        doToday: q === "do" || q === "quick",
      });
    },
    onDistillHomework: async (taskId) => {
      const tk = store.state.tasks.find((x) => x.id === taskId);
      if (tk) await openHomeworkDistillSheet(tk);
    },
  });
}
/** The matrix the AI just built, inside the coach card. */
function CoachMatrix(mx: NonNullable<Engine["lastMatrix"]>) {
  if (mx.kind === "tasks") {
    return h("ol", { class: "coach-matrix rank" }, ...mx.ranked.slice(0, 6).map((r, i) => h("li", null,
      h("span", { class: "rank-n" }, String(i + 1)),
      h("div", null, h("b", null, r.task.title), h("small", null, `${r.task.course || "Personal"} · ${EFFORT_IMPACT[r.kind]}`)),
      QuadPill(r))));
  }
  const r = mx.result;
  const best = Math.max(...r.ranking.map((x) => x.total));
  return h("div", { class: "coach-matrix decision" },
    mx.question ? h("b", null, mx.question) : null,
    h("div", { class: "table-wrap" }, h("table", null,
      h("thead", null, h("tr", null, h("th", null, ""), ...mx.criteria.map((c, i) =>
        h("th", { title: c.lower_better ? "lower is better" : "" }, c.name, h("small", null, ` ×${Math.round(r.weights[i] * 100)}%${c.lower_better ? " ↓" : ""}`))),
        h("th", null, "Total"))),
      h("tbody", null, ...r.ranking.map((row) => h("tr", { class: row.total === best ? "win" : "" },
        h("th", null, row.option), ...row.parts.map((p) => h("td", null, h("span", { class: "cell", style: `--v:${p / 10}` }, String(Math.round(p))))),
        h("td", null, h("b", null, String(row.total)))))))),
    h("p", { class: "small" }, h("b", null, r.margin < 0.5 ? "Too close to call" : r.robust ? `${r.winner} wins clearly` : `${r.winner} wins, but it depends on your weights`),
      ` · by ${r.margin} · deciding factor: ${r.deciding}`));
}

// ------------------------------------------------------------------ Tasks (estimation matrix)
function Tasks(s: State) {
  const t0 = now();
  const open = s.tasks.filter((t) => t.status === "open").sort((a, b) => (a.due_at ?? "9").localeCompare(b.due_at ?? "9"));
  const done = s.tasks.filter((t) => t.status === "done").slice(-5);
  const soon = addDays(t0, 2), week = addDays(startOfDay(t0), 7);
  const groups: [string, Task[]][] = [
    ["Overdue", open.filter((t) => t.due_at && parseLocal(t.due_at) < t0)],
    ["Next 2 days", open.filter((t) => t.due_at && parseLocal(t.due_at) >= t0 && parseLocal(t.due_at) < soon)],
    ["This week", open.filter((t) => t.due_at && parseLocal(t.due_at) >= soon && parseLocal(t.due_at) < week)],
    ["Later", open.filter((t) => !t.due_at || parseLocal(t.due_at) >= week)],
  ];
  const ranks = new Map(rankTasks(s, t0, open).map((r) => [r.task.id, r]));
  const cwList = rankClasswork(s, t0, open.filter((t) => !isPianoItem(t)));
  const cwMap = new Map(cwList.map((e) => [e.task.id, e]));
  const totalMin = open.reduce((a, t) => a + Math.max(0, (t.human_minutes ?? t.estimated_minutes) - t.logged_minutes), 0);
  const spare = cushion(s, t0, engine.pace(s));
  const lastSync = s.meta.last_canvas_sync;
  const staleHours = lastSync ? (t0.getTime() - parseLocal(lastSync).getTime()) / 3600000 : Infinity;
  const staleSync = staleHours > 1; // auto sync runs every 2 min, so an hour behind means it is failing
  const seenKeys = new Set<string>();
  const cutoff14 = addDays(t0, -14).getTime();
  const hasCleanup = open.some((t) => {
    const k = workKey(t);
    if (seenKeys.has(k)) return true;
    seenKeys.add(k);
    return t.source !== "manual" && !!t.due_at && parseLocal(t.due_at).getTime() < cutoff14;
  });
  return [
    h("div", { class: "card-head pad" },
      h("div", null, h("h1", null, "Tasks"), h("small", { class: "muted" }, open.length ? `${open.length} open · about ${fmtMins(Math.round(totalMin / 5) * 5)} of work` : ""),
        spare ? h("small", { class: spare.minutes < 0 ? "late" : "muted", title: "Free study time before this deadline, minus all the work due by then" },
          `${spare.minutes < 0 ? `${fmtMins(-spare.minutes)} short` : `${fmtMins(spare.minutes)} to spare`} before ${spare.task.title}`) : null),
      h("div", { class: "row wrap" },
        hasCleanup ? btn("btn ghost sm", () => { const n = engine.cleanupImportedTasks(); toast(n ? `Cleaned up ${n} duplicate/old task(s).` : "Nothing to clean up.", "ok"); } , "Clean up") : null,
        btn("btn ghost sm", (e: Event) => void doCanvasSync(e.currentTarget as HTMLButtonElement) , svg(ICON.sync), "Sync Canvas"),
        h("div", { class: "seg", role: "group", "aria-label": "Task view" },
          h("button", { type: "button", class: tasksMode === "list" ? "on" : "", "aria-pressed": String(tasksMode === "list"), onclick: () => { tasksMode = "list"; render(); } }, "List"),
          h("button", { type: "button", class: tasksMode === "matrix" ? "on" : "", "aria-pressed": String(tasksMode === "matrix"), onclick: () => { tasksMode = "matrix"; render(); } }, "Matrix"),
          h("button", { type: "button", class: tasksMode === "classwork" ? "on" : "", "aria-pressed": String(tasksMode === "classwork"), onclick: () => { tasksMode = "classwork"; render(); } }, "Classwork"),
          h("button", { type: "button", class: tasksMode === "worksheets" ? "on" : "", "aria-pressed": String(tasksMode === "worksheets"),
            onclick: () => { tasksMode = "worksheets"; if (!wsLoaded) void refreshWorksheets(); else render(); } }, "Worksheets")),
        btn("btn ghost sm", openStudyGraph, svg(ICON.spark), "Study Graph"),
        btn("btn ghost sm", () => openAddTask(), svg(ICON.plus), "Add"))),
    staleSync && open.some((t) => t.source === "canvas") ? h("section", { class: "card risk", style: "--i:0" },
      h("b", null, canvasTokenBad ? "Canvas token expired or rejected: " : "Canvas sync is stale: "),
      h("span", null, lastSync ? `last synced ${ago(lastSync)}. ` : "not synced recently. "),
      h("button", { class: "link", onclick: () => void doCanvasSync() }, "Sync now")) : null,
    AttentionCard(s),
    tasksMode === "worksheets" ? WorksheetsPanel(s) :
    open.length && tasksMode === "matrix" ? MatrixGrid(open.filter((t) => !isPianoItem(t)), s, t0) :
    open.length && tasksMode === "classwork" ? ClassworkMatrix(cwList) :
    open.length ? h("section", { class: "card tasklist", style: "--i:1" },
      ...groups.filter(([, list]) => list.length).map(([label, list]) => h("div", { class: "tgroup" },
        h("h4", { class: label === "Overdue" ? "late" : "" }, label, h("span", null, String(list.length)), " "),
        h("ul", null, list.map((t) => TaskRow(t, ranks.get(t.id), cwMap.get(t.id))))))) :
      h("section", { class: "card empty empty-state", style: "--i:1" },
        h("span", { class: "empty-icon", "aria-hidden": "true" }, svg(ICON.check)),
        h("h2", null, "You're all caught up"),
        h("p", { class: "muted" }, "Add an assignment or sync Canvas when something new comes in."),
        h("div", { class: "row center wrap" },
          btn("btn primary", () => openAddTask(), svg(ICON.plus), "Add a task"),
          btn("btn ghost", (e: Event) => void doCanvasSync(e.currentTarget as HTMLButtonElement) , svg(ICON.sync), "Sync Canvas"))),
    GradesCard(s),
    estimationInsights(s),
    done.length ? h("details", { class: "card done-list", style: "--i:3" }, h("summary", null, `Recently done (${done.length})`),
      h("ul", null, done.map((t) => h("li", null, h("span", null, svg(ICON.check), t.title), h("button", { class: "link", onclick: () => engine.markDone(t.id, false) }, "Undo"))))) : null,
  ];
}

// ------------------------------------------------------------------ zeros & missing work
function AttentionCard(s: State, max = 6) {
  const flags = (s.flags ?? []).filter((f) => f.status !== "dismissed")
    .sort((a, b) => Number(a.status === "planned") - Number(b.status === "planned") || b.points - a.points);
  if (!flags.length) return null;
  const pts = flags.reduce((a, f) => a + f.points - (f.score ?? 0), 0);
  return h("section", { class: "card attention", style: "--i:0" },
    h("div", { class: "card-head" }, h("h3", null, svg(ICON.x), "Needs attention"),
      h("span", { class: "muted small" }, `${flags.length} item${flags.length > 1 ? "s" : ""} · ${Math.round(pts)} pts at stake`)),
    h("ul", { class: "flag-list" }, flags.slice(0, max).map((f) => h("li", { class: `flag ${f.kind} ${f.status}` },
      h("div", { class: "flag-main" },
        h("b", null, f.title),
        h("small", null, `${f.course} · ${f.kind === "zero" ? `graded 0/${f.points}` : `not turned in · ${f.points} pts`}${f.due_at ? ` · was due ${new Date(f.due_at).toLocaleDateString("en-US", { month: "short", day: "numeric" })}` : ""}`,
          f.status === "planned" ? h("span", { class: "planned" }, " · make-up planned") : !f.can_submit ? " · closed on Canvas" : "")),
      h("div", { class: "flag-actions" },
        f.status === "planned" ? h("button", { class: "btn ghost sm", title: "Take the make-up time off the plan", onclick: () => engine.unplanMakeup(f.id) }, "Unplan") : h("button", { class: "btn sm", onclick: () => { engine.planMakeup(f.id); toast(`Planned make-up time for “${f.title}” in the next two days.`, "ok"); } }, "Plan make-up"),
        h("button", { class: "btn ghost sm", title: "Write a draft to your teacher (nothing is sent)", onclick: () => { if (engine.draftTeacherEmail(f.id)) { view = "inbox"; inboxTab = "drafts"; lastView = null; render(); toast("Draft ready in Inbox → Drafts. Add your teacher's email, then send it yourself.", "ok"); } } }, "Email teacher"),
        h("button", { class: "icon-btn sm", "aria-label": `Dismiss ${f.title}`, title: "Dismiss (excused or can't be made up)", onclick: () => engine.dismissFlag(f.id) }, svg(ICON.x)))))),
    flags.length > max ? h("p", { class: "muted small" }, `and ${flags.length - max} more`) : null);
}

// ------------------------------------------------------------------ task rows
const COURSE_COLORS = ["violet", "blue", "green", "orange", "pink", "teal"];
const courseColor = (c: string) => { let x = 0; for (const ch of c) x = (x * 31 + ch.charCodeAt(0)) >>> 0; return COURSE_COLORS[x % COURSE_COLORS.length]; };
let openTaskId: string | null = null;
function dueText(due: Date, t: Date): string {
  const d = Math.round((startOfDay(due).getTime() - startOfDay(t).getTime()) / 86400000);
  const time = hm12(fmtLocal(due));
  if (d < 0) return `Rolled over · ${-d}d`;
  if (d === 0) return `today ${time}`;
  if (d === 1) return `tomorrow ${time}`;
  return `${due.toLocaleDateString("en-US", { weekday: "short", month: d > 6 ? "short" : undefined, day: d > 6 ? "numeric" : undefined })} ${time}`;
}
function TaskRow(t: Task, rank?: TaskRank, cw?: ClassworkEval) {
  const est = t.human_minutes ?? t.estimated_minutes;
  const due = t.due_at ? parseLocal(t.due_at) : null;
  const hrs = due ? (due.getTime() - now().getTime()) / 3600000 : Infinity;
  const isOpen = openTaskId === t.id;
  const flagged = t.source === "makeup";
  const desc = (t.description ?? "").replace(/\n?Submit: [^\n]*/g, "").trim();
  const submit = (t.description ?? "").match(/Submit: ([^\n]+)/)?.[1];
  const toggle = () => { openTaskId = isOpen ? null : t.id; render(); };
  const pills = [ClassworkPill(t, cw), rank ? QuadPill(rank) : null].filter(Boolean);
  const row = h("li", { class: `trow ${courseColor(t.course || "x")} ${isOpen ? "open" : ""} ${flagged ? "makeup" : ""}` },
    h("div", { class: "trow-main", role: "button", tabindex: "0", "aria-expanded": String(isOpen), onclick: toggle, onkeydown: (e: KeyboardEvent) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); toggle(); } } },
      h("div", { class: "trow-text" },
        h("b", null, t.title),
        h("small", null, [t.course || "Personal", TASK_TYPE[t.category] ?? t.task_type, t.assigned_by ? `From ${t.assigned_by}` : "", submit].filter(Boolean).join(" · "),
          due ? h("span", { class: `due ${hrs < 0 ? "rolled" : hrs < 24 ? "soon" : ""}` }, ` · ${dueText(due, now())}`) : null,
          needsDueCheck(t) ? h("span", { class: "pill warm", style: "margin-left:6px", title: "Imported deadline — verify due time" }, "Check due") : null)),
      pills.length ? h("div", { class: "qpills" }, ...pills) : null,
      h("span", { class: "trow-min", title: t.est_source === "human" ? "your estimate" : "estimated" }, est ? fmtMins(est) : "—"),
      (t.worksheet_id || t.download_url) ? h("button", { class: "icon-btn sm", "aria-label": `Download worksheet for ${t.title}`,
        title: "Download worksheet (PDF)", onclick: (e: Event) => {
          e.stopPropagation();
          const w = relayWorksheets().find((x) => x.id === t.worksheet_id);
          if (w) void worksheetDownload(w, "pdf");
          else if (t.worksheet_id) void worksheetDownloadById(t.worksheet_id, t.title, t.download_url);
          else if (t.download_url) { const safe = safeHref(t.download_url); if (safe) window.open(safe, "_blank", "noopener"); }
        } }, svg(ICON.download)) : null),
    h("button", { class: "icon-btn sm done-btn", "aria-label": `Mark ${t.title} done`, title: "Done", onclick: () => { engine.markDone(t.id); confetti(); } }, svg(ICON.check)));
  if (isOpen) row.append(TaskDetail(t, est, desc));
  return row;
}
function TaskDetail(t: Task, est: number, desc: string) {
  const input = h("input", { type: "number", min: "5", max: "1200", step: "5", value: est || "", "aria-label": "Minutes", class: "mins",
    onchange: (e: Event) => {
      const v = Number((e.target as HTMLInputElement).value);
      if (v >= 5 && v <= 1200 && v !== est) engine.correctEstimate(t.id, v);
    } });
  const step = (d: number) => { const v = Math.max(5, (Number(input.value) || est) + d); input.value = String(v); input.dispatchEvent(new Event("change")); };
  const wsBar = taskWorksheetBar(t);
  return h("div", { class: "trow-detail" },
    wsBar,
    t.first_step ? h("label", { class: `first-step ${t.first_step_done ? "done" : ""}` },
      h("input", { type: "checkbox", checked: !!t.first_step_done, onchange: () => {
        if (tickStep(t.id)) { navigator.vibrate?.([30, 40, 60]); confetti(); }
      } }),
      h("span", null, t.first_step)) : null,
    StepList(t),
    desc ? h("p", { class: "desc" }, desc.length > 320 ? desc.slice(0, 320) + "…" : desc) : null,
    t.est_why ? h("p", { class: "muted small" }, `Why ${est} min: ${t.est_why}`) : null,
    h("div", { class: "detail-grid" },
      h("div", null, h("small", { class: "lbl" }, t.est_source === "human" ? "Your estimate" : `Estimate · ${t.est_source === "llm" ? "AI" : "quick"} guess`),
        h("div", { class: "stepper" }, h("button", { class: "icon-btn sm", "aria-label": "Less", onclick: () => step(-5) }, "−"), input,
          h("span", { class: "unit" }, "min"), h("button", { class: "icon-btn sm", "aria-label": "More", onclick: () => step(5) }, "+"))),
      h("div", null, h("small", { class: "lbl" }, "Difficulty"),
        h("div", { class: "seg", role: "radiogroup", "aria-label": "Difficulty" }, [1, 2, 3, 4, 5].map((n) =>
          h("button", { class: n === t.cognitive_load ? "on" : "", role: "radio", "aria-checked": String(n === t.cognitive_load), title: ["Easy", "Light", "Normal", "Hard", "Very hard"][n - 1], onclick: () => engine.setTaskLoad(t.id, n) }, String(n))))),
      h("div", null, h("small", { class: "lbl" }, t.work_mode ? "Where done" : "Where done · auto (app guesses)"),
        h("div", { class: "seg", role: "radiogroup", "aria-label": "Where done" }, (["homework", "classwork"] as const).map((m) =>
          h("button", { type: "button", class: t.work_mode === m ? "on" : "", role: "radio", "aria-checked": String(t.work_mode === m),
            title: m === "classwork" ? "Done in school — skipped from home study blocks" : "Scheduled in home study blocks",
            onclick: () => engine.setTaskWorkMode(t.id, m) }, m === "classwork" ? "Classwork" : "Homework"))))),
    h("div", { class: "row wrap" },
      h("button", { class: "btn primary sm", onclick: () => engine.timerStart({ taskId: t.id, bucket: SCHOOL }) }, svg(ICON.play), "Focus now"),
      btn("btn ghost sm", async () => {
        await breakDownTask(t);
      } , "⚡ Break into steps"),
      btn("btn ghost sm", () => { void openHomeworkDistillSheet(t); } , svg(ICON.spark), "AI Distill (free)"),
      btn("btn ghost sm", () => { navigator.vibrate?.([30, 40, 60]); engine.markDone(t.id); confetti(); } , svg(ICON.check), "Done")));
}

// ------------------------------------------------------------------ Grades & subject focus
const LEVEL_TEXT: Record<FocusLevel, string> = { focus: "Needs focus", watch: "Keep an eye on", improving: "Improving", ok: "On track" };
function ago(stamp: string): string {
  if (!stamp) return "";
  const m = Math.round((now().getTime() - parseLocal(stamp).getTime()) / 60000);
  return m < 60 ? `${Math.max(1, m)} min ago` : m < 1440 ? `${Math.round(m / 60)} h ago` : `${Math.round(m / 1440)} d ago`;
}
function GradesCard(s: State) {
  const grades = s.grades ?? [];
  if (!grades.length) return null;
  const focus = subjectFocus(s, now());
  const ignored = grades.filter((g) => g.ignore || g.score == null);
  const last = grades.reduce((m, g) => (g.updated > m ? g.updated : m), "");
  const weekly = focus.reduce((a, f) => a + f.reviewMin, 0);
  const pct = (v: number) => Math.max(0, Math.min(100, ((v - 60) / 45) * 100)); // 60%..105% across the bar
  return h("section", { class: "card grades", style: "--i:2" },
    h("div", { class: "card-head" }, h("h3", null, "Grades"),
      h("span", { class: "muted small" }, weekly ? `+${fmtMins(weekly)} review/week · ` : "", `updated ${ago(last)} · `,
        h("button", { class: "link", onclick: async (e: Event) => {
          const b = e.currentTarget as HTMLButtonElement;
          if (b.disabled) return;
          b.disabled = true; b.textContent = "Refreshing…";
          try {
            const ok = await refreshGrades(true);
            if (ok === false) toast("Grades couldn't refresh — check Canvas connection and try again.", "warn");
            else toast("Grades refreshed. The plan follows them.", "ok");
          } catch (err) { toast(`Grades refresh failed: ${(err as Error).message}`, "warn"); }
          finally { b.disabled = false; b.textContent = "Refresh"; render(); }
        } }, "Refresh"))),
    h("ul", { class: "grade-list" },
      ...focus.map((f) => h("li", { class: `grade-row lvl-${f.level}`, tabindex: "0", title: `${f.reason}. Tap to set a goal.`, onclick: () => openGrade(f.course), onkeydown: (e: KeyboardEvent) => { if (e.key === "Enter") openGrade(f.course); } },
        h("span", { class: "g-name" }, f.course),
        h("div", { class: "g-bar", role: "img", "aria-label": `${f.score}% of a ${f.target}% goal` },
          h("i", { style: `width:${pct(f.score)}%` }), h("span", { class: "g-goal", style: `left:${pct(f.target)}%` })),
        h("span", { class: "g-score" }, `${f.score}%`, f.trend ? h("small", { class: f.trend > 0 ? "up" : "down" }, ` ${f.trend > 0 ? "▲" : "▼"}${Math.abs(f.trend)}`) : null),
        f.level === "focus" || f.level === "watch" ? h("small", { class: "g-note" }, `${LEVEL_TEXT[f.level]}: ${f.reason}${f.reviewMin ? ` · +${f.reviewMin} min review/week` : ""}`) : null)),
      ...ignored.map((g) => h("li", { class: "grade-row off", tabindex: "0", onclick: () => openGrade(g.course) },
        h("span", { class: "g-name" }, g.course), h("span", { class: "g-bar empty" }), h("span", { class: "g-score" }, g.ignore ? "skipped" : "—")))));
}

function openGrade(course: string) {
  const g = store.state.grades?.find((x) => x.course === course);
  if (!g) return;
  const f = subjectFocus(store.state, now()).find((x) => x.course === course);
  const target = h("input", { type: "number", min: "50", max: "110", step: "1", value: String(g.target ?? DEFAULT_TARGET), "aria-label": "Goal percent" });
  const ignore = h("input", { type: "checkbox", checked: !!g.ignore });
  const hist = g.history.slice(-8).map((p) => `${p.date.slice(5)}: ${p.score}%`).join(" · ");
  const close = sheet(course, h("div", { class: "stack" },
    h("p", null, g.score == null ? "No grade yet." : `Now ${g.score}%${g.grade ? ` (${g.grade})` : ""}. ${f ? f.reason.charAt(0).toUpperCase() + f.reason.slice(1) + "." : ""}`),
    hist ? h("p", { class: "muted small" }, `History: ${hist}`) : null,
    h("div", { class: "row" }, ...[["A", 93], ["A-", 90], ["B+", 87]].map(([l, v]) => h("button", { class: "btn ghost sm", type: "button", onclick: () => { target.value = String(v); } }, `${l} (${v}%)`))),
    h("label", null, "Goal (%)", target),
    h("label", { class: "check" }, ignore, " Leave this class out of planning"),
    h("p", { class: "muted small" }, "Below-goal or slipping classes get extra weekly review blocks and more time on their homework."),
    h("div", { class: "row end" }, btn("btn primary", () => {
      engine.setGradeIgnore(course, ignore.checked);
      const v = Number(target.value);
      const r = engine.setGradeTarget(course, v >= 50 && v <= 110 && v !== DEFAULT_TARGET ? v : null);
      close(); toast(ignore.checked ? `${course} is left out of planning.` : r.text, "ok");
    }, "Save"))));
}

/** Quietly pull grades (one Canvas request) when the saved ones are over 6 hours old. */
async function refreshGrades(force = false) {
  if (!integrations.canvas_server_token && !force) return;
  const old = (iso?: string, ms = 6 * 3600000) => !iso || now().getTime() - parseLocal(iso).getTime() >= ms;
  // The relay refreshes grades by itself, so assignments keep their own clock or they would never sync.
  // 110 s, not 120: the saved time is cut to the minute and the 2-minute timer can fire a little early.
  if (!force && store.state.tasks.length && old(store.state.meta.last_canvas_sync, 110000)) { await doCanvasSync(undefined, true); return; }
  const last = (store.state.grades ?? []).reduce((m, g) => (g.updated > m ? g.updated : m), "");
  if (!force && !old(last)) return;
  try { engine.updateGrades(await fetchGrades(proxyFetcher()), now()); return true; } catch { /* offline or no Canvas: keep the saved grades */ return false; }
}

let canvasSyncing = false;
let canvasTokenBad = false;
/** quiet: the 2-minute auto sync, which only speaks up when something new arrives. */
async function doCanvasSync(btn?: HTMLButtonElement, quiet = false) {
  if (canvasSyncing) return;
  canvasSyncing = true;
  btn?.classList.add("spin");
  try {
    const t = now();
    const ics = localStorage.getItem("ics_url");
    let incoming: Task[];
    let submitted: string[] = [];
    let fetchedCourses: string[] | undefined;
    let flagNote = "";
    try {
      const r = await syncCanvas(proxyFetcher(), t); canvasTokenBad = false; incoming = r.tasks; submitted = r.submitted; fetchedCourses = r.fetchedCourses; engine.updateGrades(r.grades, t);
      const courseContexts = (r as { courseContexts?: State["course_contexts"] }).courseContexts;
      if (courseContexts?.length) {
        // Merge by course: a per-course 403 must not wipe a good syllabus already saved.
        store.update((st) => {
          const keyOf = (c: { course_id?: string; course: string }) => c.course_id || c.course;
          const prev = new Map((st.course_contexts ?? []).map((c) => [keyOf(c), c]));
          const merged = new Map<string, (typeof courseContexts)[number]>();
          for (const c of courseContexts) {
            const k = keyOf(c);
            const old = prev.get(k);
            merged.set(k, old ? {
              ...old, ...c,
              syllabus: c.syllabus || old.syllabus,
              modules: c.modules?.length ? c.modules : old.modules,
              current_unit: c.current_unit || old.current_unit,
              announcements: c.announcements?.length ? c.announcements : old.announcements,
            } : c);
          }
          // Keep courses not fetched this round (per-course failure must not wipe them).
          for (const c of st.course_contexts ?? []) if (!merged.has(keyOf(c))) merged.set(keyOf(c), c);
          st.course_contexts = [...merged.values()];
        });
      }
      if (r.flags) { const f = engine.updateFlags(r.flags, t); if (f.added) flagNote = ` Found ${f.added} zero/missing item${f.added > 1 ? "s" : ""}${f.planned ? `, planned make-up time for ${f.planned}` : ""}.`; }
    }
    catch (e) {
      if (/rejected the token/.test((e as Error).message)) {
        // said once even by the quiet auto sync: nothing updates until the student replaces the token
        if (!canvasTokenBad) toast("Canvas no longer accepts your token. Make a new one in Canvas (Account → Settings → New access token) and save it in Settings → Connections.", "warn");
        canvasTokenBad = true;
      }
      if (!ics) throw e;
      incoming = await syncICS(proxyFetcher(), ics, t);
      // Avoid duplicate ics-* tasks when Canvas API tasks for the same title/course already exist.
      const existing = store.state.tasks;
      const hasCanvasTwin = (x: Task) => existing.some((o) => o.source === "canvas" && !o.id.startsWith("ics-")
        && o.title.trim().toLowerCase() === x.title.trim().toLowerCase()
        && (o.course || "") === (x.course || ""));
      incoming = incoming.filter((x) => !hasCanvasTwin(x));
    }
    let added = 0;
    store.update((st) => { // merge inside the update: a replay after a 409 must not bring back this tab's older list
      const r = mergeTasks(st.tasks, incoming, submitted, fetchedCourses);
      ({ tasks: st.tasks, added } = r);
      st.meta.last_canvas_sync = fmtLocal(t);
    });
    if (!quiet || added || flagNote) toast(`Canvas synced: ${incoming.length} open assignments, ${added} new.${flagNote}`, flagNote ? "warn" : "ok");
    await engine.estimateMissing();
  } catch (e) {
    if (!quiet) toast(`Canvas sync failed: ${(e as Error).message}`, "warn"); // auto-sync failures show as the stale banner
  } finally { canvasSyncing = false; btn?.classList.remove("spin"); }
}

function openAddTask(defaultDue?: string, opts?: { priority?: "high" | "normal" | "low"; doToday?: boolean }) {
  const s = store.state;
  const cur = now();
  const todayKey = fmtDate(cur);
  const title = h("input", { placeholder: "e.g. Physics lab report (need to do it today)" }) as HTMLInputElement;
  const courseListId = "task-course-suggestions";
  const courseNames = [...new Set([
    ...s.buckets.filter((b) => b.key !== SCHOOL).map((b) => b.key),
    ...(s.grades ?? []).map((g) => g.course).filter(Boolean),
    ...s.tasks.map((t) => t.course).filter(Boolean),
  ])];
  const datalist = h("datalist", { id: courseListId }, ...courseNames.map((c) => h("option", { value: c })));
  const course = h("input", { placeholder: "e.g. AP Physics C, AIME, USAAIO", list: courseListId }) as HTMLInputElement;
  const due = h("input", { type: "datetime-local", value: defaultDue ?? (opts?.doToday ? `${todayKey}T23:59` : fmtLocal(addDays(cur, 2)).slice(0, 11) + "23:59") }) as HTMLInputElement;
  const customMin = h("input", { type: "number", min: "5", max: "480", step: "5", placeholder: "Auto (estimated)" }) as HTMLInputElement;
  const durPills = h("div", { class: "chips", role: "group", "aria-label": "Duration presets" },
    ...DURATION_PRESETS.map((m) => h("button", { type: "button", class: "chip", onclick: () => { customMin.value = String(m); customMin.dispatchEvent(new Event("input", { bubbles: true })); } }, durationPresetLabel(m))));
  const mode = h("select", null, h("option", { value: "" }, "Auto (let the app guess)"), h("option", { value: "homework" }, "Homework (plan at home)"), h("option", { value: "classwork" }, "Classwork (done in school)")) as HTMLSelectElement;
  const doToday = h("input", { type: "checkbox", checked: !!opts?.doToday }) as HTMLInputElement;
  let manualDoToday = !!opts?.doToday;
  const estHint = h("p", { class: "muted small", role: "status", "aria-live": "polite" });
  const syncPreview = () => {
    const draft = newTask(title.value.trim() || "Task", course.value.trim(), due.value || null, "manual", null, mode.value ? mode.value as WorkMode : undefined, doToday.checked);
    if (!manualDoToday) {
      const autoToday = isDoTodayTask({ ...draft, do_today: false }, cur);
      doToday.checked = autoToday;
      draft.do_today = autoToday;
    }
    if (mode.value === "classwork") {
      estHint.textContent = "Classwork is tracked in school and not placed into home study blocks.";
      return;
    }
    const minsNum = Number(customMin.value);
    if (Number.isFinite(minsNum) && minsNum >= 5) {
      estHint.textContent = `Uses ${Math.round(minsNum)} min · ${doToday.checked ? "Must finish today (auto-scheduled right away)." : "Auto-scheduled onto your calendar right away."}`;
      return;
    }
    const he = heuristicEstimate(draft);
    estHint.textContent = `Auto estimate: ~${he.minutes} min (${he.why}) · ${doToday.checked ? "Must finish today." : "Auto-scheduled on add."}`;
  };
  doToday.addEventListener("change", () => {
    manualDoToday = true;
    if (doToday.checked && (!due.value || due.value.slice(0, 10) > todayKey)) due.value = `${todayKey}T23:59`;
    syncPreview();
  });
  title.addEventListener("input", syncPreview);
  course.addEventListener("input", syncPreview);
  due.addEventListener("input", syncPreview);
  customMin.addEventListener("input", syncPreview);
  mode.addEventListener("change", syncPreview);
  syncPreview();
  const close = sheet("Add a task", h("form", { class: "stack", onsubmit: (e: Event) => {
    e.preventDefault();
    if (!title.value.trim()) return;
    const minsNum = Number(customMin.value);
    const manualMin = Number.isFinite(minsNum) && minsNum >= 5 ? Math.round(minsNum) : null;
    const task = newTask(title.value.trim(), course.value.trim(), due.value || null, "manual", manualMin, mode.value ? mode.value as WorkMode : undefined, doToday.checked, undefined, opts?.priority);
    engine.addTasks([task]);
    close();
    if (task.work_mode === "classwork") {
      toast("Added as classwork.", "ok");
      return;
    }
    const placed = store.state.blocks.filter((b) => b.task_id === task.id && b.status === "planned");
    const risk = store.state.meta.at_risk?.find((r) => r.task_id === task.id);
    const estMin = task.human_minutes ?? store.state.tasks.find((x) => x.id === task.id)?.estimated_minutes ?? 0;
    if (placed.length) {
      const first = placed[0];
      const when = first.date === todayKey ? "Today" : parseLocal(`${first.date}T12:00`).toLocaleDateString("en-US", { weekday: "short" });
      toast(`Added (~${estMin}m) · Scheduled ${when} ${hm12(first.start)}–${hm12(first.end)}${placed.length > 1 ? ` (+${placed.length - 1} more)` : ""}.`, "ok");
    } else if (risk) {
      toast(`Added (~${estMin}m), but ${risk.reason}.`, "warn");
    } else {
      toast(`Added (~${estMin}m) and updated schedule.`, "ok");
    }
  } },
    datalist,
    h("label", null, "Title", title),
    h("label", null, "Course / Goal (optional)", course),
    h("div", { class: "field-row" }, h("label", null, "Due", due), h("label", null, "Duration (min, optional)", customMin)),
    durPills,
    h("label", null, "Type", mode),
    h("label", { class: "check-line" }, doToday, h("span", null, "Need to do today (must fit into today's schedule)")),
    estHint,
    h("button", { class: "btn primary", type: "submit" }, "Add & schedule")));
}

function newTask(
  title: string,
  course: string,
  due: string | null,
  source: string,
  minutes?: number | null,
  workMode?: WorkMode,
  doToday?: boolean,
  assignedBy?: string,
  priority?: "high" | "normal" | "low",
): Task {
  const lower = title.toLowerCase();
  const category = /\b(test|exam|midterm|final)\b/.test(lower) ? "test" : /\bquiz\b/.test(lower) ? "quiz" : /\blab\b/.test(lower) ? "lab"
    : /\b(project|essay|paper|presentation)\b/.test(lower) ? "project" : "homework";
  return { id: `${source}-${uid()}`, source, course, title, category, task_type: TASK_TYPE[category], ...(workMode ? { work_mode: workMode } : {}), ...(doToday ? { do_today: true, do_today_date: fmtDate(now()) } : {}), ...(assignedBy ? { assigned_by: assignedBy } : {}), ...(priority ? { priority } : {}), due_at: due ?? undefined,
    cognitive_load: 3, llm_minutes: 0, estimated_minutes: 0, human_minutes: minutes ?? null, confidence: 0, recommended_45m_blocks: [],
    est_source: minutes ? "human" : "heuristic", logged_minutes: 0, status: "open" };
}

// ------------------------------------------------------------------ Inbox
let inboxTab: "new" | "drafts" | "all" = "new";
function Inbox(s: State) {
  const items = [...s.inbox].reverse().filter((i) => inboxTab === "all" ? true : i.status === "new");
  const drafts = [...s.drafts].reverse();
  const st = integrations as Record<string, boolean | Record<string, string> | string>;
  const chip = (on: unknown, label: string) => h("button", { type: "button", class: `chip ${on ? "on" : "off"}`, title: on ? "Connected — click to edit" : "Not set up — click to connect", onclick: () => void openConnections() }, on ? "● " : "○ ", label);
  const hasApprovable = s.inbox.some((i) => i.status === "new") || s.drafts.some((d) => d.status === "draft" || d.status === "failed");
  const pendingDraftCount = drafts.filter((d) => d.status === "draft" || d.status === "failed").length;
  return [
    h("div", { class: "card-head pad" }, h("h1", null, "Inbox"),
      h("div", { class: "row wrap" },
        h("button", { class: "btn", onclick: (e: Event) => void pollNow(e.currentTarget as HTMLButtonElement) }, svg(ICON.sync), "Check now"),
        btn("btn ghost", () => void openConnections() , "Connect"),
        btn("btn ghost", (e: Event) => void testConnections(e.currentTarget as HTMLButtonElement) , svg(ICON.check), "Test"),
        st.discord_post ? btn("btn ghost", () => void sharePlan() , svg(ICON.chat), "Share plan") : null,
        btn("btn ghost", () => openCompose() , svg(ICON.mail), "New email"),
        hasApprovable ? h("button", {
          class: "btn primary",
          id: "approve-all-btn",
          "aria-label": "Approve all inbox items and send pending drafts",
          onclick: async (e: Event) => {
            const btn = e.currentTarget as HTMLButtonElement;
            btn.disabled = true;
            try {
              const res = await engine.approveAll();
              const parts: string[] = [];
              if (res.accepted > 0) parts.push(`${res.accepted} inbox item${res.accepted > 1 ? "s" : ""} accepted`);
              if (res.sent > 0) parts.push(`${res.sent} draft${res.sent > 1 ? "s" : ""} sent`);
              if (res.failed > 0) {
                const uniqErrs = [...new Set(res.errors.filter(Boolean))];
                const detail = uniqErrs.length ? `: ${uniqErrs[0]}${uniqErrs.length > 1 ? ` (+${uniqErrs.length - 1} more)` : ""}` : "";
                parts.push(`${res.failed} failed${detail}`);
              }
              toast(parts.length ? `${parts.join(", ")}.` : "Nothing to approve.", res.failed > 0 ? "warn" : "ok");
            } finally {
              btn.disabled = false;
              render();
            }
          },
        }, svg(ICON.check), "Approve All") : null)),
    h("div", { class: "chips pad" }, chip(st.email_read, "Email in"), chip(st.email_send, "Email out"), chip(st.discord_read, "Discord in"),
      chip(st.discord_post, "Discord post"), chip(st.canvas_server_token, "Canvas")),
    st.errors && Object.keys(st.errors as object).length ? h("p", { class: "soft-note pad" }, Object.entries(st.errors as Record<string, string>).map(([k, v]) => `${k}: ${v}`).join(" · ")) : null,
    h("div", { class: "seg", role: "tablist" }, ([["new", "New"], ["drafts", `Drafts${pendingDraftCount ? ` (${pendingDraftCount})` : ""}`], ["all", "All"]] as const)
      .map(([k, l]) => h("button", { class: inboxTab === k ? "on" : "", role: "tab", onclick: () => { inboxTab = k; lastView = null; render(); } }, l))),
    inboxTab === "drafts"
      ? (drafts.length ? h("div", { class: "stack" }, drafts.map((d, i) => DraftCard(d, i))) : h("section", { class: "card empty" }, h("p", { class: "muted" }, "No drafts. Ask me: “email my counselor about a 1:1 this week”.")))
      : (items.length ? h("div", { class: "stack" }, items.map((it, i) => InboxCard(it, i))) : h("section", { class: "card empty empty-state" },
        h("span", { class: "empty-icon", "aria-hidden": "true" }, svg(ICON.inbox)),
        h("h2", null, "Your inbox is clear"),
        h("p", { class: "muted" }, "Messages, assignment reminders, and screenshots will collect here when they arrive."),
        h("div", { class: "row center wrap" },
          btn("btn primary", () => void openConnections() , "Connect services"),
          btn("btn ghost", () => openCompose() , svg(ICON.mail), "New email")))),
  ];
}

function InboxCard(it: InboxItem, i: number) {
  const icon = it.source === "discord" ? ICON.chat : it.source === "email" ? ICON.mail : it.source === "linked" ? ICON.plus : ICON.image;
  return h("article", { class: `card inbox-item ${it.source} ${it.status}`, style: `--i:${Math.min(i, 8)}` },
    h("div", { class: "inbox-top" }, h("span", { class: "src" }, svg(icon)), h("b", null, it.from || it.source),
      ...it.tags.map((t) => h("span", { class: "pill warm" }, t)), h("small", { class: "muted" }, it.received_at.replace("T", " ").slice(5, 16))),
    it.subject ? h("h3", null, it.subject) : null,
    h("p", { class: "desc" }, it.text.slice(0, 400)),
    h("div", { class: "row wrap" },
      h("button", { class: "btn sm", onclick: () => {
        engine.addTasks([newTask(
          it.subject || it.text.slice(0, 60),
          it.source === "discord" ? "Club" : "",
          findDue(it),
          "inbox",
          undefined,
          undefined,
          false,
          it.source === "linked" ? it.from : undefined,
        )]);
        engine.setInboxStatus(it.id, "accepted");
        toast("Added to your tasks.", "ok");
      } }, svg(ICON.plus), "Task"),
      h("button", { class: "btn sm ghost", onclick: () => { const inp = document.getElementById("ask") as HTMLInputElement; inp.value = `I have ${it.subject || "an event"} on `; pendingInboxAcceptId = it.id; updateAskPrompts(); inp.focus(); } }, "Event"),
      it.source === "email" ? h("button", { class: "btn sm ghost", onclick: () => void replyTo(it) }, svg(ICON.mail), "Reply") : null,
      h("button", { class: "btn sm ghost muted", onclick: () => engine.setInboxStatus(it.id, "dismissed") }, "Dismiss")));
}

function findDue(it: InboxItem): string | null {
  return extractItems(`${it.subject}\n${it.text}`, now())[0]?.due ?? null;
}

async function replyTo(it: InboxItem) {
  const body = (await llm.draftReply(it.from, it.subject, it.text)) || `Hi,\n\nThank you for the message. \n\nBest,\n`;
  engine.addDraft({ to: it.from.match(/<([^>]+)>/)?.[1] ?? it.from, subject: it.subject.startsWith("Re:") ? it.subject : `Re: ${it.subject}`, body, reason: "reply", inbox_id: it.id });
  engine.setInboxStatus(it.id, "accepted");
  inboxTab = "drafts"; lastView = null; render();
}

function DraftCard(d: State["drafts"][number], i: number) {
  const to = h("input", { value: d.to, placeholder: "to@example.com", onchange: (e: Event) => engine.updateDraft(d.id, { to: (e.target as HTMLInputElement).value }) });
  const subj = h("input", { value: d.subject, onchange: (e: Event) => engine.updateDraft(d.id, { subject: (e.target as HTMLInputElement).value }) });
  const body = h("textarea", { rows: "6", onchange: (e: Event) => engine.updateDraft(d.id, { body: (e.target as HTMLTextAreaElement).value }) }, d.body);
  const locked = d.status === "sent";
  if (locked) { to.disabled = subj.disabled = body.disabled = true; }
  return h("article", { class: `card draft ${d.status}`, style: `--i:${Math.min(i, 8)}` },
    h("div", { class: "inbox-top" }, h("span", { class: "src" }, svg(ICON.mail)), h("b", null, d.status === "sent" ? `Sent ${d.sent_at?.replace("T", " ").slice(5) ?? ""}` : d.status === "failed" ? "Couldn't send" : "Draft"),
      h("small", { class: "muted" }, d.reason)),
    d.error ? h("p", { class: "soft-note" }, d.error) : null,
    h("label", null, "To", to), h("label", null, "Subject", subj), h("label", null, "Message", body),
    locked ? null : h("div", { class: "row end" },
      h("button", { class: "btn ghost danger sm", onclick: () => engine.deleteDraft(d.id) }, svg(ICON.trash), "Delete"),
      btn("btn primary", async () => {
        engine.updateDraft(d.id, { to: to.value.trim(), subject: subj.value, body: body.value });
        if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(to.value.trim())) return toast("Add a valid email address first.", "warn");
        if (!(await confirmSheet("Send this email?", `To ${to.value.trim()}: “${subj.value}”. It goes out from your account right away.`, "Send"))) return;
        try { await engine.sendDraft(d.id); toast(`Sent to ${to.value.trim()} ✉️`, "ok"); } catch (e) { toast(`Not sent: ${(e as Error).message}`, "warn"); }
      }, svg(ICON.send), "Send")));
}

function openCompose() {
  engine.addDraft({ to: "", subject: "", body: "", reason: "new email" });
  inboxTab = "drafts"; lastView = null; render();
}

async function pollNow(btn?: HTMLButtonElement) {
  btn?.classList.add("spin");
  try {
    const r = await api<{ added: number; error?: string }>("/api/integrations/poll", {});
    await store.pull();
    toast(r.error ? `Checked, with an issue: ${r.error}` : r.added ? `${r.added} new message${r.added > 1 ? "s" : ""}` : "Nothing new.", r.error ? "warn" : "ok");
    void loadIntegrations();
  } catch (e) { toast(`Couldn't check: ${(e as Error).message}`, "warn"); }
  finally { btn?.classList.remove("spin"); }
}

async function testConnections(btn?: HTMLButtonElement) {
  btn?.classList.add("spin");
  try {
    const r = await api<Record<string, { configured: boolean; ok: boolean; detail: string }>>("/api/integrations/test", {});
    const names: Record<string, string> = { email_read: "Email in", email_send: "Email out", discord_read: "Discord in", discord_post: "Discord post" };
    sheet("Connection check", h("div", { class: "stack" },
      ...Object.entries(names).map(([k, label]) => {
        const c = r[k];
        return h("div", { class: `check-row ${!c?.configured ? "off" : c.ok ? "ok" : "bad"}` },
          h("b", null, svg(!c?.configured ? ICON.circle : c.ok ? ICON.check : ICON.x), label), h("p", { class: "muted small" }, c?.detail ?? ""));
      }),
      h("p", { class: "muted small" }, "Nothing was posted or sent. To change settings, open Settings → Connect services.")));
    void loadIntegrations();
  } catch (e) { toast(`Couldn't run the check: ${(e as Error).message}`, "warn"); }
  finally { btn?.classList.remove("spin"); }
}

function planText(): string {
  const s = store.state, today = fmtDate(now());
  const blocks = s.blocks.filter((b) => b.date === today && b.status !== "missed").sort((a, b) => a.start.localeCompare(b.start));
  const lines = blocks.map((b) => `• ${hm12(b.start)} ${b.kind === "bucket" ? (b.bucket === "RESEARCH" ? "Research" : b.bucket) : b.title} (${mins(b)}m)`);
  return `📚 Today's study plan\n${lines.join("\n") || "Nothing planned today 🎉"}`;
}

async function sharePlan() {
  const text = planText();
  if (!(await confirmSheet("Post to Discord?", text, "Post"))) return;
  try { await api("/api/discord/post", { content: text }); toast("Posted to Discord.", "ok"); }
  catch (e) { toast(`Not posted: ${(e as Error).message}`, "warn"); }
}

async function loadIntegrations() {
  try {
    integrations = await api("/api/integrations");
    // Existing relay work means setup is already done — never re-open the wizard over a real schedule.
    if (store.status === "synced" && store.state.tasks.length) localStorage.setItem("setup_done", "1");
    if (view === "inbox") render();
  } catch { integrations = {}; }
}

// ------------------------------------------------------------------ Study Mode (focus)
const fmtClock = (sec: number, pad = true): string => {
  const s = Math.max(0, Math.floor(sec)), m = String(Math.floor(s / 60));
  return `${pad ? m.padStart(2, "0") : m}:${String(s % 60).padStart(2, "0")}`;
};

function subtimerPace(sec: number): "emerald" | "cyan" | "amber" | "coral" {
  const m = sec / 60;
  if (m < 6) return "emerald";
  if (m <= 12) return "cyan";
  if (m <= 18) return "amber";
  return "coral";
}

function subtimerPaceWidth(sec: number, active: boolean): string {
  if (sec <= 0 && !active) return "0%";
  return `${Math.min(100, Math.max(10, Math.round((sec / (18 * 60)) * 100)))}%`;
}

function formatSplitsText(subs: Subtimer[] | undefined, elapsedFn?: (sub: Subtimer) => number): string | null {
  if (!subs?.length) return null;
  const worked = subs
    .map((sub) => ({ sub, sec: Math.round(elapsedFn ? elapsedFn(sub) : sub.elapsed_sec) }))
    .filter((x) => x.sec > 0 || x.sub.status === "solved" || x.sub.status === "review");
  if (!worked.length || !worked.some((x) => x.sec > 0)) return null;
  const totalSec = worked.reduce((acc, x) => acc + x.sec, 0);
  const avgMin = (totalSec / worked.length / 60).toFixed(1).replace(/\.0$/, "");
  const parts = worked.map(({ sub, sec }) =>
    `${sub.label} ${fmtClock(sec, false)}${sub.status === "solved" ? " ✓" : sub.status === "review" ? " ?" : ""}`);
  return `${parts.join(" · ")} · avg ${avgMin}m`;
}

let focusEl: HTMLElement | null = null;
let focusTick: ReturnType<typeof setInterval> | null = null;
let focusKeyHandler: ((e: KeyboardEvent) => void) | null = null;
let editingTarget: { id: string; where: "hero" | "pill" } | null = null;
let lastSubSignature = "";

function renderFocus() {
  const t = store.state.timer;
  if (t.state === "idle") {
    focusEl?.classList.add("out");
    const el = focusEl;
    setTimeout(() => el?.remove(), 300);
    focusEl = null;
    if (focusTick) { clearInterval(focusTick); focusTick = null; }
    if (focusKeyHandler) { document.removeEventListener("keydown", focusKeyHandler); focusKeyHandler = null; }
    editingTarget = null;
    lastSubSignature = "";
    return;
  }
  const task = t.task_id ? store.state.tasks.find((x) => x.id === t.task_id) : undefined;
  const title = (t.block_id ? store.state.blocks.find((b) => b.id === t.block_id)?.title : undefined)
    ?? (task ? `${task.course ? `${task.course}: ` : ""}${task.title}` : undefined) ?? store.state.buckets.find((b) => b.key === t.bucket)?.name;
  if (!focusEl) {
    const nextInp = h("input", {
      id: "focus-next",
      class: "focus-next",
      placeholder: "Concrete next action (e.g. solve #1–#5, draft intro)…",
      value: t.next_action ?? "",
      onchange: (e: Event) => engine.setTimerNextAction((e.target as HTMLInputElement).value),
    });
    const dumpInp = h("input", {
      class: "brain-dump",
      placeholder: "💭 Park a thought (drops straight into Inbox)…",
      onkeydown: (e: KeyboardEvent) => {
        if (e.key === "Enter") {
          e.preventDefault();
          const txt = dumpInp.value.trim();
          if (!txt) return;
          engine.addInbox({ source: "thought", from: "Focus Brain Dump", subject: txt, text: txt, tags: ["brain-dump"] });
          dumpInp.value = "";
          toast("Parked in Inbox — keep going!", "ok");
        }
      },
    });
    const subtimerDock = h("section", { class: "subtimer-dock", id: "subtimer-dock", "aria-label": "Problem stopwatches" },
      h("div", { class: "subtimer-hero", id: "subtimer-hero" }),
      h("div", { class: "subtimer-pills", id: "subtimer-pills" }),
      h("div", { class: "subtimer-kbd-hint" },
        h("span", null, "Keys 1–9 switch problem · Enter marks solved & next"),
        h("span", null, "Double-click label to rename")));
    focusEl = h("div", { class: `focus ${COLORS[t.bucket ?? SCHOOL] ?? "teal"}`, role: "dialog", "aria-modal": "true", "aria-label": "Study mode" },
      h("div", { class: "focus-inner" },
        h("small", { class: "focus-kicker" }, "Study mode"),
        h("h1", { id: "focus-title" }),
        nextInp,
        h("div", { class: "focus-dial" }, h("div", { class: "focus-ring", id: "focus-ring" }), h("div", { class: "focus-time", id: "focus-time" })),
        subtimerDock,
        dumpInp,
        h("div", { class: "row center" },
          h("button", { class: "btn glass big", id: "focus-pp", onclick: () => store.state.timer.state === "running" ? engine.timerPause() : engine.timerResume() }),
          h("button", { class: "btn primary big", onclick: openFinish }, svg(ICON.check), "Finish")),
        h("button", { class: "link light", onclick: async () => { if (await confirmSheet("Cancel this session?", "Nothing will be logged.", "Cancel session")) engine.timerCancel(); } }, "Cancel session")));
    document.body.appendChild(focusEl);
    focusKeyHandler = (e: KeyboardEvent) => {
      if (!focusEl || store.state.timer.state === "idle") return;
      if (document.querySelector("#overlay .scrim")) return;
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      const activeEl = document.activeElement as HTMLElement | null;
      const tag = activeEl?.tagName ?? "";
      if (/INPUT|TEXTAREA|SELECT/.test(tag) || activeEl?.isContentEditable) return;
      if (e.key >= "1" && e.key <= "9") {
        const sub = store.state.timer.subtimers?.[Number(e.key) - 1];
        if (sub) { e.preventDefault(); engine.subtimerSelect(sub.id); }
        return;
      }
      if (e.key === "Escape") { e.preventDefault(); openFinish(); return; }
      if (e.key === "Tab") {
        const items = [...focusEl!.querySelectorAll<HTMLElement>('button:not([disabled]), input:not([disabled]), [tabindex]:not([tabindex="-1"])')].filter((x) => x.offsetParent !== null);
        if (items.length) {
          const first = items[0], last = items[items.length - 1];
          if (!focusEl!.contains(document.activeElement)) { e.preventDefault(); first.focus(); }
          else if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
          else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
        }
        return;
      }
      if (e.key === "Enter" && tag !== "BUTTON" && tag !== "A") {
        // A focused subtimer pill activates itself (select), it must not mark solved & advance.
        if (activeEl?.classList?.contains("subtimer-pill")) return;
        e.preventDefault();
        engine.subtimerNext("solved");
      }
    };
    document.addEventListener("keydown", focusKeyHandler);
  }
  focusEl.className = `focus ${COLORS[t.bucket ?? SCHOOL] ?? "teal"} ${t.state}`;
  focusEl.querySelector("#focus-title")!.textContent = title ?? "Focus";
  const pp = focusEl.querySelector("#focus-pp")!;
  pp.replaceChildren(svg(t.state === "running" ? ICON.pause : ICON.play), t.state === "running" ? "Pause" : "Resume");

  const subs = t.subtimers ?? [];
  const activeSub = subs.find((s) => s.id === t.active_subtimer_id) ?? subs[0];
  const editKey = editingTarget ? `${editingTarget.id}@${editingTarget.where}` : "";
  const sig = `${t.state}|${activeSub?.id ?? ""}|${editKey}|${subs.map((x) => `${x.id}:${x.label}:${x.state}:${x.status ?? "open"}`).join(",")}`;
  const isTypingRename = !!(editingTarget && focusEl.querySelector(".subtimer-rename-input"));

  const pillSigOnlySelection = (() => {
    if (sig === lastSubSignature || isTypingRename) return false;
    const prev = lastSubSignature.split("|");
    const cur = sig.split("|");
    // same subtimer ids/labels/statuses, only active id or timer state changed -> patch in place
    return prev.length === cur.length && prev[0] === cur[0] && prev[2] === cur[2] && prev[3] === cur[3];
  })();
  if (pillSigOnlySelection && activeSub && focusEl.querySelectorAll(".subtimer-pill").length) {
    lastSubSignature = sig;
    for (const sub of subs) {
      const pill = focusEl.querySelector<HTMLElement>(`.subtimer-pill[data-sub-id="${CSS.escape(sub.id)}"]`);
      if (!pill) continue;
      const isActive = sub.id === activeSub.id;
      const status = sub.status ?? "open";
      pill.className = `subtimer-pill ${isActive ? "active" : ""} ${status === "solved" ? "solved" : status === "review" ? "review" : ""}`;
      pill.querySelector(".subtimer-pill-select")?.setAttribute("aria-pressed", String(isActive));
      const tn = pill.querySelector(".subtimer-pill-time"); if (tn) tn.textContent = fmtClock(engine.subtimerElapsed(sub));
      const lab = pill.querySelector(".subtimer-pill-label"); if (lab && lab.textContent !== sub.label) lab.textContent = sub.label;
    }
    const heroTimeEl = focusEl.querySelector("#subtimer-hero-time"); if (heroTimeEl) heroTimeEl.textContent = fmtClock(engine.subtimerElapsed(activeSub));
    const heroDot = focusEl.querySelector("#subtimer-hero-dot");
    if (heroDot) heroDot.className = `subtimer-dot ${t.state === "running" && activeSub.state === "running" ? "running" : activeSub.state === "done" ? "done" : "paused"}`;
  }
  if (sig !== lastSubSignature && !isTypingRename) {
    lastSubSignature = sig;
    const heroHost = focusEl.querySelector("#subtimer-hero")!;
    const pillsHost = focusEl.querySelector("#subtimer-pills")!;
    const makeRenameInput = (sub: Subtimer) => {
      let finished = false;
      const commit = (save: boolean) => {
        if (finished) return;
        finished = true;
        const val = inp.value.trim();
        editingTarget = null;
        if (save && val && val !== sub.label) engine.subtimerRename(sub.id, val);
        else renderFocus();
      };
      const inp = h("input", {
        class: "subtimer-rename-input",
        value: sub.label,
        maxlength: "40",
        "aria-label": `Rename ${sub.label}`,
        onclick: (e: Event) => e.stopPropagation(),
        onkeydown: (e: KeyboardEvent) => {
          if (e.key === "Enter") { e.preventDefault(); e.stopPropagation(); commit(true); }
          else if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); commit(false); }
        },
        onblur: () => commit(true),
        onpointerdown: (e: PointerEvent) => e.stopPropagation(),
      });
      requestAnimationFrame(() => { inp.focus(); inp.select(); });
      return inp;
    };

    if (!activeSub) {
      heroHost.replaceChildren(
        h("div", { class: "subtimer-hero-main" },
          h("span", { class: "subtimer-dot paused", "aria-hidden": "true" }),
          h("span", { class: "small" }, "Track per-problem splits")),
        h("div", { class: "subtimer-hero-actions" },
          h("button", { type: "button", class: "sub-btn primary-glass", onclick: () => engine.subtimerAdd() }, "+ Problem")));
      pillsHost.replaceChildren();
    } else {
      const isSubRunning = t.state === "running" && activeSub.state === "running";
      const dotCls = isSubRunning ? "running" : activeSub.state === "done" ? "done" : "paused";
      heroHost.replaceChildren(
        h("div", { class: "subtimer-hero-main" },
          h("span", { id: "subtimer-hero-dot", class: `subtimer-dot ${dotCls}`, "aria-hidden": "true" }),
          editingTarget?.id === activeSub.id && editingTarget.where === "hero"
            ? makeRenameInput(activeSub)
            : h("button", {
                type: "button",
                class: "subtimer-name-btn",
                title: "Click to rename problem",
                onclick: () => { editingTarget = { id: activeSub.id, where: "hero" }; renderFocus(); },
              }, activeSub.label),
          h("span", { id: "subtimer-hero-time", class: "subtimer-hero-time" }, fmtClock(engine.subtimerElapsed(activeSub)))),
        h("div", { class: "subtimer-hero-actions" },
          h("button", {
            type: "button",
            class: "sub-btn",
            title: isSubRunning ? "Pause problem stopwatch" : "Start problem stopwatch",
            onclick: () => engine.subtimerToggle(activeSub.id),
          }, svg(isSubRunning ? ICON.pause : ICON.play), isSubRunning ? "Pause" : "Start"),
          h("button", {
            type: "button",
            class: `sub-btn review ${activeSub.status === "review" ? "active" : ""}`,
            title: activeSub.status === "review" ? "Clear review flag" : "Flag for review & move to next",
            onclick: () => activeSub.status === "review"
              ? engine.subtimerMark(activeSub.id, "open")
              : engine.subtimerNext("review"),
          }, "Review ?"),
          h("button", {
            type: "button",
            class: "sub-btn primary-glass",
            title: "Mark solved & advance to next (Enter)",
            onclick: () => engine.subtimerNext("solved"),
          }, "Solved & Next →"),
          h("button", {
            type: "button",
            class: "sub-btn",
            title: "Add another problem stopwatch",
            onclick: () => engine.subtimerAdd(),
          }, "+ Problem")));

      pillsHost.replaceChildren(...subs.map((sub) => {
        const isActive = sub.id === activeSub.id;
        const status = sub.status ?? "open";
        const elSec = engine.subtimerElapsed(sub);
        const pace = subtimerPace(elSec);
        const pill = h("div", {
          class: `subtimer-pill ${isActive ? "active" : ""} ${status === "solved" ? "solved" : status === "review" ? "review" : ""}`,
          "data-sub-id": sub.id,
        },
          h("button", {
            type: "button",
            class: "subtimer-pill-select",
            "aria-pressed": String(isActive),
            title: `${sub.label} — click to switch, double-click to rename`,
            onclick: () => {
              if (editingTarget?.id === sub.id) return;
              engine.subtimerSelect(sub.id);
            },
            onkeydown: (e: KeyboardEvent) => {
              if ((e.key === " " || e.key === "Enter") && e.target === e.currentTarget) { e.preventDefault(); e.stopPropagation(); engine.subtimerSelect(sub.id); }
            },
          },
          h("div", { class: "subtimer-pill-top" },
            editingTarget?.id === sub.id && editingTarget.where === "pill"
              ? makeRenameInput(sub)
              : h("span", {
                  class: "subtimer-pill-label",
                  ondblclick: (e: Event) => {
                    e.stopPropagation();
                    editingTarget = { id: sub.id, where: "pill" };
                    renderFocus();
                  },
                }, sub.label),
            status === "solved"
              ? h("span", { class: "subtimer-pill-badge solved", "aria-label": "Solved" }, "✓")
              : status === "review"
                ? h("span", { class: "subtimer-pill-badge review", "aria-label": "Needs review" }, "?")
                : null),
          h("span", { class: "subtimer-pill-time" }, fmtClock(elSec))),
          h("button", {
            type: "button",
            class: "subtimer-reset",
            title: `Reset ${sub.label}`,
            "aria-label": `Reset ${sub.label}`,
            onclick: (e: Event) => { e.stopPropagation(); engine.subtimerReset(sub.id); },
          }, "↺"),
          h("div", { class: "subtimer-pace", "aria-hidden": "true" },
            h("i", {
              class: "subtimer-pace-bar",
              "data-pace": pace,
              style: `width:${subtimerPaceWidth(elSec, isActive)}`,
            })));
        return pill;
      }));
    }
  }

  const tick = () => {
    if (!focusEl) return;
    const el = engine.timerElapsed();
    const total = (store.state.timer.planned_min ?? 45) * 60;
    const left = total - el;
    const a = Math.abs(Math.round(left));
    focusEl.querySelector("#focus-time")!.textContent = `${left < 0 ? "+" : ""}${Math.floor(a / 60)}:${String(a % 60).padStart(2, "0")}`;
    const host = focusEl.querySelector("#focus-ring")!;
    const frac = Math.min(1, el / total);
    let fg = host.querySelector(".ring-fg") as SVGCircleElement | null;
    if (!fg) { host.replaceChildren(ring(0, 280, 14, "dial")); fg = host.querySelector(".ring-fg"); }
    const C = Number(fg!.getAttribute("stroke-dasharray"));
    fg!.style.strokeDashoffset = String(C * (1 - frac));
    if (left <= 0 && !focusEl.dataset.chimed) { focusEl.dataset.chimed = "1"; chime(); }

    const curTimer = store.state.timer;
    const curSubs = curTimer.subtimers ?? [];
    const curActive = curSubs.find((s) => s.id === curTimer.active_subtimer_id) ?? curSubs[0];
    const heroTime = focusEl.querySelector("#subtimer-hero-time");
    if (heroTime && curActive) heroTime.textContent = fmtClock(engine.subtimerElapsed(curActive));
    for (const sub of curSubs) {
      const pill = focusEl.querySelector<HTMLElement>(`.subtimer-pill[data-sub-id="${CSS.escape(sub.id)}"]`);
      if (!pill) continue;
      const subEl = engine.subtimerElapsed(sub);
      const timeNode = pill.querySelector(".subtimer-pill-time");
      if (timeNode) timeNode.textContent = fmtClock(subEl);
      const paceBar = pill.querySelector<HTMLElement>(".subtimer-pace-bar");
      if (paceBar) {
        paceBar.dataset.pace = subtimerPace(subEl);
        paceBar.style.width = subtimerPaceWidth(subEl, curActive?.id === sub.id);
      }
    }
  };
  tick();
  if (!focusTick) focusTick = setInterval(tick, 1000);
}

function chime() {
  let ctx: AudioContext | null = null;
  try {
    ctx = new AudioContext();
    const ac = ctx;
    [523.25, 659.25, 783.99].forEach((f, i) => {
      const o = ac.createOscillator(), g = ac.createGain();
      o.frequency.value = f; o.connect(g); g.connect(ac.destination);
      g.gain.setValueAtTime(0.0001, ac.currentTime + i * 0.18);
      g.gain.exponentialRampToValueAtTime(0.2, ac.currentTime + i * 0.18 + 0.02);
      g.gain.exponentialRampToValueAtTime(0.0001, ac.currentTime + i * 0.18 + 0.6);
      o.start(ac.currentTime + i * 0.18); o.stop(ac.currentTime + i * 0.18 + 0.7);
      o.onended = () => { try { o.disconnect(); g.disconnect(); } catch { /* noop */ } };
    });
    const closeAt = ac.currentTime + 2 * 0.18 + 0.8;
    window.setTimeout(() => { void ac.close().catch(() => {}); }, Math.max(0, (closeAt - ac.currentTime) * 1000));
  } catch { /* no audio */ void ctx?.close().catch(() => {}); }
}

function openFinish() {
  let energy: "low" | "med" | "high" = "med";
  let confidence: 1 | 2 | 3 = 2;
  const isTask = !!store.state.timer.task_id;
  const splitsText = formatSplitsText(store.state.timer.subtimers, (sub) => engine.subtimerElapsed(sub));
  const pick = (grp: HTMLElement, btn: HTMLElement) => { for (const b of grp.children) { b.classList.remove("on"); b.setAttribute("aria-pressed", "false"); } btn.classList.add("on"); btn.setAttribute("aria-pressed", "true"); };
  const eg = h("div", { class: "choice" }, ([["low", ICON.battery, "Drained"], ["med", ICON.smile, "Okay"], ["high", ICON.bolt, "Energized"]] as const).map(([k, e, l]) => {
    const b = h("button", { type: "button", class: k === "med" ? "on" : "", "aria-pressed": String(k === "med"), onclick: () => { energy = k; pick(eg, b); } }, svg(e), l); return b;
  }));
  const cg = h("div", { class: "choice" }, ([[1, "Shaky (review later)"], [2, "Okay"], [3, "Solid"]] as const).map(([v, l]) => {
    const b = h("button", { type: "button", class: v === 2 ? "on" : "", "aria-pressed": String(v === 2), onclick: () => { confidence = v; pick(cg, b); } }, l); return b;
  }));
  const recallInp = h("input", { placeholder: "Quick recall: what did you learn or finish?", autocomplete: "off" });
  const done = (outcome: "done" | "need_more" | "partial", more?: number) => {
    close(); engine.finishSession({ energy, outcome, moreMinutes: more, note: recallInp.value, confidence });
    if (outcome === "done") { confetti(); toast(confidence === 1 && recallInp.value.trim() ? "Logged + scheduled a spaced 20m review." : "Logged. Nice work! 🎉", "ok"); } else toast("Logged. The plan adjusted.", "ok");
  };
  const close = sheet("How did it go?", h("div", { class: "stack" },
    splitsText ? h("div", { class: "splits-summary" },
      h("span", { class: "splits-label" }, "Problem Splits"),
      h("p", { class: "splits-line" }, splitsText)) : null,
    h("label", null, "Recall / takeaway (optional)", recallInp),
    h("p", { class: "muted" }, "Confidence on this material?"), cg,
    h("p", { class: "muted" }, "How's your energy?"), eg,
    h("p", { class: "muted" }, isTask ? "Is the assignment finished?" : "How was the session?"),
    h("div", { class: "stack tight" },
      h("button", { class: "btn primary big", onclick: () => done("done") }, svg(ICON.check), isTask ? "Finished it" : "Got through it"),
      isTask ? h("div", { class: "row wrap" }, h("span", { class: "muted" }, "Need more time:"),
        ...[15, 30, 60].map((m) => h("button", { class: "btn sm", onclick: () => done("need_more", m) }, `+${m} min`))) : null,
      btn("btn ghost", () => done("partial") , "Only got partway"))));
}

// ------------------------------------------------------------------ ask / chat
async function ask(textIn?: string, speak = false): Promise<Reply[]> {
  const input = document.getElementById("ask") as HTMLInputElement;
  const typed = (textIn ?? input.value).trim();
  if (!typed && !attachments.length) return [];
  if (askInFlight) {
    toast("The coach is still working. Your message is ready to send when it finishes.", "warn");
    return [];
  }
  askInFlight = true;
  const form = input.form;
  const sendButton = form?.querySelector<HTMLButtonElement>(".send");
  if (form) form.setAttribute("aria-busy", "true");
  if (sendButton) sendButton.disabled = true;
  if (!textIn) {
    input.value = "";
    updateAskPrompts();
  }
  const dock = document.querySelector(".dock")!;
  const thinkBox = document.getElementById("thinking-box") as HTMLElement | null;
  if (thinkBox) {
    const who = llm.ready ? (llm.status.modelLabel ?? llm.status.model ?? "AI") : "Rules";
    thinkBox.hidden = false;
    thinkBox.replaceChildren(h("div", { class: "muted small", style: "padding:4px 10px" }, `Thinking with ${who}…`));
  }
  dock.classList.add("thinking");
  const t0 = performance.now();
  // #523 #4: snapshot pending attachments so a failed turn can restore them (withAttachments
  // consumes + revokes them). Files survive revocation, so restore rebuilds fresh object URLs.
  const savedAttachments = attachments.map((a) => a.file);
  const pendingInboxId = pendingInboxAcceptId;
  try {
    const text = await withAttachments(typed);
    const replies = await engine.run(text);
    // #523 #8: only now — the ask succeeded and actually changed something — accept the inbox item.
    const changed = replies.some((r) => r.tone === "ok") || /is done|Added|Saved|Moved|Changed|Updated|Cleared|Planned|Stopped|Forgot|Swapped/i.test(replies.map((r) => r.text).join(" "));
    if (pendingInboxId && changed) {
      engine.setInboxStatus(pendingInboxId, "accepted");
      clearPendingInboxAccept();
    }
    const ms = Math.round(performance.now() - t0);
    const aiErr = llm.lastError;
    if (llm.ready) { aiConn = aiErr ? { ok: false, ms, error: aiErr, at: Date.now() } : { ok: true, ms, at: Date.now() }; renderModelChip(); }
    // the model's words, and then what the app actually did (one row per change)
    const said = engine.lastReply && engine.lastVia === "llm" && !engine.pendingAsk ? engine.lastReply : "";
    const mx = engine.lastMatrix;
    // the matrix is drawn as a table, so its text row would only repeat it
    const rows = replies.filter((r) => r.text !== said && r.text !== engine.pendingAsk?.question
      && !(mx && /^(By the priority matrix|[\s\S]*Deciding factor:)/.test(r.text)));
    if (!thinkBox) for (const r of replies) toast(r.text, r.tone ?? "info");
    if (thinkBox) {
      const usedRules = engine.lastVia === "rules";
      const who = engine.lastVia === "error" ? "OpenRouter unavailable" : !llm.ready ? "Built-in rules" : aiErr ? "Built-in rules (AI unavailable)"
        : usedRules && !llm.lastBy ? "Built-in rules" : prettyModel(llm.lastBy || llm.status.modelLabel || llm.status.model || "AI");
      const secs = `${(ms / 1000).toFixed(ms < 10000 ? 1 : 0)}s`;
      const close = () => { thinkBox.hidden = true; };
      const icon = (tone: string) => h("span", { class: `change-icon ${tone}`, "aria-hidden": "true" }, tone === "ok" ? "✓" : tone === "warn" ? "!" : "i");
      const th = engine.lastThinking.trim();
      thinkBox.hidden = false;
      thinkBox.replaceChildren(
        h("div", { class: "coach-card" },
          h("header", { class: "coach-head" },
            h("span", { class: "coach-avatar", "aria-hidden": "true" }, svg(ICON.spark)),
            h("strong", null, "Coach"),
            h("span", { class: "coach-meta" }, `${who} · ${secs}`),
            h("button", { type: "button", class: "icon-btn coach-close", "aria-label": "Close", onclick: close }, svg(ICON.x))),
          llm.lastNotice ? h("p", { class: "coach-notice", role: "status" }, llm.lastNotice) : null,
          engine.pendingAsk ? h("section", { class: "coach-question", "aria-live": "polite" },
            h("p", null, engine.pendingAsk.question),
            h("div", { class: "coach-options" }, ...engine.pendingAsk.options.map((o) =>
              h("button", { type: "button", class: "chip-btn", onclick: () => { void ask(o); } }, o))),
            h("small", { class: "muted" }, "Or type your own answer below.")) : null,
          said ? h("div", { class: "coach-bubble", "aria-live": "polite" }, said) : null,
          mx ? CoachMatrix(mx) : null,
          rows.length ? h("ul", { class: "coach-changes" }, ...rows.map((r) =>
            h("li", { class: `change ${r.tone ?? "info"}` }, icon(r.tone ?? "info"), h("span", null, r.text)))) : null,
          h("footer", { class: "coach-foot" },
            engine.canUndoAI ? h("button", { type: "button", class: "chip-btn", onclick: () => {
              const label = engine.undoLastAI();
              close();
              toast(label ? `Undid: ${label}.` : "Nothing to undo.", label ? "ok" : "warn");
            } }, "Undo") : null,
            llm.ready && usedRules && !llm.lastBy ? h("button", { type: "button", class: "chip-btn primary", onclick: () => { close(); void ask(text); } }, svg(ICON.spark), "Retry with AI") : null,
            h("details", { class: "coach-details" },
              h("summary", null, "Details"),
              usedRules ? null : contextUsedLine(),
              th ? h("pre", { class: "coach-reasoning" }, th) : null,
              h("ol", { class: "coach-trace" }, engine.lastTrace.map((item) => h("li", null, item))),
              h("div", { class: "coach-detail-actions" },
                h("button", { type: "button", class: "link-btn", onclick: async () => {
                  if (!(await confirmSheet("Clear chat context?", "This erases the AI's recent conversation memory across your devices. Saved goals, lessons, and your schedule stay intact.", "Clear context"))) return;
                  const synced = await engine.clearChatMemory();
                  close();
                  toast(synced ? "Chat context cleared." : "Chat context cleared here; it will sync when the relay is back.", synced ? "ok" : "warn");
                } }, "Clear chat context"),
                h("button", { type: "button", class: "link-btn", onclick: () => { close(); openGoals(); } }, "Goals, memory & context"))))),
      );
    }
    if (speak) for (const r of replies) await voice.speak(r.text);
    if (replies.some((r) => /^Nice, .* is done/.test(r.text))) confetti();
    return replies;
  } catch (e) {
    // Never leave the dock stuck on "Thinking with X…" when the turn throws.
    if (thinkBox) { thinkBox.hidden = true; thinkBox.replaceChildren(); }
    // #523 #4: restore the composed message + attachments so nothing is silently lost.
    if (!textIn && !input.value.trim()) {
      input.value = typed;
      updateAskPrompts();
    }
    if (savedAttachments.length && !attachments.length) {
      attachments = savedAttachments.map((file) => ({ file, url: URL.createObjectURL(file), text: readImage(file).catch(() => "") }));
      renderAttachments();
    }
    toast(`Something went wrong: ${(e as Error).message ?? e}`, "warn");
    return [];
  } finally {
    askInFlight = false;
    if (form) form.removeAttribute("aria-busy");
    if (sendButton) sendButton.disabled = false;
    dock.classList.remove("thinking");
  }
}

// ------------------------------------------------------------------ voice mode
function openVoice() {
  if (!speechSupported()) { toast("Voice needs Chrome, Edge or Safari's speech recognition. Typing works everywhere.", "warn"); return; }
  let active = true;
  const orb = h("div", { class: "orb" }, h("i"), h("i"), h("i"));
  const said = h("p", { class: "voice-said" }, "Listening…");
  const answer = h("p", { class: "voice-answer" });
  const root = h("div", { class: "voice", role: "dialog", "aria-modal": "true", "aria-label": "Voice mode" },
    orb, said, answer,
    h("p", { class: "muted light" }, "Try: “I have robotics until 6 tomorrow”, “what's due this week?”, “start a focus session for AIME”"),
    h("button", { class: "btn glass", onclick: () => stop() }, svg(ICON.x), "Done"));
  document.body.appendChild(root);
  const stop = () => { active = false; voice.abort(); voice.stopSpeaking(); root.classList.add("out"); document.removeEventListener("keydown", onVoiceKey, true); setTimeout(() => root.remove(), 300); };
  const onVoiceKey = (e: KeyboardEvent) => {
    if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); stop(); }
    else if (e.key === "Tab") {
      const items = [...root.querySelectorAll<HTMLElement>('button:not([disabled]), [tabindex]:not([tabindex="-1"])')].filter((x) => x.offsetParent !== null);
      if (items.length) {
        const first = items[0], last = items[items.length - 1];
        if (!root.contains(document.activeElement)) { e.preventDefault(); first.focus(); }
        else if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
        else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
      }
    }
  };
  document.addEventListener("keydown", onVoiceKey, true);
  root.querySelector<HTMLButtonElement>("button")?.focus();
  const loop = async () => {
    while (active) {
      orb.className = "orb listening"; said.textContent = "Listening…";
      let text = "";
      try { text = await voice.listen((p) => { said.textContent = p || "Listening…"; }); }
      catch (e) { said.textContent = (e as Error).message; orb.className = "orb"; return; }
      if (!active) return;
      if (!text) { said.textContent = "I didn't hear anything. Tap Done to close, or just talk."; await new Promise((r) => setTimeout(r, 600)); continue; }
      if (/^(stop|bye|goodbye|that's all|thanks|thank you|done)\.?$/i.test(text)) { await voice.speak("Talk soon!"); stop(); return; }
      orb.className = "orb thinking";
      // #523 #5: voice shares the single askInFlight mutex with typed ask() — never run
      // two engine.run turns concurrently (they race lastReply/pendingAsk). Wait for a
      // typed turn already in flight to finish, then take the mutex for this turn.
      while (askInFlight && active) await new Promise((r) => setTimeout(r, 50));
      if (!active) return;
      askInFlight = true;
      let replies: Reply[];
      try { replies = await engine.run(text); }
      catch (e) { replies = [{ tone: "warn", text: `Something went wrong: ${(e as Error).message ?? e}` }]; }
      finally { askInFlight = false; }
      for (const r of replies) toast(r.text, r.tone ?? "info");
      answer.textContent = replies.map((r) => r.text).join(" ");
      orb.className = "orb speaking";
      for (const r of replies) { if (!active) return; await voice.speak(r.text); }
    }
  };
  void loop();
}

// ------------------------------------------------------------------ screenshots
function pickImage() { (document.getElementById("file") as HTMLInputElement).click(); }
document.addEventListener("paste", (e) => { const f = fileFromClipboard(e); if (f) { e.preventDefault(); attachImage(f); } });
document.addEventListener("dragover", (e) => { if (e.dataTransfer?.types.includes("Files")) { e.preventDefault(); document.body.classList.add("dropping"); } });
document.addEventListener("dragleave", (e) => { if (!e.relatedTarget) document.body.classList.remove("dropping"); });
document.addEventListener("drop", (e) => {
  document.body.classList.remove("dropping");
  const files = [...(e.dataTransfer?.files ?? [])].filter((x) => x.type.startsWith("image/"));
  if (files.length) { e.preventDefault(); files.slice(0, 3).forEach(attachImage); }
});

// ------------------------------------------------------------------ images as chat context
// A pasted, dropped or picked image rides along with the next message. Its text is read on this
// device (free) and handed to the model as context; "Add as tasks" still opens the screenshot import.
interface Attachment { file: File; url: string; text: Promise<string> }
let attachments: Attachment[] = [];
function attachImage(file: File) {
  if (attachments.length >= 3) { toast("Up to 3 images per message.", "warn"); return; }
  const a: Attachment = { file, url: URL.createObjectURL(file), text: readImage(file).catch(() => "") };
  attachments.push(a);
  renderAttachments();
  (document.getElementById("ask") as HTMLInputElement).focus();
}
function dropAttachment(a: Attachment) { URL.revokeObjectURL(a.url); attachments = attachments.filter((x) => x !== a); renderAttachments(); }
function renderAttachments() {
  const box = document.getElementById("attach-box")!;
  box.hidden = !attachments.length;
  box.replaceChildren(...attachments.map((a) => h("div", { class: "attach" },
    h("img", { src: a.url, alt: "Attached image" }),
    h("div", { class: "attach-actions" },
      h("small", { class: "muted" }, "Sent with your message"),
      btn("btn ghost sm", () => { const f = a.file; dropAttachment(a); void handleImage(f); }, "Add as tasks")),
    h("button", { type: "button", class: "icon-btn sm", "aria-label": "Remove image", onclick: () => dropAttachment(a) }, svg(ICON.x)))));
}
/** The message plus what was read from the attached images; clears the attachments. */
async function withAttachments(text: string): Promise<string> {
  if (!attachments.length) return text;
  const list = attachments;
  attachments = [];
  renderAttachments();
  const texts = await Promise.all(list.map((a) => a.text));
  list.forEach((a) => URL.revokeObjectURL(a.url));
  const parts = texts.map((t, i) => `[Image ${i + 1}${list.length > 1 ? ` of ${list.length}` : ""}, text read from it]\n${t.trim().slice(0, 2500) || "(no readable text)"}`);
  return `${text || "Here is an image. Use it as context and help with it."}\n\n${parts.join("\n\n")}`;
}

async function handleImage(file: File) {
  const url = URL.createObjectURL(file);
  const bar = h("div", { class: "progress" }, h("i", { style: "--w:5%" }));
  const status = h("p", { class: "muted" }, "Reading the screenshot…");
  const list = h("div", { class: "stack" });
  const body = h("div", { class: "shot" }, h("img", { src: url, alt: "Your screenshot" }), h("div", { class: "stack" }, status, bar, list));
  const close = sheet("From your screenshot", body, { wide: true, onClose: () => URL.revokeObjectURL(url) });
  try {
    const text = await readImage(file, (p, msg) => { (bar.firstElementChild as HTMLElement).style.setProperty("--w", `${Math.round(5 + p * 90)}%`); status.textContent = msg.replace(/^\w/, (c) => c.toUpperCase()); });
    bar.remove();
    let found: Found[] = await llm.extract(text, now());
    if (!found.length) found = extractItems(text, now());
    status.textContent = found.length ? `Found ${found.length} thing${found.length > 1 ? "s" : ""}. Check them, then add.` : "No dates found. You can save the text to your inbox.";
    const rows = found.map((f) => {
      const cb = h("input", { type: "checkbox", checked: true });
      const title = h("input", { value: f.title });
      const due = h("input", { type: "datetime-local", value: f.due ?? "" });
      const kind = h("select", null, h("option", { value: "task" }, "Task"), h("option", { value: "event" }, "Event"));
      kind.value = f.kind;
      list.appendChild(h("div", { class: "found" }, cb, title, due, kind));
      return { f, cb, title, due, kind };
    });
    list.append(h("details", null, h("summary", null, "Text I read"), h("pre", null, text.slice(0, 3000))),
      h("div", { class: "row end" },
        btn("btn ghost", () => { engine.addInbox({ source: "screenshot", from: "Screenshot", subject: found[0]?.title ?? "Screenshot", text: text.slice(0, 3000), tags: [] }); close(); toast("Saved to Inbox.", "ok"); }, "Save to Inbox"),
        rows.length ? btn("btn primary", () => {
          const tasks: Task[] = [];
          let events = 0;
          for (const r of rows) {
            if (!r.cb.checked || !r.title.value.trim()) continue;
            if (r.kind.value === "event" && r.due.value) {
              const s = r.due.value, e = fmtLocal(new Date(parseLocal(s).getTime() + 90 * 60000));
              store.update((st) => { st.events.push({ id: uid(), title: r.title.value.trim(), kind: "event", start: s, end: e }); });
              events++;
            } else tasks.push(newTask(r.title.value.trim(), r.f.course, r.due.value || null, "screenshot", r.f.minutes));
          }
          if (tasks.length) engine.addTasks(tasks); else engine.replan();
          close(); toast(`Added ${tasks.length} task${tasks.length === 1 ? "" : "s"}${events ? ` and ${events} event${events > 1 ? "s" : ""}` : ""}.`, "ok");
        }, "Add selected") : null));
  } catch (e) {
    status.textContent = `Couldn't read it: ${(e as Error).message}`;
  }
}

// ------------------------------------------------------------------ smart model + settings
/** Move to the relay's https address, keeping this device signed in (the token rides in the #fragment, never sent to a server). */
function goSecure(): boolean {
  const pub = String(integrations.public_url ?? "");
  if (!pub.startsWith("https://")) return false;
  const t = localStorage.getItem("relay_token");
  location.href = `${pub}/${t ? `#pair=${t}` : ""}`;
  return true;
}

/** The relay model picked earlier, else the relay's own default. */
function relayChoice(): string {
  const saved = localStorage.getItem("llm_model");
  return MODELS.find((m) => m.id === saved)?.backend === "native" ? saved! : "native";
}

/** Use the relay's model (Settings → Connections) when this browser can't run one. */
async function useRelayAI(notifyFailure = true): Promise<boolean> {
  const token = localStorage.getItem("relay_token") ?? "";
  const ok = await llm.load(relayChoice(), { token });
  if (ok) {
    if (llm.status.model === "native" && llm.status.modelLabel) relayModelName = llm.status.modelLabel;
    toast(`Smart AI is running through your relay (${llm.status.text}).`, "ok");
    void pingAI();
    void engine.estimateMissing();
  }
  else if (notifyFailure) toast(llm.status.text, "warn");
  return ok;
}

function openModelSheet() {
  const token = localStorage.getItem("relay_token") ?? "";
  let selected = localStorage.getItem("llm_model") || MODELS[0].id;
  if (!MODELS.some((m) => m.id === selected)) selected = MODELS[0].id;
  const think = h("input", { type: "checkbox", checked: localStorage.getItem("llm_thinking") !== "0" });
  const thinkRow = h("label", { class: "toggle" }, think, h("span", null, "Think before answering (more accurate, slower)"));

  const banner = h("div", { class: "ai-banner" });
  const relayMeta = h("span", { class: "muted small" }, "Checking relay AI…");
  const prog = h("div", { class: "progress" }, h("i", { style: `--w:${Math.round(llmStatus.progress * 100)}%` }));
  prog.hidden = llmStatus.state !== "loading";
  const txt = h("p", { class: "muted small", role: "status" }, llmStatus.text);
  // Auto mode's memory: a paid-model pause and change types sent to the relay after an undo
  const autoNote = h("p", { class: "muted small", hidden: true });
  const statusText = () => {
    txt.textContent = [llmStatus.text, llm.device.text].filter(Boolean).join(" · ");
    const isAuto = !!MODELS.find((x) => x.id === llmStatus.model)?.deviceModel;
    const paused = isAuto ? llm.paidPausedUntil : 0;
    const undone = isAuto ? llm.distrusted.map((t) => TRACE_ACTIONS[t as keyof typeof TRACE_ACTIONS] ?? t) : [];
    const parts = [
      paused ? `Paid models paused until ${new Date(paused).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })} (OpenRouter refused payment).` : "",
      undone.length ? `After your undo, the relay handles: ${undone.join(", ")}.` : "",
    ].filter(Boolean);
    autoNote.hidden = !parts.length;
    autoNote.replaceChildren(parts.join(" "), undone.length ? h("button", {
      type: "button", class: "btn ghost sm",
      onclick: () => { llm.resetDeviceTrust(); statusText(); toast("On-device answers are trusted again.", "ok"); },
    }, "Trust this device again") : "");
  };
  const startBtn = h("button", { class: "btn primary" }, svg(ICON.spark), "Use selected model");
  const gpuNote = h("div", { class: "gpu-note", hidden: true });

  const cards = new Map<string, HTMLButtonElement>();
  const cardNames = new Map<string, HTMLElement>();
  const cardBadges = new Map<string, HTMLElement>();
  let selectionGeneration = 0;
  let closeSheet = () => {};
  const unloadBtn = h("button", {
    type: "button",
    class: "btn ghost sm",
    onclick: () => { aiConn = null; llm.unload(); syncSelection(); render(); toast("Model unloaded from memory.", "ok"); },
  }, "Unload");
  const syncSelection = () => {
    const m = MODELS.find((x) => x.id === selected) ?? MODELS[0];
    thinkRow.hidden = !m.thinks;
    for (const [id, el] of cards) {
      const active = llmStatus.state === "ready" && llmStatus.model === id;
      const isSelected = id === selected;
      el.classList.toggle("selected", isSelected);
      el.classList.toggle("active", active);
      el.setAttribute("aria-pressed", String(isSelected));
      const badge = cardBadges.get(id)!;
      badge.className = `pill${active ? " warm" : ""}`;
      badge.textContent = active ? "Active" : isSelected && llmStatus.state === "loading" && llmStatus.model === id
        ? "Switching…" : isSelected ? "Selected" : MODELS.find((x) => x.id === id)?.size ?? "";
      if (id.startsWith("relay:") && !active && !isSelected) badge.textContent = "Paid";
      cardNames.get(id)!.textContent = id === "native" && relayModelName
        ? relayModelName : MODELS.find((x) => x.id === id)?.label ?? id;
    }
    const isRunningThis = llmStatus.state === "ready" && llmStatus.model === selected;
    startBtn.textContent = isRunningThis ? "Reload selected model" : m.backend === "native" ? "Connect Relay AI" : "Load selected model";
    startBtn.disabled = llmStatus.state === "loading" && llmStatus.model === selected;
    prog.hidden = llmStatus.state !== "loading";
    (prog.firstElementChild as HTMLElement).style.setProperty("--w", `${Math.round(llmStatus.progress * 100)}%`);
    statusText();
    const activeName = modelDisplayName(llmStatus.model, llmStatus.modelLabel);
    const routing = llmStatus.model === "native" ? relayPoolSummary() : null;
    const routingSuffix = llmStatus.model === "native" && relayFallbackActive
      ? " · Cloud fallback"
      : routing?.short ? ` · ${routing.short}` : "";
    const activeTxt = llmStatus.state === "ready"
      ? `Active: ${llmStatus.provider ?? "AI"} · ${activeName}${routingSuffix}`
      : llmStatus.state === "loading" ? `Switching to ${activeName} · ${llmStatus.text}`
        : llmStatus.state === "error" ? `Couldn't load ${activeName} · ${llmStatus.text}`
          : "No model active · connect to Relay AI to chat";
    unloadBtn.hidden = llmStatus.state !== "ready";
    banner.replaceChildren(
      h("div", { class: "ai-banner-left" },
        h("span", { class: `sync-dot ${llmStatus.state === "ready" ? "synced" : llmStatus.state === "loading" ? "syncing" : ""}` }),
        h("strong", null, activeTxt)),
      unloadBtn,
    );
  };

  const activateModel = async (id: string, force = false) => {
    const m = MODELS.find((x) => x.id === id);
    if (!m) return;
    selected = id;
    localStorage.setItem("llm_model", id);
    localStorage.setItem("llm_thinking", think.checked ? "1" : "0");
    syncSelection();
    // picking Auto is the student's go-ahead for its one-time on-device download
    if (m.deviceModel) localStorage.setItem(DEVICE_OK, "1");
    if (!force && llmStatus.state === "ready" && llmStatus.model === id) return void llm.startDevice();
    if (llmStatus.state === "loading" && llmStatus.model === id) return;
    const request = ++selectionGeneration;
    aiConn = null;
    startBtn.disabled = think.disabled = true;
    try {
      let ok = await llm.load(id, { thinking: !!m.thinks && think.checked, token });
      if (request !== selectionGeneration) return;
      if (ok) {
        toast(`Switched to ${llm.status.modelLabel ?? m.label} (context preserved).`, "ok");
        void pingAI();
        void engine.estimateMissing();
      } else {
        const error = llm.status.text;
        const canFallback = m.backend !== "native" &&
          (llm.status.state !== "unsupported" || llm.status.reason !== "insecure");
        if (canFallback) {
          selected = "native";
          localStorage.setItem("llm_model", "native");
          syncSelection();
          ok = await useRelayAI(false);
          if (request !== selectionGeneration) return;
          if (ok) selected = "native";
          else toast(llm.status.text || error, "warn");
        } else if (llm.status.reason === "insecure" && goSecure()) {
          return;
        } else toast(error, "warn");
      }
      if (request !== selectionGeneration) return;
      syncSelection();
      render();
    } finally {
      if (request === selectionGeneration) {
        startBtn.disabled = think.disabled = false;
        syncSelection();
      }
    }
  };

  let showAllBrowser = false;
  const makeCard = (m: typeof MODELS[number]) => {
    const isActive = llmStatus.state === "ready" && llmStatus.model === m.id;
    const sub = m.id === "native" ? relayMeta
      : m.backend === "native" ? h("span", { class: "muted small" }, m.note ?? "")
      : h("span", { class: "muted small" }, `${(m.vram / 1000).toFixed(1)} GB VRAM${m.note ? ` · ${m.note}` : ""}`);
    const btn = h("button", {
      type: "button",
      class: `model-card ${m.backend === "native" ? "hero" : ""} ${m.id === selected ? "selected" : ""} ${isActive ? "active" : ""}`,
      "aria-pressed": String(m.id === selected),
      onclick: () => void activateModel(m.id),
    },
      h("div", { class: "row", style: "justify-content:space-between;align-items:center;width:100%;gap:8px" },
        h("strong", { class: "model-card-name" }, m.id === "native" && relayModelName ? relayModelName : m.label),
        h("span", { class: `pill${isActive ? " warm" : ""}` }, isActive ? "Active" : m.id === "native" ? "No download" : m.relayModel ? "Paid" : m.size)),
      sub);
    cards.set(m.id, btn);
    cardNames.set(m.id, btn.querySelector(".model-card-name") as HTMLElement);
    cardBadges.set(m.id, btn.querySelector(".pill") as HTMLElement);
    return btn;
  };
  const extraGroups = (["Small & fast", "Bigger & smarter"] as const).map((g) => h("div", { class: "model-group", hidden: true },
    h("div", { class: "model-group-title" }, g),
    h("div", { class: "model-grid" }, MODELS.filter((m) => m.group === g).map(makeCard))));
  const extraCount = MODELS.filter((m) => m.group === "Small & fast" || m.group === "Bigger & smarter").length;
  const moreBtn = h("button", {
    type: "button",
    class: "btn ghost sm",
    style: "justify-self:start",
    onclick: () => {
      showAllBrowser = !showAllBrowser;
      for (const el of extraGroups) el.hidden = !showAllBrowser;
      moreBtn.textContent = showAllBrowser ? "Hide extra browser models" : `Show ${extraCount} more browser models…`;
    },
  }, `Show ${extraCount} more browser models…`);

  const listWrap = h("div", { class: "model-groups" },
    h("div", { class: "model-group" },
      h("div", { class: "model-group-title" }, "Relay AI (instant · zero lag)"),
      h("div", { class: "model-grid" }, MODELS.filter((m) => m.group === "Through your relay").map(makeCard))),
    h("div", { class: "model-group" },
      h("div", { class: "model-group-title" }, "In-Browser WebGPU"),
      h("div", { class: "model-grid" }, MODELS.filter((m) => m.group === "Recommended").map(makeCard))),
    moreBtn,
    ...extraGroups,
  );

  void LLMClient.nativeStatus(token).then((st) => {
    relayFallbackActive = !!st.fallback;
    if (!st.ok) {
      relayModelName = "";
      relayMeta.textContent = st.error
        ? `Not ready: ${st.error}`
        : "Not connected — click Configure below for OpenRouter / OpenAI / Ollama";
      renderModelChip();
      syncSelection();
      return;
    }
    const prov = st.url?.includes("openrouter.ai") ? "OpenRouter"
      : st.url?.includes("openai.com") ? "OpenAI"
        : st.url?.includes("azure.com") ? "Azure" : "Ollama";
    relayModelName = st.model ?? "lfm2.5";
    const ctxK = Math.round((st.context_window ?? 32768) / 1024);
    const routing = relayPoolSummary();
    const extras = [
      st.fallback ? "Cloud fallback active" : "",
      routing.detail,
    ].filter(Boolean);
    relayMeta.textContent = `${prov} · ${relayModelName} · ${ctxK}K ctx${extras.length ? ` · ${extras.join(" · ")}` : ""}`;
    renderModelChip();
    syncSelection();
  });

  if (llmStatus.state !== "ready" && llmStatus.state !== "loading") {
    void checkWebGPU().then(async (g) => {
      if (g.ok) return;
      const pub = String(integrations.public_url ?? "");
      const relayOk = (await LLMClient.nativeStatus(token)).ok;
      gpuNote.hidden = false;
      gpuNote.replaceChildren(h("p", null, g.text, relayOk ? " Your relay has a model, so Smart AI can run through it instead." : ""), h("div", { class: "row" },
        g.reason === "insecure" && pub.startsWith("https://") ? h("button", { class: "btn primary sm", onclick: () => goSecure() }, "Open the secure link") : null,
        g.reason === "no-adapter" ? h("button", { class: "btn sm", onclick: () => location.reload() }, "Reload page") : null,
        relayOk ? btn("btn ghost sm", () => void activateModel("native") , "Use Relay AI instead") : null));
    });
  }

  startBtn.onclick = () => void activateModel(selected, true);
  modelSheetRefresh = syncSelection;
  syncSelection();
  const unsub = setInterval(() => {
    (prog.firstElementChild as HTMLElement).style.setProperty("--w", `${Math.round(llmStatus.progress * 100)}%`);
    statusText();
  }, 300);

  closeSheet = sheet("AI & Model Selection", h("div", { class: "stack" },
    banner,
    gpuNote,
    listWrap,
    h("p", { class: "muted small" }, "Pick a model to switch immediately. Your model choice and conversation history are kept across switches."),
    thinkRow,
    txt,
    autoNote,
    prog,
    h("div", { class: "row end" },
      btn("btn ghost", () => { closeSheet(); void openConnections(); }, "Configure Relay AI…"),
      startBtn),
  ), { onClose: () => {
    selectionGeneration++;
    if (modelSheetRefresh === syncSelection) modelSheetRefresh = null;
    clearInterval(unsub);
  } });
}

/** Best-effort: ask the relay to set/refresh the HttpOnly sf_session cookie (Safari ITP / reloads). */
function postSessionCookie(path: "/api/session" | "/api/logout"): Promise<void> {
  const t = localStorage.getItem("relay_token");
  return fetch(path, { method: "POST", headers: t ? { "X-Relay-Token": t } : {}, credentials: "same-origin" })
    .then(() => {}).catch(() => {});
}

/**
 * Apply a `#pair=<token>` hash: store the token, establish the session cookie,
 * and (when called after boot) re-load + close any open Sign-in sheet so a
 * pairing link opened in an already-loaded tab signs in instead of leaving
 * the dialog stuck. Returns true when a pairing token was consumed.
 */
async function applyPairingHash(afterBoot: boolean): Promise<boolean> {
  const token = parsePairingToken(location.hash);
  if (!token) return false;
  localStorage.setItem("relay_token", token);
  void postSessionCookie("/api/session");
  history.replaceState(null, "", location.pathname + location.search);
  if (afterBoot) {
    store.lastError = "";
    if (sessionCleared) { try { await store.load(); } catch { /* status/lastError surface failure */ } }
    else await store.pull();
    if (store.status === "synced" && !isAuthErrorText(store.lastError)) {
      sessionCleared = false;
      tokenHintShown = false;
      offlineAsked = false; // pairing into a fresh session re-arms the offline prompt
      localStorage.setItem("setup_done", "1");
      if (hasOpenSheet()) closeTopSheet();
      void loadIntegrations();
      render();
    } else {
      // Transient (offline/timeout): the new token is stored and may be valid,
      // so re-arm background polling — it resumes on its own when back online.
      // sessionCleared stays true ONLY on a genuine auth rejection (above).
      if (!isAuthErrorText(store.lastError)) sessionCleared = false;
      toast("That pairing link didn't verify against the relay. Check it and try again.", "warn");
    }
  } else {
    setTimeout(() => toast("Signed in.", "ok"), 600);
  }
  return true;
}

function openLoginSheet(preferPairing = false) {
  const userInp = h("input", { type: "text", placeholder: "Username", autocomplete: "username" });
  const passInp = h("input", { type: "password", placeholder: "Password", autocomplete: "current-password" });
  const pairInp = h("input", { type: "text", placeholder: "https://…/#pair=… or paste the token", autocomplete: "off", "aria-label": "Pairing link or relay token" }) as HTMLInputElement;
  const errLine = h("p", { class: "muted small", style: "color:var(--danger)", hidden: true });
  const submitBtn = h("button", { type: "submit", class: "btn primary" }, "Sign in");
  const pairBtn = h("button", { type: "button", class: "btn" }, "Use pairing link");
  const showErr = (msg: string) => { errLine.textContent = msg; errLine.hidden = false; };
  let settled = false;
  // Only settle AFTER a verified pull; on failure restore any previously-working token.
  const finishSignIn = async (prevToken: string | null) => {
    // Clear any stale boot 401 BEFORE verifying — otherwise a valid sign-in on a new
    // device is rejected for the old error. pull()'s false only means "already current".
    store.lastError = "";
    // After clearLocalSession(), pull() alone is generation-guarded away — load() first
    // (it re-arms and pulls internally). Verify by synced status, never by pull()'s flag.
    if (sessionCleared) {
      try { await store.load(); } catch { /* status/lastError below surface any failure */ }
    } else await store.pull();
    const ok = store.status === "synced";
    if (!ok || isAuthErrorText(store.lastError)) {
      if (isAuthErrorText(store.lastError) || store.status === "error") {
        // Genuinely rejected: restore any previously-working token.
        if (prevToken) localStorage.setItem("relay_token", prevToken); else localStorage.removeItem("relay_token");
        // A restored working token re-arms polling; with none left, stay cleared.
        sessionCleared = !prevToken;
        showErr("Sign-in didn't verify against the relay. Check your credentials and try again.");
      } else {
        // Transient (offline/timeout): keep the new token — it may be valid and a
        // retry will verify; discarding it would strand the device on a stale token.
        // Re-arm polling so it resumes automatically when back online.
        sessionCleared = false;
        showErr("Couldn't reach the relay to verify your sign-in. Check your connection and try again — your sign-in is saved on this device.");
      }
      return false;
    }
    settled = true;
    await postSessionCookie("/api/session");
    sessionCleared = false; // signed in + load()ed: background polling may resume
    tokenHintShown = false; // next auth episode may auto-open the sheet again
    offlineAsked = false; // a fresh sign-in must be able to raise the offline-choice sheet again
    store.lastError = "";
    localStorage.setItem("setup_done", "1");
    close();
    void loadIntegrations();
    render();
    return true;
  };
  const close = sheet("Sign in to Study Flow", h("form", { class: "stack", onsubmit: async (e: Event) => {
    e.preventDefault();
    errLine.hidden = true;
    const u = userInp.value.trim();
    const p = passInp.value;
    if (!u || !p) {
      showErr("Enter your username and password.");
      return;
    }
    submitBtn.disabled = true;
    submitBtn.textContent = "Signing in…";
    try {
      let r: Response;
      try {
        r = await fetch("/api/login", {
          method: "POST", credentials: "same-origin",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ username: u, password: p }),
        });
      } catch (err) {
        showErr(`Sign-in failed: ${(err as Error).message || "network error"}`);
        return;
      }
      const j = await r.json().catch(() => ({})) as { ok?: boolean; token?: string; error?: string };
      if (!r.ok || !j.token) {
        showErr(j.error || "Invalid username or password");
        passInp.value = "";
        passInp.focus();
        return;
      }
      const prevToken = localStorage.getItem("relay_token");
      localStorage.setItem("relay_token", j.token);
      store.lastError = "";
      await finishSignIn(prevToken);
    } finally {
      submitBtn.disabled = false;
      submitBtn.textContent = "Sign in";
    }
  } },
    h("label", null, "Username", userInp),
    h("label", null, "Password", passInp),
    errLine,
    h("div", { class: "row end" },
      btn("btn ghost", () => { if (!settled) { tokenHintShown = true; close(); } }, "Not now"),
      submitBtn),
    h("details", { open: preferPairing || undefined },
      h("summary", null, "Paste pairing link or relay token"),
      h("div", { class: "stack", style: "margin-top:8px" },
        h("label", null, "Pairing link / token", pairInp),
        h("p", { class: "muted small" }, "On a new Mac or second device: paste the full pair link (https://…/#pair=…) from the relay, or the raw token. It signs in and pulls your schedule right away."),
        h("div", { class: "row end" }, pairBtn)))), { locked: false, onClose: () => { if (!settled) tokenHintShown = true; } });
  pairBtn.addEventListener("click", async () => {
    errLine.hidden = true;
    const token = parsePairingToken(pairInp.value);
    if (!token) { showErr("That doesn't look like a pairing link or token — paste the full link from the relay."); pairInp.focus(); return; }
    pairBtn.disabled = true;
    pairBtn.textContent = "Verifying…";
    const prevToken = localStorage.getItem("relay_token");
    try {
      localStorage.setItem("relay_token", token);
      store.lastError = "";
      await finishSignIn(prevToken);
    } finally {
      pairBtn.disabled = false;
      pairBtn.textContent = "Use pairing link";
    }
  });
  // Enter in the pairing field must use the pairing token, not submit username/password.
  pairInp.addEventListener("keydown", (e) => { if (e.key === "Enter") { e.preventDefault(); pairBtn.click(); } });
  (preferPairing ? pairInp : userInp).focus();
}

const compact = (n: number) => (n >= 1000 ? `${(n / 1000).toFixed(1)}K` : String(n));
const money = (n: number) => (n === 0 ? "$0" : n < 0.01 ? `$${n.toFixed(4)}` : `$${n.toFixed(2)}`);

/** One line under an answer: how full the model's window was, and the cost. */
/** "nvidia/nemotron-3-ultra-550b-a55b:free" -> "Nemotron 3 Ultra" */
export function prettyModel(id: string): string {
  if (!/\//.test(id) && !/:free$/.test(id)) return id;
  const base = id.split("/").pop()!.replace(/:free$/, "").replace(/-preview$/, "");
  const words = base.split("-").filter((w) => !/^(a?\d+b|instruct|it|chat|v\d+)$/i.test(w));
  return words.map((w) => (/^\d/.test(w) ? w : w.charAt(0).toUpperCase() + w.slice(1))).join(" ");
}

function contextUsedLine() {
  const u = llm.lastUsage, c = llm.lastContext;
  if (u) {
    const pct = u.context_window ? ` (${Math.max(1, Math.round(u.prompt_tokens / u.context_window * 100))}% of its ${compact(u.context_window)} window)` : "";
    return h("div", { class: "muted small" }, `${u.model} · ${compact(u.prompt_tokens)} tokens in${pct}, ${compact(u.completion_tokens)} out${u.cost ? ` · ${money(u.cost)}` : ""}${c?.depth === "long" ? " · long-range view" : ""}`);
  }
  return c ? h("div", { class: "muted small" }, `About ${compact(c.tokens)} tokens of plan and ${compact(c.history)} of chat sent`) : null;
}

interface UsageTotal { model?: string; requests: number; prompt_tokens: number; completion_tokens: number; cached_tokens: number; cost: number }
interface UsageReport { today: UsageTotal; month: UsageTotal; models: UsageTotal[]; key?: { limit: number | null; limit_remaining: number | null } | null }

/** The student's long-range goals, what the AI is given, and what it has used. */
function openGoals() {
  const list = h("div", { class: "stack" });
  const sees = h("div", { class: "stack" });
  const kept = h("div", { class: "stack" });
  const learned = h("div", { class: "stack" });
  const trendBox = h("div");
  const used = h("div", { class: "stack" }, h("p", { class: "muted small" }, "Loading usage…"));
  const text = h("input", { placeholder: "e.g. Qualify for AIME this year", maxlength: "280", "aria-label": "New goal or preference" });
  const kind = h("select", { "aria-label": "Type" }, h("option", { value: "goal" }, "Goal"), h("option", { value: "note" }, "Preference"));
  const by = h("input", { type: "date", "aria-label": "Target date (optional)" });
  const section = (depth: Depth, title: string) => {
    const fitted = fitContext(contextSections(store.state, "", now(), depth === "long"), BUDGETS.relay[depth].context);
    return h("details", { open: depth === "long" },
      h("summary", null, `${title}: about ${compact(fitted.tokens)} of ${compact(fitted.budget)} tokens`),
      h("ul", { class: "small" }, fitted.sections.map((s) => h("li", null, `${s.name}: ${s.state === "left out" ? "left out" : `${compact(s.tokens)}${s.state === "shortened" ? " (shortened)" : ""}`}`))));
  };
  const rowList = <T,>(host: HTMLElement, items: T[], empty: string, row: (x: T) => HTMLElement) =>
    host.replaceChildren(...(items.length ? items.map(row) : [h("p", { class: "muted small" }, empty)]));
  const draw = () => {
    const goals = store.state.goals ?? [];
    rowList(list, goals, "Nothing saved yet. Add one here, or tell the assistant “my goal is …”.", (g) => h("div", { class: "row", style: "justify-content:space-between" },
      h("span", null, `${g.kind === "note" ? "Preference: " : ""}${g.text}${g.by ? ` (by ${g.by})` : ""}`,
        g.kind === "goal" ? h("span", { class: "muted small" }, goalPace(store.state, g, new Date()).replace(/^ \[|\]$/g, " ")) : null),
      btn("btn ghost sm", () => {
        store.update((st) => { st.goals = (st.goals ?? []).filter((x) => x.id !== g.id); });
        draw();
      }, "Remove")));
    const decisions = store.state.decisions ?? [];
    rowList(kept, decisions.slice().reverse(), "None yet. When you change weekly hours, goal days or your routine in chat or through your assistant, it's kept here so later plans respect it.", (d) => h("div", { class: "row", style: "justify-content:space-between" },
      h("span", { class: "small" }, `${d.date} · ${d.did}${d.said === MCP_SAID ? " · via your assistant" : ""}`),
      btn("btn ghost sm", () => {
        store.update((st) => { st.decisions = (st.decisions ?? []).filter((x) => x !== d && !(x.key && x.key === d.key)); });
        draw();
      }, "Forget")));
    const notes = store.state.ai_notes ?? [];
    const label = { profile: "About you", lesson: "Lesson", slang: "Your word" } as const;
    rowList(learned, notes.slice().sort((a, b) => a.kind.localeCompare(b.kind) || b.date.localeCompare(a.date)), "Nothing yet. It learns when you correct it, use your own words for things, or say “remember …”.", (n) =>
      h("div", { class: "row", style: "justify-content:space-between" },
        h("span", { class: "small" }, h("strong", null, `${label[n.kind]}: `), n.kind === "slang" ? `“${n.term}” = ${n.meaning}` : n.text,
          n.source === "auto" ? h("span", { class: "muted" }, " · from a correction") : null),
        btn("btn ghost sm", () => {
          store.update((st) => { st.ai_notes = (st.ai_notes ?? []).filter((x) => x.id !== n.id); });
          draw();
        }, "Forget")));
    const trend = trendLines(store.state, now());
    trendBox.replaceChildren(trend ? h("pre", { class: "small", style: "white-space:pre-wrap;margin:0;font-family:inherit" }, trend)
      : h("p", { class: "muted small" }, "No finished study sessions logged yet."));
    sees.replaceChildren(section("quick", "Quick changes"), section("long", "Planning questions"));
  };
  const add = () => {
    const value = text.value.trim();
    if (value.length < 3) return;
    store.update((st) => {
      st.goals = [...(st.goals ?? []), { id: uid(), text: value, kind: kind.value as "goal" | "note", ...(by.value ? { by: by.value } : {}), added: fmtDate(now()) }].slice(-40);
    });
    text.value = ""; by.value = "";
    draw();
  };
  text.addEventListener("keydown", (e) => { if (e.key === "Enter") { e.preventDefault(); add(); } });
  draw();
  sheet("Goals, memory & context", h("div", { class: "stack" },
    h("h3", null, "Your goals"), list,
    h("div", { class: "row wrap" }, h("span", { style: "flex:1 1 200px;min-width:0" }, text), kind, by, h("button", { type: "button", class: "btn primary sm", onclick: add }, "Add")),
    h("h3", null, "What the coach has learned"), learned,
    h("h3", null, "Decisions it remembers"), kept,
    h("h3", null, "Hours per week, last 12 weeks"), trendBox,
    h("h3", null, "What the AI is given"), sees,
    h("h3", null, "What it has used"), used), { wide: true });
  void api<UsageReport>("/api/llm/usage").then((u) => {
    const line = (label: string, t: UsageTotal) => h("p", { class: "small" },
      `${label}: ${t.requests} request${t.requests === 1 ? "" : "s"} · ${compact(t.prompt_tokens)} tokens in, ${compact(t.completion_tokens)} out · ${money(t.cost)}`);
    used.replaceChildren(line("Today", u.today), line("This month", u.month),
      ...(u.models.length > 1 ? [h("ul", { class: "small" }, u.models.map((m) => h("li", null, `${m.model}: ${m.requests} · ${money(m.cost)}`)))] : []),
      ...(u.key && u.key.limit != null && !u.key.limit_remaining
        ? [h("p", { class: "small", role: "status" }, `Your OpenRouter key has ${money(0)} left of its ${money(u.key.limit)} limit, so paid models are answered by the free one.`)] : []),
      h("p", { class: "muted small" }, "Counted by your relay from the provider's own numbers. No message text is kept in this log."));
  }).catch((e: Error) => used.replaceChildren(h("p", { class: "muted small" }, `Usage isn't available: ${e.message}`)));
}

const clockLabel = (time: string) => hm12(`${fmtDate(now())}T${time}`);

function buildProtectedSection() {
  const unavailTitle = h("input", { placeholder: "e.g. Swim practice, Tutoring" });
  const unavailDate = h("input", { type: "date", value: fmtDate(now()) });
  const unavailStart = h("input", { type: "time", value: "17:00" });
  const unavailEnd = h("input", { type: "time", value: "18:30" });
  const protectedList = h("div", { class: "stack", style: "gap:6px" });
  const renderProtected = () => {
    const cur = store.state;
    const cr = cur.rules;
    const todayPrefix = fmtDate(now());
    const upcoming = [...cur.events]
      .filter((ev) => ev.end >= todayPrefix && !isHiddenHold(ev))
      .sort((a, b) => a.start.localeCompare(b.start));
    const fixedItems: { label: string; detail: string; kind: string; id?: string }[] = [
      { label: "School", detail: `${clockLabel(cr.school_start)}–${clockLabel(cr.school_end)} (weekdays, non-holidays)`, kind: "rule" },
      ...(cr.after_school_min + (cr.commute_min ?? 0) > 0
        ? [{ label: "After-school break", detail: `${cr.after_school_min} min${cr.commute_min ? ` + ${cr.commute_min} min commute` : ""}`, kind: "recommendation" }]
        : []),
      ...(cr.dinner_min > 0
        ? [{ label: "Dinner", detail: `${clockLabel(cr.dinner_start)} (${cr.dinner_min} min daily, only you can move it)`, kind: "recommendation" }]
        : []),
      { label: "Sleep cutoff", detail: `${clockLabel(cr.sleep_cutoff)} daily`, kind: "rule" },
      ...upcoming.map((ev) => {
        const d = parseLocal(ev.start.slice(0, 10) + "T00:00");
        const dayStr = d.toLocaleDateString("en-US", { weekday: "short", month: "short", day: "numeric" });
        return {
          label: ev.title,
          detail: `${dayStr} · ${hm12(ev.start)}–${hm12(ev.end)}`,
          kind: ev.kind,
          id: ev.id,
        };
      }),
    ];
    protectedList.replaceChildren(...fixedItems.map((item) =>
      h("div", { class: "row", style: "justify-content:space-between;align-items:center;gap:8px;padding:6px 8px;border:1px solid var(--line);border-radius:8px" },
        h("div", { class: "stack", style: "gap:2px;min-width:0" },
          h("div", { class: "row", style: "gap:6px;align-items:center" },
            h("b", { style: "font-size:13px" }, item.label),
            h("span", { class: `pill${item.kind === "blackout" ? " warm" : ""}` }, item.kind)),
          h("span", { class: "muted small" }, item.detail)),
        item.id
          ? h("div", { class: "row", style: "gap:4px;flex:none" },
            btn("btn ghost sm", () => openEvent(item.id!) , "Edit"),
            h("button", { type: "button", class: "btn ghost sm danger", onclick: () => {
              engine.deleteEvent(item.id!);
              renderProtected();
              editToast(`Removed “${item.label}” and replanned.`);
            } }, "Remove"))
          : null)));
  };
  renderProtected();
  const addRow = h("div", { class: "row wrap" }, unavailTitle, unavailDate, unavailStart, unavailEnd,
    btn("btn ghost sm", () => {
      if (!unavailDate.value || !unavailStart.value || !unavailEnd.value) return;
      store.update((st) => {
        st.events.push({ id: uid(), title: unavailTitle.value.trim() || "Unavailable", kind: "blackout", start: `${unavailDate.value}T${unavailStart.value}`, end: `${unavailDate.value}T${unavailEnd.value}` });
        engine.replanInto(st);
      });
      unavailTitle.value = "";
      renderProtected();
      toast("Unavailable time blocked and preserved on replans.", "ok");
    }, "Block time"));
  return { protectedList, addRow };
}

function openProtectedBlocks() {
  const { protectedList, addRow } = buildProtectedSection();
  sheet("Protected & fixed blocks", h("div", { class: "stack" },
    h("p", { class: "muted small" }, "Auto-generated from your schedule rules and calendar events (classes, dinner, blackouts)."),
    protectedList,
    h("h3", null, "Add unavailable time"),
    addRow));
}

function openStudyGraph() {
  later(import("./app/studyGraphView"), ({ openStudyGraphSheet }) => openStudyGraphSheet({
    state: () => store.state,
    now,
    sheet,
    toast,
    api,
    onFocusTask: (taskId, bucket) => {
      engine.timerStart({ taskId, bucket: bucket ?? SCHOOL });
    },
    onOpenWorksheets: () => {
      view = "tasks";
      tasksMode = "worksheets";
      if (!wsLoaded) void refreshWorksheets();
      else render();
    },
    onPlanTask: async (taskId) => {
      const msg = await engine.planTask(taskId);
      editToast(msg.slice(0, 140));
    },
    onMarkTaskDone: (taskId) => {
      navigator.vibrate?.([30, 40, 60]);
      engine.markDone(taskId);
      confetti();
      editToast("Marked done.");
    },
    onOpenTask: (taskId) => {
      view = "tasks";
      tasksMode = "list";
      openTaskId = taskId;
      render();
    },
  }));
}

function classNames(s: State): string[] {
  return [...new Set(s.tasks.filter((t) => t.status === "open" && t.course && t.course !== "From Mom").map((t) => t.course))].sort();
}

/** A link that can only add tasks: whoever has it sees none of the plan. */
function parentLinkSection(): HTMLElement {
  const info = h("p", { class: "muted small" }, "Checking…");
  const out = h("input", { readonly: true, hidden: true, "aria-label": "Mom's link" }) as HTMLInputElement;
  const offBtn = h("button", { type: "button", class: "btn ghost sm", hidden: true }, "Turn off") as HTMLButtonElement;
  const show = (on: boolean) => {
    info.textContent = on ? "On. Her link is her sign-in: she sees your next 7 days, weekly goal hours and what's due, and can add tasks and appointments. She can't change or delete anything, or see notes, grades, inbox or AI chats. She opens the link once; after that her phone also remembers it at /parent. A new link signs her old one out."
      : "Off. Make a link to give your mom her own view of your schedule and progress, where she can add tasks and appointments.";
    offBtn.hidden = !on;
  };
  void api<{ on: boolean }>("/api/parent/link").then((r) => show(r.on)).catch(() => { info.textContent = "Needs the relay."; });
  const make = async () => {
    try {
      const r = await api<{ token: string }>("/api/parent/link", {});
      out.value = `${location.origin}/parent#${r.token}`;
      out.hidden = false; out.select();
      await navigator.clipboard?.writeText(out.value).then(() => toast("Link copied. Send it to your mom; it signs her in.", "ok"), () => {});
      show(true);
    } catch (e) { toast((e as Error).message, "warn"); }
  };
  offBtn.onclick = async () => {
    try { await api("/api/parent/link/off", {}); out.hidden = true; show(false); toast("Mom's link turned off.", "ok"); }
    catch (e) { toast((e as Error).message, "warn"); }
  };
  return h("div", { class: "stack" }, info, out,
    h("div", { class: "row wrap" }, h("button", { type: "button", class: "btn sm", onclick: make }, "Make new link"), offBtn));
}

function openSettings() {
  const s = store.state;
  const clockLabel = (time: string) => hm12(`${fmtDate(now())}T${time}`);
  const ics = h("input", { value: localStorage.getItem("ics_url") ?? "", placeholder: "https://esuhsd.instructure.com/feeds/calendars/user_….ics" });
  const motion = h("input", { type: "checkbox", checked: localStorage.getItem("motion") !== "off" });
  const targets = s.buckets.filter((b) => b.key !== SCHOOL).map((b) => {
    const inp = h("input", { type: "range", min: "0", max: "15", step: "0.5", value: b.target_hours });
    const out = h("output", null, `${b.target_hours} h`);
    inp.addEventListener("input", () => { out.textContent = `${inp.value} h`; });
    return { b, inp, row: h("label", { class: `slider ${COLORS[b.key]}` }, h("span", null, b.name), inp, out) };
  });
  const r = s.rules;
  const commute = h("input", { type: "number", min: "0", max: "120", step: "5", value: String(r.commute_min ?? 0) });
  const restDays = new Set<number>(r.rest_days ?? []);
  const restRow = h("div", { class: "chips" }, ([1, 2, 3, 4, 5, 6, 7] as const).map((d, idx) => {
    const lbl = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"][idx];
    const b = h("button", {
      type: "button",
      class: `chip ${restDays.has(d) ? "on" : "off"}`,
      onclick: () => { if (restDays.has(d)) restDays.delete(d); else restDays.add(d); b.className = `chip ${restDays.has(d) ? "on" : "off"}`; },
    }, lbl);
    return b;
  }));
  const quietWd = h("input", { value: r.quiet_weekday.join(", "), placeholder: "16:15-18:30" });
  const quietWe = h("input", { value: r.quiet_weekend.join(", "), placeholder: "09:00-12:00, 14:00-17:00" });
  const { protectedList, addRow } = buildProtectedSection();
  const close = sheet("Settings", h("div", { class: "stack" },
    h("h3", null, "Weekly goals"), ...targets.map((t) => t.row),
    h("h3", null, "Your day & preferences"),
    h("p", { class: "muted small" }, `School ${clockLabel(r.school_start)}–${clockLabel(r.school_end)} on weekdays${Object.entries(r.school_end_by_day ?? {}).length ? ` (out ${Object.entries(r.school_end_by_day ?? {}).map(([d, t]) => `${clockLabel(t)} ${["", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"][+d]}`).join(", ")})` : ""} · ${r.after_school_min}-min break after school · dinner ${clockLabel(r.dinner_start)} (${r.dinner_min} min) · lights out ${clockLabel(r.sleep_cutoff)} (never moved)`),
    h("label", null, "Commute after school (minutes)", commute),
    h("div", null, h("span", { class: "small muted" }, "Days kept completely free of study"), restRow),
    h("div", { class: "row wrap" },
      h("label", { style: "flex:1 1 200px;min-width:0" }, "Preferred weekday windows", quietWd),
      h("label", { style: "flex:1 1 200px;min-width:0" }, "Preferred weekend windows", quietWe)),
    h("h3", null, "Protected & fixed blocks"),
    h("p", { class: "muted small" }, "Auto-generated from your schedule rules and calendar events (classes, dinner, blackouts)."),
    protectedList,
    h("h3", null, "Add unavailable time"),
    addRow,
    h("h3", null, "Goals & AI context"),
    h("div", { class: "row wrap" },
      h("button", { type: "button", class: "btn", onclick: () => { close(); openGoals(); } }, "Your goals and what the AI sees…"),
      h("button", { type: "button", class: "btn", onclick: () => { close(); openStudyGraph(); } }, svg(ICON.spark), "Study Graph")),
    linkedAccountsSection({ apiFn: api }),
    h("h3", null, "Parent view"),
    parentLinkSection(),
    h("h3", null, "Connections"),
    h("div", { class: "row wrap" },
      h("button", { type: "button", class: "btn", onclick: () => { close(); void openConnections(); } }, "Connect Discord, Gmail, Canvas & AI…"),
      h("button", {
        type: "button",
        class: "btn",
        onclick: () => {
          close();
          later(import("./app/extensionView"), ({ openExtensionSheet }) => openExtensionSheet({
            sheet,
            toast,
            api,
            state: store.state,
            onSaved: () => { void store.pull(); },
          }));
        },
      }, "Focus Extension & Website Insights…"),
      btn("btn ghost", () => { close(); void openSetupWizard(); }, "Setup Wizard")),
    h("label", null, "Canvas calendar feed (fallback)", ics),
    h("label", { class: "toggle" }, motion, h("span", null, "Animations")),
    h("div", { class: "row wrap", style: "justify-content:space-between" },
      h("div", { class: "row" },
        btn("btn ghost sm", () => { const n = engine.clearSampleData(); toast(n ? `Cleared ${n} sample task(s).` : "No sample data found.", "ok"); }, "Clear sample data"),
        btn("btn ghost sm", () => {
          void postSessionCookie("/api/logout");
          localStorage.removeItem("relay_token");
          sessionCleared = true; // boot 5s poll/visibility pull must not resurrect the cleared copy
          engine.clearUndo(); // undo history must not survive sign-out
          llm.clearHistory(); // the next user must not inherit this chat history
          void store.clearLocalSession().catch(() => {});
          // #523 #7: mark shown BEFORE the explicit open so the queued rAF render()'s auth
          // branch never stacks a second identical login sheet on top of this one.
          tokenHintShown = true;
          close();
          render();
          openLoginSheet();
        }, "Sign out"),
        h("button", { type: "button", class: "btn ghost sm danger", onclick: async () => {
          if (!(await confirmSheet("Reset all data?", "Clears all tasks, blocks, sessions, AI usage and the activity log, and turns off parent and family links. Daily backups (7 days) stay on the relay.", "Reset everything"))) return;
          try {
            await api("/api/account/reset", {});
            location.reload();
          } catch (err) { toast(`Reset failed: ${(err as Error).message}`, "warn"); }
        } }, "Reset all")),
      btn("btn primary", () => {
      localStorage.setItem("ics_url", ics.value.trim());
      localStorage.setItem("motion", motion.checked ? "on" : "off");
      document.documentElement.dataset.motion = motion.checked ? "on" : "off";
      const parseWins = (v: string, fb: string[], label: string): string[] | null => {
        const raw = v.split(",").map((x) => x.trim()).filter(Boolean);
        const bad = raw.filter((x) => !/^\d{2}:\d{2}-\d{2}:\d{2}$/.test(x) || (() => { const [a, b] = x.split("-"); const mins = (t: string) => (+t.slice(0, 2)) * 60 + (+t.slice(3)); return mins(a) >= mins(b) || mins(b) > 24 * 60; })());
        if (bad.length) { toast(`Invalid ${label} window${bad.length > 1 ? "s" : ""}: ${bad.join(", ")} — use HH:MM-HH:MM, e.g. 16:15-18:30.`, "warn"); return null; }
        return raw.length ? raw : fb;
      };
      const parsedWd = parseWins(quietWd.value, r.quiet_weekday, "weekday");
      const parsedWe = parseWins(quietWe.value, r.quiet_weekend, "weekend");
      if (!parsedWd || !parsedWe) return;
      store.update((st) => {
        st.rules.commute_min = Math.max(0, Math.min(120, Number(commute.value) || 0));
        st.rules.rest_days = [...restDays].sort();
        st.rules.quiet_weekday = parsedWd;
        st.rules.quiet_weekend = parsedWe;
        for (const t of targets) { const b = st.buckets.find((x) => x.key === t.b.key); if (b) b.target_hours = Number(t.inp.value); }
        engine.replanInto(st);
      });
      close(); toast("Saved.", "ok"); void store.pull();
    } , "Save"))), { wide: true, className: "settings-sheet" });
}

async function openConnections() {
  let cfg: Record<string, unknown> = {};
  try { cfg = await api<Record<string, unknown>>("/api/integrations/config"); }
  catch (err) {
    toast(`Could not load saved connection settings: ${(err as Error).message}`, "warn");
    return;
  }
  const savedHint = (ok: unknown, fallback: string) => ok ? "Saved (leave blank to keep)" : fallback;

  const prov = h("select", null,
    h("option", { value: "gmail" }, "Gmail (imap.gmail.com / smtp.gmail.com)"),
    h("option", { value: "icloud" }, "iCloud Mail"),
    h("option", { value: "yahoo" }, "Yahoo Mail"),
    h("option", { value: "custom" }, "Custom IMAP/SMTP"));
  if (["gmail", "icloud", "yahoo", "custom"].includes(String(cfg.email_provider ?? ""))) prov.value = String(cfg.email_provider);
  const emailUser = h("input", { type: "email", value: String(cfg.imap_user ?? ""), placeholder: "you@gmail.com" });
  const emailPass = h("input", { type: "password", placeholder: savedHint(cfg.imap_configured, "16-char Google App Password"), autocomplete: "off" });
  const emailFilters = h("input", { value: String(cfg.imap_filters ?? ""), placeholder: "esuhsd.org,counselor,robotics" });

  const botToken = h("input", { type: "password", placeholder: savedHint(cfg.discord_bot_configured, "Discord Bot Token"), autocomplete: "off" });
  const channels = h("input", { value: String(cfg.discord_channel_ids ?? ""), placeholder: "123456789012345678, ..." });
  const webhook = h("input", { type: "password", placeholder: savedHint(cfg.discord_webhook_configured, "Optional webhook URL to post plans"), autocomplete: "off" });

  const canvasUrl = h("input", { value: String(cfg.canvas_base_url ?? "https://esuhsd.instructure.com"), placeholder: "https://esuhsd.instructure.com" });
  const canvasTok = h("input", { type: "password", placeholder: savedHint(cfg.canvas_configured, "Canvas API Access Token"), autocomplete: "off" });

  const driveRemote = h("input", { value: String(cfg.drive_rclone_remote ?? ""), placeholder: "rclone remote name, e.g. gdrive" });
  const driveRoot = h("input", { value: String(cfg.drive_root_folder ?? ""), placeholder: "Root folder ID (optional)" });
  const driveTrackFolders = h("input", { value: String(cfg.drive_track_folders ?? ""), placeholder: "USAAIO=<id>, PHYSICS=<id>, AIME=<id>" });

  const savedLLMUrl = String(cfg.local_llm_url ?? "http://127.0.0.1:11434/v1");
  const initialProvider = savedLLMUrl.includes("openrouter.ai") ? "openrouter"
    : savedLLMUrl.includes("azure.com") ? "azure"
      : savedLLMUrl.includes("api.openai.com") ? "openai" : "local";
  let currentProvider = initialProvider;
  const defaultModels: Record<string, string> = {
    openrouter: "meta/muse-ember-1.1",
    openai: "gpt-6-luna",
    azure: "gpt-6-luna",
    local: "lfm2.5",
  };
  const llmUrl = h("input", { value: savedLLMUrl });
  const llmModel = h("input", { value: String(cfg.local_llm_model ?? "").trim() || defaultModels[initialProvider] });
  const llmFallbacks = h("input", {
    value: String(cfg.local_llm_fallbacks ?? ""),
    placeholder: "e.g. nvidia/nemotron-3-nano-30b-a3b:free, google/gemma-4-31b-it:free",
  });
  const llmRouteMode = h("select", null,
    h("option", { value: "auto" }, "Auto-route (fast for quick tasks, primary for planning + fallback)"),
    h("option", { value: "fallback" }, "Primary + fallback (try Model ID first, then pool in order)"),
    h("option", { value: "pinned" }, "Single model only (no fallback)"));
  llmRouteMode.value = ["auto", "fallback", "pinned"].includes(String(cfg.local_llm_auto_route ?? ""))
    ? String(cfg.local_llm_auto_route) : "auto";
  const llmKey = h("input", { type: "password", placeholder: "", autocomplete: "new-password" });
  const llmCtx = h("input", { type: "number", min: "2048", max: "131072", step: "1024", value: String(cfg.local_llm_ctx ?? 32768) });
  const providerKeys: Record<string, { configured: boolean; placeholder: string; url: string; model: string }> = {
    openrouter: { configured: Boolean(cfg.openrouter_key_configured),
      placeholder: "OpenRouter API key (sk-or-…)", url: "https://openrouter.ai/api/v1", model: defaultModels.openrouter },
    openai: { configured: Boolean(cfg.openai_key_configured),
      placeholder: "OpenAI API key", url: "https://api.openai.com/v1", model: defaultModels.openai },
    azure: { configured: Boolean(cfg.azure_key_configured),
      placeholder: "Azure OpenAI API key", url: "https://YOUR-RESOURCE.openai.azure.com/openai/v1", model: defaultModels.azure },
    local: { configured: Boolean(cfg.local_key_configured)
      || (initialProvider === "local" && Boolean(cfg.local_llm_key_configured)),
      placeholder: "Optional API key for your local/custom endpoint", url: "http://127.0.0.1:11434/v1", model: defaultModels.local },
  };
  const modelPresets: Record<string, { label: string; model: string; note: string }[]> = {
    openrouter: [
      { label: "Muse Ember 1.1", model: "meta/muse-ember-1.1", note: "Paid · $0.07/$0.35 per 1M · tools + JSON" },
      { label: "OpenRouter Auto (Free)", model: "openrouter/free", note: "Automatically routes across free models" },
      { label: "Nemotron 3.5 Super VL", model: "nvidia/nemotron-3.5-super-vl:free", note: "Free · tools + JSON · 1M context" },
      { label: "Nemotron 3 Ultra 550B", model: "nvidia/nemotron-3-ultra-550b-a55b:free", note: "Free · 550B · tools + reasoning" },
      { label: "Nemotron 3.5 Lightning", model: "nvidia/nemotron-3.5-lightning:free", note: "Free · fast · tools + reasoning" },
      { label: "Nemotron 3 Nano Omni", model: "nvidia/nemotron-3-nano-omni-30b-a3b-reasoning:free", note: "Free · 30B reasoning · tools" },
      { label: "Particle-1", model: "particle-ai/particle-1:free", note: "Free · tools + JSON · 1M context" },
      { label: "Baidu ERNIE 5.5 Flash", model: "baidu/ernie-5.5-flash-preview:free", note: "Free · tools + JSON · 1M context" },
      { label: "Gemma 4 31B", model: "google/gemma-4-31b-it:free", note: "Free · tools + JSON · 262K context" },
      { label: "Gemma 4 26B A4B", model: "google/gemma-4-26b-a4b-it:free", note: "Free · tools + JSON · 262K context" },
      { label: "Ling 3.2 Flash", model: "inclusionai/ling-3.2-flash:free", note: "Free · tools + JSON · 1M context" },
      { label: "LFM3 1.7B", model: "liquid/lfm-3-1.7b:free", note: "Free · lightweight · tools + JSON" },
      { label: "Flint v1.0", model: "recursive/flint-v1.0:free", note: "Free · tools + JSON · 262K context" },
    ],
    openai: [
      { label: "GPT-6 Luna", model: "gpt-6-luna", note: "Use the GPT-6 Luna model on your OpenAI endpoint" },
    ],
    azure: [],
    local: [
      { label: "LFM2.5", model: "lfm2.5", note: "Default Ollama model" },
    ],
  };
  const keyDrafts: Record<string, string> = {};
  const modelDrafts: Record<string, { url: string; model: string; context: string }> = {
    [initialProvider]: { url: llmUrl.value, model: llmModel.value, context: llmCtx.value },
  };
  const parseFallbacks = () => llmFallbacks.value.split(",").map((x) => x.trim()).filter((x) => x && x !== llmModel.value.trim());
  const setFallbacks = (list: string[]) => {
    const primary = llmModel.value.trim();
    const dedup = [...new Set(list.map((x) => x.trim()).filter((x) => x && x !== primary))];
    llmFallbacks.value = dedup.join(", ");
    drawModelPool();
    drawFreeCatalog();
  };
  const togglePoolModel = (id: string) => {
    const cur = parseFallbacks();
    if (cur.includes(id)) setFallbacks(cur.filter((x) => x !== id));
    else setFallbacks([...cur, id]);
  };
  const modelPoolChips = h("div", { class: "model-pool-chips" });
  const drawModelPool = () => {
    const primary = llmModel.value.trim();
    const extras = parseFallbacks();
    modelPoolChips.replaceChildren(
      ...(primary ? [h("span", { class: "model-pool-chip primary", title: "Primary model" }, `Primary: ${primary}`)] : []),
      ...extras.map((id) => h("span", { class: "model-pool-chip" },
        id,
        h("button", { type: "button", "aria-label": `Remove ${id} from pool`, onclick: () => setFallbacks(extras.filter((x) => x !== id)) }, "×"))),
    );
  };
  llmModel.addEventListener("input", () => { drawModelPool(); drawModelPresets(); drawFreeCatalog(); });
  llmFallbacks.addEventListener("input", () => { drawModelPool(); drawFreeCatalog(); });
  drawModelPool();

  const modelPresetList = h("div", { class: "model-presets" });
  const drawModelPresets = () => {
    const presets = modelPresets[currentProvider] ?? [];
    modelPresetList.replaceChildren(
      h("p", { class: "small muted" }, presets.length
        ? "Quick picks only change the model ID; your saved API key stays untouched."
        : "Enter your Azure deployment name or a custom model ID."),
      ...(presets.length ? [h("div", { class: "model-preset-grid" }, ...presets.map((preset) =>
        h("button", {
          type: "button",
          class: `model-preset ${llmModel.value === preset.model ? "on" : ""}`,
          title: `${preset.model} · ${preset.note}`,
          "aria-pressed": String(llmModel.value === preset.model),
          onclick: () => {
            llmModel.value = preset.model;
            modelDrafts[currentProvider] = { url: llmUrl.value, model: preset.model, context: llmCtx.value };
            drawModelPresets();
            drawModelPool();
            drawFreeCatalog();
          },
        }, h("strong", null, preset.label), h("code", null, preset.model), h("small", null, preset.note))))] : []),
    );
  };
  let freeCatalogModels: ReturnType<typeof rankOpenRouterFreeModels> = [];
  let freeCatalogLoaded = false;
  let freeCatalogLoading = false;
  let freeCatalogError = "";
  const freeCatalogSearch = h("input", {
    type: "search", placeholder: "Search free model names or IDs",
    oninput: () => drawFreeCatalog(),
  });
  const freeCatalogStatus = h("p", { class: "small muted", role: "status" }, "Loading free OpenRouter models…");
  const freeCatalogRows = h("div", { class: "free-model-list" });
  const freeCatalogRefresh = h("button", {
    type: "button", class: "btn ghost sm",
    onclick: () => void loadFreeCatalog(true),
  }, "Refresh");
  const freeCatalogAddAll = h("button", {
    type: "button", class: "btn ghost sm",
    title: "Add all free text models to the fallback/auto-route pool",
    onclick: () => {
      const allIds = ["openrouter/free", ...freeCatalogModels.filter((m) => !m.id.includes("lyria")).map((m) => m.id)];
      setFallbacks([...parseFallbacks(), ...allIds]);
    },
  }, "+ Add all free");
  const freeModelCatalog = h("section", { class: "openrouter-free-catalog", hidden: currentProvider !== "openrouter" },
    h("div", { class: "free-catalog-heading" },
      h("strong", null, "All free OpenRouter models"),
      h("div", { class: "row" }, freeCatalogAddAll, freeCatalogRefresh)),
    h("p", { class: "small muted" },
      "Live zero-price text models. Ranked by planner tool + JSON support first, then reported intelligence benchmark, reasoning support, and context. Free tiers may be rate-limited or change."),
    freeCatalogSearch, freeCatalogStatus, freeCatalogRows);
  const drawFreeCatalog = () => {
    freeModelCatalog.hidden = currentProvider !== "openrouter";
    freeCatalogRefresh.disabled = freeCatalogLoading;
    freeCatalogRefresh.textContent = freeCatalogLoading ? "Refreshing…" : "Refresh";
    const query = freeCatalogSearch.value.trim().toLowerCase();
    const matches = freeCatalogModels.filter((model) =>
      `${model.name} ${model.id}`.toLowerCase().includes(query));
    freeCatalogStatus.textContent = freeCatalogError
      ? `${freeCatalogError}${freeCatalogModels.length ? " Showing the last loaded catalog." : ""}`
      : freeCatalogLoading ? `Loading the live catalog${freeCatalogModels.length ? ` · ${freeCatalogModels.length} cached` : ""}…`
        : freeCatalogLoaded ? `${freeCatalogModels.length} free text models · showing ${matches.length}.`
          : "Load the live list of free text models.";
    const poolExtras = parseFallbacks();
    freeCatalogRows.replaceChildren(...matches.map((model) => {
      const rank = freeCatalogModels.indexOf(model) + 1;
      const selected = llmModel.value === model.id;
      const inPool = poolExtras.includes(model.id);
      const context = model.context_length ? `${Math.round(model.context_length / 1024)}K context` : "context not reported";
      const intelligence = model.intelligence_index == null ? "no benchmark" : `intelligence ${model.intelligence_index.toFixed(1)}`;
      const fit = model.planner_compatible ? "Planner-ready" : "Limited planner support";
      const capabilities = [
        model.supports_tools ? "tools" : "no tools",
        model.supports_json ? "JSON" : "no JSON metadata",
        model.supports_reasoning ? "reasoning" : "",
        context,
        intelligence,
      ].filter(Boolean).join(" · ");
      return h("div", {
        class: `free-model-choice${selected ? " on" : ""}`,
        role: "group",
        "aria-label": `${model.name || model.id} · ${capabilities}`,
        title: `${model.id} · ${capabilities}`,
      },
        h("button", {
          type: "button",
          class: "free-model-select",
          "aria-pressed": String(selected),
          title: `${model.id} · ${capabilities}`,
          onclick: () => {
            llmModel.value = model.id;
            modelDrafts[currentProvider] = { url: llmUrl.value, model: model.id, context: llmCtx.value };
            drawModelPool();
            drawModelPresets();
            drawFreeCatalog();
          },
        },
          h("span", { class: "free-model-rank" }, `#${rank}`),
          h("span", { class: "free-model-main" },
            h("strong", null, model.name || model.id),
            h("code", null, model.id),
            h("small", null, capabilities))),
        h("span", { class: "free-model-actions" },
          h("span", { class: `pill${model.planner_compatible ? " warm" : ""}` }, fit),
          !selected ? h("button", {
            type: "button",
            class: `btn sm ${inPool ? "primary" : "ghost"}`,
            title: inPool ? "Remove from fallback/auto-route pool" : "Add to fallback/auto-route pool (uses same API key)",
            onclick: (e: Event) => { e.stopPropagation(); togglePoolModel(model.id); },
          }, inPool ? "✓ In pool" : "+ Pool") : null));
    }));
    if (freeCatalogLoaded && !matches.length && !freeCatalogError)
      freeCatalogRows.replaceChildren(h("p", { class: "small muted" }, "No free models match that search."));
  };
  const loadFreeCatalog = async (refresh = false) => {
    if (freeCatalogLoading || (freeCatalogLoaded && !refresh)) return;
    freeCatalogLoading = true;
    freeCatalogError = "";
    drawFreeCatalog();
    try {
      const response = await api<{ models: OpenRouterFreeModel[] }>("/api/llm/models");
      freeCatalogModels = rankOpenRouterFreeModels(response.models);
      freeCatalogLoaded = true;
    } catch (error) {
      freeCatalogError = `Could not load OpenRouter’s free model list: ${String((error as Error).message ?? error)}`;
    } finally {
      freeCatalogLoading = false;
      drawFreeCatalog();
    }
  };
  const providerIds = ["openrouter", "openai", "azure", "local"] as const;
  const providerLabels: Record<(typeof providerIds)[number], string> = {
    openrouter: "OpenRouter", openai: "OpenAI", azure: "Azure", local: "Local / custom",
  };
  const providerButtons: HTMLButtonElement[] = [];
  const keyStatus = h("p", { class: "provider-key-status", "aria-live": "polite" }, "");
  const isProviderKeySaved = (provider: string) => providerKeys[provider].configured
    || (provider === initialProvider && Boolean(cfg.local_llm_key_configured));
  const updateProviderKeyHint = () => {
    const p = providerKeys[currentProvider];
    llmKey.placeholder = p.placeholder;
    const configured = isProviderKeySaved(currentProvider);
    keyStatus.className = `provider-key-status ${configured ? "saved" : "empty"}`;
    keyStatus.replaceChildren(
      h("span", { class: "provider-key-dot", "aria-hidden": "true" }),
      configured
        ? "API key saved on your relay. Leave blank to keep it, or enter a new one to replace it."
        : "No key saved for this provider yet. Enter it once and it will be saved on your relay.",
    );
    providerButtons.forEach((button) => {
      const provider = button.dataset.provider!;
      const active = provider === currentProvider;
      button.classList.toggle("on", active);
      button.setAttribute("aria-pressed", String(active));
      button.querySelector("small")!.textContent = isProviderKeySaved(provider) ? "Key saved"
        : provider === "local" ? "Key optional" : "Add API key";
    });
  };
  const changeLLMProvider = (provider: string) => {
    keyDrafts[currentProvider] = llmKey.value;
    modelDrafts[currentProvider] = { url: llmUrl.value, model: llmModel.value, context: llmCtx.value };
    currentProvider = provider;
    const p = providerKeys[currentProvider];
    const draft = modelDrafts[currentProvider] ?? { url: p.url, model: p.model, context: "32768" };
    llmUrl.value = draft.url;
    llmModel.value = draft.model;
    llmCtx.value = draft.context;
    llmKey.value = keyDrafts[currentProvider] ?? "";
    updateProviderKeyHint();
    drawModelPresets();
    drawFreeCatalog();
    if (currentProvider === "openrouter") void loadFreeCatalog();
  };
  const providerNav = h("div", { class: "provider-nav", role: "group", "aria-label": "AI model provider" },
    ...providerIds.map((id) => {
      const button = h("button", { class: `provider-choice ${id === initialProvider ? "on" : ""}`, type: "button",
        "aria-pressed": String(id === initialProvider), "data-provider": id,
        onclick: () => changeLLMProvider(id) },
        h("span", null, providerLabels[id]),
        h("small", null, isProviderKeySaved(id) ? "Key saved" : id === "local" ? "Key optional" : "Add API key"));
      providerButtons.push(button);
      return button;
    }));
  updateProviderKeyHint();
  drawModelPresets();
  drawFreeCatalog();
  if (currentProvider === "openrouter") void loadFreeCatalog();

  const serviceIds = ["email", "discord", "canvas", "drive", "ai"] as const;
  const serviceLabels: Record<(typeof serviceIds)[number], string> = {
    email: "Email", discord: "Discord", canvas: "Canvas", drive: "Google Drive", ai: "AI model",
  };
  const serviceTabs: HTMLButtonElement[] = [];
  const servicePanels: HTMLElement[] = [];
  const activateService = (selected: string) => {
    serviceTabs.forEach((tab) => {
      const active = tab.dataset.service === selected;
      tab.classList.toggle("on", active);
      tab.setAttribute("aria-selected", String(active));
      tab.tabIndex = active ? 0 : -1;
    });
    servicePanels.forEach((panel) => { panel.hidden = panel.dataset.service !== selected; });
  };
  const serviceNav = h("div", { class: "connection-nav", role: "tablist", "aria-label": "Connection type" },
    ...serviceIds.map((id, index) => {
      const tab = h("button", { class: `connection-tab ${id === "ai" ? "on" : ""}`, id: `connection-tab-${id}`,
        type: "button", role: "tab", "aria-controls": `connection-panel-${id}`, "aria-selected": String(id === "ai"),
        tabindex: id === "ai" ? "0" : "-1", "data-service": id,
        onclick: () => activateService(id),
        onkeydown: (e: KeyboardEvent) => {
          let next = index;
          if (e.key === "ArrowRight") next = (index + 1) % serviceIds.length;
          else if (e.key === "ArrowLeft") next = (index + serviceIds.length - 1) % serviceIds.length;
          else if (e.key === "Home") next = 0;
          else if (e.key === "End") next = serviceIds.length - 1;
          else return;
          e.preventDefault();
          activateService(serviceIds[next]);
          serviceTabs[next].focus();
        } },
        h("span", { class: "connection-tab-name" }, serviceLabels[id]),
        h("small", null, id === "ai" ? "OpenRouter, OpenAI, local" : id === "email" ? "Gmail or other mail" : id === "discord" ? "Channels & webhooks" : id === "drive" ? "Worksheet folders" : "Classes & assignments"));
      serviceTabs.push(tab);
      return tab;
    }));
  const servicePanel = (id: (typeof serviceIds)[number], child: Node) => {
    const panel = h("section", { class: "connection-panel", id: `connection-panel-${id}`, role: "tabpanel",
      "aria-labelledby": `connection-tab-${id}`, "data-service": id, hidden: id !== "ai" }, child);
    servicePanels.push(panel);
    return panel;
  };

  const close = sheet("Connect services", h("form", { class: "connections-form", onsubmit: async (e: Event) => {
    e.preventDefault();
    const btn = (e.currentTarget as HTMLFormElement).querySelector("button[type=submit]") as HTMLButtonElement;
    btn.disabled = true; btn.textContent = "Saving & testing…";
    try {
      const res = await api<{ status: Record<string, unknown> }>("/api/integrations/config", {
          email_provider: prov.value,
          email_user: emailUser.value.trim(),
          email_password: emailPass.value.trim(),
          imap_filters: emailFilters.value.trim(),
          discord_bot_token: botToken.value.trim(),
          discord_channel_ids: channels.value.trim(),
          discord_webhook_url: webhook.value.trim(),
          canvas_base_url: canvasUrl.value.trim(),
          canvas_api_token: canvasTok.value.trim(),
          drive_rclone_remote: driveRemote.value.trim(),
          drive_root_folder: driveRoot.value.trim(),
          drive_track_folders: driveTrackFolders.value.trim(),
          local_llm_url: llmUrl.value.trim(),
          local_llm_model: llmModel.value.trim(),
          local_llm_fallbacks: llmFallbacks.value.trim(),
          local_llm_auto_route: llmRouteMode.value,
          local_llm_api_key: llmKey.value.trim(),
          llm_provider: currentProvider,
          local_llm_ctx: Number(llmCtx.value) || 32768,
      });
      integrations = res.status;
      render();
      close();
      await testConnections();
      void useRelayAI();
    } catch (err) {
      toast(`Could not save: ${(err as Error).message}`, "warn");
      btn.disabled = false; btn.textContent = "Save & Test";
    }
  } },
    h("p", { class: "connections-intro" }, "Bring your classes, messages, and study tools into one plan. Leave a secret blank to keep the value already saved."),
    serviceNav,
    h("div", { class: "connection-panels" },
      servicePanel("email", h("section", { class: "connection-card email" },
        h("div", { class: "connection-card-head" }, h("span", { class: "connection-icon" }, svg(ICON.mail)),
          h("div", null, h("h3", null, "Email"), h("p", null, "Read school updates and send messages."))),
        h("label", null, "Provider", prov),
        h("label", null, "Email address", emailUser),
        h("label", null, "App password", emailPass),
        h("label", null, "Only match these senders or subjects", emailFilters))),
      servicePanel("discord", h("section", { class: "connection-card discord" },
        h("div", { class: "connection-card-head" }, h("span", { class: "connection-icon" }, svg(ICON.chat)),
          h("div", null, h("h3", null, "Discord"), h("p", null, "Capture messages from selected channels."))),
        h("label", null, "Bot token", botToken),
        h("label", null, "Channel IDs", channels),
        h("label", null, "Webhook URL (optional)", webhook))),
      servicePanel("canvas", h("section", { class: "connection-card canvas" },
        h("div", { class: "connection-card-head" }, h("span", { class: "connection-icon" }, svg(ICON.school)),
          h("div", null, h("h3", null, "Canvas"), h("p", null, "Sync classes, assignments, and due dates."))),
        h("label", null, "Canvas URL", canvasUrl),
        h("label", null, "API token", canvasTok))),
      servicePanel("drive", h("section", { class: "connection-card drive" },
        h("div", { class: "connection-card-head" }, h("span", { class: "connection-icon" }, svg(ICON.download)),
          h("div", null, h("h3", null, "Google Drive"), h("p", null, "Two-way worksheet sync with your Drive folders (via rclone on the relay)."))),
        h("label", null, "rclone remote name", driveRemote),
        h("label", null, "Root folder ID (optional)", driveRoot),
        h("label", { class: "connection-full" }, "Track folders (KEY=<folder ID>, comma-separated)", driveTrackFolders),
        h("p", { class: "muted small" }, "Worksheets live in the Tasks → Worksheets tab. Leave these blank to keep the values already saved on the relay."))),
      servicePanel("ai", h("section", { class: "connection-card relay" },
        h("div", { class: "connection-card-head" }, h("span", { class: "connection-icon" }, svg(ICON.spark)),
          h("div", null, h("h3", null, "AI model provider"), h("p", null, "Choose where Study Relay sends AI requests. Each provider keeps its own saved key."))),
        providerNav,
        h("div", { class: "connection-fields" },
          h("label", { class: "connection-full" }, "OpenAI-compatible URL", llmUrl),
          h("label", null, "Primary Model ID", llmModel),
          h("label", { class: "connection-context" }, "Context length", llmCtx),
          h("label", { class: "connection-full" }, "Auto-routing mode (same API key)", llmRouteMode),
          h("label", { class: "connection-full" }, "Fallback / auto-route models (comma-separated, same API key)", llmFallbacks),
          h("div", { class: "connection-full model-pool-box" },
            h("small", { class: "muted" }, "Active model pool (click + Pool below to add models):"),
            modelPoolChips),
          h("label", { class: "connection-full" }, "API key", llmKey)),
        modelPresetList,
        freeModelCatalog,
        keyStatus,
        h("div", { class: "provider-note" }, "OpenRouter: use your OpenRouter key and an exact model ID from your OpenRouter account. Local Ollama does not need a key."),
        h("div", { class: "provider-note" }, "Persistent AI memory: up to 16 recent messages are stored in the relay-synced planner state. The latest 6 messages are sent to the selected model with each Ask request. Use Clear context in the activity panel to erase it.")))),
    h("div", { class: "connections-actions" },
      h("p", { class: "connections-security-note" }, svg(ICON.check), " Secrets are saved only on your relay server and never sent back to this browser."),
      h("div", { class: "row end" },
        btn("btn ghost", () => close() , "Cancel"),
        h("button", { type: "submit", class: "btn primary" }, "Save & Test"))),
  ), { wide: true, className: "connections-sheet", focusSelector: "#connection-tab-ai" });
}

async function openSetupWizard() {
  let step = 1;
  const presetsRes = await api<{ presets: { id: string; name: string; description: string; canvas_base_url?: string }[] }>("/api/presets").catch(() => ({ presets: [] }));
  const presetSel = h("select", null,
    ...(presetsRes.presets.length
      ? presetsRes.presets.map((p) => h("option", { value: p.id }, `${p.name}`))
      : [h("option", { value: "default" }, "Standard School (Generic)"), h("option", { value: "esuhsd" }, "East Side Union HSD (PHHS)")]));
  const sleepInp = h("input", { type: "time", value: store.state.rules.sleep_cutoff || "22:30" });
  const canvasUrl = h("input", { type: "url", value: "https://instructure.com", placeholder: "https://school.instructure.com" });
  presetSel.onchange = () => {
    const p = presetsRes.presets.find((x) => x.id === presetSel.value);
    if (p?.canvas_base_url) canvasUrl.value = p.canvas_base_url;
  };
  const canvasTok = h("input", { type: "password", placeholder: "Canvas API Token", autocomplete: "off" });
  const testOut = h("p", { class: "muted small" }, "");
  const saveCanvas = () => api("/api/integrations/config", { canvas_base_url: canvasUrl.value.trim(), canvas_api_token: canvasTok.value.trim() })
    .then(() => true, (e: Error) => { toast(`Couldn't save Canvas: ${e.message}`, "warn"); return false; });
  const testBtn = h("button", {
    type: "button",
    class: "btn ghost sm",
    onclick: async () => {
      testOut.textContent = "Testing Canvas…";
      if (!(await saveCanvas())) { testOut.textContent = "Not saved."; return; }
      const r = await api<Record<string, { ok: boolean; detail: string }>>("/api/integrations/test", {}).catch(() => null);
      const c = r?.canvas;
      testOut.textContent = c ? (c.ok ? `Connected: ${c.detail}` : `Error: ${c.detail}`) : "Could not reach server.";
    },
  }, "Test Connection");

  const body = h("div", { class: "stack" });
  const close = sheet("Welcome to Study Flow", body, { onClose: () => { try { localStorage.setItem("setup_done", "1"); } catch { /* noop */ } } });
  const draw = () => {
    if (step === 1) {
      body.replaceChildren(
        h("p", { class: "muted small" }, "Step 1 of 3 · School & Sleep Schedule"),
        h("label", null, "School preset", presetSel),
        h("label", null, "Sleep cutoff", sleepInp),
        h("div", { class: "row end" },
          btn("btn ghost", () => { localStorage.setItem("setup_done", "1"); close(); } , "Skip"),
          btn("btn primary", async () => {
            try { await api("/api/presets/apply", { id: presetSel.value }); }
            catch (e) { toast(`Couldn't apply the preset: ${(e as Error).message}`, "warn"); return; }
            store.update((st) => { const v = sleepInp.value; st.rules.sleep_cutoff = v && v >= "18:00" ? v : "22:30"; engine.replanInto(st); });
            step = 2; draw();
          } , "Next")));
    } else if (step === 2) {
      body.replaceChildren(
        h("p", { class: "muted small" }, "Step 2 of 3 · Connect Canvas"),
        h("label", null, "Canvas URL", canvasUrl),
        h("label", null, "Canvas API Token", canvasTok),
        h("div", { class: "row" }, testBtn, testOut),
        h("div", { class: "row end" },
          btn("btn ghost", () => { step = 1; draw(); } , "Back"),
          btn("btn primary", async () => {
            if (canvasTok.value.trim()) {
              if (!(await saveCanvas())) return;
            }
            step = 3; draw();
          } , "Next")));
    } else {
      body.replaceChildren(
        h("p", { class: "muted small" }, "Step 3 of 3 · Optional Integrations (Discord, Email, AI)"),
        h("p", { class: "small" }, "You can connect Discord, Gmail, or OpenRouter/Ollama anytime in Settings → Connections."),
        h("div", { class: "row wrap" },
          btn("btn ghost", () => { close(); void openConnections(); } , "Configure Discord / Email / AI…")),
        h("div", { class: "row end" },
          btn("btn primary", async () => {
            localStorage.setItem("setup_done", "1");
            close();
            await loadIntegrations();
  if (llm.status.state === "off") {
    // Every chat goes to the relay model when one is configured. A saved in-browser model is
    // only used if the relay is unreachable, so OpenRouter stays the default path.
    const saved = localStorage.getItem("llm_model");
    const tok = localStorage.getItem("relay_token") ?? "";
    void LLMClient.nativeStatus(tok).then(async (st) => {
      if (st.ok) {
        if (await llm.load(relayChoice(), { token: tok, thinking: localStorage.getItem("llm_thinking") !== "0" })) {
          void pingAI();
          return;
        }
      }
      // Relay unavailable: fall back to a saved in-browser model if it can run here.
      if (saved && relayChoice() === "native" && saved !== "native" && await LLMClient.supported()) {
        await llm.load(saved, { token: tok, thinking: localStorage.getItem("llm_thinking") !== "0" });
      } else if (!st.ok) {
        toast("Smart AI is offline right now, so the built-in helper will answer. Your plan still works.", "warn");
        if (st.error) console.warn("relay AI:", st.error);
      }
    });
  }
            if (integrations.canvas_server_token) void doCanvasSync();
          }, "Finish")));
    }
  };
  draw();
}

// ------------------------------------------------------------------ boot
document.documentElement.dataset.motion = localStorage.getItem("motion") === "off" ? "off" : "on";
let tokenHintShown = false;
/** True between Sign out (clearLocalSession) and the next successful sign-in's store.load():
 *  background pulls stay gated so the cleared session can't be resurrected (#529 #2 wiring). */
let sessionCleared = false;
void applyPairingHash(false);
store.subscribe(() => {
  manualBuilderRefresh?.();
  if (lastRenderedRevision === store.revision) renderChrome();
  else render();
});
engine.onTimer = () => render();
document.addEventListener("keydown", (e) => {
  if (e.key !== "/") return;
  const el = document.activeElement as HTMLElement | null;
  if (/INPUT|TEXTAREA|SELECT/.test(el?.tagName ?? "") || el?.isContentEditable) return;
  // Ignore while any sheet/modal is open (visible .sheet) or the focus overlay is up.
  const sheetEl = document.querySelector<HTMLElement>(".sheet");
  if (sheetEl && sheetEl.offsetParent !== null) return;
  if (document.querySelector(".focus")) return;
  if (document.querySelector(".voice")) return;
  e.preventDefault(); (document.getElementById("ask") as HTMLInputElement | null)?.focus();
});

(async () => {
  try { await store.load(); } finally { bootPending = false; render(); }
  engine.cfc = CfCScheduler.fromJSON(store.state.cfc);
  // NEVER replan from an unsynced/empty local copy: on a 401/403 (or before the first
  // successful pull) afterSync would mutate defaultState() into a pending local edit
  // and the blank schedule would look like "not mine". Wait for a real synced state.
  const authBlocked = isAuthErrorText(store.lastError) || (store.status !== "synced" && store.version === 0);
  if (!authBlocked) engine.afterSync(true); // fresh plan on every open (time has moved on)
  await loadIntegrations();
  if (llm.status.state === "off") {
    const saved = localStorage.getItem("llm_model");
    const tok = localStorage.getItem("relay_token") ?? "";
    void LLMClient.nativeStatus(tok).then(async (st) => {
      relayFallbackActive = !!st.fallback;
      if (st.ok && st.model) { relayModelName = st.model; renderModelChip(); }
      if (st.ok && (!saved || MODELS.find((m) => m.id === saved)?.backend === "native" || !(await LLMClient.supported()))) {
        if (await llm.load(relayChoice(), { token: tok, thinking: localStorage.getItem("llm_thinking") !== "0" })) void pingAI();
      } else if (!st.ok) {
        toast("Smart AI is offline right now, so the built-in helper will answer. Your plan still works.", "warn");
        if (st.error) console.warn("relay AI:", st.error);
      }
    });
  }
  // Setup wizard only for a genuinely new, synced, empty account — never over an
  // unauthenticated blank copy or an existing relay schedule.
  if (store.status === "synced" && !isAuthErrorText(store.lastError)
    && (location.pathname === "/setup" || (!integrations.canvas_server_token && !store.state.tasks.length && store.version <= 1 && !localStorage.getItem("setup_done")))) {
    void openSetupWizard();
  }
  if (!store.state.tasks.length && integrations.canvas_server_token) void doCanvasSync();
  else if (store.hasSynced && !isAuthErrorText(store.lastError)) void engine.estimateMissing();
  if (new URLSearchParams(location.search).get("open") === "class-notes") {
    history.replaceState(null, "", location.pathname + location.hash);
    openClassNotesModal();
  }
  void refreshGrades();
  void seedTrackDriveFolders(); // once per session: register the track Drive folders with the relay
  setInterval(async () => {
    if (sessionCleared) return; // signed out: never pull the cleared copy back (#529 #2)
    if (document.hidden && store.status === "synced") return; // an unsaved edit still retries in the background
    if (await store.pull()) engine.afterSync();
  }, 5000);
  setInterval(() => {
    // Same blank-schedule guard as boot: never replan an unauthenticated/never-synced copy.
    if (!store.hasSynced || isAuthErrorText(store.lastError)) return;
    engine.afterSync(); render();
  }, 60000); // close out passed blocks, refresh countdowns
  setInterval(() => { if (!document.hidden) void refreshGrades(); }, 120000); // Canvas auto sync every 2 min
  document.addEventListener("visibilitychange", async () => {
    if (document.hidden || sessionCleared) return;
    if (await store.pull()) engine.afterSync();
    void refreshGrades(); // a tab left open all day still picks up new Canvas work
  });
})();
render();
