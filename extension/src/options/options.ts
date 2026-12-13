import {
  browserDisplayName,
  categoryLabel,
  clear,
  el,
  emptyInsights,
  fetchPopupState,
  formatMinutes,
  formatSyncAgo,
  modeLabel,
  openSafeRelayUrl,
  parseDomainList,
  parseSafeRelayUrl,
  sendExtMessage,
  svgIcon,
} from "../shared/dom";
import type {
  BrowserInsights,
  DomainInsightItem,
  FocusMode,
  PopupStateResponse,
} from "../shared/types";

const browserBadgeEl = document.getElementById("browser-badge") as HTMLElement;
const syncStatusBadgeEl = document.getElementById("sync-status-badge") as HTMLElement;
const headerSyncBtn = document.getElementById("header-sync-btn") as HTMLButtonElement;
const headerOpenFlowBtn = document.getElementById("header-open-flow-btn") as HTMLButtonElement;

const relayForm = document.getElementById("relay-form") as HTMLFormElement;
const relayUrlInput = document.getElementById("relay-url-input") as HTMLInputElement;
const relayTokenInput = document.getElementById("relay-token-input") as HTMLInputElement;
const syncEnabledInput = document.getElementById("sync-enabled-input") as HTMLInputElement;
const relayFeedbackEl = document.getElementById("relay-feedback") as HTMLElement;
const saveSyncBtn = document.getElementById("save-sync-btn") as HTMLButtonElement;
const testConnBtn = document.getElementById("test-conn-btn") as HTMLButtonElement;

const rulesForm = document.getElementById("rules-form") as HTMLFormElement;
const guardModeBadgeEl = document.getElementById("guard-mode-badge") as HTMLElement;
const defaultModeSelect = document.getElementById("default-mode-select") as HTMLSelectElement;
const blockYtShortsInput = document.getElementById("block-yt-shorts-input") as HTMLInputElement;
const blockYtAllInput = document.getElementById("block-yt-all-input") as HTMLInputElement;
const blocklistInput = document.getElementById("blocklist-input") as HTMLTextAreaElement;
const allowlistInput = document.getElementById("allowlist-input") as HTMLTextAreaElement;
const ignoredInput = document.getElementById("ignored-input") as HTMLTextAreaElement;
const blocklistChipsEl = document.getElementById("blocklist-chips") as HTMLElement;
const allowlistChipsEl = document.getElementById("allowlist-chips") as HTMLElement;
const ignoredChipsEl = document.getElementById("ignored-chips") as HTMLElement;
const rulesFeedbackEl = document.getElementById("rules-feedback") as HTMLElement;
const saveRulesBtn = document.getElementById("save-rules-btn") as HTMLButtonElement;

const clearControlsEl = document.getElementById("clear-controls") as HTMLElement;
const analyticsFeedbackEl = document.getElementById("analytics-feedback") as HTMLElement;
const kpiGridEl = document.getElementById("kpi-grid") as HTMLElement;
const domainsGridEl = document.getElementById("domains-grid") as HTMLElement;
const peakHoursSummaryEl = document.getElementById("peak-hours-summary") as HTMLElement;
const hourlyChartEl = document.getElementById("hourly-chart") as HTMLElement;
const insightsListEl = document.getElementById("insights-list") as HTMLElement;

let state: PopupStateResponse | null = null;
let formHydrated = false;
let clearConfirmArmed = false;
// Dirty tracking for relay inputs: once the user edits relayUrl/relayToken,
// refreshState/hydrateForms must not overwrite their in-progress edits.
let relayUrlDirty = false;
let relayTokenDirty = false;
let lastHydratedRelayUrl = "";
let lastHydratedRelayToken = "";
let tokenFetchedOnce = false;

function resetRelayDirtyTracking(hydratedUrl: string, hydratedToken: string): void {
  relayUrlDirty = false;
  relayTokenDirty = false;
  lastHydratedRelayUrl = hydratedUrl;
  lastHydratedRelayToken = hydratedToken;
}

