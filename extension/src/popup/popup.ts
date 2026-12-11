import {
  browserDisplayName,
  categoryLabel,
  clear,
  el,
  emptyInsights,
  fetchPopupState,
  formatMinutes,
  formatRelayTimerText,
  formatSyncAgo,
  normalizeDomainToken,
  openOptionsPage,
  openSafeUrl,
  sanitizeHttpUrl,
  sendExtMessage,
  svgIcon,
} from "../shared/dom";
import type {
  ActiveBypass,
  ActiveTabInfoResponse,
  BrowserInsights,
  DomainCategory,
  DomainInsightItem,
  ExtMessage,
  FocusMode,
  PopupStateResponse,
  RelayTask,
} from "../shared/types";

const mainEl = document.getElementById("popup-main") as HTMLElement;
const statusBadgeEl = document.getElementById("status-badge") as HTMLElement;
const syncMetaEl = document.getElementById("sync-meta") as HTMLElement;
const syncBtn = document.getElementById("sync-btn") as HTMLButtonElement;
const optionsBtn = document.getElementById("options-btn") as HTMLButtonElement;

let currentState: PopupStateResponse | null = null;
let busy = false;
let noticeBanner: { tone: "ok" | "warn" | "danger" | "info"; text: string } | null = null;
let liveTimerEl: HTMLSpanElement | null = null;
let timerIntervalId: number | null = null;
let quickTaskOpen = false;
let quickTaskDraft: {
  title: string;
  course: string;
  doToday: boolean;
  minutes: string;
  sourceUrl: string;
} | null = null;

function stopLiveTimerTicker(): void {
  if (timerIntervalId !== null) {
    window.clearInterval(timerIntervalId);
    timerIntervalId = null;
  }
}

function startLiveTimerTicker(state: PopupStateResponse): void {
  stopLiveTimerTicker();
  if (state.relay?.timer?.state === "running" && liveTimerEl) {
    timerIntervalId = window.setInterval(() => {
      if (liveTimerEl && currentState?.relay?.timer?.state === "running") {
        liveTimerEl.textContent = formatRelayTimerText(currentState.relay.timer, Date.now());
      } else {
        stopLiveTimerTicker();
      }
    }, 1000);
  }
}

function initHeaderControls(): void {
  clear(syncBtn);
  syncBtn.append(svgIcon("sync", 15));
  clear(optionsBtn);
  optionsBtn.append(svgIcon("gear", 15));

  syncBtn.addEventListener("click", () => {
    void handleSyncNow();
  });
  optionsBtn.addEventListener("click", () => {
    void openOptionsPage();
  });
}

function setBusy(nextBusy: boolean): void {
  busy = nextBusy;
  syncBtn.disabled = nextBusy;
  syncBtn.classList.toggle("spin", nextBusy);
}

async function fetchState(): Promise<PopupStateResponse> {
  return fetchPopupState(true);
}

function resolveStatusBadge(state: PopupStateResponse): {
  label: string;
  cls: string;
} {
  const now = Date.now();
  if (state.settings.pauseUntilMs > now) {
    return { label: "Paused", cls: "badge badge-warn" };
  }
  if (state.settings.mode === "off") {
    return { label: "Standby", cls: "badge badge-muted" };
  }
  if (state.focusActiveNow && state.settings.mode === "strict_study") {
    return { label: "Strict Mode", cls: "badge badge-danger" };
  }
  if (state.focusActiveNow) {
    return { label: "Focus On", cls: "badge badge-ok" };
  }
  return { label: "Standby", cls: "badge badge-muted" };
}

function categoryBadgeClass(cat: DomainCategory | null): string {
  switch (cat) {
    case "study":
    case "research":
    case "reference":
      return "badge badge-ok";
    case "distraction":
      return "badge badge-danger";
    case "neutral":
      return "badge badge-accent";
    default:
      return "badge badge-muted";
  }
}

