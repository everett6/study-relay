import { clear,
  el,
  emptyInsights,
  fetchPopupState,
  formatMinutes,
  formatRelayTimerText,
  isValidDomain,
  normalizeDomainToken,
  openOptionsPage,
  openSafeRelayUrl,
  parseSafeHttpUrl,
  parseSafeRelayUrl,
  sendExtMessage,
  svgIcon
} from "../shared/dom";

import type { PopupStateResponse } from "../shared/types";

const guardPillEl = document.getElementById("guard-pill") as HTMLElement;
const domainChipEl = document.getElementById("blocked-domain-chip") as HTMLElement;
const reasonEl = document.getElementById("blocked-reason") as HTMLElement;
const focusContextEl = document.getElementById("focus-context") as HTMLElement;
const statsStripEl = document.getElementById("stats-strip") as HTMLElement;
const backBtn = document.getElementById("back-to-flow-btn") as HTMLButtonElement;
const toggleBypassBtn = document.getElementById("toggle-bypass-btn") as HTMLButtonElement;
const bypassPanelEl = document.getElementById("bypass-panel") as HTMLElement;
const bypassForm = document.getElementById("bypass-form") as HTMLFormElement;
const bypassReasonInput = document.getElementById("bypass-reason") as HTMLInputElement;
const bypassFeedbackEl = document.getElementById("bypass-feedback") as HTMLElement;
const bypassSubmitBtn = document.getElementById("bypass-submit-btn") as HTMLButtonElement;
const bypassCancelBtn = document.getElementById("bypass-cancel-btn") as HTMLButtonElement;
const openOptionsBtn = document.getElementById("open-options-btn") as HTMLButtonElement;

let resolvedDomain: string | null = null;
let resolvedRelayUrl = "http://localhost:8000";
let submitting = false;
let isIncognitoTab = false;
let liveTimerEl: HTMLSpanElement | null = null;
let timerIntervalId: number | null = null;

function stopLiveTimerTicker(): void {
  if (timerIntervalId !== null) {
    window.clearInterval(timerIntervalId);
    timerIntervalId = null;
  }
}

function formatReasonCopy(rawReason: string | null, domain: string | null): string {
  const site = domain ?? "this site";
  switch (rawReason) {
    case "youtube_shorts":
      return `YouTube Shorts is blocked right now so quick clips don't pull you away from your study plan.`;
    case "youtube_all":
      return `YouTube is blocked during your active focus session.`;
    case "strict_study":
      return `Strict Study Mode is active — ${site} isn't in your study allowlist for this block.`;
    case "custom_blocklist":
      return `${site} is on your Study Flow blocklist.`;
    case "always":
      return `Always-On Focus Guard is keeping ${site} out of your workspace.`;
    case "study_blocks":
    case "distraction":
      return `${site} is paused while your Study Flow focus block is active.`;
    default:
      return `${site} was paused to keep your study momentum intact.`;
  }
}