function showNotice(
  target: HTMLElement,
  tone: "ok" | "warn" | "danger" | "info",
  text: string
): void {
  target.className = `notice notice-${tone}`;
  target.textContent = text;
  target.hidden = false;
}

function hideNotice(target: HTMLElement): void {
  target.hidden = true;
}

function renderChipPreview(
  textarea: HTMLTextAreaElement,
  container: HTMLElement,
  variantClass: string
): void {
  clear(container);
  const { domains } = parseDomainList(textarea.value);
  if (domains.length === 0) return;

  for (const domain of domains) {
    container.append(
      el(
        "span",
        { class: `domain-chip-pill ${variantClass}` },
        el("span", { class: "mono" }, domain),
        el(
          "button",
          {
            type: "button",
            class: "chip-remove-btn",
            title: `Remove ${domain}`,
            "aria-label": `Remove ${domain}`,
            onClick: () => {
              const remaining = parseDomainList(textarea.value).domains.filter(
                (d) => d !== domain
              );
              textarea.value = remaining.join("\n");
              renderChipPreview(textarea, container, variantClass);
            },
          },
          "×"
        )
      )
    );
  }
}

function hydrateForms(next: PopupStateResponse, force = false): void {
  const isInitialHydrate = !formHydrated;
  if (formHydrated && !force) return;
  formHydrated = true;

  const nextRelayUrl = next.settings.relayUrl || "http://localhost:8000";
  const nextRelayToken = next.settings.relayToken || "";

  // Preserve dirty relay inputs on refresh: never overwrite an input the
  // user edited since the last hydrate (dirty flag / value differs from the
  // last hydrated value) or is currently focused on. Later refreshes arrive
  // with relayToken:"" (includeToken:false), so an empty token must never
  // clobber the token field.
  const urlUntouched =
    !relayUrlDirty &&
    document.activeElement !== relayUrlInput &&
    relayUrlInput.value === lastHydratedRelayUrl;
  const tokenUntouched =
    !relayTokenDirty &&
    document.activeElement !== relayTokenInput &&
    relayTokenInput.value === lastHydratedRelayToken;
  // Post-save force refresh: the input holds exactly what was just saved
  // (possibly un-normalized), so adopting the saved value is safe.
  const urlMatchesSaved =
    parseSafeRelayUrl(relayUrlInput.value) === parseSafeRelayUrl(nextRelayUrl);

  if (isInitialHydrate) {
    relayUrlInput.value = nextRelayUrl;
    relayTokenInput.value = nextRelayToken;
    lastHydratedRelayUrl = nextRelayUrl;
    lastHydratedRelayToken = nextRelayToken;
    relayUrlDirty = false;
    relayTokenDirty = false;
  } else {
    if ((urlUntouched || urlMatchesSaved) && document.activeElement !== relayUrlInput) {
      relayUrlInput.value = nextRelayUrl;
      lastHydratedRelayUrl = nextRelayUrl;
      relayUrlDirty = false;
    }
    if (nextRelayToken) {
      if (tokenUntouched && document.activeElement !== relayTokenInput) {
        relayTokenInput.value = nextRelayToken;
        lastHydratedRelayToken = nextRelayToken;
        relayTokenDirty = false;
      }
    } else {
      // Token was just saved from the input itself; adopt its current value.
      lastHydratedRelayToken = relayTokenInput.value;
      relayTokenDirty = false;
    }
  }
  syncEnabledInput.checked = Boolean(next.settings.syncEnabled);

  defaultModeSelect.value = next.settings.mode;
  blockYtShortsInput.checked = Boolean(next.settings.blockYTShorts);
  blockYtAllInput.checked = Boolean(next.settings.blockYouTubeAll);

  blocklistInput.value = (next.settings.customBlocklist ?? []).join("\n");
  allowlistInput.value = (next.settings.customAllowlist ?? []).join("\n");
  ignoredInput.value = (next.settings.ignoredDomains ?? []).join("\n");

  renderChipPreview(blocklistInput, blocklistChipsEl, "is-block");
  renderChipPreview(allowlistInput, allowlistChipsEl, "is-allow");
  renderChipPreview(ignoredInput, ignoredChipsEl, "");
}

