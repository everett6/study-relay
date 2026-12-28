import { afterEach, describe, expect, it, vi } from "vitest";
import {
  isOwnExtensionUrl,
  registerBackgroundListeners,
  validateMutatingSender,
} from "../src/background/index";
import {
  buildDnrRules,
  computeBadgeState,
  evaluateBlock,
  isDomainCoveredByDnr,
  isFocusActiveNow,
  MAX_DYNAMIC_DNR_RULES,
} from "../src/shared/blocker";
import { detectBrowser, type DnrRule, type ExtensionApi, type ExtensionMessageSender, type ExtensionTab } from "../src/shared/browserApi";
import { formatRelayTimerText, getLiveTimerSeconds, parseSafeRelayUrl } from "../src/shared/dom";
import {
  classifyDomain,
  domainMatches,
  extractDomain,
  isYouTubeShorts,
  normalizeDomainPattern,
} from "../src/shared/classifier";
import { computeInsights } from "../src/shared/analytics";
import {
  controlExtensionTimer,
  createExtensionTask,
  fetchRelayStatus,
  normalizeExtensionTaskPayload,
  normalizeExtensionTimerPayload,
  pushBrowserUsage,
  sanitizeRelayUrl,
  sanitizeSourceUrl,
  timeoutSignal,
} from "../src/shared/relayClient";
import {
  addLocalDays,
  capDomainStats,
  flushSessionSeconds,
  formatLocalDate,
  MAX_DOMAINS_PER_DAY,
  MAX_TICK_FLUSH_SEC,
  recordDomainBlocked,
  recordDomainBypass,
  recordDomainVisit,
  splitFlushSegments,
} from "../src/shared/tracker";
import {
  type ActiveBypass,
  type ActiveSession,
  type BrowserUsageDay,
  DEFAULT_SETTINGS,
  type ExtensionSettings,
  type PendingDeltas,
  type RelayStatusSnapshot,
} from "../src/shared/types";

function makeSettings(overrides: Partial<ExtensionSettings> = {}): ExtensionSettings {
  return {
    ...DEFAULT_SETTINGS,
    customBlocklist: [...DEFAULT_SETTINGS.customBlocklist],
    customAllowlist: [...DEFAULT_SETTINGS.customAllowlist],
    ignoredDomains: [...DEFAULT_SETTINGS.ignoredDomains],
    ...overrides,
  };
}

function makeRelay(shouldFocus: boolean): RelayStatusSnapshot {
  return {
    server_time: "2026-12-06T14:00",
    active_block: shouldFocus
      ? {
          id: "blk-1",
          title: "USAAIO Deep Work",
          bucket: "USAAIO",
          start: "2026-12-06T13:30",
          end: "2026-12-06T15:00",
          remaining_min: 60,
        }
      : null,
    next_block: null,
    timer: { state: shouldFocus ? "running" : "idle", elapsed_sec: 120 },
    should_focus: shouldFocus,
    top_tasks: [],
    today_progress: { done_blocks: 1, total_blocks: 3, logged_min: 50 },
  };
}

describe("classifier", () => {
  it("extracts normalized hostnames and drops internal/unsafe URLs", () => {
    expect(extractDomain("https://www.Reddit.com:443/r/math?token=secret#top")).toBe("reddit.com");
    expect(extractDomain("https://esuhsd.instructure.com/courses/42")).toBe(
      "esuhsd.instructure.com"
    );
    expect(extractDomain("http://localhost:8000/settings")).toBe("localhost");
    expect(extractDomain("https://docs.google.com./document/d/123")).toBe("docs.google.com");

    expect(extractDomain("chrome://extensions")).toBeNull();
    expect(extractDomain("about:blank")).toBeNull();
    expect(extractDomain("moz-extension://1234-abcd/popup/popup.html")).toBeNull();
    expect(extractDomain("safari-web-extension://1234-abcd/blocked/blocked.html")).toBeNull();
    expect(extractDomain("file:///home/user/notes.html")).toBeNull();
    expect(extractDomain("javascript:alert(1)")).toBeNull();
    expect(extractDomain("")).toBeNull();
    expect(extractDomain("not a url")).toBeNull();
  });

  it("matches exact and subdomain boundaries safely", () => {
    expect(domainMatches("reddit.com", "reddit.com")).toBe(true);
    expect(domainMatches("old.reddit.com", "reddit.com")).toBe(true);
    expect(domainMatches("notreddit.com", "reddit.com")).toBe(false);
    expect(normalizeDomainPattern("https://www.YouTube.com/watch?v=123")).toBe("youtube.com");
    expect(normalizeDomainPattern("javascript:alert(1)")).toBeNull();
  });

  it("detects YouTube Shorts without flagging regular videos or channels", () => {
    expect(isYouTubeShorts("https://www.youtube.com/shorts/abc123")).toBe(true);
    expect(isYouTubeShorts("https://m.youtube.com/shorts/xyz?feature=share")).toBe(true);
    expect(isYouTubeShorts("https://youtube.com/shorts")).toBe(true);
    expect(isYouTubeShorts("https://www.youtube.com/watch?v=dQw4w9WgXcQ")).toBe(false);
    expect(isYouTubeShorts("https://www.youtube.com/@shorts")).toBe(false);
    expect(isYouTubeShorts("https://www.youtube.com/shortstory")).toBe(false);
  });

  it("classifies relay host, custom lists, and curated domain sets with proper precedence", () => {
    const settings = makeSettings({
      customAllowlist: ["reddit.com"],
      customBlocklist: ["chatgpt.com", "khanacademy.org"],
      relayUrl: "https://studyflow.example.ts.net",
    });

    expect(classifyDomain("studyflow.example.ts.net", settings)).toBe("study");
    expect(classifyDomain("old.reddit.com", settings)).toBe("study");
    expect(classifyDomain("chatgpt.com", settings)).toBe("distraction");
    expect(classifyDomain("khanacademy.org", settings)).toBe("distraction");

    const defaults = makeSettings();
    expect(classifyDomain("artofproblemsolving.com", defaults)).toBe("study");
    expect(classifyDomain("esuhsd.instructure.com", defaults)).toBe("study");
    expect(classifyDomain("github.com", defaults)).toBe("research");
    expect(classifyDomain("arxiv.org", defaults)).toBe("research");
    expect(classifyDomain("claude.ai", defaults)).toBe("reference");
    expect(classifyDomain("discord.com", defaults)).toBe("distraction");
    expect(classifyDomain("nytimes.com", defaults)).toBe("neutral");
  });
});