function buildTimerControls(state: PopupStateResponse): HTMLElement | null {
  const timer = state.relay?.timer;
  if (!timer || (timer.state !== "running" && timer.state !== "paused")) return null;
  const controls: HTMLElement[] = [];
  if (timer.state === "running") {
    controls.push(
      el(
        "button",
        {
          type: "button",
          class: "btn btn-sm btn-warn",
          disabled: busy,
          onClick: () =>
            void runAction({ type: "CONTROL_TIMER", payload: { action: "pause" } }),
        },
        svgIcon("pause", 12),
        "Pause"
      )
    );
  } else {
    controls.push(
      el(
        "button",
        {
          type: "button",
          class: "btn btn-sm btn-ok",
          disabled: busy,
          onClick: () =>
            void runAction({ type: "CONTROL_TIMER", payload: { action: "resume" } }),
        },
        svgIcon("play", 12),
        "Resume"
      )
    );
  }
  controls.push(
    el(
      "button",
      {
        type: "button",
        class: "btn btn-sm btn-danger",
        disabled: busy,
        onClick: () =>
          void runAction({ type: "CONTROL_TIMER", payload: { action: "stop" } }),
      },
      svgIcon("ban", 12),
      "Stop"
    )
  );
  return el(
    "div",
    { class: "timer-controls", role: "group", "aria-label": "Focus timer controls" },
    ...controls
  );
}

function buildTopTaskRow(state: PopupStateResponse, task: RelayTask): HTMLElement {
  const timer = state.relay?.timer;
  const isActiveTask = Boolean(timer && timer.task_id && timer.task_id === task.id);
  const canFocus = !timer || timer.state === "idle" || timer.state === undefined;
  const right: HTMLElement[] = [
    el("span", { class: "small muted" }, formatMinutes(task.remaining_min)),
  ];
  if (!isActiveTask && canFocus) {
    right.push(
      el(
        "button",
        {
          type: "button",
          class: "btn btn-sm btn-primary focus-btn",
          disabled: busy,
          title: `Start focus timer for ${task.title}`,
          onClick: () =>
            void runAction({
              type: "CONTROL_TIMER",
              payload: {
                action: "start",
                task_id: task.id,
                ...(typeof task.remaining_min === "number" && task.remaining_min > 0
                  ? { minutes: Math.round(task.remaining_min) }
                  : {}),
              },
            }),
        },
        "▶ Focus"
      )
    );
  } else if (isActiveTask) {
    right.push(el("span", { class: "badge badge-ok" }, "Focusing"));
  }
  return el(
    "div",
    { class: "top-task-row" },
    el(
      "div",
      { class: "top-task-main" },
      el("span", { class: "badge badge-accent" }, task.course || "Task"),
      el("span", { class: "top-task-title", title: task.title }, task.title)
    ),
    el("div", { class: "top-task-side" }, ...right)
  );
}