function renderHeader(next: PopupStateResponse): void {
  browserBadgeEl.textContent = browserDisplayName(next.browser);
  guardModeBadgeEl.textContent = modeLabel(next.settings.mode);

  if (next.lastSyncError) {
    syncStatusBadgeEl.className = "badge badge-danger";
    syncStatusBadgeEl.textContent = "Sync Error";
    syncStatusBadgeEl.title = next.lastSyncError;
  } else if (next.lastSyncAtMs > 0) {
    syncStatusBadgeEl.className = "badge badge-ok";
    syncStatusBadgeEl.textContent = formatSyncAgo(next.lastSyncAtMs);
    syncStatusBadgeEl.title = new Date(next.lastSyncAtMs).toLocaleString();
  } else {
    syncStatusBadgeEl.className = "badge badge-muted";
    syncStatusBadgeEl.textContent = "Not synced yet";
    syncStatusBadgeEl.title = "";
  }
}

function scoreColorClass(score: number | null): string {
  if (score === null) return "kpi-value";
  if (score >= 80) return "kpi-value is-ok";
  if (score >= 55) return "kpi-value is-warn";
  return "kpi-value is-danger";
}

function renderKpis(insights: BrowserInsights): void {
  clear(kpiGridEl);

  const todayScore = insights.today_focus_score;
  const weekScore = insights.week_focus_score;

  kpiGridEl.append(
    el(
      "div",
      { class: "kpi-card" },
      el("span", { class: "kpi-label" }, "Today's Focus Score"),
      el(
        "span",
        { class: scoreColorClass(todayScore) },
        todayScore !== null ? `${todayScore}%` : "—"
      ),
      el(
        "span",
        { class: "kpi-sub" },
        `Study ${formatMinutes(insights.today_study_min)} · Dist ${formatMinutes(insights.today_distraction_min)}`
      )
    ),
    el(
      "div",
      { class: "kpi-card" },
      el("span", { class: "kpi-label" }, "7-Day Focus Score"),
      el(
        "span",
        { class: scoreColorClass(weekScore) },
        weekScore !== null ? `${weekScore}%` : "—"
      ),
      el(
        "span",
        { class: "kpi-sub" },
        `Study ${formatMinutes(insights.week_study_min)} · Dist ${formatMinutes(insights.week_distraction_min)}`
      )
    ),
    el(
      "div",
      { class: "kpi-card" },
      el("span", { class: "kpi-label" }, "Distractions Blocked"),
      el("span", { class: "kpi-value is-accent" }, String(insights.blocked_today ?? 0)),
      el(
        "span",
        { class: "kpi-sub" },
        `${insights.blocked_week ?? 0} blocked in last 7 days`
      )
    ),
    el(
      "div",
      { class: "kpi-card" },
      el("span", { class: "kpi-label" }, "5-Min Study Passes"),
      el("span", { class: "kpi-value" }, String(insights.bypasses_today ?? 0)),
      el(
        "span",
        { class: "kpi-sub" },
        `${insights.bypasses_week ?? 0} passes in last 7 days`
      )
    )
  );
}

