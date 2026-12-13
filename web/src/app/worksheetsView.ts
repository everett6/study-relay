// XSS-safe DOM view helpers for Worksheets panel
// Uses ONLY document.createElement / textContent — NEVER innerHTML / outerHTML

import type { WorksheetItem, DriveFolderItem, DriveStatusInfo, CreateWorksheetInput, AssignWorksheetInput } from "./worksheetsApi";

/** Options for the main worksheets panel */
export interface WorksheetsPanelOpts {
  worksheets: WorksheetItem[];
  /** Unfiltered track names for the Track <select>. When omitted, tracks are
   *  derived from `worksheets` (which callers may have already filtered). */
  allTracks?: string[];
  folders: DriveFolderItem[];
  status?: DriveStatusInfo | null;
  lastSync?: string;
  query?: string;
  trackFilter?: string;
  busy?: boolean;
  onQueryChange: (q: string) => void;
  onTrackChange: (track: string) => void;
  onSync: () => void;
  onUpload: (file: File) => void;
  onOpenNew: () => void;
  onLinkFolder: () => void;
  onDownload: (w: WorksheetItem, format: "pdf" | "md" | "html" | "orig") => void;
  onEdit: (w: WorksheetItem) => void;
  onAssign: (w: WorksheetItem, opts: AssignWorksheetInput) => void;
  onDelete: (w: WorksheetItem) => void;
}

/** Options for the task worksheet bar */
export interface TaskWorksheetBarOpts {
  title: string;
  worksheetId?: string;
  downloadUrl?: string;
  driveUrl?: string;
  onDownload: (format?: string) => void;
}

/** Options for the worksheet editor form */
export interface WorksheetEditorFormOpts {
  initial?: Partial<WorksheetItem> & Partial<CreateWorksheetInput>;
  folders: DriveFolderItem[];
  defaultTrack?: string;
  onSubmit: (input: CreateWorksheetInput) => void;
  onCancel?: () => void;
}

// Drive folder ID regex for URL validation
const DRIVE_ID_REGEX = /^[A-Za-z0-9_-]{10,128}$/;
const DRIVE_URL_REGEX = /^https:\/\/(drive\.google\.com|docs\.google\.com)\//;

/** Safe helper to create an element with text content */
function el<K extends keyof HTMLElementTagNameMap>(tag: K, text?: string, className?: string): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  if (className) e.className = className;
  if (text !== undefined) e.textContent = text;
  return e;
}

/** Safe helper to create an anchor with validated external URL */
function safeLink(href: string, text: string, className?: string): HTMLAnchorElement {
  const a = document.createElement("a");
  a.href = href;
  a.textContent = text;
  a.target = "_blank";
  a.rel = "noopener noreferrer";
  if (className) a.className = className;
  return a;
}

/** Validate a Drive folder/file URL */
function isValidDriveUrl(url: string): boolean {
  if (!DRIVE_URL_REGEX.test(url)) return false;
  try {
    const u = new URL(url);
    return u.hostname === "drive.google.com" || u.hostname === "docs.google.com";
  } catch {
    return false;
  }
}