function buildQuickTaskCard(state: PopupStateResponse): HTMLElement {
  const draft = quickTaskDraft ?? {
    title: "",
    course: "",
    doToday: false,
    minutes: "",
    sourceUrl: "",
  };
  const toggle = el(
    "button",
    {
      type: "button",
      class: "btn btn-sm quick-task-toggle",
      "aria-expanded": quickTaskOpen ? "true" : "false",
      onClick: () => {
        quickTaskOpen = !quickTaskOpen;
        if (currentState) renderPopup(currentState);
      },
    },
    quickTaskOpen ? "− Quick Task" : "+ Quick Task"
  );
  if (!quickTaskOpen) {
    return el(
      "section",
      { class: "card quick-task-card" },
      el(
        "div",
        { class: "card-header" },
        el("span", { class: "card-title" }, "Quick Capture"),
        toggle
      )
    );
  }

  const titleInput = el("input", {
    class: "input quick-input",
    type: "text",
    placeholder: "Task title",
    value: draft.title,
    maxLength: 200,
    autocomplete: "off",
    "aria-label": "Task title",
  }) as HTMLInputElement;
  const courseInput = el("input", {
    class: "input quick-input",
    type: "text",
    placeholder: "Course (optional)",
    value: draft.course,
    maxLength: 80,
    autocomplete: "off",
    "aria-label": "Course",
  }) as HTMLInputElement;
  const minutesInput = el("input", {
    class: "input quick-input quick-minutes",
    type: "number",
    placeholder: "Min",
    value: draft.minutes,
    min: 1,
    max: 1440,
    "aria-label": "Estimated minutes (optional)",
  }) as HTMLInputElement;
  const todayCheckbox = el("input", {
    type: "checkbox",
    checked: draft.doToday,
    "aria-label": "Need to do today",
  }) as HTMLInputElement;

  const syncDraft = () => {
    quickTaskDraft = {
      title: titleInput.value,
      course: courseInput.value,
      doToday: todayCheckbox.checked,
      minutes: minutesInput.value,
      sourceUrl: quickTaskDraft?.sourceUrl ?? "",
    };
  };
  for (const input of [titleInput, courseInput, minutesInput]) {
    input.addEventListener("input", syncDraft);
  }
  todayCheckbox.addEventListener("change", syncDraft);

  const useTabBtn = el(
    "button",
    {
      type: "button",
      class: "btn btn-sm",
      disabled: busy,
      onClick: async () => {
        try {
          const res = await sendExtMessage<ActiveTabInfoResponse>({
            type: "GET_ACTIVE_TAB",
          });
          if (res?.ok && (res.title || res.url)) {
            if (res.title) titleInput.value = res.title;
            quickTaskDraft = {
              title: titleInput.value,
              course: courseInput.value,
              doToday: todayCheckbox.checked,
              minutes: minutesInput.value,
              sourceUrl: res.url ?? "",
            };
            noticeBanner = {
              tone: "info",
              text: res.url
                ? `Filled from current tab. Source: ${res.url}`
                : "Filled title from current tab.",
            };
            if (currentState) renderPopup(currentState);
          } else {
            noticeBanner = { tone: "warn", text: "No readable active tab title found." };
            if (currentState) renderPopup(currentState);
          }
        } catch {
          noticeBanner = { tone: "warn", text: "Could not read the current tab." };
          if (currentState) renderPopup(currentState);
        }
      },
    },
    "Use current tab"
  );

  const addBtn = el(
    "button",
    {
      type: "button",
      class: "btn btn-primary btn-sm",
      disabled: busy,
      onClick: async () => {
        const title = titleInput.value.replace(/\s+/g, " ").trim();
        if (!title) {
          noticeBanner = { tone: "warn", text: "Please enter a task title." };
          if (currentState) renderPopup(currentState);
          titleInput.focus();
          return;
        }
        const mins = Number(minutesInput.value);
        const payload: ExtMessage & { type: "ADD_TASK" } = {
          type: "ADD_TASK",
          payload: {
            title,
            ...(courseInput.value.trim()
              ? { course: courseInput.value.replace(/\s+/g, " ").trim() }
              : {}),
            ...(quickTaskDraft?.sourceUrl
              ? { description: `Source: ${quickTaskDraft.sourceUrl}` }
              : {}),
            ...(todayCheckbox.checked ? { do_today: true } : {}),
            ...(Number.isFinite(mins) && mins > 0
              ? { estimated_minutes: Math.round(mins) }
              : {}),
          },
        };
        quickTaskDraft = null;
        quickTaskOpen = false;
        await runAction(payload);
        noticeBanner = noticeBanner ?? { tone: "ok", text: `Added task “${title}”.` };
        if (currentState) renderPopup(currentState);
      },
    },
    "Add Task"
  );

  return el(
    "section",
    { class: "card quick-task-card" },
    el(
      "div",
      { class: "card-header" },
      el("span", { class: "card-title" }, "Quick Capture"),
      toggle
    ),
    el(
      "div",
      { class: "quick-task-body" },
      titleInput,
      el(
        "div",
        { class: "quick-task-row" },
        courseInput,
        minutesInput,
        el(
          "label",
          { class: "checkbox-row quick-today" },
          todayCheckbox,
          el("span", null, "Need to do today")
        )
      ),
      el(
        "div",
        { class: "quick-task-actions" },
        useTabBtn,
        el("span", { class: "quick-task-spacer" }),
        addBtn
      )
    )
  );
}