function buildDomainPanel(
  title: string,
  badgeText: string,
  badgeCls: string,
  items: DomainInsightItem[],
  barKind: "study" | "distraction",
  emptyText: string
): HTMLElement {
  const maxMin = Math.max(1, ...items.map((item) => item.minutes));

  return el(
    "div",
    { class: "domain-panel" },
    el(
      "div",
      { class: "domain-panel-head" },
      el("h3", { class: "subsection-heading" }, title),
      el("span", { class: `badge ${badgeCls}` }, badgeText)
    ),
    items.length === 0
      ? el("p", { class: "small muted" }, emptyText)
      : el(
          "div",
          { class: "domain-bar-list" },
          items.slice(0, 6).map((item) => {
            const pct = Math.max(4, Math.round((item.minutes / maxMin) * 100));
            return el(
              "div",
              { class: "domain-bar-item" },
              el(
                "div",
                { class: "domain-bar-meta" },
                el(
                  "span",
                  { class: "domain-bar-name mono", title: item.domain },
                  item.domain
                ),
                el(
                  "span",
                  { class: "small muted" },
                  item.category && barKind === "study"
                    ? `${categoryLabel(item.category)} · ${formatMinutes(item.minutes)}`
                    : item.blocked && item.blocked > 0
                      ? `${formatMinutes(item.minutes)} · ${item.blocked} blocked`
                      : formatMinutes(item.minutes)
                )
              ),
              el(
                "div",
                { class: "domain-bar-track" },
                el("div", {
                  class: `domain-bar-fill ${barKind}`,
                  style: { width: `${pct}%` },
                })
              )
            );
          })
        )
  );
}

function renderDomainPanels(insights: BrowserInsights): void {
  clear(domainsGridEl);
  domainsGridEl.append(
    buildDomainPanel(
      "Top Study Domains",
      `${formatMinutes(insights.week_study_min)} / 7d`,
      "badge-ok",
      insights.top_study_domains ?? [],
      "study",
      "No study, research, or reference domains recorded yet."
    ),
    buildDomainPanel(
      "Top Distraction Domains",
      `${formatMinutes(insights.week_distraction_min)} / 7d`,
      "badge-danger",
      insights.top_distraction_domains ?? [],
      "distraction",
      "No distraction sites recorded in the past 7 days."
    )
  );
}

function formatHourLabel(hour: number): string {
  return `${String(hour).padStart(2, "0")}:00`;
}

function renderHourlyChart(insights: BrowserInsights): void {
  clear(hourlyChartEl);

  const studyHours = insights.hourly_study_min ?? [];
  const distHours = insights.hourly_distraction_min ?? [];
  const peakFocus = new Set(insights.peak_focus_hours ?? []);
  const peakDist = new Set(insights.peak_distraction_hours ?? []);

  const focusList = (insights.peak_focus_hours ?? []).map(formatHourLabel);
  const distList = (insights.peak_distraction_hours ?? []).map(formatHourLabel);
  peakHoursSummaryEl.textContent = `Peak focus: ${focusList.length > 0 ? focusList.join(", ") : "—"} · Peak distraction: ${distList.length > 0 ? distList.join(", ") : "—"}`;

  let maxVal = 10;
  for (let h = 0; h < 24; h++) {
    maxVal = Math.max(maxVal, studyHours[h] ?? 0, distHours[h] ?? 0);
  }

  for (let h = 0; h < 24; h++) {
    const studyMin = Math.max(0, studyHours[h] ?? 0);
    const distMin = Math.max(0, distHours[h] ?? 0);
    const studyPct = studyMin > 0 ? Math.max(6, Math.round((studyMin / maxVal) * 100)) : 2;
    const distPct = distMin > 0 ? Math.max(6, Math.round((distMin / maxVal) * 100)) : 2;

    const colClasses = ["hour-col"];
    if (peakFocus.has(h)) colClasses.push("is-peak-focus");
    if (peakDist.has(h)) colClasses.push("is-peak-dist");

    const tags: string[] = [];
    if (peakFocus.has(h)) tags.push("Peak focus");
    if (peakDist.has(h)) tags.push("Peak distraction");
    const suffix = tags.length > 0 ? ` (${tags.join(", ")})` : "";
    const tooltip = `${formatHourLabel(h)} — Study: ${formatMinutes(studyMin)}, Distraction: ${formatMinutes(distMin)}${suffix}`;

    hourlyChartEl.append(
      el(
        "div",
        { class: colClasses.join(" "), title: tooltip },
        el(
          "div",
          { class: "hour-bars" },
          el("div", {
            class: studyMin > 0 ? "hour-bar study" : "hour-bar study is-zero",
            style: { height: `${studyPct}%` },
          }),
          el("div", {
            class: distMin > 0 ? "hour-bar dist" : "hour-bar dist is-zero",
            style: { height: `${distPct}%` },
          })
        ),
        el("span", { class: "hour-label" }, String(h).padStart(2, "0"))
      )
    );
  }
}