/** Format file size */
function formatSize(bytes?: number): string {
  if (!bytes || bytes < 0) return "";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/** Format date string */
function formatDate(dateStr?: string): string {
  if (!dateStr) return "";
  try {
    const d = new Date(dateStr);
    return d.toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric", hour: "2-digit", minute: "2-digit" });
  } catch {
    return dateStr;
  }
}

/** Get sync status badge class and text */
function getSyncStatus(status?: string): { className: string; text: string } {
  switch (status) {
    case "synced":
      return { className: "pill ok", text: "Synced" };
    case "pending":
      return { className: "pill warn", text: "Pending sync" };
    case "drive_only":
      return { className: "pill", text: "Drive only" };
    case "error":
      return { className: "pill danger", text: "Sync error" };
    default:
      return { className: "pill", text: "Local" };
  }
}

/** Get format pill */
function getFormatPill(format?: string): HTMLElement | null {
  if (!format) return null;
  const upper = format.toUpperCase();
  const pill = el("span", upper, "pill");
  if (upper === "PDF") pill.classList.add("violet");
  else if (upper === "MD" || upper === "MARKDOWN") pill.classList.add("blue");
  else if (upper === "HTML") pill.classList.add("green");
  return pill;
}

/** Get track/course badge */
function getTrackBadge(track?: string, course?: string): HTMLElement | null {
  const text = track || course;
  if (!text) return null;
  return el("span", text, "pill");
}

/** Render the main worksheets panel */
export function renderWorksheetsPanel(opts: WorksheetsPanelOpts): HTMLElement {
  const root = el("div", "", "stack");
  const { worksheets, folders, status, lastSync, query = "", trackFilter = "", busy = false } = opts;

  // ---- Header Card ----
  const headerCard = el("section", "", "card");
  const headerHead = el("div", "", "card-head");

  // Mode badge
  let modeText = "Local Vault";
  let modeClass = "pill";
  if (status) {
    if (status.read && status.write) {
      modeText = "Google Drive ↔ Study Flow";
      modeClass = "pill ok";
    } else if (status.read) {
      modeText = "Read-only (Drive)";
      modeClass = "pill warn";
    } else {
      modeText = "Local Vault";
      modeClass = "pill";
    }
  }
  const modeBadge = el("span", modeText, modeClass);

  // Last sync
  const syncInfo = el("div", "", "row wrap");
  if (lastSync) {
    syncInfo.append(el("span", `Last sync: ${formatDate(lastSync)}`, "muted small"));
  }

  // Action buttons row
  const actions = el("div", "", "row wrap");
  
  // Sync button
  const syncBtn = el("button", "", "btn primary");
  syncBtn.textContent = "Sync Drive";
  syncBtn.disabled = busy;
  syncBtn.onclick = opts.onSync;
  actions.append(syncBtn);

  // Hidden file input for upload
  const fileInput = el("input", "", "");
  fileInput.type = "file";
  fileInput.hidden = true;
  fileInput.accept = ".pdf,.md,.markdown,.txt,.html,.htm";
  fileInput.onchange = (e) => {
    const f = (e.target as HTMLInputElement).files?.[0];
    if (f) {
      opts.onUpload(f);
      (e.target as HTMLInputElement).value = "";
    }
  };
  actions.append(fileInput);

  // Upload button
  const uploadBtn = el("button", "", "btn ghost");
  uploadBtn.textContent = "+ Upload";
  uploadBtn.onclick = () => fileInput.click();
  actions.append(uploadBtn);

  // Link Folder button
  const linkFolderBtn = el("button", "", "btn ghost");
  linkFolderBtn.textContent = "+ Link Folder";
  linkFolderBtn.onclick = opts.onLinkFolder;
  actions.append(linkFolderBtn);

  // New Worksheet button
  const newBtn = el("button", "", "btn primary");
  newBtn.textContent = "+ New Worksheet";
  newBtn.onclick = opts.onOpenNew;
  actions.append(newBtn);

  headerHead.append(modeBadge, syncInfo, actions);
  headerCard.append(headerHead);
  root.append(headerCard);

  // ---- Connected Drive Folders Row ----
  if (folders.length > 0) {
    const foldersCard = el("section", "", "card");
    const foldersHead = el("div", "", "card-head");
    foldersHead.append(el("h3", "Connected Drive Folders"));
    foldersCard.append(foldersHead);

    const foldersRow = el("div", "", "chips");
    for (const f of folders) {
      const chip = el("span", "", "chip");
      chip.textContent = f.name;
      
      if (f.folder_id && DRIVE_ID_REGEX.test(f.folder_id)) {
        const url = `https://drive.google.com/drive/folders/${f.folder_id}`;
        if (isValidDriveUrl(url)) {
          const link = safeLink(url, "", "link");
          link.textContent = f.name;
          chip.replaceChildren(link);
        }
      }
      
      if (f.last_sync) {
        const syncTime = el("span", ` · ${formatDate(f.last_sync)}`, "muted small");
        chip.append(syncTime);
      }
      if (f.error) {
        const err = el("span", ` ⚠ ${f.error}`, "muted small");
        err.style.color = "var(--danger)";
        chip.append(err);
      }
      foldersRow.append(chip);
    }
    foldersCard.append(foldersRow);
    root.append(foldersCard);
  }

  // ---- Search & Track Filter Bar ----
  const filterCard = el("section", "", "card");
  const filterRow = el("div", "", "row wrap");
  
  // Search input
  const searchLabel = el("label", "", "field");
  searchLabel.textContent = "Search";
  const searchInput = el("input", "", "");
  searchInput.type = "search";
  searchInput.placeholder = "Filter worksheets…";
  searchInput.value = query;
  searchInput.oninput = (e) => opts.onQueryChange((e.target as HTMLInputElement).value);
  searchLabel.append(searchInput);
  filterRow.append(searchLabel);

  // Track filter
  const trackLabel = el("label", "", "field");
  trackLabel.textContent = "Track";
  const trackSelect = el("select", "", "");
  const allTracksOpt = el("option", "All tracks", "");
  allTracksOpt.value = "";
  trackSelect.append(allTracksOpt);
  const tracks = [...new Set([
    ...(opts.allTracks ?? []),
    ...worksheets.map(w => w.track).filter(Boolean) as string[],
    ...(trackFilter ? [trackFilter] : []),
  ])].filter(Boolean);
  for (const t of tracks) {
    const opt = el("option", t, "");
    opt.value = t;
    trackSelect.append(opt);
  }
  trackSelect.value = trackFilter;
  trackSelect.onchange = (e) => opts.onTrackChange((e.target as HTMLSelectElement).value);
  trackLabel.append(trackSelect);
  filterRow.append(trackLabel);

  filterCard.append(filterRow);
  root.append(filterCard);

  // ---- Worksheet List ----
  const listCard = el("section", "", "card");
  const listHead = el("div", "", "card-head");
  listHead.append(el("h3", `Worksheets (${worksheets.length})`));
  listCard.append(listHead);

  if (worksheets.length === 0) {
    const empty = el("div", "", "empty-state");
    const emptyIcon = el("div", "", "empty-icon");
    const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    svg.setAttribute("viewBox", "0 0 24 24");
    svg.setAttribute("width", "26");
    svg.setAttribute("height", "26");
    // Build SVG using createElementNS to avoid innerHTML
    const path = document.createElementNS("http://www.w3.org/2000/svg", "path");
    path.setAttribute("d", "M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z");
    const polyline = document.createElementNS("http://www.w3.org/2000/svg", "polyline");
    polyline.setAttribute("points", "14 2 14 8 20 8");
    const line1 = document.createElementNS("http://www.w3.org/2000/svg", "line");
    line1.setAttribute("x1", "16");
    line1.setAttribute("y1", "13");
    line1.setAttribute("x2", "8");
    line1.setAttribute("y2", "13");
    const line2 = document.createElementNS("http://www.w3.org/2000/svg", "line");
    line2.setAttribute("x1", "16");
    line2.setAttribute("y1", "17");
    line2.setAttribute("x2", "8");
    line2.setAttribute("y2", "17");
    const line3 = document.createElementNS("http://www.w3.org/2000/svg", "line");
    line3.setAttribute("x1", "10");
    line3.setAttribute("y1", "9");
    line3.setAttribute("x2", "8");
    line3.setAttribute("y2", "9");
    svg.append(path, polyline, line1, line2, line3);
    emptyIcon.append(svg);
    empty.append(
      emptyIcon,
      el("h2", "No worksheets yet"),
      el("p", "Upload a file, link a Drive folder, or create a new worksheet to get started.")
    );
    listCard.append(empty);
  } else {
    const list = el("div", "", "stack");
    for (const w of worksheets) {
      const card = renderWorksheetCard(w, opts);
      list.append(card);
    }
    listCard.append(list);
  }

  root.append(listCard);
  return root;
}

/** Render a single worksheet card */
function renderWorksheetCard(w: WorksheetItem, opts: WorksheetsPanelOpts): HTMLElement {
  const card = el("section", "", "card");
  card.style.borderLeft = "4px solid var(--accent)";

  // Header row: title + format + track
  const head = el("div", "", "row wrap");
  
  const title = el("h3", w.title, "");
  title.style.flex = "1";
  title.style.minWidth = "0";
  head.append(title);

  const meta = el("div", "", "row wrap");
  meta.style.flex = "1";
  meta.style.justifyContent = "flex-end";
  meta.style.gap = "8px";

  // Format pill
  const fmtPill = getFormatPill(w.format);
  if (fmtPill) meta.append(fmtPill);

  // Track badge
  const trackBadge = getTrackBadge(w.track, w.course);
  if (trackBadge) meta.append(trackBadge);

  // Sync status badge
  const syncStatus = getSyncStatus(w.sync_status);
  const statusBadge = el("span", syncStatus.text, syncStatus.className);
  meta.append(statusBadge);

  head.append(meta);
  card.append(head);

  // Subtitle
  if (w.subtitle) {
    card.append(el("p", w.subtitle, "muted small"));
  }

  // Info row: size, updated
  const infoRow = el("div", "", "row wrap");
  infoRow.style.gap = "16px";
  infoRow.style.fontSize = "0.85rem";
  infoRow.style.color = "var(--muted)";

  if (w.size_bytes) {
    infoRow.append(el("span", `Size: ${formatSize(w.size_bytes)}`));
  }
  if (w.updated_at) {
    infoRow.append(el("span", `Updated: ${formatDate(w.updated_at)}`));
  }
  if (w.drive_mod_time) {
    infoRow.append(el("span", `Drive: ${formatDate(w.drive_mod_time)}`));
  }
  card.append(infoRow);

  // Actions row
  const actions = el("div", "", "row wrap");
  actions.style.gap = "8px";
  actions.style.marginTop = "12px";

  // Download buttons
  if (w.has_pdf || w.format?.toLowerCase() === "pdf" || w.mime_type?.includes("pdf")) {
    const dlPdf = el("button", "Download PDF", "btn ghost sm");
    dlPdf.onclick = () => opts.onDownload(w, "pdf");
    actions.append(dlPdf);
  }
  if (w.has_md) {
    const dlMd = el("button", "MD", "btn ghost sm");
    dlMd.onclick = () => opts.onDownload(w, "md");
    actions.append(dlMd);
  }
  if (w.has_html) {
    const dlHtml = el("button", "HTML", "btn ghost sm");
    dlHtml.onclick = () => opts.onDownload(w, "html");
    actions.append(dlHtml);
  }
  // Generic download for other formats
  if (!w.has_pdf && !w.has_md && !w.has_html && (w.drive_file_id || w.download_url || w.local_ext)) {
    const dlOrig = el("button", "Download", "btn ghost sm");
    dlOrig.onclick = () => opts.onDownload(w, "orig");
    actions.append(dlOrig);
  }

  // Drive link
  if (w.drive_url && isValidDriveUrl(w.drive_url)) {
    const driveLink = safeLink(w.drive_url, "Drive", "btn ghost sm");
    actions.append(driveLink);
  }

  // Edit button (when editable)
  const editable = !!(w.content || w.has_md || (w.problems && w.problems.length > 0));
  if (editable) {
    const editBtn = el("button", "Edit", "btn ghost sm");
    editBtn.onclick = () => opts.onEdit(w);
    actions.append(editBtn);
  }

  // Assign / Assigned
  if (w.assigned_task_id) {
    const assigned = el("span", "Assigned ✓", "pill ok");
    actions.append(assigned);
  } else if (editable) {
    // Inline assign form
    const assignWrap = el("div", "", "row wrap");
    assignWrap.style.gap = "8px";
    assignWrap.style.alignItems = "center";
    assignWrap.style.flexWrap = "wrap";

    const dueInput = el("input", "", "");
    dueInput.type = "datetime-local";
    dueInput.placeholder = "Due date";
    dueInput.style.width = "180px";
    assignWrap.append(dueInput);

    const minInput = el("input", "", "");
    minInput.type = "number";
    minInput.placeholder = "Est. minutes";
    minInput.min = "5";
    minInput.max = "480";
    minInput.step = "5";
    minInput.style.width = "120px";
    assignWrap.append(minInput);

    const assignBtn = el("button", "Assign Task", "btn sm");
    assignBtn.onclick = () => {
      const due = dueInput.value || undefined;
      const parsedMinutes = minInput.value.trim() === "" ? undefined : Number(minInput.value);
      const minutes = parsedMinutes !== undefined && Number.isFinite(parsedMinutes) ? parsedMinutes : undefined;
      if (!due && minutes === undefined) {
        assignWrap.querySelectorAll('[role="alert"]').forEach((n) => n.remove());
        const warn = el("span", "Add a due date or estimated minutes first.", "muted small");
        warn.setAttribute("role", "alert");
        assignWrap.append(warn);
        dueInput.focus();
        return;
      }
      opts.onAssign(w, {
        due_at: due,
        estimated_minutes: minutes,
        cognitive_load: 3,
      });
    };
    assignWrap.append(assignBtn);

    actions.append(assignWrap);
  }

  // Remove button
  const removeBtn = el("button", "Remove", "btn danger sm");
  removeBtn.onclick = () => opts.onDelete(w);
  actions.append(removeBtn);

  card.append(actions);
  return card;
}

/** Render the compact task worksheet bar */
export function renderTaskWorksheetBar(opts: TaskWorksheetBarOpts): HTMLElement | null {
  const { title, worksheetId, downloadUrl, driveUrl, onDownload } = opts;
  
  if (!worksheetId && !downloadUrl && !driveUrl) {
    return null;
  }

  const bar = el("div", "", "row wrap");
  bar.style.gap = "12px";
  bar.style.alignItems = "center";
  bar.style.padding = "12px 16px";
  bar.style.background = "color-mix(in srgb, var(--accent) 6%, var(--card))";
  bar.style.borderRadius = "12px";
  bar.style.border = "1px solid color-mix(in srgb, var(--accent) 18%, transparent)";

  const label = el("span", `Worksheet: ${title}`, "small");
  label.style.fontWeight = "600";
  bar.append(label);

  if (worksheetId || downloadUrl) {
    const dlBtn = el("button", "Download Worksheet", "btn primary sm");
    dlBtn.onclick = () => onDownload("pdf");
    bar.append(dlBtn);
  }

  if (driveUrl && isValidDriveUrl(driveUrl)) {
    const driveLink = safeLink(driveUrl, "Open in Drive", "btn ghost sm");
    bar.append(driveLink);
  }

  return bar;
}

/** Render the worksheet editor form */
export function renderWorksheetEditorForm(opts: WorksheetEditorFormOpts): HTMLElement {
  const { initial = {}, folders, defaultTrack = "", onSubmit, onCancel } = opts;
  
  const form = el("form", "", "stack");
  form.style.gap = "16px";

  // Title
  const titleLabel = el("label", "", "field");
  titleLabel.textContent = "Title *";
  const titleInput = el("input", "", "");
  titleInput.type = "text";
  titleInput.required = true;
  titleInput.value = initial.title || "";
  titleInput.placeholder = "Worksheet title";
  titleLabel.append(titleInput);
  form.append(titleLabel);

  // Course
  const courseLabel = el("label", "", "field");
  courseLabel.textContent = "Course";
  const courseInput = el("input", "", "");
  courseInput.type = "text";
  courseInput.value = initial.course || "";
  courseInput.placeholder = "e.g., AP Physics, Calculus BC";
  courseLabel.append(courseInput);
  form.append(courseLabel);

  // Folder / Track selector
  const folderLabel = el("label", "", "field");
  folderLabel.textContent = "Folder / Track";
  const folderSelect = el("select", "", "");
  const selectFolderOpt = el("option", "Select folder (optional)", "");
  selectFolderOpt.value = "";
  folderSelect.append(selectFolderOpt);
  for (const f of folders) {
    const opt = el("option", f.name, "");
    opt.value = f.folder_id;
    folderSelect.append(opt);
  }
  // Add track options
  const tracks = ["USAAIO", "PHYSICS", "AIME", "RESEARCH", "ACT"];
  for (const t of tracks) {
    const opt = el("option", `${t} (track)`, "");
    opt.value = `track:${t}`;
    folderSelect.append(opt);
  }
  if (defaultTrack) {
    folderSelect.value = `track:${defaultTrack}`;
  } else if (initial.track) {
    folderSelect.value = `track:${initial.track}`;
  } else if (initial.drive_folder_id) {
    folderSelect.value = initial.drive_folder_id;
  }
  folderLabel.append(folderSelect);
  form.append(folderLabel);

  // Subtitle
  const subtitleLabel = el("label", "", "field");
  subtitleLabel.textContent = "Subtitle";
  const subtitleInput = el("input", "", "");
  subtitleInput.type = "text";
  subtitleInput.value = initial.subtitle || "";
  subtitleInput.placeholder = "Brief description";
  subtitleLabel.append(subtitleInput);
  form.append(subtitleLabel);

  // Problems / Markdown content
  const contentLabel = el("label", "", "field");
  contentLabel.textContent = "Problems / Markdown Content";
  const contentTextarea = el("textarea", "", "");
  contentTextarea.rows = 12;
  contentTextarea.placeholder = `Enter problems as numbered list or full Markdown:

1. Problem statement
   Hint: optional hint
   Answer: optional answer
   Points: optional points

2. Next problem...

Or write full Markdown with headings, code blocks, math ($$...$$), etc.`;
  contentTextarea.value = initial.content || "";
  contentLabel.append(contentTextarea);
  form.append(contentLabel);

  // Helper text
  const helper = el("p", "Use \"1. Problem\" lines for auto-parsing, or write full Markdown. Problems are extracted for the problem bank.", "muted small");
  form.append(helper);

  // Checkboxes row
  const checkboxes = el("div", "", "row wrap");
  checkboxes.style.gap = "16px";

  // Sync to Drive checkbox
  const syncLabel = el("label", "", "check");
  const syncCheckbox = el("input", "", "");
  syncCheckbox.type = "checkbox";
  syncCheckbox.checked = initial.push_to_drive ?? true;
  syncLabel.append(syncCheckbox, el("span", "Copy/sync to Google Drive folder"));
  checkboxes.append(syncLabel);

  // Assign as task checkbox
  const assignLabel = el("label", "", "check");
  const assignCheckbox = el("input", "", "");
  assignCheckbox.type = "checkbox";
  assignLabel.append(assignCheckbox, el("span", "Assign & schedule as Study Flow task"));
  checkboxes.append(assignLabel);

  form.append(checkboxes);

  // Due date & estimated minutes (shown when assign is checked)
  const assignDetails = el("div", "", "row wrap");
  assignDetails.style.gap = "12px";
  assignDetails.hidden = true;

  const dueLabel = el("label", "", "field");
  dueLabel.textContent = "Due Date";
  const dueInput = el("input", "", "");
  dueInput.type = "datetime-local";
  dueInput.value = initial.due_at ? initial.due_at.slice(0, 16) : "";
  dueLabel.append(dueInput);
  assignDetails.append(dueLabel);

  const minutesLabel = el("label", "", "field");
  minutesLabel.textContent = "Est. Minutes";
  const minutesInput = el("input", "", "");
  minutesInput.type = "number";
  minutesInput.min = "5";
  minutesInput.max = "480";
  minutesInput.step = "5";
  minutesInput.value = String(initial.estimated_minutes || 30);
  minutesLabel.append(minutesInput);
  assignDetails.append(minutesLabel);

  form.append(assignDetails);

  assignCheckbox.onchange = () => {
    assignDetails.hidden = !assignCheckbox.checked;
  };

  // Submit / Cancel buttons
  const btnRow = el("div", "", "row end");
  btnRow.style.marginTop = "8px";

  if (onCancel) {
    const cancelBtn = el("button", "Cancel", "btn ghost");
    cancelBtn.type = "button";
    cancelBtn.onclick = onCancel;
    btnRow.append(cancelBtn);
  }

  const submitBtn = el("button", initial.id ? "Save" : "Create", "btn primary");
  submitBtn.type = "submit";
  btnRow.append(submitBtn);

  form.append(btnRow);

  form.onsubmit = (e) => {
    e.preventDefault();
    const folderValue = folderSelect.value;
    let folder_id: string | undefined;
    let track: string | undefined;
    
    if (folderValue.startsWith("track:")) {
      track = folderValue.slice(6);
    } else if (folderValue) {
      folder_id = folderValue;
    }

    const parsedMinutes = assignCheckbox.checked ? Number(minutesInput.value) : undefined;
    const estimated_minutes = parsedMinutes !== undefined && Number.isFinite(parsedMinutes) && minutesInput.value.trim() !== ""
      ? parsedMinutes
      : undefined;
    const input: CreateWorksheetInput = {
      id: initial.id,
      title: titleInput.value.trim(),
      course: courseInput.value.trim() || undefined,
      track,
      subtitle: subtitleInput.value.trim() || undefined,
      content: contentTextarea.value.trim() || undefined,
      folder_id,
      push_to_drive: syncCheckbox.checked,
      assign_task: assignCheckbox.checked,
      due_at: assignCheckbox.checked && dueInput.value ? dueInput.value + ":00" : undefined,
      estimated_minutes,
      cognitive_load: assignCheckbox.checked ? 3 : undefined,
    };

    if (!input.title) {
      titleInput.focus();
      return;
    }

    onSubmit(input);
  };

  return form;
}