describe("blocker & DNR rules", () => {
  const nowMs = Date.parse("2026-12-06T14:00:00");

  it("enforces mode, relay should_focus, pause, bypasses, and internal URL exemptions", () => {
    const studyBlocks = makeSettings({ mode: "study_blocks" });
    expect(isFocusActiveNow(studyBlocks, null, nowMs)).toBe(false);
    expect(isFocusActiveNow(studyBlocks, makeRelay(false), nowMs)).toBe(false);
    expect(isFocusActiveNow(studyBlocks, makeRelay(true), nowMs)).toBe(true);

    expect(
      evaluateBlock("https://reddit.com/r/all", studyBlocks, makeRelay(false), [], nowMs).blocked
    ).toBe(false);
    expect(
      evaluateBlock("https://reddit.com/r/all", studyBlocks, makeRelay(true), [], nowMs).blocked
    ).toBe(true);

    // Internal and relay pages are never blocked even in strict_study.
    const strict = makeSettings({ mode: "strict_study", relayUrl: "https://studyflow.example.ts.net" });
    expect(evaluateBlock("chrome://settings", strict, null, [], nowMs).blocked).toBe(false);
    expect(
      evaluateBlock("https://studyflow.example.ts.net/app", strict, null, [], nowMs).blocked
    ).toBe(false);
    expect(evaluateBlock("https://nytimes.com", strict, null, [], nowMs).blocked).toBe(true);
    expect(evaluateBlock("https://khanacademy.org", strict, null, [], nowMs).blocked).toBe(false);
    expect(evaluateBlock("https://github.com", strict, null, [], nowMs).blocked).toBe(false);
    expect(evaluateBlock("https://claude.ai", strict, null, [], nowMs).blocked).toBe(false);

    // Paused guard disables blocking everywhere.
    const paused = makeSettings({ mode: "always", pauseUntilMs: nowMs + 60_000 });
    expect(isFocusActiveNow(paused, makeRelay(true), nowMs)).toBe(false);
    expect(evaluateBlock("https://tiktok.com", paused, makeRelay(true), [], nowMs).blocked).toBe(
      false
    );

    // Unexpired bypass allows site; expired bypass blocks again.
    const bypasses: ActiveBypass[] = [
      { domain: "reddit.com", expiresAtMs: nowMs + 120_000, reason: "research thread" },
      { domain: "discord.com", expiresAtMs: nowMs - 1_000, reason: "expired" },
    ];
    expect(
      evaluateBlock("https://old.reddit.com/r/cpp", strict, null, bypasses, nowMs).blocked
    ).toBe(false);
    expect(
      evaluateBlock("https://discord.com/channels/1", strict, null, bypasses, nowMs).blocked
    ).toBe(true);
  });

  it("handles YouTube Shorts vs full YouTube settings", () => {
    const shortsOnly = makeSettings({
      mode: "always",
      blockYTShorts: true,
      blockYouTubeAll: false,
    });
    expect(
      evaluateBlock("https://www.youtube.com/shorts/abc", shortsOnly, null, [], nowMs).blocked
    ).toBe(true);
    expect(
      evaluateBlock("https://www.youtube.com/watch?v=abc", shortsOnly, null, [], nowMs).blocked
    ).toBe(false);

    const ytAll = makeSettings({
      mode: "always",
      blockYTShorts: true,
      blockYouTubeAll: true,
    });
    expect(evaluateBlock("https://www.youtube.com/watch?v=abc", ytAll, null, [], nowMs).blocked).toBe(
      true
    );
    expect(evaluateBlock("https://youtu.be/abc", ytAll, null, [], nowMs).blocked).toBe(true);
  });

  it("computes toolbar badge states for off, paused, strict, active, and standby", () => {
    expect(computeBadgeState(makeSettings({ mode: "off" }), makeRelay(true), nowMs).text).toBe("");
    expect(
      computeBadgeState(makeSettings({ mode: "always", pauseUntilMs: nowMs + 1000 }), null, nowMs)
        .text
    ).toBe("PAU");
    expect(computeBadgeState(makeSettings({ mode: "strict_study" }), null, nowMs).text).toBe("STR");
    expect(computeBadgeState(makeSettings({ mode: "study_blocks" }), makeRelay(true), nowMs).text).toBe(
      "ON"
    );
    expect(
      computeBadgeState(makeSettings({ mode: "study_blocks" }), makeRelay(false), nowMs).text
    ).toBe("");
  });

  it("expires study_blocks cleanly past active_block.end and honors running timer", () => {
    const studyBlocks = makeSettings({ mode: "study_blocks" });
    const blockOnlyRelay: RelayStatusSnapshot = {
      ...makeRelay(true),
      timer: { state: "idle", elapsed_sec: 0 },
    };
    expect(isFocusActiveNow(studyBlocks, blockOnlyRelay, Date.parse("2026-12-06T14:59:00"))).toBe(true);
    expect(isFocusActiveNow(studyBlocks, blockOnlyRelay, Date.parse("2026-12-06T15:00:00"))).toBe(false);
    expect(isFocusActiveNow(studyBlocks, blockOnlyRelay, Date.parse("2026-12-06T16:30:00"))).toBe(false);

    // Free-running timer without an active block stays active; stale idle relay without active_block does not.
    const runningTimerOnly: RelayStatusSnapshot = {
      ...makeRelay(true),
      active_block: null,
      timer: { state: "running", elapsed_sec: 30, started_at: "2026-12-06T14:00:00Z" },
    };
    expect(isFocusActiveNow(studyBlocks, runningTimerOnly, Date.parse("2026-12-06T16:30:00"))).toBe(true);

    const staleIdleNoBlock: RelayStatusSnapshot = {
      ...makeRelay(true),
      active_block: null,
      timer: { state: "idle", elapsed_sec: 0 },
    };
    expect(isFocusActiveNow(studyBlocks, staleIdleNoBlock, nowMs)).toBe(false);

    // isDomainCoveredByDnr distinguishes DNR-redirected distraction domains from non-DNR rules.
    const strict = makeSettings({ mode: "strict_study", blockYTShorts: true, blockYouTubeAll: false });
    expect(isDomainCoveredByDnr("reddit.com", strict, null, [], nowMs)).toBe(true);
    expect(isDomainCoveredByDnr("nytimes.com", strict, null, [], nowMs)).toBe(false);
    expect(isDomainCoveredByDnr("youtube.com", strict, null, [], nowMs)).toBe(false);
  });

  it("builds deterministic cross-browser DNR rules respecting allowlists and bypasses", () => {
    expect(
      buildDnrRules(makeSettings({ mode: "off" }), makeRelay(true), [], nowMs, "/blocked/blocked.html")
    ).toEqual([]);

    const settings = makeSettings({
      mode: "always",
      blockYouTubeAll: true,
      customBlocklist: ["news.ycombinator.com"],
      customAllowlist: ["discord.com", "old.reddit.com"],
    });
    const bypasses: ActiveBypass[] = [
      { domain: "twitch.tv", expiresAtMs: nowMs + 60_000, reason: "robotics stream" },
    ];

    const rulesA = buildDnrRules(settings, null, bypasses, nowMs, "/blocked/blocked.html");
    const rulesB = buildDnrRules(settings, null, bypasses, nowMs, "/blocked/blocked.html");
    expect(rulesA).toEqual(rulesB);

    const filters = rulesA.map((r) => r.condition.urlFilter);
    expect(filters).toContain("||news.ycombinator.com^");
    expect(filters).toContain("||youtube.com^");
    expect(filters).toContain("||youtu.be^");
    expect(filters).not.toContain("||discord.com^");
    expect(filters).not.toContain("||twitch.tv^");

    // Subdomain allowlist emits a priority-2 allow rule overriding reddit.com.
    const subAllow = rulesA.find((r) => r.condition.urlFilter === "||old.reddit.com^");
    expect(subAllow).toBeDefined();
    expect(subAllow?.action.type).toBe("allow");
    expect(subAllow?.priority).toBe(2);

    for (const r of rulesA) {
      expect(r.condition.resourceTypes).toEqual(["main_frame", "sub_frame"]);
      expect(r.condition.urlFilter).toMatch(/^\|\|[^^]+\^$/);
    }
  });


  it("caps DNR rules at MAX_DYNAMIC_DNR_RULES and prioritizes allow rules", () => {
    // Create settings with a large customBlocklist that would exceed 5000 rules
    const largeBlocklist = [];
    for (let i = 0; i < 6000; i++) {
      largeBlocklist.push(`site-${i}.example.com`);
    }
    const settings = makeSettings({
      mode: "always",
      customBlocklist: largeBlocklist,
      customAllowlist: ["sub.site-0.example.com"],
    });
    const rules = buildDnrRules(settings, null, [], Date.now(), "/blocked/blocked.html");
    // Total rules should be capped at MAX_DYNAMIC_DNR_RULES (5000)
    expect(rules.length).toBeLessThanOrEqual(MAX_DYNAMIC_DNR_RULES);
    // Allow rules (priority 2) should be preserved; redirect rules (priority 1) should be truncated
    const allowRules = rules.filter((r) => r.priority === 2);
    const redirectRules = rules.filter((r) => r.priority === 1);
    expect(allowRules.length).toBeGreaterThan(0);
    // All redirect rules should have priority 1
    expect(redirectRules.every((r) => r.priority === 1)).toBe(true);
    // Total should not exceed 5000
    expect(rules.length).toBeLessThanOrEqual(5000);
  });
  it("respects ignoredDomains in blocker, DNR rules, and bypass logging", () => {
    const strictWithIgnored = makeSettings({
      mode: "strict_study",
      customBlocklist: ["bank.example.org"],
      ignoredDomains: ["bank.example.org", "old.reddit.com"],
    });

    // Ignored domains are never blocked even in strict_study or customBlocklist.
    expect(
      evaluateBlock("https://portal.bank.example.org/login", strictWithIgnored, null, [], nowMs)
        .blocked
    ).toBe(false);
    expect(
      evaluateBlock("https://old.reddit.com/r/physics", strictWithIgnored, null, [], nowMs).blocked
    ).toBe(false);

    const rules = buildDnrRules(strictWithIgnored, null, [], nowMs, "/blocked/blocked.html");
    const filters = rules.map((r) => r.condition.urlFilter);
    expect(filters).not.toContain("||bank.example.org^");
    const subAllow = rules.find((r) => r.condition.urlFilter === "||old.reddit.com^");
    expect(subAllow?.action.type).toBe("allow");
    expect(subAllow?.priority).toBe(2);
  });

  it("reuses evaluateBlock semantics in isDomainCoveredByDnr and classifyDomain (ignored + relay host)", () => {
    const settings = makeSettings({
      mode: "always",
      customBlocklist: ["bank.example.org", "reddit.com"],
      ignoredDomains: ["bank.example.org"],
      relayUrl: "https://studyflow.example.ts.net",
    });

    // Ignored domain: never classified as distraction, never blocked, never DNR-covered.
    expect(classifyDomain("bank.example.org", settings)).toBe("neutral");
    expect(classifyDomain("portal.bank.example.org", settings)).toBe("neutral");
    expect(evaluateBlock("https://portal.bank.example.org/login", settings, null, [], nowMs).blocked).toBe(false);
    expect(isDomainCoveredByDnr("bank.example.org", settings, null, [], nowMs)).toBe(false);
    expect(isDomainCoveredByDnr("portal.bank.example.org", settings, null, [], nowMs)).toBe(false);

    // Relay host: study + never blocked/DNR-covered even if blocklisted.
    const relaySettings = makeSettings({
      mode: "strict_study",
      customBlocklist: ["studyflow.example.ts.net"],
      relayUrl: "https://studyflow.example.ts.net",
    });
    expect(classifyDomain("studyflow.example.ts.net", relaySettings)).toBe("study");
    expect(isDomainCoveredByDnr("studyflow.example.ts.net", relaySettings, null, [], nowMs)).toBe(false);

    // Active bypass / inactive focus also agree with evaluateBlock.
    const bypasses: ActiveBypass[] = [
      { domain: "reddit.com", expiresAtMs: nowMs + 60_000, reason: "research" },
    ];
    expect(isDomainCoveredByDnr("reddit.com", settings, null, bypasses, nowMs)).toBe(false);
    expect(isDomainCoveredByDnr("reddit.com", settings, null, [], nowMs)).toBe(true);
    const off = makeSettings({ mode: "off" });
    expect(isDomainCoveredByDnr("reddit.com", off, null, [], nowMs)).toBe(false);
  });
});