function renderInsightsBullets(insights: BrowserInsights): void {
  clear(insightsListEl);
  const bullets = insights.insights ?? [];
  if (bullets.length === 0) {
    insightsListEl.append(
      el(
        "li",
        { class: "muted" },
        "Keep Study Flow Focus enabled as you study to generate personalized focus patterns."
      )
    );
    return;
  }
  for (const line of bullets) {
    insightsListEl.append(el("li", null, line));
  }
}

function renderClearControls(): void {
  clear(clearControlsEl);
  if (!clearConfirmArmed) {
    clearControlsEl.append(
      el(
        "button",
        {
          type: "button",
          id: "clear-data-btn",
          class: "btn btn-sm btn-danger",
          onClick: () => {
            clearConfirmArmed = true;
            renderClearControls();
          },
        },
        svgIcon("trash", 13),
        "Clear Local Analytics"
      )
    );
    return;
  }

  clearControlsEl.append(
    el(
      "button",
      {
        type: "button",
        class: "btn btn-sm btn-danger-solid",
        onClick: () => void handleClearLocalData(),
      },
      "Confirm Clear Local Data"
    ),
    el(
      "button",
      {
        type: "button",
        class: "btn btn-sm",
        onClick: () => {
          clearConfirmArmed = false;
          renderClearControls();
        },
      },
      "Cancel"
    )
  );
}

function renderAnalytics(insights: BrowserInsights): void {
  renderKpis(insights);
  renderDomainPanels(insights);
  renderHourlyChart(insights);
  renderInsightsBullets(insights);
}

function renderAll(next: PopupStateResponse, forceForms = false): void {
  state = next;
  renderHeader(next);
  hydrateForms(next, forceForms);
  renderAnalytics(next.todayInsights ?? emptyInsights());
  renderClearControls();
}

async function refreshState(forceForms = false): Promise<PopupStateResponse> {
  // Fetch the relay token only on the initial hydrate; later refreshes use
  // includeToken:false so the token is not repeatedly round-tripped.
  const includeToken = !tokenFetchedOnce;
  const fresh = await fetchPopupState(false, includeToken);
  tokenFetchedOnce = true;
  renderAll(fresh, forceForms);
  return fresh;
}

async function handleSaveAndSync(ev: Event): Promise<void> {
  ev.preventDefault();
  hideNotice(relayFeedbackEl);

  const parsedUrl = parseSafeRelayUrl(relayUrlInput.value);
  if (!parsedUrl) {
    showNotice(
      relayFeedbackEl,
      "danger",
      "Please enter a valid Study Flow Relay URL (https://, or http:// for localhost/LAN/Tailscale)."
    );
    relayUrlInput.focus();
    return;
  }

  const normalizedUrl = parsedUrl.replace(/\/+$/, "");
  saveSyncBtn.disabled = true;
  testConnBtn.disabled = true;
  saveSyncBtn.textContent = "Saving & Syncing…";

  try {
    await sendExtMessage({
      type: "UPDATE_SETTINGS",
      patch: {
        relayUrl: normalizedUrl,
        relayToken: relayTokenInput.value.trim(),
        syncEnabled: syncEnabledInput.checked,
      },
    });
    resetRelayDirtyTracking(normalizedUrl, relayTokenInput.value.trim());
    const syncRes = await sendExtMessage<{
      ok?: boolean;
      error?: string;
      lastSyncError?: string;
    }>({
      type: "SYNC_NOW",
    });
    const fresh = await refreshState(true);
    const syncErr = syncRes?.error || syncRes?.lastSyncError || fresh.lastSyncError;
    if (syncRes?.ok === false || syncErr) {
      showNotice(
        relayFeedbackEl,
        "warn",
        `Settings saved, but sync reported: ${syncErr || "Unknown sync error"}`
      );
    } else {
      showNotice(
        relayFeedbackEl,
        "ok",
        "Relay settings saved and synced with Study Flow."
      );
    }
  } catch (err) {
    showNotice(
      relayFeedbackEl,
      "danger",
      err instanceof Error ? err.message : "Failed to save and sync."
    );
  } finally {
    saveSyncBtn.disabled = false;
    testConnBtn.disabled = false;
    saveSyncBtn.textContent = "Save & Sync";
  }
}