function buildShortcutsStrip(state: PopupStateResponse): HTMLElement {
  const base = sanitizeHttpUrl(state.settings.relayUrl).replace(/\/+$/, "");
  const matrixUrl = `${base}/?view=tasks&mode=matrix`;
  const notesUrl = `${base}/?open=class-notes`;
  const shortcutBtn = (label: string, url: string) =>
    el(
      "button",
      {
        type: "button",
        class: "btn btn-sm shortcut-btn",
        onClick: () => void openSafeUrl(url),
      },
      label
    );

  const kids: HTMLElement[] = [
    shortcutBtn("Priority Matrix", matrixUrl),
    shortcutBtn("Class Notes Recorder", notesUrl),
  ];

  const domain = state.activeTabDomain;
  const relayHost = normalizeDomainToken(state.settings.relayUrl);
  const isRelayHost = Boolean(
    domain && relayHost && (domain === relayHost || domain.endsWith("." + relayHost))
  );
  const inBlocklist = Boolean(domain && state.settings.customBlocklist.includes(domain));
  const inAllowlist = Boolean(domain && state.settings.customAllowlist.includes(domain));
  if (domain && !isRelayHost && !inBlocklist && !inAllowlist) {
    kids.push(
      el(
        "button",
        {
          type: "button",
          class: "btn btn-sm shortcut-btn",
          disabled: busy,
          title: `Classify ${domain} as blocked or allowed`,
          onClick: () => {
            const next = window.confirm(
              `Block ${domain}? OK = Block site, Cancel = Allow site.`
            );
            void runAction({
              type: "QUICK_DOMAIN_ACTION",
              domain,
              action: next ? "block" : "allow",
            });
          },
        },
        "Add to Blocklist / Allowlist"
      )
    );
  }

  return el(
    "section",
    { class: "card shortcuts-card" },
    el(
      "div",
      { class: "card-header" },
      el("span", { class: "card-title" }, "Shortcuts")
    ),
    el("div", { class: "shortcuts-strip" }, ...kids)
  );
}