function renderFocusContext(state: PopupStateResponse | null): void {
  liveTimerEl = null;
  stopLiveTimerTicker();
  clear(focusContextEl);
  const relay = state?.relay ?? null;
  const active = relay?.active_block ?? null;
  const next = relay?.next_block ?? null;
  const topTask = relay?.top_tasks?.[0] ?? null;
  const timerRunning = relay?.timer?.state === "running";

  const makeTimerBadge = (): HTMLElement | null => {
    if (!timerRunning || !relay?.timer) return null;
    const textEl = el("span", null, formatRelayTimerText(relay.timer));
    liveTimerEl = textEl;
    return el("span", { class: "badge badge-ok" }, svgIcon("clock", 11), textEl);
  };

  if (!relay) {
    focusContextEl.append(
      el("span", { class: "focus-context-label" }, "Your Study Priority"),
      el(
        "p",
        { class: "focus-block-title" },
        "Take a deep breath and return to your current study task."
      ),
      el(
        "p",
        { class: "small muted" },
        "Even 15 uninterrupted minutes builds real momentum."
      )
    );
    return;
  }

  if (active) {
    focusContextEl.append(
      el("span", { class: "focus-context-label" }, "Right Now in Study Flow"),
      el("p", { class: "focus-block-title" }, active.title),
      el(
        "div",
        { class: "focus-block-meta" },
        active.bucket
          ? el("span", { class: "badge badge-accent2" }, active.bucket)
          : null,
        typeof active.remaining_min === "number"
          ? el("span", null, `${formatMinutes(active.remaining_min)} remaining`)
          : null,
        makeTimerBadge()
      )
    );
  } else if (next) {
    focusContextEl.append(
      el("span", { class: "focus-context-label" }, "Up Next in Study Flow"),
      el("p", { class: "focus-block-title" }, next.title),
      el(
        "div",
        { class: "focus-block-meta" },
        next.bucket ? el("span", { class: "badge badge-accent" }, next.bucket) : null,
        typeof next.starts_in_min === "number"
          ? el("span", null, `Starts in ${formatMinutes(next.starts_in_min)}`)
          : null,
        makeTimerBadge()
      )
    );
  } else {
    focusContextEl.append(
      el("span", { class: "focus-context-label" }, "Focus Session"),
      el(
        "p",
        { class: "focus-block-title" },
        timerRunning ? "Active Study Timer Running" : "Stay locked in on your current study task"
      )
    );
    if (timerRunning) {
      const badge = makeTimerBadge();
      if (badge) {
        focusContextEl.append(el("div", { class: "focus-block-meta" }, badge));
      }
    }
  }

  if (timerRunning && liveTimerEl) {
    timerIntervalId = window.setInterval(() => {
      if (liveTimerEl && state?.relay?.timer?.state === "running") {
        liveTimerEl.textContent = formatRelayTimerText(state.relay.timer, Date.now());
      } else {
        stopLiveTimerTicker();
      }
    }, 1000);
  }

  if (topTask) {
    focusContextEl.append(
      el(
        "div",
        { class: "focus-task-box" },
        el("div", { class: "focus-task-left" }, el("span", { class: "badge badge-accent" }, topTask.course || "Next Task"), el("span", { class: "focus-task-name", title: topTask.title }, topTask.title)),
        el("div", { class: "small muted" }, `${formatMinutes(topTask.remaining_min)} left`)
      )
    );
  }
}

function renderStats(state: PopupStateResponse | null): void {
  clear(statsStripEl);
  const insights = state?.todayInsights ?? emptyInsights();
  const score = insights.today_focus_score;
  const scoreCls =
    score === null ? "stat-value" : score >= 75 ? "stat-value is-ok" : "stat-value is-warn";

  statsStripEl.append(
    el(
      "div",
      { class: "stat-tile" },
      el("span", { class: scoreCls }, score !== null ? `${score}%` : "—"),
      el("span", { class: "stat-label" }, "Focus Score Today")
    ),
    el(
      "div",
      { class: "stat-tile" },
      el("span", { class: "stat-value is-accent" }, String(insights.blocked_today ?? 0)),
      el("span", { class: "stat-label" }, "Distractions Blocked")
    ),
    el(
      "div",
      { class: "stat-tile" },
      el("span", { class: "stat-value" }, formatMinutes(insights.today_study_min ?? 0)),
      el("span", { class: "stat-label" }, "Study Time Today")
    )
  );
}

function showBypassFeedback(message: string, tone: "warn" | "danger" | "ok" = "warn"): void {
  bypassFeedbackEl.className = `notice notice-${tone}`;
  bypassFeedbackEl.textContent = message;
  bypassFeedbackEl.hidden = false;
}

function setBypassExpanded(expanded: boolean): void {
  bypassPanelEl.hidden = !expanded;
  toggleBypassBtn.setAttribute("aria-expanded", expanded ? "true" : "false");
  if (expanded) {
    bypassFeedbackEl.hidden = true;
    bypassReasonInput.focus();
  }
}

function initIcons(): void {
  clear(backBtn);
  backBtn.append(svgIcon("shield", 16), el("span", null, "Back to Study Flow"));
}