describe("tracker & analytics", () => {
  it("caps single-tick flushes at 300s, skips ignored domains, and prunes >14d history", () => {
    const baseMs = new Date(2026, 11, 6, 15, 30, 0).getTime();
    const staleDate = formatLocalDate(addLocalDays(baseMs, -16));
    const initialDays: Record<string, BrowserUsageDay> = {
      [staleDate]: {
        date: staleDate,
        by_domain: { "khanacademy.org": { category: "study", seconds: 600, visits: 1, blocked: 0 } },
        blocked_attempts: 0,
        bypasses: 0,
      },
    };
    const settings = makeSettings({ ignoredDomains: ["slack.com"] });

    // 2 hours elapsed without tick -> capped at 300s.
    const session: ActiveSession = {
      tabId: 1,
      domain: "khanacademy.org",
      category: "study",
      startedAtMs: baseMs - 7_200_000,
      lastTickMs: baseMs - 7_200_000,
    };

    const res1 = flushSessionSeconds(initialDays, {}, session, baseMs, settings);
    expect(res1.flushedSec).toBe(MAX_TICK_FLUSH_SEC);
    const todayKey = formatLocalDate(baseMs);
    expect(res1.localDays[staleDate]).toBeUndefined();
    expect(res1.localDays[todayKey].by_domain["khanacademy.org"].seconds).toBe(300);
    expect(res1.localDays[todayKey].hourly_study_sec?.["15"]).toBe(300);
    expect(res1.pendingDeltas[todayKey].deltas["khanacademy.org"].seconds).toBe(300);

    // Ignored domains record zero seconds.
    const ignoredSession: ActiveSession = {
      tabId: 2,
      domain: "app.slack.com",
      category: "neutral",
      startedAtMs: baseMs - 120_000,
      lastTickMs: baseMs - 120_000,
    };
    const res2 = flushSessionSeconds(
      res1.localDays,
      res1.pendingDeltas,
      ignoredSession,
      baseMs,
      settings
    );
    expect(res2.flushedSec).toBe(0);
    expect(res2.localDays[todayKey].by_domain["app.slack.com"]).toBeUndefined();
  });

  it("splits flushed seconds at midnight instead of crediting all to nowMs", () => {
    const settings = makeSettings();
    // Session last ticked 23:58 on Dec 6; flushed at 00:02 on Dec 7 (240s).
    const lastTickMs = new Date(2026, 11, 6, 23, 58, 0).getTime();
    const nowMs = new Date(2026, 11, 7, 0, 2, 0).getTime();
    const session: ActiveSession = {
      tabId: 1,
      domain: "khanacademy.org",
      category: "study",
      startedAtMs: lastTickMs,
      lastTickMs,
    };

    // 120s belong to Dec 6 hour 23, 120s to Dec 7 hour 0.
    expect(splitFlushSegments(nowMs, 240)).toEqual([
      { dateKey: "2026-12-06", hourKey: "23", seconds: 120 },
      { dateKey: "2026-12-07", hourKey: "0", seconds: 120 },
    ]);

    const res = flushSessionSeconds({}, {}, session, nowMs, settings);
    expect(res.flushedSec).toBe(240);
    expect(res.localDays["2026-12-06"].by_domain["khanacademy.org"].seconds).toBe(120);
    expect(res.localDays["2026-12-06"].hourly_study_sec?.["23"]).toBe(120);
    expect(res.localDays["2026-12-07"].by_domain["khanacademy.org"].seconds).toBe(120);
    expect(res.localDays["2026-12-07"].hourly_study_sec?.["0"]).toBe(120);
    expect(res.pendingDeltas["2026-12-06"].deltas["khanacademy.org"].seconds).toBe(120);
    expect(res.pendingDeltas["2026-12-07"].deltas["khanacademy.org"].seconds).toBe(120);

    // Flush ending exactly at midnight credits the prior day's last hour.
    const midnightMs = new Date(2026, 11, 7, 0, 0, 0).getTime();
    expect(splitFlushSegments(midnightMs, 60)).toEqual([
      { dateKey: "2026-12-06", hourKey: "23", seconds: 60 },
    ]);
  });

  it("tracks blocked attempts and bypass logs with bounded length and respects ignoredDomains", () => {
    const nowMs = new Date(2026, 11, 6, 16, 10, 0).getTime();
    const settings = makeSettings({ ignoredDomains: ["private.example.org"] });
    const todayKey = formatLocalDate(nowMs);

    const b1 = recordDomainBlocked({}, {}, "reddit.com", settings, nowMs);
    expect(b1.localDays[todayKey].blocked_attempts).toBe(1);
    expect(b1.localDays[todayKey].by_domain["reddit.com"].blocked).toBe(1);

    const longReason = "x".repeat(200);
    const bp = recordDomainBypass(
      b1.localDays,
      b1.pendingDeltas,
      "reddit.com",
      longReason,
      5,
      "firefox",
      nowMs,
      settings
    );
    expect(bp.localDays[todayKey].bypasses).toBe(1);
    expect(bp.localDays[todayKey].bypass_logs?.[0].reason.length).toBe(120);
    expect(bp.pendingDeltas[todayKey].bypasses).toBe(1);

    // Ignored domain bypasses must not be recorded or queued for sync.
    const ignoredBp = recordDomainBypass(
      bp.localDays,
      bp.pendingDeltas,
      "sub.private.example.org",
      "internal login",
      5,
      "chrome",
      nowMs,
      settings
    );
    expect(ignoredBp.localDays[todayKey].bypasses).toBe(1);
    expect(ignoredBp.pendingDeltas[todayKey].bypasses).toBe(1);
  });

  it("caps localDays and pendingDeltas at 80 domains per day", () => {
    const nowMs = new Date(2026, 11, 6, 17, 0, 0).getTime();
    const todayKey = formatLocalDate(nowMs);
    const settings = makeSettings();

    let localDays: Record<string, BrowserUsageDay> = {};
    let pendingDeltas: Record<string, PendingDeltas> = {};

    for (let i = 0; i < 95; i++) {
      const domain = `site-${String(i).padStart(3, "0")}.example.com`;
      const visited = recordDomainVisit(localDays, pendingDeltas, domain, settings, nowMs);
      const flushed = flushSessionSeconds(
        visited.localDays,
        visited.pendingDeltas,
        {
          tabId: 1,
          domain,
          category: "neutral",
          startedAtMs: nowMs - (i + 1) * 1000,
          lastTickMs: nowMs - (i + 1) * 1000,
        },
        nowMs,
        settings
      );
      localDays = flushed.localDays;
      pendingDeltas = flushed.pendingDeltas;
    }

    expect(Object.keys(localDays[todayKey].by_domain).length).toBe(MAX_DOMAINS_PER_DAY);
    expect(Object.keys(pendingDeltas[todayKey].deltas).length).toBe(MAX_DOMAINS_PER_DAY);
    // Highest-duration domains and latest active domain are kept.
    expect(localDays[todayKey].by_domain["site-094.example.com"]).toBeDefined();
    expect(capDomainStats(localDays[todayKey].by_domain, 10)).toSatisfy(
      (m: Record<string, unknown>) => Object.keys(m).length === 10
    );
  });

  it("computes accurate daily and 7-day insights, top domains, and peak hours", () => {
    const nowMs = new Date(2026, 11, 6, 20, 0, 0).getTime();
    const today = formatLocalDate(nowMs);
    const yesterday = formatLocalDate(addLocalDays(nowMs, -1));
    const stale = formatLocalDate(addLocalDays(nowMs, -9));

    const empty = computeInsights({}, nowMs);
    expect(empty.today_focus_score).toBeNull();
    expect(empty.week_focus_score).toBeNull();
    expect(empty.hourly_study_min).toHaveLength(24);
    expect(empty.hourly_distraction_min).toHaveLength(24);
    expect(empty.insights.length).toBeGreaterThan(0);

    const days: Record<string, BrowserUsageDay> = {
      [today]: {
        date: today,
        by_domain: {
          "khanacademy.org": { category: "study", seconds: 2400, visits: 4, blocked: 0 },
          "github.com": { category: "research", seconds: 1200, visits: 3, blocked: 0 },
          "reddit.com": { category: "distraction", seconds: 600, visits: 2, blocked: 3 },
          "example.com": { category: "neutral", seconds: 300, visits: 1, blocked: 0 },
        },
        hourly_study_sec: { "19": 2400, "20": 1200 },
        hourly_dist_sec: { "21": 600 },
        blocked_attempts: 3,
        bypasses: 1,
      },
      [yesterday]: {
        date: yesterday,
        by_domain: {
          "artofproblemsolving.com": { category: "study", seconds: 1800, visits: 2, blocked: 0 },
          "tiktok.com": { category: "distraction", seconds: 0, visits: 0, blocked: 2 },
        },
        hourly_study_sec: { "19": 1800 },
        hourly_dist_sec: {},
        blocked_attempts: 2,
        bypasses: 0,
      },
      [stale]: {
        date: stale,
        by_domain: {
          "twitch.tv": { category: "distraction", seconds: 7200, visits: 1, blocked: 0 },
        },
        hourly_dist_sec: { "14": 7200 },
        blocked_attempts: 10,
        bypasses: 0,
      },
    };

    const insights = computeInsights(days, nowMs);
    expect(insights.today_study_min).toBe(60);
    expect(insights.today_distraction_min).toBe(10);
    expect(insights.today_neutral_min).toBe(5);
    expect(insights.today_focus_score).toBe(86);

    expect(insights.week_study_min).toBe(90);
    expect(insights.week_distraction_min).toBe(10);
    expect(insights.week_focus_score).toBe(90);
    expect(insights.blocked_today).toBe(3);
    expect(insights.blocked_week).toBe(5);
    expect(insights.bypasses_today).toBe(1);
    expect(insights.bypasses_week).toBe(1);

    expect(insights.top_study_domains.map((d) => d.domain)).toEqual([
      "khanacademy.org",
      "artofproblemsolving.com",
      "github.com",
    ]);
    expect(insights.top_distraction_domains.map((d) => d.domain)).toEqual([
      "reddit.com",
      "tiktok.com",
    ]);
    expect(insights.hourly_study_min[19]).toBe(70);
    expect(insights.hourly_study_min[20]).toBe(20);
    expect(insights.hourly_distraction_min[21]).toBe(10);
    expect(insights.peak_focus_hours[0]).toBe(19);
    expect(insights.peak_distraction_hours).toEqual([21]);
  });
});