function buildOnTrackBanner(state: PopupStateResponse): HTMLElement {
  const relay = state.relay;
  const safeRelayUrl = sanitizeHttpUrl(state.settings.relayUrl);
  const openLink = el(
    "a",
    {
      class: "open-flow-link",
      href: safeRelayUrl,
      target: "_blank",
      rel: "noopener noreferrer",
      onClick: (ev: Event) => {
        ev.preventDefault();
        void openSafeUrl(state.settings.relayUrl);
      },
    },
    "Open Study Flow",
    svgIcon("external", 12)
  );

  if (!relay) {
    return el(
      "section",
      { class: "card ontrack-card is-offline" },
      el(
        "div",
        { class: "ontrack-top" },
        el("span", { class: "ontrack-kicker" }, "Relay Status"),
        el("span", { class: "badge badge-warn" }, "Offline")
      ),
      el(
        "p",
        { class: "ontrack-title" },
        state.lastSyncError
          ? "Could not reach Study Flow Relay"
          : "Connect Study Flow Relay"
      ),
      el(
        "p",
        { class: "small muted" },
        state.lastSyncError ||
          "Add your Relay URL and token in Settings to sync blocks and usage."
      ),
      el(
        "div",
        { class: "ontrack-footer" },
        openLink,
        el(
          "button",
          {
            type: "button",
            class: "btn btn-sm",
            onClick: () => void openOptionsPage(),
          },
          "Settings"
        )
      )
    );
  }

  const active = relay.active_block;
  const next = relay.next_block;
  const timerRunning = relay.timer?.state === "running";
  const timerPaused = relay.timer?.state === "paused";
  const topTasks = (relay.top_tasks ?? []).slice(0, 3);

  const cardClass = active || timerRunning || timerPaused
    ? "card ontrack-card is-active"
    : "card ontrack-card";

  const topBadges: HTMLElement[] = [];
  if (timerRunning || timerPaused) {
    const timerTextEl = el("span", null, formatRelayTimerText(relay.timer));
    liveTimerEl = timerTextEl;
    topBadges.push(
      el(
        "span",
        { class: timerRunning ? "badge badge-ok" : "badge badge-warn" },
        svgIcon("clock", 11),
        timerTextEl
      )
    );
  } else if (active) {
    topBadges.push(el("span", { class: "badge badge-accent2" }, active.bucket));
  } else if (next) {
    topBadges.push(el("span", { class: "badge badge-accent" }, next.bucket));
  }

  let kicker = "Study Schedule";
  let titleText = "No active study block";
  const metaKids: Array<HTMLElement | string> = [];

  if (active) {
    kicker = "On Track Now";
    titleText = active.title;
    if (timerRunning && active.bucket) {
      metaKids.push(el("span", { class: "badge badge-accent2" }, active.bucket));
    }
    if (typeof active.remaining_min === "number") {
      metaKids.push(`${formatMinutes(active.remaining_min)} left`);
    }
    if (active.start && active.end) {
      metaKids.push(`${active.start}–${active.end}`);
    }
  } else if (next) {
    kicker = "Next Upcoming Block";
    titleText = next.title;
    if (typeof next.starts_in_min === "number") {
      metaKids.push(`Starts in ${formatMinutes(next.starts_in_min)}`);
    }
    if (next.start && next.end) {
      metaKids.push(`${next.start}–${next.end}`);
    }
  } else {
    titleText = timerRunning ? "Focus timer running" : "Free study window";
    if (relay.today_progress) {
      metaKids.push(
        `${relay.today_progress.done_blocks}/${relay.today_progress.total_blocks} blocks done`,
        `${formatMinutes(relay.today_progress.logged_min)} logged`
      );
    }
  }

  const taskNodes = topTasks.map((t) => buildTopTaskRow(state, t));
  const timerControls = buildTimerControls(state);

  return el(
    "section",
    { class: cardClass },
    el(
      "div",
      { class: "ontrack-top" },
      el("span", { class: "ontrack-kicker" }, kicker),
      el("div", { class: "ontrack-meta" }, ...topBadges)
    ),
    el("p", { class: "ontrack-title" }, titleText),
    metaKids.length > 0
      ? el(
          "div",
          { class: "ontrack-meta" },
          metaKids.map((item, idx) =>
            idx > 0
              ? el("span", null, " · ", item)
              : typeof item === "string"
                ? el("span", null, item)
                : item
          )
        )
      : null,
    timerControls,
    ...taskNodes,
    el(
      "div",
      { class: "ontrack-footer" },
      el(
        "span",
        { class: "small muted" },
        relay.today_progress
          ? `${relay.today_progress.done_blocks}/${relay.today_progress.total_blocks} blocks today`
          : ""
      ),
      openLink
    )
  );
}

function buildFocusModeStrip(state: PopupStateResponse): HTMLElement {
  const modes: Array<{ id: FocusMode; label: string }> = [
    { id: "study_blocks", label: "Study Blocks" },
    { id: "strict_study", label: "Strict Only" },
    { id: "always", label: "Always On" },
    { id: "off", label: "Off" },
  ];

  const now = Date.now();
  const isPaused = state.settings.pauseUntilMs > now;
  const pauseMinLeft = Math.max(
    1,
    Math.ceil((state.settings.pauseUntilMs - now) / 60000)
  );

  return el(
    "section",
    { class: "card mode-card" },
    el(
      "div",
      { class: "card-header" },
      el("span", { class: "card-title" }, "Focus Guard Mode"),
      el(
        "span",
        { class: "small muted" },
        browserDisplayName(state.browser)
      )
    ),
    el(
      "div",
      { class: "mode-pills", role: "group", "aria-label": "Focus mode" },
      modes.map((m) =>
        el(
          "button",
          {
            type: "button",
            class:
              state.settings.mode === m.id
                ? "mode-pill is-selected"
                : "mode-pill",
            disabled: busy,
            "aria-pressed": state.settings.mode === m.id ? "true" : "false",
            onClick: () => void runAction({ type: "SET_MODE", mode: m.id }),
          },
          m.label
        )
      )
    ),
    el(
      "div",
      { class: "pause-row" },
      el(
        "span",
        { class: "pause-note" },
        isPaused
          ? `Guard paused (${pauseMinLeft}m remaining)`
          : state.focusActiveNow
            ? "Blocking distractions right now"
            : "Waiting for next study block"
      ),
      el(
        "button",
        {
          type: "button",
          class: isPaused ? "btn btn-sm btn-ok" : "btn btn-sm btn-warn",
          disabled: busy,
          onClick: () =>
            void runAction({
              type: "PAUSE_GUARD",
              minutes: isPaused ? 0 : 10,
            }),
        },
        svgIcon(isPaused ? "play" : "pause", 13),
        isPaused ? "Resume" : "Pause 10m"
      )
    )
  );
}