async function handleTestConnection(): Promise<void> {
  hideNotice(relayFeedbackEl);
  const parsedUrl = parseSafeRelayUrl(relayUrlInput.value);
  if (!parsedUrl) {
    showNotice(
      relayFeedbackEl,
      "danger",
      "Enter a valid Relay URL (https://, or http:// for localhost/LAN/Tailscale) before testing."
    );
    relayUrlInput.focus();
    return;
  }

  const normalizedUrl = parsedUrl.replace(/\/+$/, "");
  testConnBtn.disabled = true;
  saveSyncBtn.disabled = true;
  testConnBtn.textContent = "Testing…";

  try {
    const res = await sendExtMessage<{
      ok?: boolean;
      error?: string;
      relay?: { server_time?: string; active_block?: { title?: string } | null } | null;
      data?: { server_time?: string; active_block?: { title?: string } | null } | null;
    }>({
      type: "TEST_CONNECTION",
      relayUrl: normalizedUrl,
      relayToken: relayTokenInput.value.trim(),
    });

    if (res?.ok === false) {
      showNotice(
        relayFeedbackEl,
        "danger",
        res.error || "Connection test failed."
      );
      return;
    }

    const snap = res?.relay ?? res?.data ?? null;
    const blockNote = snap?.active_block?.title
      ? ` Active block: ${snap.active_block.title}.`
      : "";
    showNotice(
      relayFeedbackEl,
      "ok",
      `Connected cleanly to Study Flow Relay.${blockNote}`
    );
  } catch (err) {
    showNotice(
      relayFeedbackEl,
      "danger",
      err instanceof Error ? err.message : "Connection test failed."
    );
  } finally {
    testConnBtn.disabled = false;
    saveSyncBtn.disabled = false;
    testConnBtn.textContent = "Test Connection";
  }
}

async function handleSaveRules(ev: Event): Promise<void> {
  ev.preventDefault();
  hideNotice(rulesFeedbackEl);

  const blockParsed = parseDomainList(blocklistInput.value);
  const allowParsed = parseDomainList(allowlistInput.value);
  const ignoredParsed = parseDomainList(ignoredInput.value);

  const allInvalid = [
    ...blockParsed.invalid,
    ...allowParsed.invalid,
    ...ignoredParsed.invalid,
  ];
  if (allInvalid.length > 0) {
    showNotice(
      rulesFeedbackEl,
      "warn",
      `Invalid hostname(s): ${allInvalid.slice(0, 4).join(", ")}. Use domain names like youtube.com.`
    );
    return;
  }

  saveRulesBtn.disabled = true;
  saveRulesBtn.textContent = "Saving…";

  try {
    await sendExtMessage({
      type: "UPDATE_SETTINGS",
      patch: {
        mode: defaultModeSelect.value as FocusMode,
        blockYTShorts: blockYtShortsInput.checked,
        blockYouTubeAll: blockYtAllInput.checked,
        customBlocklist: blockParsed.domains,
        customAllowlist: allowParsed.domains,
        ignoredDomains: ignoredParsed.domains,
      },
    });
    await refreshState(true);
    showNotice(rulesFeedbackEl, "ok", "Focus Guard settings and domain lists saved.");
  } catch (err) {
    showNotice(
      rulesFeedbackEl,
      "danger",
      err instanceof Error ? err.message : "Could not save focus rules."
    );
  } finally {
    saveRulesBtn.disabled = false;
    saveRulesBtn.textContent = "Save Focus Rules";
  }
}