describe("relayClient & browserApi", () => {
  const originalGlobals = {
    browser: (globalThis as { browser?: unknown }).browser,
    chrome: (globalThis as { chrome?: unknown }).chrome,
    fetch: globalThis.fetch,
  };

  afterEach(() => {
    (globalThis as { browser?: unknown }).browser = originalGlobals.browser;
    (globalThis as { chrome?: unknown }).chrome = originalGlobals.chrome;
    globalThis.fetch = originalGlobals.fetch;
  });

  it("sanitizes relay URLs safely", () => {
    expect(sanitizeRelayUrl("https://studyflow.example.ts.net/")).toBe(
      "https://studyflow.example.ts.net"
    );
    expect(sanitizeRelayUrl("http://localhost:8000/")).toBe("http://localhost:8000");
    expect(sanitizeRelayUrl("http://127.0.0.1:8000")).toBe("http://127.0.0.1:8000");
    expect(sanitizeRelayUrl("http://100.64.0.10:8000")).toBe("http://100.64.0.10:8000");
    expect(sanitizeRelayUrl("http://example.com")).toBeNull();
    expect(sanitizeRelayUrl("javascript:alert(1)")).toBeNull();
    expect(sanitizeRelayUrl("file:///etc/hosts")).toBeNull();
    expect(sanitizeRelayUrl("https://user:pass@studyflow.example.ts.net")).toBeNull();
  });

  it("sends auth headers on fetchRelayStatus and pushBrowserUsage", async () => {
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    const mockFetch: typeof fetch = async (input, init) => {
      calls.push({ url: String(input), init });
      if (String(input).endsWith("/api/extension/status")) {
        return new Response(JSON.stringify(makeRelay(true)), { status: 200 });
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    };

    const status = await fetchRelayStatus(
      "https://studyflow.example.ts.net/",
      "secret-token",
      mockFetch
    );
    expect(status.ok).toBe(true);
    expect(calls[0]?.url).toBe("https://studyflow.example.ts.net/api/extension/status");
    const h0 = calls[0]?.init?.headers as Record<string, string>;
    expect(h0["X-Relay-Token"]).toBe("secret-token");
    expect(h0["Authorization"]).toBe("Bearer secret-token");

    const push = await pushBrowserUsage(
      "http://localhost:8000",
      "secret-token",
      { browser: "chrome", date: "2026-12-06", blocked_attempts: 2 },
      mockFetch
    );
    expect(push.ok).toBe(true);
    expect(calls[1]?.url).toBe("http://localhost:8000/api/usage/browser");
    expect(calls[1]?.init?.method).toBe("POST");
  });

  it("detects chrome, firefox, and safari runtime schemes", () => {
    const mockApi = (prefix: string) =>
      ({ runtime: { getURL: (p: string) => `${prefix}${p}` } }) as unknown as ExtensionApi;

    expect(detectBrowser(mockApi("moz-extension://abc-123/"))).toBe("firefox");
    expect(detectBrowser(mockApi("safari-web-extension://abc-123/"))).toBe("safari");
    expect(detectBrowser(mockApi("chrome-extension://abc-123/"))).toBe("chrome");
    expect(detectBrowser(null)).toBe("chrome");
  });

  it("creates extension tasks via POST /api/extension/task with auth headers and validation", async () => {
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    const mockFetch: typeof fetch = async (input, init) => {
      calls.push({ url: String(input), init });
      return new Response(
        JSON.stringify({ task: { id: "t-1", course: "AP Physics", title: "HW 4", remaining_min: 30 } }),
        { status: 201 }
      );
    };

    const ok = await createExtensionTask(
      "https://studyflow.example.ts.net/",
      "secret-token",
      {
        title: "  HW   4  ",
        course: " AP Physics ",
        description: "Source: https://example.com/page",
        do_today: true,
        estimated_minutes: 30.4,
      },
      mockFetch
    );
    expect(ok.ok).toBe(true);
    expect(calls[0]?.url).toBe("https://studyflow.example.ts.net/api/extension/task");
    expect(calls[0]?.init?.method).toBe("POST");
    const h = calls[0]?.init?.headers as Record<string, string>;
    expect(h["X-Relay-Token"]).toBe("secret-token");
    expect(h["Authorization"]).toBe("Bearer secret-token");
    expect(JSON.parse(String(calls[0]?.init?.body))).toEqual({
      title: "HW 4",
      course: "AP Physics",
      description: "Source: https://example.com/page",
      do_today: true,
      estimated_minutes: 30,
    });

    // Empty/whitespace titles and bad relay URLs never hit the network.
    const before = calls.length;
    expect((await createExtensionTask("https://studyflow.example.ts.net", "t", { title: "   " }, mockFetch)).ok).toBe(false);
    expect((await createExtensionTask("http://example.com", "t", { title: "HW" }, mockFetch)).ok).toBe(false);
    expect(calls.length).toBe(before);

    // Server errors surface their message.
    const errFetch: typeof fetch = async () =>
      new Response(JSON.stringify({ error: "title required" }), { status: 400 });
    const bad = await createExtensionTask("http://localhost:8000", "t", { title: "HW" }, errFetch);
    expect(bad.ok).toBe(false);
    if (!bad.ok) expect(bad.error).toBe("title required");

    expect(normalizeExtensionTaskPayload({ title: "x".repeat(500) })?.title).toHaveLength(200);
    expect(normalizeExtensionTaskPayload({ title: "HW", estimated_minutes: 99999 })?.estimated_minutes).toBe(1440);
    expect(normalizeExtensionTaskPayload({ title: "HW", estimated_minutes: 0 })?.estimated_minutes).toBeUndefined();
  });

  it("controls the extension timer via POST /api/extension/timer with validation", async () => {
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    const mockFetch: typeof fetch = async (input, init) => {
      calls.push({ url: String(input), init });
      return new Response(JSON.stringify({ timer: { state: "paused", elapsed_sec: 60 } }), {
        status: 200,
      });
    };

    const start = await controlExtensionTimer(
      "http://localhost:8000/",
      "tok",
      { action: "start", task_id: " task-9 ", minutes: 45 },
      mockFetch
    );
    expect(start.ok).toBe(true);
    expect(calls[0]?.url).toBe("http://localhost:8000/api/extension/timer");
    expect(JSON.parse(String(calls[0]?.init?.body))).toEqual({
      action: "start",
      task_id: "task-9",
      minutes: 45,
    });

    for (const action of ["pause", "resume", "stop"] as const) {
      const res = await controlExtensionTimer(
        "http://localhost:8000",
        "tok",
        { action },
        mockFetch
      );
      expect(res.ok).toBe(true);
      expect(JSON.parse(String(calls[calls.length - 1]?.init?.body))).toEqual({ action });
    }

    // Unknown actions and start-without-target are rejected before any fetch.
    const before = calls.length;
    expect(normalizeExtensionTimerPayload({ action: "bogus" as never })).toBeNull();
    expect(normalizeExtensionTimerPayload({ action: "start" })).toBeNull();
    expect(
      (await controlExtensionTimer("http://localhost:8000", "tok", { action: "start" }, mockFetch)).ok
    ).toBe(false);
    expect(calls.length).toBe(before);
  });

  it("falls back to AbortController timeout when AbortSignal.timeout is unavailable", async () => {
    const originalTimeout = (AbortSignal as { timeout?: unknown }).timeout;
    try {
      (AbortSignal as { timeout?: unknown }).timeout = undefined;
      vi.useFakeTimers();
      const signal = timeoutSignal(5_000);
      expect(signal).toBeDefined();
      expect(signal?.aborted).toBe(false);
      vi.advanceTimersByTime(5_000);
      expect(signal?.aborted).toBe(true);
    } finally {
      (AbortSignal as { timeout?: unknown }).timeout = originalTimeout;
      vi.useRealTimers();
    }
    expect(timeoutSignal(1_000)).toBeDefined();
  });

  it("rejects public http relay URLs via parseSafeRelayUrl (no cleartext token leak)", () => {
    expect(parseSafeRelayUrl("http://example.com")).toBeNull();
    expect(parseSafeRelayUrl("http://localhost:8000")).toBe("http://localhost:8000");
    expect(parseSafeRelayUrl("https://studyflow.example.ts.net/")).toBe(
      "https://studyflow.example.ts.net"
    );
  });

  it("sanitizes captured source URLs (no credentials, fragments, or secret params)", () => {
    expect(sanitizeSourceUrl("https://example.com/page?token=abc123&q=math#frag")).toBe(
      "https://example.com/page?token=redacted&q=math"
    );
    expect(sanitizeSourceUrl("https://user:pass@example.com/")).toBe("");
    expect(sanitizeSourceUrl("chrome://extensions")).toBe("");
    expect(sanitizeSourceUrl("javascript:alert(1)")).toBe("");
    expect(sanitizeSourceUrl("")).toBe("");
    expect(sanitizeSourceUrl(undefined)).toBe("");
  });
});

function createMockExtensionHarness(initialTabs: ExtensionTab[] = [], options: { withSessionStorage?: boolean } = {}) {
  const store = new Map<string, unknown>();
  const sessionStore = new Map<string, unknown>();
  let dnrRules: DnrRule[] = [];
  let badgeText = "";
  let badgeColor = "";
  const tabs = new Map<number, ExtensionTab>(
    initialTabs.map((t, idx) => [t.id ?? idx + 1, { id: t.id ?? idx + 1, ...t }])
  );
  const alarms = new Map<string, { name: string; scheduledTime: number }>();

  let onMessageCb:
    | ((
        msg: unknown,
        sender: ExtensionMessageSender,
        sendResponse: (res?: unknown) => void
      ) => boolean | void)
    | undefined;
  let onUpdatedCb:
    | ((tabId: number, changeInfo: { url?: string; status?: string }, tab: ExtensionTab) => void)
    | undefined;
  let onFocusChangedCb: ((windowId: number) => void) | undefined;

  const api: ExtensionApi = {
    runtime: {
      getURL: (p: string) => `chrome-extension://test-id/${p.replace(/^\//, "")}`,
      sendMessage: async () => {
        throw new Error("not used in background harness");
      },
      onInstalled: { addListener: () => {} },
      onStartup: { addListener: () => {} },
      onMessage: {
        addListener: (cb) => {
          onMessageCb = cb;
        },
      },
    },
    storage: {
      local: {
        get: async (keys) => {
          const out: Record<string, unknown> = {};
          const list = Array.isArray(keys) ? keys : typeof keys === "string" ? [keys] : [];
          for (const k of list) {
            if (store.has(k)) out[k] = store.get(k);
          }
          return out;
        },
        set: async (items) => {
          for (const [k, v] of Object.entries(items)) {
            store.set(k, structuredClone(v));
          }
        },
        remove: async (keys) => {
          const list = Array.isArray(keys) ? keys : [keys];
          for (const k of list) store.delete(k);
        },
      },
      ...(options.withSessionStorage
        ? {
            session: {
              get: async (keys?: string | string[] | Record<string, unknown> | null) => {
                const out: Record<string, unknown> = {};
                const list = Array.isArray(keys) ? keys : typeof keys === "string" ? [keys] : [];
                for (const k of list) {
                  if (sessionStore.has(k)) out[k] = sessionStore.get(k);
                }
                return out;
              },
              set: async (items: Record<string, unknown>) => {
                for (const [k, v] of Object.entries(items)) {
                  sessionStore.set(k, structuredClone(v));
                }
              },
              remove: async (keys: string | string[]) => {
                const list = Array.isArray(keys) ? keys : [keys];
                for (const k of list) sessionStore.delete(k);
              },
            },
          }
        : {}),
    },
    tabs: {
      query: async () => Array.from(tabs.values()).filter((t) => t.active),
      get: async (tabId) => {
        const t = tabs.get(tabId);
        if (!t) throw new Error("no tab");
        return t;
      },
      update: async (tabId, props) => {
        const cur = tabs.get(tabId) ?? { id: tabId };
        const next = { ...cur, ...props };
        tabs.set(tabId, next);
        return next;
      },
      onActivated: { addListener: () => {} },
      onUpdated: {
        addListener: (cb) => {
          onUpdatedCb = cb;
        },
      },
    },
    windows: {
      WINDOW_ID_NONE: -1,
      getLastFocused: async () => ({ id: 1, focused: true, incognito: false }),
      onFocusChanged: {
        addListener: (cb) => {
          onFocusChangedCb = cb;
        },
      },
    },
    alarms: {
      create: async (name, info) => {
        alarms.set(name, { name, scheduledTime: info.when ?? Date.now() + 60_000 });
      },
      clear: async (name) => alarms.delete(name),
      get: async (name) => alarms.get(name),
      onAlarm: { addListener: () => {} },
    },
    action: {
      setBadgeText: async ({ text }) => {
        badgeText = text;
      },
      setBadgeBackgroundColor: async ({ color }) => {
        badgeColor = color;
      },
      setTitle: async () => {},
    },
    declarativeNetRequest: {
      getDynamicRules: async () => dnrRules,
      updateDynamicRules: async ({ removeRuleIds = [], addRules = [] }) => {
        const removeSet = new Set(removeRuleIds);
        dnrRules = [...dnrRules.filter((r) => !removeSet.has(r.id)), ...addRules];
      },
    },
  };

  registerBackgroundListeners(api);

  async function dispatchMessage<T = unknown>(
    msg: unknown,
    sender: ExtensionMessageSender = {
      id: "test-id",
      url: "chrome-extension://test-id/popup/popup.html",
    }
  ): Promise<{ syncReturn: boolean | void; response: T }> {
    let syncReturn: boolean | void = undefined;
    const response = await new Promise<T>((resolve) => {
      syncReturn = onMessageCb!(msg, sender, (res) => resolve(res as T));
    });
    return { syncReturn, response };
  }

  return {
    api,
    store,
    sessionStore,
    tabs,
    alarms,
    getDnrRules: () => dnrRules,
    getBadge: () => ({ text: badgeText, color: badgeColor }),
    dispatchMessage,
    triggerTabUpdate: (tabId: number, changeInfo: { url?: string; status?: string }, tab: ExtensionTab) =>
      onUpdatedCb?.(tabId, changeInfo, tab),
    triggerFocusChange: (windowId: number) => onFocusChangedCb?.(windowId),
  };
}

describe("background worker message & tab lifecycle", () => {
  const originalFetch = globalThis.fetch;

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it("handles synchronous onMessage return true and state mutations without memory leaks", async () => {
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/api/extension/status")) {
        return new Response(JSON.stringify(makeRelay(true)), { status: 200 });
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }) as typeof fetch;

    const harness = createMockExtensionHarness([
      { id: 10, active: true, url: "https://khanacademy.org/math", incognito: false },
    ]);

    const { syncReturn, response: state1 } = await harness.dispatchMessage<{
      ok: true;
      activeTabDomain: string | null;
      activeTabCategory: string | null;
      settings: ExtensionSettings;
      focusActiveNow: boolean;
    }>({ type: "GET_STATE" });

    expect(syncReturn).toBe(true);
    expect(state1.ok).toBe(true);
    expect(state1.activeTabDomain).toBe("khanacademy.org");
    expect(state1.activeTabCategory).toBe("study");

    // SET_MODE -> always activates blocking & builds DNR rules immediately.
    const { response: alwaysRes } = await harness.dispatchMessage<{
      ok: true;
      focusActiveNow: boolean;
    }>({ type: "SET_MODE", mode: "always" });
    expect(alwaysRes.focusActiveNow).toBe(true);
    expect(harness.getBadge().text).toBe("ON");
    expect(harness.getDnrRules().length).toBeGreaterThan(0);

    // Block YouTube Shorts via tabs.onUpdated.
    const shortsTab: ExtensionTab = {
      id: 11,
      active: false,
      url: "https://www.youtube.com/shorts/xyz123",
      incognito: false,
    };
    harness.tabs.set(11, shortsTab);
    harness.triggerTabUpdate(11, { url: shortsTab.url }, shortsTab);

    // Wait a tick for async lock queue to settle.
    const { response: afterShorts } = await harness.dispatchMessage<{
      lastBlockedDomain: string | null;
      todayInsights: { blocked_today: number };
    }>({ type: "GET_STATE" });
    expect(harness.tabs.get(11)?.url).toContain("blocked/blocked.html");
    expect(afterShorts.lastBlockedDomain).toBe("youtube.com");
    expect(afterShorts.todayInsights.blocked_today).toBe(1);

    // Incognito tab gets blocked when needed, but NEVER logged in stats/lastBlockedDomain.
    const incogTab: ExtensionTab = {
      id: 12,
      active: true,
      url: "https://reddit.com/r/funny",
      incognito: true,
    };
    harness.tabs.set(12, incogTab);
    harness.triggerTabUpdate(12, { url: incogTab.url }, incogTab);

    const { response: afterIncog } = await harness.dispatchMessage<{
      lastBlockedDomain: string | null;
      todayInsights: { blocked_today: number };
    }>({ type: "GET_STATE" });
    expect(harness.tabs.get(12)?.url).toContain("blocked/blocked.html");
    expect(afterIncog.lastBlockedDomain).toBe("youtube.com");
    expect(afterIncog.todayInsights.blocked_today).toBe(1);

    // GRANT_BYPASS validates reason length and adds bypass + alarm.
    const { response: badBypass } = await harness.dispatchMessage<{ ok: boolean; error?: string }>({
      type: "GRANT_BYPASS",
      domain: "reddit.com",
      minutes: 5,
      reason: "no",
    });
    expect(badBypass.ok).toBe(false);

    const { response: goodBypass } = await harness.dispatchMessage<{
      ok: true;
      activeBypasses: ActiveBypass[];
      todayInsights: { bypasses_today: number };
    }>({
      type: "GRANT_BYPASS",
      domain: "reddit.com",
      minutes: 5,
      reason: "Checking AP Physics solution post",
    });
    expect(goodBypass.ok).toBe(true);
    expect(goodBypass.activeBypasses.map((b) => b.domain)).toContain("reddit.com");
    expect(goodBypass.todayInsights.bypasses_today).toBe(1);
    expect(harness.alarms.has("studyflow-bypass:reddit.com")).toBe(true);

    // PAUSE_GUARD pauses and sets badge to PAU.
    const { response: paused } = await harness.dispatchMessage<{ focusActiveNow: boolean }>({
      type: "PAUSE_GUARD",
      minutes: 10,
    });
    expect(paused.focusActiveNow).toBe(false);
    expect(harness.getBadge().text).toBe("PAU");
    expect(harness.getDnrRules()).toEqual([]);

    // DNR-redirected blocked.html counts once on changeInfo.url and NOT again on status=complete.
    const dnrUrl = "chrome-extension://test-id/blocked/blocked.html?domain=twitch.tv&reason=always";
    harness.triggerTabUpdate(13, { url: dnrUrl }, { id: 13, active: false, url: dnrUrl, incognito: false });
    harness.triggerTabUpdate(13, { status: "complete" }, { id: 13, active: false, url: dnrUrl, incognito: false });

    const { response: afterDnr } = await harness.dispatchMessage<{
      lastBlockedDomain: string | null;
      todayInsights: { blocked_today: number };
    }>({ type: "GET_STATE" });
    expect(afterDnr.lastBlockedDomain).toBe("twitch.tv");
    expect(afterDnr.todayInsights.blocked_today).toBe(2);

    // SYNC_NOW pushes pending deltas and pulls relay status.
    const { response: synced } = await harness.dispatchMessage<{
      ok: true;
      relay: RelayStatusSnapshot | null;
      lastSyncAtMs: number;
      lastSyncError: string;
    }>({ type: "SYNC_NOW" });
    expect(synced.ok).toBe(true);
    expect(synced.relay?.should_focus).toBe(true);
    expect(synced.lastSyncAtMs).toBeGreaterThan(0);
    expect(synced.lastSyncError).toBe("");

    // CLEAR_LOCAL_DATA wipes local stats and bypasses.
    const { response: cleared } = await harness.dispatchMessage<{
      lastBlockedDomain: string | null;
      activeBypasses: ActiveBypass[];
      todayInsights: { blocked_today: number };
    }>({ type: "CLEAR_LOCAL_DATA" });
    expect(cleared.lastBlockedDomain).toBeNull();
    expect(cleared.activeBypasses).toEqual([]);
    expect(cleared.todayInsights.blocked_today).toBe(0);

    harness.triggerFocusChange(-1);
  });

  it("handles ADD_TASK / CONTROL_TIMER / GET_ACTIVE_TAB and rejects them from incognito", async () => {
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      calls.push({ url, init });
      if (url.endsWith("/api/extension/task")) {
        return new Response(
          JSON.stringify({ task: { id: "t-9", course: "AP Physics", title: "HW 4", remaining_min: 30 } }),
          { status: 201 }
        );
      }
      if (url.endsWith("/api/extension/timer")) {
        return new Response(
          JSON.stringify({ timer: { state: "running", elapsed_sec: 0, task_id: "t-9" } }),
          { status: 200 }
        );
      }
      if (url.endsWith("/api/extension/status")) {
        return new Response(JSON.stringify(makeRelay(true)), { status: 200 });
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }) as typeof fetch;

    const harness = createMockExtensionHarness([
      {
        id: 40,
        active: true,
        url: "https://example.com/lecture?token=leakme&q=physics",
        title: "Physics Lecture 4",
        incognito: false,
      } as unknown as ExtensionTab,
    ]);

    // GET_ACTIVE_TAB returns clean title + sanitized URL (secret param redacted).
    const { response: tabInfo } = await harness.dispatchMessage<{
      ok: boolean;
      title: string;
      url: string;
    }>({ type: "GET_ACTIVE_TAB" });
    expect(tabInfo.ok).toBe(true);
    expect(tabInfo.title).toBe("Physics Lecture 4");
    expect(tabInfo.url).toContain("token=redacted");
    expect(tabInfo.url).not.toContain("leakme");

    // ADD_TASK posts to the relay and returns refreshed popup state.
    const { response: added } = await harness.dispatchMessage<{
      ok: boolean;
      relay: RelayStatusSnapshot | null;
    }>({
      type: "ADD_TASK",
      payload: { title: "HW 4", course: "AP Physics", do_today: true, estimated_minutes: 30 },
    });
    expect(added.ok).toBe(true);
    expect(added.relay?.should_focus).toBe(true);
    const taskCall = calls.find((c) => c.url.endsWith("/api/extension/task"));
    expect(taskCall).toBeDefined();
    expect(JSON.parse(String(taskCall?.init?.body))).toEqual({
      title: "HW 4",
      course: "AP Physics",
      do_today: true,
      estimated_minutes: 30,
    });

    // Whitespace-only titles are rejected without a network call.
    const beforeBad = calls.filter((c) => c.url.endsWith("/api/extension/task")).length;
    const { response: badAdd } = await harness.dispatchMessage<{ ok: boolean; error?: string }>({
      type: "ADD_TASK",
      payload: { title: "   " },
    });
    expect(badAdd.ok).toBe(false);
    expect(calls.filter((c) => c.url.endsWith("/api/extension/task"))).toHaveLength(beforeBad);

    // CONTROL_TIMER start/pause round-trips through the relay.
    const { response: started } = await harness.dispatchMessage<{
      ok: boolean;
      relay: RelayStatusSnapshot | null;
    }>({
      type: "CONTROL_TIMER",
      payload: { action: "start", task_id: "t-9", minutes: 30 },
    });
    expect(started.ok).toBe(true);
    expect(calls.some((c) => c.url.endsWith("/api/extension/timer"))).toBe(true);

    const { response: badTimer } = await harness.dispatchMessage<{ ok: boolean }>({
      type: "CONTROL_TIMER",
      payload: { action: "start" },
    });
    expect(badTimer.ok).toBe(false);

    // Incognito senders can never capture tasks, control the timer, or read tab info.
    const incogTab = {
      id: 41,
      active: true,
      url: "https://private.example.org/secret",
      title: "Private",
      incognito: true,
    } as unknown as ExtensionTab;
    const { response: incogAdd } = await harness.dispatchMessage<{ ok: boolean; error?: string }>(
      { type: "ADD_TASK", payload: { title: "Secret HW" } },
      { id: "test-id", url: "chrome-extension://test-id/blocked/blocked.html", tab: incogTab }
    );
    expect(incogAdd.ok).toBe(false);
    expect(incogAdd.error).toContain("private windows");

    const { response: incogTimer } = await harness.dispatchMessage<{ ok: boolean }>(
      { type: "CONTROL_TIMER", payload: { action: "pause" } },
      { id: "test-id", url: "chrome-extension://test-id/blocked/blocked.html", tab: incogTab }
    );
    expect(incogTimer.ok).toBe(false);

    const { response: incogTabInfo } = await harness.dispatchMessage<{
      ok: boolean;
      title: string;
      url: string;
    }>({ type: "GET_ACTIVE_TAB" }, { id: "test-id", url: "chrome-extension://test-id/blocked/blocked.html", tab: incogTab });
    expect(incogTabInfo.ok).toBe(true);
    expect(incogTabInfo.title).toBe("");
    expect(incogTabInfo.url).toBe("");
  });

  it("never logs incognito bypasses or blocks/tracks ignoredDomains in background worker", async () => {
    const pushRequests: string[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith("/api/usage/browser")) {
        pushRequests.push(String(init?.body ?? ""));
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }
      if (url.endsWith("/api/extension/status")) {
        return new Response(JSON.stringify(makeRelay(true)), { status: 200 });
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }) as typeof fetch;

    const harness = createMockExtensionHarness([
      { id: 20, active: true, url: "https://khanacademy.org", incognito: false },
    ]);

    await harness.dispatchMessage({
      type: "UPDATE_SETTINGS",
      patch: {
        mode: "strict_study",
        ignoredDomains: ["private-portal.org"],
        customBlocklist: ["private-portal.org"],
      },
    });

    // Ignored domain is never blocked, redirected, or recorded in storage.
    const ignoredTab: ExtensionTab = {
      id: 21,
      active: true,
      url: "https://sub.private-portal.org/secret?tok=abc",
      incognito: false,
    };
    harness.tabs.set(21, ignoredTab);
    harness.triggerTabUpdate(21, { url: ignoredTab.url }, ignoredTab);

    const { response: afterIgnored } = await harness.dispatchMessage<{
      lastBlockedDomain: string | null;
      todayInsights: { blocked_today: number };
    }>({ type: "GET_STATE" });
    expect(harness.tabs.get(21)?.url).toBe("https://sub.private-portal.org/secret?tok=abc");
    expect(afterIgnored.lastBlockedDomain).toBeNull();
    expect(afterIgnored.todayInsights.blocked_today).toBe(0);
    const storedDays = harness.store.get("sf_local_days") as Record<string, BrowserUsageDay> | undefined;
    const allStoredDomains = Object.values(storedDays ?? {}).flatMap((d) => Object.keys(d.by_domain));
    expect(allStoredDomains).not.toContain("sub.private-portal.org");

    // Incognito DNR-covered domain rejects GRANT_BYPASS to avoid an infinite redirect loop.
    const incogDnrTab: ExtensionTab = {
      id: 22,
      active: false,
      url: "https://reddit.com/r/askscience",
      incognito: true,
    };
    harness.tabs.set(22, incogDnrTab);
    harness.triggerTabUpdate(22, { url: incogDnrTab.url }, incogDnrTab);

    const { response: incogState } = await harness.dispatchMessage<{
      activeTabDomain: string | null;
      lastBlockedDomain: string | null;
      incognitoTab?: boolean;
      settings: ExtensionSettings;
    }>({ type: "GET_STATE" }, { id: "test-id", url: "chrome-extension://test-id/blocked/blocked.html", tab: incogDnrTab });
    expect(incogState.activeTabDomain).toBeNull();
    expect(incogState.lastBlockedDomain).toBeNull();
    expect(incogState.incognitoTab).toBe(true);
    expect(incogState.settings.relayToken).toBe("");

    const { response: dnrBypassReject } = await harness.dispatchMessage<{
      ok: boolean;
      error?: string;
    }>(
      {
        type: "GRANT_BYPASS",
        domain: "reddit.com",
        minutes: 5,
        reason: "incognito study lookup",
      },
      { id: "test-id", url: "chrome-extension://test-id/blocked/blocked.html", tab: incogDnrTab }
    );
    expect(dnrBypassReject.ok).toBe(false);
    expect(dnrBypassReject.error).toContain("private windows");

    // Non-DNR incognito block (e.g. strict_study neutral site) still allows ephemeral bypass without logging/persisting.
    const incogStrictTab: ExtensionTab = {
      id: 23,
      active: false,
      url: "https://nytimes.com/science",
      incognito: true,
    };
    harness.tabs.set(23, incogStrictTab);
    harness.triggerTabUpdate(23, { url: incogStrictTab.url }, incogStrictTab);
    await harness.dispatchMessage({ type: "GET_STATE" });
    expect(harness.tabs.get(23)?.url).toContain("blocked/blocked.html");

    const { response: incogBypass } = await harness.dispatchMessage<{
      ok: true;
      activeBypasses: ActiveBypass[];
      todayInsights: { bypasses_today: number };
    }>(
      {
        type: "GRANT_BYPASS",
        domain: "nytimes.com",
        minutes: 5,
        reason: "incognito study article",
      },
      { id: "test-id", url: "chrome-extension://test-id/blocked/blocked.html", tab: incogStrictTab }
    );
    expect(incogBypass.ok).toBe(true);
    expect(incogBypass.activeBypasses).toEqual([]);
    expect(incogBypass.todayInsights.bypasses_today).toBe(0);
    expect(harness.alarms.has("studyflow-bypass:nytimes.com")).toBe(false);
    expect(harness.store.get("sf_active_bypasses")).toEqual([]);
    expect(JSON.stringify(harness.store.get("sf_pending_deltas") ?? {})).not.toContain("nytimes.com");

    // Subsequent navigation on that incognito tab succeeds without logging.
    harness.tabs.set(23, incogStrictTab);
    harness.triggerTabUpdate(23, { url: incogStrictTab.url }, incogStrictTab);
    await harness.dispatchMessage({ type: "SYNC_NOW" });
    expect(harness.tabs.get(23)?.url).toBe("https://nytimes.com/science");
    expect(pushRequests.join("\n")).not.toContain("incognito study article");
  });

  it("releases withLock during network fetch, preserves in-flight pendingDeltas, and forces SYNC_NOW when auto-sync is off", async () => {
    let resolvePush!: (res: Response) => void;
    let pushEnteredResolve!: () => void;
    const pushEntered = new Promise<void>((resolve) => {
      pushEnteredResolve = resolve;
    });
    const pushedBodies: Array<Record<string, unknown>> = [];

    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith("/api/usage/browser")) {
        pushedBodies.push(JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>);
        pushEnteredResolve();
        return await new Promise<Response>((resolve) => {
          resolvePush = resolve;
        });
      }
      if (url.endsWith("/api/extension/status")) {
        return new Response(JSON.stringify(makeRelay(true)), { status: 200 });
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }) as typeof fetch;

    const harness = createMockExtensionHarness([
      { id: 30, active: true, url: "https://khanacademy.org", incognito: false },
    ]);

    // Configure token and disable auto-sync (syncEnabled: false).
    await harness.dispatchMessage({
      type: "UPDATE_SETTINGS",
      patch: {
        mode: "always",
        relayToken: "super-secret-token",
        syncEnabled: false,
      },
    });

    // GET_STATE hides relayToken for non-options callers and exposes it only when includeToken is true.
    const { response: popupState } = await harness.dispatchMessage<{ settings: ExtensionSettings }>({
      type: "GET_STATE",
    });
    expect(popupState.settings.relayToken).toBe("");
    const { response: optionsState } = await harness.dispatchMessage<{ settings: ExtensionSettings }>({
      type: "GET_STATE",
      includeToken: true,
    });
    expect(optionsState.settings.relayToken).toBe("super-secret-token");

    // Trigger an initial blocked site so pendingDeltas has data before SYNC_NOW.
    const tab1: ExtensionTab = {
      id: 31,
      active: false,
      url: "https://reddit.com/r/all",
      incognito: false,
    };
    harness.tabs.set(31, tab1);
    harness.triggerTabUpdate(31, { url: tab1.url }, tab1);
    await harness.dispatchMessage({ type: "GET_STATE" });

    // Start manual SYNC_NOW even though syncEnabled is false.
    const syncPromise = harness.dispatchMessage<{
      ok: true;
      lastSyncAtMs: number;
      lastSyncError: string;
    }>({ type: "SYNC_NOW" });

    // Wait until fetch(/api/usage/browser) is in flight (lock must be released now).
    await pushEntered;

    // While fetch is stalled, GET_STATE and fallback tab blocking MUST NOT hang on withLock!
    const stateWhileSyncing = await Promise.race([
      harness.dispatchMessage<{ ok: true }>({ type: "GET_STATE" }),
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error("GET_STATE stalled on withLock during fetch")), 250)
      ),
    ]);
    expect(stateWhileSyncing.response.ok).toBe(true);

    // Also record a new blocked domain while fetch is in flight to verify delta preservation.
    const tab2: ExtensionTab = {
      id: 32,
      active: false,
      url: "https://discord.com/app",
      incognito: false,
    };
    harness.tabs.set(32, tab2);
    harness.triggerTabUpdate(32, { url: tab2.url }, tab2);
    await harness.dispatchMessage({ type: "GET_STATE" });
    expect(harness.tabs.get(32)?.url).toContain("blocked/blocked.html");

    // Resolve the in-flight HTTP push and finish SYNC_NOW.
    resolvePush(new Response(JSON.stringify({ ok: true }), { status: 200 }));
    const { response: syncResult } = await syncPromise;
    expect(syncResult.ok).toBe(true);
    expect(syncResult.lastSyncAtMs).toBeGreaterThan(0);
    expect(syncResult.lastSyncError).toBe("");

    // First push contained reddit.com; post-sync pendingDeltas subtracted reddit.com and preserved discord.com!
    expect(JSON.stringify(pushedBodies[0])).toContain("reddit.com");
    const remainingPending = harness.store.get("sf_pending_deltas") as Record<string, PendingDeltas>;
    const remainingJson = JSON.stringify(remainingPending ?? {});
    expect(remainingJson).not.toContain("reddit.com");
    expect(remainingJson).toContain("discord.com");
  });

  it("does not mint GRANT_BYPASS while focus guard is inactive", async () => {
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ ok: true }), { status: 200 })) as typeof fetch;
    const harness = createMockExtensionHarness([
      { id: 50, active: true, url: "https://khanacademy.org", incognito: false },
    ]);
    // Default mode is study_blocks with no relay status -> focus inactive.
    const { response } = await harness.dispatchMessage<{ ok: boolean; error?: string }>({
      type: "GRANT_BYPASS",
      domain: "reddit.com",
      minutes: 5,
      reason: "should not be minted while inactive",
    });
    expect(response.ok).toBe(false);
    expect(response.error).toContain("not active");
    expect(harness.store.get("sf_active_bypasses") ?? []).toEqual([]);
  });

  it("persists incognito bypasses in storage.session so they survive a SW restart", async () => {
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/api/extension/status")) {
        return new Response(JSON.stringify(makeRelay(true)), { status: 200 });
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }) as typeof fetch;

    const harness = createMockExtensionHarness(
      [{ id: 60, active: true, url: "https://khanacademy.org", incognito: false }],
      { withSessionStorage: true }
    );
    await harness.dispatchMessage({
      type: "UPDATE_SETTINGS",
      patch: { mode: "strict_study" },
    });

    const incogTab: ExtensionTab = {
      id: 61,
      active: false,
      url: "https://nytimes.com/science",
      incognito: true,
    };
    harness.tabs.set(61, incogTab);
    harness.triggerTabUpdate(61, { url: incogTab.url }, incogTab);
    await harness.dispatchMessage({ type: "GET_STATE" });
    expect(harness.tabs.get(61)?.url).toContain("blocked/blocked.html");

    const { response: granted } = await harness.dispatchMessage<{ ok: boolean }>(
      {
        type: "GRANT_BYPASS",
        domain: "nytimes.com",
        minutes: 5,
        reason: "incognito study article",
      },
      { id: "test-id", url: "chrome-extension://test-id/blocked/blocked.html", tab: incogTab }
    );
    expect(granted.ok).toBe(true);
    // Persisted to session storage only — never local storage / pending sync.
    const persisted = harness.sessionStore.get("sf_incognito_bypasses") as
      | Record<string, number>
      | undefined;
    expect(persisted).toBeDefined();
    expect(Object.keys(persisted ?? {})).toContain("61:nytimes.com");
    expect(harness.store.get("sf_active_bypasses")).toEqual([]);
    expect(JSON.stringify(harness.store.get("sf_pending_deltas") ?? {})).not.toContain(
      "nytimes.com"
    );

    // Simulate SW restart: fresh API object sharing the same session store,
    // then navigation on the incognito tab must still be allowed.
    const restarted = createMockExtensionHarness([], { withSessionStorage: true });
    restarted.sessionStore.set(
      "sf_incognito_bypasses",
      structuredClone(harness.sessionStore.get("sf_incognito_bypasses"))
    );
    restarted.store.set("sf_settings", {
      ...(harness.store.get("sf_settings") as Record<string, unknown>),
    });
    restarted.tabs.set(61, { ...incogTab });
    restarted.triggerTabUpdate(61, { url: incogTab.url }, incogTab);
    await restarted.dispatchMessage({ type: "GET_STATE" });
    expect(restarted.tabs.get(61)?.url).toBe("https://nytimes.com/science");
  });

  it("adopts server focus_config despite browser clock skew and surfaces SYNC_NOW error", async () => {
    let returnStatusError = false;
    const serverConfigUpdatedAt = "2026-12-06T10:00:00Z";

    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/api/extension/status")) {
        if (returnStatusError) {
          return new Response(JSON.stringify({ error: "Relay unauthorized" }), { status: 401 });
        }
        return new Response(
          JSON.stringify({
            ...makeRelay(true),
            focus_config: {
              mode: "always",
              blocklist: ["example-distraction.com"],
              allowlist: [],
              block_yt_shorts: true,
              block_youtube_all: true,
              updated_at: serverConfigUpdatedAt,
            },
          }),
          { status: 200 }
        );
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }) as typeof fetch;

    const harness = createMockExtensionHarness([
      { id: 71, active: true, url: "https://example.com/study", incognito: false },
    ]);
    // Simulate local browser clock ahead of server clock with clean config (configDirty=false).
    harness.store.set("sf_config_dirty", false);
    harness.store.set("sf_config_updated_at", "2026-12-06T23:59:59Z");
    harness.store.set("sf_server_config_applied_at", "2026-12-06T09:00:00Z");

    const { response: adopted } = await harness.dispatchMessage<{
      settings: ExtensionSettings;
    }>({ type: "SYNC_NOW" });
    expect(adopted.settings.mode).toBe("always");
    expect(adopted.settings.blockYouTubeAll).toBe(true);
    expect(adopted.settings.customBlocklist).toContain("example-distraction.com");

    returnStatusError = true;
    const { response: failedSync } = await harness.dispatchMessage<{
      ok: true;
      lastSyncError: string;
      error?: string;
    }>({ type: "SYNC_NOW" });
    expect(failedSync.lastSyncError).toBe("Relay unauthorized");
    expect(failedSync.error).toBe("Relay unauthorized");
  });
});