function findActiveBypass(
  bypasses: ActiveBypass[],
  domain: string | null
): ActiveBypass | null {
  if (!domain) return null;
  const now = Date.now();
  return (
    bypasses.find(
      (b) =>
        b.expiresAtMs > now &&
        (b.domain === domain || domain.endsWith("." + b.domain))
    ) ?? null
  );
}

function buildThisSiteCard(state: PopupStateResponse): HTMLElement {
  const domain = state.activeTabDomain;
  const relayHost = normalizeDomainToken(state.settings.relayUrl);
  const isRelayHost = Boolean(
    domain && relayHost && (domain === relayHost || domain.endsWith("." + relayHost))
  );
  const inBlocklist = Boolean(
    domain && state.settings.customBlocklist.includes(domain)
  );
  const inAllowlist = Boolean(
    domain && state.settings.customAllowlist.includes(domain)
  );
  const activeBypass = findActiveBypass(state.activeBypasses ?? [], domain);

  return el(
    "section",
    { class: "card site-card" },
    el(
      "div",
      { class: "card-header" },
      el("span", { class: "card-title" }, "This Site"),
      el(
        "span",
        { class: categoryBadgeClass(state.activeTabCategory) },
        categoryLabel(state.activeTabCategory)
      )
    ),
    el(
      "div",
      { class: "site-head" },
      el(
        "span",
        {
          class: "site-domain",
          title: domain ?? "Browser / Internal Page",
        },
        domain ?? "Browser / Internal Page"
      ),
      activeBypass
        ? el(
            "span",
            { class: "badge badge-warn" },
            `Pass ${Math.max(1, Math.ceil((activeBypass.expiresAtMs - Date.now()) / 60000))}m`
          )
        : inBlocklist
          ? el("span", { class: "badge badge-danger" }, "Custom Blocked")
          : inAllowlist
            ? el("span", { class: "badge badge-ok" }, "Custom Allowed")
            : null
    ),
    domain
      ? isRelayHost
        ? el(
            "p",
            { class: "small muted" },
            "Study Flow Relay is always allowed so you can manage your schedule."
          )
        : el(
            "div",
            { class: "site-actions" },
            el(
              "button",
              {
                type: "button",
                class: inBlocklist ? "btn btn-sm btn-danger" : "btn btn-sm",
                disabled: busy,
                onClick: () =>
                  void runAction({
                    type: "QUICK_DOMAIN_ACTION",
                    domain,
                    action: "block",
                  }),
              },
              svgIcon("ban", 13),
              "Block site"
            ),
            el(
              "button",
              {
                type: "button",
                class: inAllowlist ? "btn btn-sm btn-ok" : "btn btn-sm",
                disabled: busy,
                onClick: () =>
                  void runAction({
                    type: "QUICK_DOMAIN_ACTION",
                    domain,
                    action: "allow",
                  }),
              },
              svgIcon("check", 13),
              "Allow site"
            ),
            el(
              "button",
              {
                type: "button",
                class: "btn btn-sm",
                disabled: busy || (!inBlocklist && !inAllowlist),
                onClick: () =>
                  void runAction({
                    type: "QUICK_DOMAIN_ACTION",
                    domain,
                    action: "reset",
                  }),
              },
              svgIcon("rotate", 13),
              "Reset"
            )
          )
      : el(
          "p",
          { class: "small muted" },
          "Internal browser pages are never tracked or blocked."
        )
  );
}