async function init(): Promise<void> {
  initIcons();

  const params = new URLSearchParams(window.location.search);
  const queryDomain = normalizeDomainToken(params.get("domain"));
  const queryReason = params.get("reason");

  let state: PopupStateResponse | null = null;
  try {
    state = await fetchPopupState(false);
  } catch {
    state = null;
  }

  if (state?.settings?.relayUrl) {
    resolvedRelayUrl =
      parseSafeRelayUrl(state.settings.relayUrl) ?? resolvedRelayUrl;
  }

  const lastBlockedDomain = normalizeDomainToken(state?.lastBlockedDomain);
  // Strictly require ?domain= to match the background-recorded last blocked
  // domain; otherwise ignore the query value (it is attacker-controllable via
  // a crafted blocked-page URL) and use lastBlockedDomain.
  const domainMatchesLastBlocked = Boolean(
    queryDomain && lastBlockedDomain && queryDomain === lastBlockedDomain
  );
  resolvedDomain = domainMatchesLastBlocked ? queryDomain : lastBlockedDomain;
  clear(domainChipEl);
  domainChipEl.append(
    svgIcon("ban", 13),
    el("span", null, resolvedDomain ?? "Distraction site")
  );
  reasonEl.textContent = formatReasonCopy(queryReason, resolvedDomain);

  if (state?.settings?.mode === "strict_study") {
    guardPillEl.textContent = "Strict Mode Active";
    guardPillEl.className = "badge badge-danger";
  } else {
    guardPillEl.textContent = "Focus Guard Active";
    guardPillEl.className = "badge badge-accent";
  }

  renderFocusContext(state);
  renderStats(state);

  isIncognitoTab = Boolean(state?.incognitoTab);
  if (isIncognitoTab) {
    toggleBypassBtn.disabled = true;
    toggleBypassBtn.hidden = true;
    bypassForm.hidden = true;
    bypassPanelEl.hidden = false;
    bypassPanelEl.replaceChildren(
      el(
        "p",
        { class: "notice notice-warn" },
        "Temporary passes are disabled in private windows to keep browsing private"
      )
    );
  } else if (!resolvedDomain) {
    toggleBypassBtn.disabled = true;
    toggleBypassBtn.title = "No blocked domain detected for temporary pass";
  }

  backBtn.addEventListener("click", () => {
    void openSafeRelayUrl(resolvedRelayUrl, { currentTab: true });
  });

  openOptionsBtn.addEventListener("click", () => {
    void openOptionsPage();
  });

  toggleBypassBtn.addEventListener("click", () => {
    setBypassExpanded(Boolean(bypassPanelEl.hidden));
  });

  bypassCancelBtn.addEventListener("click", () => {
    setBypassExpanded(false);
  });

  bypassForm.addEventListener("submit", (ev) => {
    ev.preventDefault();
    if (submitting || isIncognitoTab) return;

    const reason = bypassReasonInput.value.trim();
    if (reason.length < 3) {
      showBypassFeedback(
        "Please enter a brief study reason (at least 3 characters).",
        "warn"
      );
      bypassReasonInput.focus();
      return;
    }

    const safeDomain = normalizeDomainToken(resolvedDomain);
    if (
      !safeDomain ||
      !/^[a-z0-9.-]+$/.test(safeDomain) ||
      !isValidDomain(safeDomain)
    ) {
      showBypassFeedback(
        "Cannot grant a temporary pass without a valid hostname.",
        "danger"
      );
      return;
    }

    // Verify domain is legitimate for bypass - prevent open-redirect abuse.
    // Strictly require the resolved domain to match the background-recorded
    // last blocked domain.
    const domainMatchesLastBlocked = safeDomain === normalizeDomainToken(state?.lastBlockedDomain);
    if (!domainMatchesLastBlocked) {
      showBypassFeedback("This site is not blocked by Study Flow.", "warn");
      return;
    }

    const targetUrl = parseSafeHttpUrl(`https://${safeDomain}/`);
    if (!targetUrl) {
      showBypassFeedback("Invalid destination domain.", "danger");
      return;
    }

    void (async () => {
      submitting = true;
      bypassSubmitBtn.disabled = true;
      bypassSubmitBtn.textContent = "Unlocking…";
      bypassFeedbackEl.hidden = true;
      try {
        const res = await sendExtMessage<unknown>({
          type: "GRANT_BYPASS",
          domain: safeDomain,
          minutes: 5,
          reason,
        });
        if (
          res &&
          typeof res === "object" &&
          "ok" in res &&
          (res as { ok?: boolean }).ok === false
        ) {
          const msg =
            "error" in res && typeof (res as { error?: unknown }).error === "string"
              ? (res as { error: string }).error
              : "Could not grant 5-minute pass.";
          showBypassFeedback(msg, "danger");
          return;
        }
        window.location.assign(targetUrl);
      } catch (err) {
        showBypassFeedback(
          err instanceof Error ? err.message : "Could not grant 5-minute pass.",
          "danger"
        );
      } finally {
        submitting = false;
        bypassSubmitBtn.disabled = false;
        bypassSubmitBtn.textContent = "Unlock 5 min";
      }
    })();
  });
}

void init();