describe("dom timer helpers", () => {
  it("computes live elapsed seconds from started_at and formats active subtimer", () => {
    const startMs = Date.parse("2026-12-06T14:00:00Z");
    const nowMs = startMs + 95_000;

    expect(getLiveTimerSeconds(undefined, nowMs)).toBe(0);
    expect(
      getLiveTimerSeconds(
        { state: "paused", elapsed_sec: 120, started_at: "2026-12-06T14:00:00Z" },
        nowMs
      )
    ).toBe(120);
    expect(
      getLiveTimerSeconds(
        { state: "running", elapsed_sec: 30, started_at: "2026-12-06T14:00:00Z" },
        nowMs
      )
    ).toBe(125);

    const formatted = formatRelayTimerText(
      {
        state: "running",
        elapsed_sec: 30,
        started_at: "2026-12-06T14:00:00Z",
        active_subtimer_id: "sub-2",
        subtimers: [
          { id: "sub-1", label: "Problem #1", elapsed_sec: 60, state: "paused" },
          {
            id: "sub-2",
            label: "Problem #2",
            elapsed_sec: 157,
            started_at: "2026-12-06T14:00:00Z",
            state: "running",
          },
        ],
      },
      nowMs
    );
    expect(formatted).toBe("Timer 02:05 · Problem #2 (04:12)");
  });

  it("rejects token theft and mutation from non-own-page senders (#1/#4)", async () => {
    const harness = createMockExtensionHarness([
      { id: 81, active: true, url: "https://example.com/", incognito: false },
    ]);
    harness.store.set("sf_settings", {
      relayUrl: "http://127.0.0.1:8787",
      relayToken: "super-secret-token",
    });
    // Anonymous sender with includeToken flag must NOT receive the token.
    const anon = await harness.dispatchMessage<{ ok: boolean; settings?: ExtensionSettings }>(
      { type: "GET_STATE", includeToken: true },
      {}
    );
    expect(anon.response.ok).toBe(false);
    // Content-script sender (tab + web url, even spoofed id) must NOT mutate.
    const contentScript = await harness.dispatchMessage<{ ok: boolean }>(
      { type: "UPDATE_SETTINGS", patch: { relayToken: "pwned" } },
      {
        id: "test-id",
        url: "https://evil.example/page",
        tab: { id: 81, url: "https://evil.example/page", incognito: false } as ExtensionTab,
      }
    );
    expect(contentScript.response.ok).toBe(false);
    // TEST_CONNECTION from anonymous sender is rejected (no proxy abuse).
    const anonTest = await harness.dispatchMessage<{ ok: boolean }>(
      { type: "TEST_CONNECTION", relayUrl: "http://127.0.0.1:8787", relayToken: "x" },
      {}
    );
    expect(anonTest.response.ok).toBe(false);
    expect((harness.store.get("sf_settings") as { relayToken?: string }).relayToken).toBe(
      "super-secret-token"
    );
  });

  it("uses distinct per-date idempotency keys that persist across retry (#556 BUG:1)", async () => {
    const seenKeys: string[] = [];
    let failFirstSync = true;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith("/api/usage/browser")) {
        const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        seenKeys.push(String(body.idempotency_key ?? ""));
        if (failFirstSync) return new Response(JSON.stringify({ error: "boom" }), { status: 500 });
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }
      if (url.endsWith("/api/extension/status")) {
        return new Response(JSON.stringify(makeRelay(true)), { status: 200 });
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }) as typeof fetch;

    const harness = createMockExtensionHarness([
      { id: 91, active: true, url: "https://example.com/", incognito: false },
    ]);
    const mkDelta = (date: string) => ({
      date,
      deltas: { "example.com": { seconds: 60, visits: 1 } },
      hourly_study_sec: {},
      hourly_dist_sec: {},
      blocked_attempts: 0,
      bypasses: 0,
      bypass_logs: [],
    });
    harness.store.set("sf_settings", {
      relayUrl: "http://127.0.0.1:8787",
      relayToken: "tok",
      mode: "always",
    });
    const fmtDay = (offsetDays: number) => {
      const dt = new Date(Date.now() + offsetDays * 86_400_000);
      return `${dt.getFullYear()}-${String(dt.getMonth() + 1).padStart(2, "0")}-${String(dt.getDate()).padStart(2, "0")}`;
    };
    const d1 = fmtDay(-1);
    const d2 = fmtDay(0);
    harness.store.set("sf_pending_deltas", {
      [d1]: mkDelta(d1),
      [d2]: mkDelta(d2),
    });
    harness.store.set("sf_pending_sync_idempotency_key", "batch-1");

    await harness.dispatchMessage({ type: "SYNC_NOW" }); // fails on date 1
    const firstKeys = [...seenKeys];
    failFirstSync = false;
    seenKeys.length = 0;
    await harness.dispatchMessage({ type: "SYNC_NOW" }); // retry succeeds

    // Retry reuses the SAME per-date keys (persisted batch key + date suffix).
    expect(firstKeys).toEqual([`batch-1:${d1}`]);
    expect(seenKeys).toEqual([`batch-1:${d1}`, `batch-1:${d2}`]);
    expect(new Set(seenKeys).size).toBe(2);
  });

  it("fails closed when own extension id is unresolvable (#556 RISK:3)", async () => {
    const harness = createMockExtensionHarness([
      { id: 95, active: true, url: "https://example.com/", incognito: false },
    ]);
    // Break getURL so ownExtensionId cannot resolve an id.
    (harness.api.runtime as { getURL: (p: string) => string }).getURL = () => {
      throw new Error("no runtime");
    };
    const foreign = await harness.dispatchMessage<{ ok: boolean }>(
      { type: "GET_STATE", includeToken: true },
      { id: "other-ext", url: "chrome-extension://other-ext/popup/popup.html" }
    );
    expect(foreign.response.ok).toBe(false);
    const mut = await harness.dispatchMessage<{ ok: boolean }>(
      { type: "UPDATE_SETTINGS", patch: { relayToken: "pwned" } },
      { id: "other-ext", url: "chrome-extension://other-ext/popup/popup.html" }
    );
    expect(mut.response.ok).toBe(false);
  });

  it("accepts Firefox own pages when gecko.id != getURL('') UUID host (#637)", async () => {
    const GECKO_ID = "study-flow-focus@studyflow.local";
    const UUID_HOST = "1234abcd-5678-90ef-abcd-1234567890ab";
    const harness = createMockExtensionHarness([
      { id: 97, active: true, url: "https://example.com/", incognito: false },
    ]);
    // Firefox: runtime.id/sender.id is the gecko id, while getURL("") pages
    // live under moz-extension://<per-install-UUID>/.
    (harness.api.runtime as { id?: string }).id = GECKO_ID;
    (harness.api.runtime as { getURL: (p: string) => string }).getURL = (path: string) =>
      `moz-extension://${UUID_HOST}/${path.replace(/^\//, "")}`;

    const ownPopup = {
      id: GECKO_ID,
      url: `moz-extension://${UUID_HOST}/popup/popup.html`,
    };
    // URL helper must resolve the getURL("") UUID host, not the gecko id.
    expect(isOwnExtensionUrl(harness.api, ownPopup.url)).toBe(true);
    expect(isOwnExtensionUrl(harness.api, `moz-extension://${GECKO_ID}/popup/popup.html`)).toBe(false);
    expect(isOwnExtensionUrl(harness.api, `chrome-extension://${UUID_HOST}/popup/popup.html`)).toBe(false);

    // Mutating messages from the own Firefox popup are accepted.
    for (const verdictType of ["SYNC_NOW", "UPDATE_SETTINGS", "SET_MODE"] as const) {
      const verdict = await validateMutatingSender(harness.api, verdictType, ownPopup);
      expect(verdict.ok, verdictType).toBe(true);
    }
    harness.store.set("sf_settings", {
      relayUrl: "http://127.0.0.1:8787",
      relayToken: "tok",
      syncEnabled: false,
    });
    const updated = await harness.dispatchMessage<{ ok: boolean }>(
      { type: "UPDATE_SETTINGS", patch: { relayToken: "ff-token" } },
      ownPopup
    );
    expect(updated.response.ok).toBe(true);
    expect((harness.store.get("sf_settings") as { relayToken?: string }).relayToken).toBe("ff-token");

    // GET_STATE (token-bearing, non-mutating) also works from the own popup.
    const state = await harness.dispatchMessage<{ ok: boolean; settings?: ExtensionSettings }>(
      { type: "GET_STATE", includeToken: true },
      ownPopup
    );
    expect(state.response.ok).toBe(true);
    expect(state.response.settings?.relayToken).toBe("ff-token");
  });

  it("rejects foreign moz-extension UUIDs and web origins in Firefox (#637)", async () => {
    const GECKO_ID = "study-flow-focus@studyflow.local";
    const UUID_HOST = "1234abcd-5678-90ef-abcd-1234567890ab";
    const FOREIGN_UUID = "ffffffff-1111-2222-3333-444444444444";
    const harness = createMockExtensionHarness([
      { id: 98, active: true, url: "https://example.com/", incognito: false },
    ]);
    (harness.api.runtime as { id?: string }).id = GECKO_ID;
    (harness.api.runtime as { getURL: (p: string) => string }).getURL = (path: string) =>
      `moz-extension://${UUID_HOST}/${path.replace(/^\//, "")}`;

    // Foreign extension: right gecko id spoofed, wrong page host -> reject.
    const foreignPage = await harness.dispatchMessage<{ ok: boolean }>(
      { type: "UPDATE_SETTINGS", patch: { relayToken: "pwned" } },
      { id: GECKO_ID, url: `moz-extension://${FOREIGN_UUID}/popup/popup.html` }
    );
    expect(foreignPage.response.ok).toBe(false);
    // Foreign extension id with our own page host -> reject (id half).
    const foreignId = await harness.dispatchMessage<{ ok: boolean }>(
      { type: "UPDATE_SETTINGS", patch: { relayToken: "pwned" } },
      { id: "other-ext@elsewhere", url: `moz-extension://${UUID_HOST}/popup/popup.html` }
    );
    expect(foreignId.response.ok).toBe(false);
    // Web origin (content-script style) -> reject.
    const webOrigin = await harness.dispatchMessage<{ ok: boolean }>(
      { type: "UPDATE_SETTINGS", patch: { relayToken: "pwned" } },
      { id: GECKO_ID, url: "https://evil.example/popup.html" }
    );
    expect(webOrigin.response.ok).toBe(false);
    expect(isOwnExtensionUrl(harness.api, `moz-extension://${FOREIGN_UUID}/popup/popup.html`)).toBe(false);
    expect(isOwnExtensionUrl(harness.api, "https://evil.example/popup.html")).toBe(false);
  });

  it("detects incognito Firefox popup senders via senderIsIncognito (#637)", async () => {
    const GECKO_ID = "study-flow-focus@studyflow.local";
    const UUID_HOST = "1234abcd-5678-90ef-abcd-1234567890ab";
    const harness = createMockExtensionHarness([
      { id: 99, active: true, url: "https://example.com/", incognito: true },
    ]);
    (harness.api.runtime as { id?: string }).id = GECKO_ID;
    (harness.api.runtime as { getURL: (p: string) => string }).getURL = (path: string) =>
      `moz-extension://${UUID_HOST}/${path.replace(/^\//, "")}`;

    // Popup sender (no tab) over an incognito focused tab: senderIsIncognito
    // must recognise the own moz-extension page and deny the mutation.
    // (Before the fix isOwnExtensionUrl compared the UUID host to the gecko
    // id, so this fell through to `return false` = "not incognito".)
    const verdict = await validateMutatingSender(harness.api, "UPDATE_SETTINGS", {
      id: GECKO_ID,
      url: `moz-extension://${UUID_HOST}/popup/popup.html`,
    });
    expect(verdict.ok).toBe(false);
    if (!verdict.ok) expect(verdict.error).toContain("private windows");

    const denied = await harness.dispatchMessage<{ ok: boolean; error?: string }>(
      { type: "UPDATE_SETTINGS", patch: { relayToken: "pwned" } },
      { id: GECKO_ID, url: `moz-extension://${UUID_HOST}/popup/popup.html` }
    );
    expect(denied.response.ok).toBe(false);
    expect(denied.response.error).toContain("private windows");
  });

  it("removes null/undefined keys and strips nested undefined fields in storageSet (Safari fix)", async () => {
    const setCalls: Record<string, unknown>[] = [];
    const removeCalls: (string | string[])[] = [];
    const fakeApi = {
      storage: {
        local: {
          set: async (items: Record<string, unknown>) => {
            setCalls.push(items);
          },
          remove: async (keys: string | string[]) => {
            removeCalls.push(keys);
          },
        },
      },
    } as unknown as ExtensionApi;

    const { storageSet } = await import("../src/shared/browserApi");
    await storageSet(
      {
        sf_active_session: null,
        sf_last_blocked_domain: undefined,
        sf_settings: { relayUrl: "https://example.com", extra: undefined },
        sf_idle_state: "active",
      },
      fakeApi
    );

    expect(removeCalls).toEqual([["sf_active_session", "sf_last_blocked_domain"]]);
    expect(setCalls).toEqual([
      {
        sf_settings: { relayUrl: "https://example.com" },
        sf_idle_state: "active",
      },
    ]);
  });
});