function buildTopDomains(insights: BrowserInsights): DomainInsightItem[] {
  const byDomain = new Map<string, DomainInsightItem>();
  for (const item of insights.top_study_domains ?? []) {
    byDomain.set(item.domain, {
      ...item,
      category: item.category ?? "study",
    });
  }
  for (const item of insights.top_distraction_domains ?? []) {
    const existing = byDomain.get(item.domain);
    if (!existing || item.minutes > existing.minutes) {
      byDomain.set(item.domain, {
        ...item,
        category: item.category ?? "distraction",
      });
    }
  }
  return Array.from(byDomain.values())
    .sort((a, b) => b.minutes - a.minutes)
    .slice(0, 4);
}

function buildSnapshotCard(state: PopupStateResponse): HTMLElement {
  const insights = state.todayInsights ?? emptyInsights();
  const score = insights.today_focus_score;
  const studyMin = Math.max(0, insights.today_study_min ?? 0);
  const distMin = Math.max(0, insights.today_distraction_min ?? 0);
  const totalFocusTracked = studyMin + distMin;
  const studyPct = totalFocusTracked > 0 ? Math.round((studyMin / totalFocusTracked) * 100) : 0;
  const distPct = totalFocusTracked > 0 ? Math.max(0, 100 - studyPct) : 0;

  let scoreCls = "score-val";
  if (score !== null) {
    if (score >= 80) scoreCls += " is-ok";
    else if (score >= 55) scoreCls += " is-warn";
    else scoreCls += " is-danger";
  }

  const topDomains = buildTopDomains(insights);

  return el(
    "section",
    { class: "card snapshot-card" },
    el(
      "div",
      { class: "card-header" },
      el("span", { class: "card-title" }, "Today's Focus Snapshot"),
      el(
        "span",
        { class: "small muted" },
        insights.bypasses_today > 0
          ? `${insights.bypasses_today} bypass${insights.bypasses_today === 1 ? "" : "es"}`
          : "On track"
      )
    ),
    el(
      "div",
      { class: "snapshot-stats" },
      el(
        "div",
        { class: "score-pill" },
        el("span", { class: scoreCls }, score !== null ? `${score}%` : "—"),
        el("span", { class: "score-lbl" }, "Score")
      ),
      el(
        "div",
        { class: "ratio-col" },
        el(
          "div",
          { class: "ratio-labels" },
          el("span", { class: "study-txt" }, `Study ${formatMinutes(studyMin)}`),
          el("span", { class: "dist-txt" }, `Dist ${formatMinutes(distMin)}`)
        ),
        el(
          "div",
          {
            class: "ratio-track",
            title:
              totalFocusTracked > 0
                ? `${studyPct}% study vs ${distPct}% distraction`
                : "No study or distraction time tracked yet today",
          },
          el("div", {
            class: "ratio-study",
            style: { width: `${studyPct}%` },
          }),
          el("div", {
            class: "ratio-dist",
            style: { width: `${distPct}%` },
          })
        )
      ),
      el(
        "div",
        { class: "blocked-box" },
        el("span", { class: "blocked-val" }, String(insights.blocked_today ?? 0)),
        el("span", { class: "score-lbl" }, "Blocked")
      )
    ),
    topDomains.length > 0
      ? el(
          "div",
          { class: "top-domains-list" },
          topDomains.map((item) =>
            el(
              "div",
              { class: "top-domain-row" },
              el(
                "div",
                { class: "top-domain-left" },
                el("span", {
                  class: `cat-dot ${item.category ?? "neutral"}`,
                }),
                el(
                  "span",
                  { class: "top-domain-name", title: item.domain },
                  item.domain
                )
              ),
              el(
                "span",
                { class: "top-domain-time" },
                formatMinutes(item.minutes)
              )
            )
          )
        )
      : el(
          "p",
          { class: "small muted" },
          "Browse normally to see your top study & distraction sites today."
        ),
    el(
      "div",
      { class: "snapshot-foot" },
      el(
        "button",
        {
          type: "button",
          class: "btn btn-sm analytics-btn",
          onClick: () => void openOptionsPage(),
        },
        el("span", null, "Analytics & Settings →")
      )
    )
  );
}