async function handleHeaderSync(): Promise<void> {
  headerSyncBtn.disabled = true;
  headerSyncBtn.classList.add("spin");
  try {
    const res = await sendExtMessage<{
      ok?: boolean;
      error?: string;
      lastSyncError?: string;
    }>({
      type: "SYNC_NOW",
    });
    const fresh = await refreshState(false);
    const syncErr = res?.error || res?.lastSyncError || fresh.lastSyncError;
    if (res?.ok === false || syncErr) {
      showNotice(
        relayFeedbackEl,
        "warn",
        syncErr || "Sync reported an error."
      );
    } else {
      showNotice(relayFeedbackEl, "ok", "Synced with Study Flow Relay.");
    }
  } catch (err) {
    showNotice(
      relayFeedbackEl,
      "danger",
      err instanceof Error ? err.message : "Sync failed."
    );
  } finally {
    headerSyncBtn.disabled = false;
    headerSyncBtn.classList.remove("spin");
  }
}

async function handleClearLocalData(): Promise<void> {
  clearConfirmArmed = false;
  hideNotice(analyticsFeedbackEl);
  try {
    await sendExtMessage({ type: "CLEAR_LOCAL_DATA" });
    await refreshState(false);
    showNotice(
      analyticsFeedbackEl,
      "ok",
      "Local browsing analytics cleared on this browser."
    );
  } catch (err) {
    showNotice(
      analyticsFeedbackEl,
      "danger",
      err instanceof Error ? err.message : "Failed to clear local analytics."
    );
  } finally {
    renderClearControls();
  }
}

function wireEvents(): void {
  clear(headerSyncBtn);
  headerSyncBtn.append(svgIcon("sync", 14), el("span", null, "Sync Now"));

  clear(headerOpenFlowBtn);
  headerOpenFlowBtn.append(
    el("span", null, "Open Study Flow"),
    svgIcon("external", 14)
  );

  headerSyncBtn.addEventListener("click", () => {
    void handleHeaderSync();
  });
  headerOpenFlowBtn.addEventListener("click", () => {
    void openSafeRelayUrl(state?.settings?.relayUrl ?? relayUrlInput.value);
  });

  relayUrlInput.addEventListener("input", () => {
    relayUrlDirty = relayUrlInput.value !== lastHydratedRelayUrl;
  });
  relayTokenInput.addEventListener("input", () => {
    relayTokenDirty = relayTokenInput.value !== lastHydratedRelayToken;
  });

  relayForm.addEventListener("submit", (ev) => {
    void handleSaveAndSync(ev);
  });
  testConnBtn.addEventListener("click", () => {
    void handleTestConnection();
  });

  rulesForm.addEventListener("submit", (ev) => {
    void handleSaveRules(ev);
  });

  blocklistInput.addEventListener("input", () => {
    renderChipPreview(blocklistInput, blocklistChipsEl, "is-block");
  });
  allowlistInput.addEventListener("input", () => {
    renderChipPreview(allowlistInput, allowlistChipsEl, "is-allow");
  });
  ignoredInput.addEventListener("input", () => {
    renderChipPreview(ignoredInput, ignoredChipsEl, "");
  });
}

async function init(): Promise<void> {
  wireEvents();
  renderClearControls();
  try {
    await refreshState(true);
  } catch (err) {
    showNotice(
      analyticsFeedbackEl,
      "danger",
      err instanceof Error
        ? err.message
        : "Could not load Study Flow Focus settings."
    );
  }
}

void init();