function renderPopup(state: PopupStateResponse): void {
  const badge = resolveStatusBadge(state);
  statusBadgeEl.className = badge.cls;
  statusBadgeEl.textContent = badge.label;

  syncMetaEl.textContent = state.lastSyncError
    ? "Sync issue"
    : formatSyncAgo(state.lastSyncAtMs);

  liveTimerEl = null;
  stopLiveTimerTicker();
  clear(mainEl);
  if (noticeBanner) {
    mainEl.append(
      el(
        "div",
        { class: `notice notice-${noticeBanner.tone}` },
        noticeBanner.text
      )
    );
  }
  mainEl.append(
    buildOnTrackBanner(state),
    buildQuickTaskCard(state),
    buildShortcutsStrip(state),
    buildFocusModeStrip(state),
    buildThisSiteCard(state),
    buildSnapshotCard(state)
  );
  startLiveTimerTicker(state);
}

function renderError(message: string): void {
  statusBadgeEl.className = "badge badge-danger";
  statusBadgeEl.textContent = "Error";
  clear(mainEl);
  mainEl.append(
    el(
      "section",
      { class: "card" },
      el("p", { class: "notice notice-danger" }, message),
      el(
        "div",
        { class: "ontrack-footer" },
        el(
          "button",
          {
            type: "button",
            class: "btn btn-primary btn-sm",
            onClick: () => void loadInitial(),
          },
          "Retry"
        ),
        el(
          "button",
          {
            type: "button",
            class: "btn btn-sm",
            onClick: () => void openOptionsPage(),
          },
          "Settings"
        )
      )
    )
  );
}

function isPopupStateResponse(value: unknown): value is PopupStateResponse {
  return Boolean(
    value &&
      typeof value === "object" &&
      (value as PopupStateResponse).ok === true &&
      "settings" in (value as Record<string, unknown>) &&
      "todayInsights" in (value as Record<string, unknown>)
  );
}

async function runAction(msg: ExtMessage): Promise<void> {
  if (busy) return;
  setBusy(true);
  noticeBanner = null;
  try {
    const res = await sendExtMessage<unknown>(msg);
    if (isPopupStateResponse(res)) {
      currentState = res;
    } else {
      const err =
        res && typeof res === "object" && "error" in res
          ? String((res as { error?: unknown }).error ?? "")
          : "";
      if (res && typeof res === "object" && (res as { ok?: boolean }).ok === false && err) {
        noticeBanner = { tone: "warn", text: err };
      }
      currentState = await fetchState();
    }
    renderPopup(currentState);
  } catch (err) {
    noticeBanner = {
      tone: "danger",
      text: err instanceof Error ? err.message : "Action failed",
    };
    if (currentState) renderPopup(currentState);
    else renderError(noticeBanner.text);
  } finally {
    setBusy(false);
    if (currentState) renderPopup(currentState);
  }
}

async function handleSyncNow(): Promise<void> {
  if (busy) return;
  setBusy(true);
  noticeBanner = null;
  try {
    const res = await sendExtMessage<{
      ok?: boolean;
      error?: string;
      lastSyncError?: string;
    }>({
      type: "SYNC_NOW",
    });
    currentState = await fetchState();
    if (res?.ok === false || res?.error || res?.lastSyncError || currentState.lastSyncError) {
      noticeBanner = {
        tone: "warn",
        text:
          res?.error ||
          res?.lastSyncError ||
          currentState.lastSyncError ||
          "Sync reported an error.",
      };
    } else {
      noticeBanner = { tone: "ok", text: "Synced with Study Flow Relay." };
    }
  } catch (err) {
    noticeBanner = {
      tone: "danger",
      text: err instanceof Error ? err.message : "Sync failed",
    };
  } finally {
    setBusy(false);
    if (currentState) renderPopup(currentState);
    else renderError(noticeBanner?.text ?? "Failed to sync");
  }
}

async function loadInitial(): Promise<void> {
  setBusy(true);
  try {
    currentState = await fetchState();
    renderPopup(currentState);
  } catch (err) {
    renderError(
      err instanceof Error ? err.message : "Unable to load Study Flow Focus state."
    );
  } finally {
    setBusy(false);
    if (currentState) renderPopup(currentState);
  }
}

initHeaderControls();
void loadInitial();
