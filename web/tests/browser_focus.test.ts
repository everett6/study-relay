import { afterEach, describe, expect, it, vi } from "vitest";
import { browserFocusLines, BUDGETS, fitContext } from "../src/ai/context";
import { contextSections } from "../src/ai/llmClient";
import { computeLocalBrowserInsights, openExtensionSheet, parseDomainList, type ExtensionSheetDeps } from "../src/app/extensionView";
import { addDays, fmtDate } from "../src/core/time";
import { defaultState, type BrowserUsage, type State } from "../src/core/types";

const NOW = new Date(2026, 11, 6, 15, 0); // 2026-12-06 15:00 local

function stateWithUsage(usage?: BrowserUsage): State {
  const s = defaultState();
  if (usage) s.browser_usage = usage;
  return s;
}

describe("browserFocusLines", () => {
  it("returns empty string when browser_usage is absent or empty", () => {
    expect(browserFocusLines(defaultState(), NOW)).toBe("");
    expect(browserFocusLines(stateWithUsage({
      config: { mode: "study_blocks", blocklist: [], allowlist: [], block_yt_shorts: true, block_youtube_all: false },
      days: {},
    }), NOW)).toBe("");
  });

  it("returns empty string when total tracked minutes < 1 and blocked == 0", () => {
    const today = fmtDate(NOW);
    const s = stateWithUsage({
      config: { mode: "study_blocks", blocklist: [], allowlist: [], block_yt_shorts: true, block_youtube_all: false },
      days: {
        [today]: {
          date: today,
          by_domain: {
            "khanacademy.org": { category: "study", seconds: 30, visits: 1, blocked: 0 },
            "reddit.com": { category: "distraction", seconds: 20, visits: 1, blocked: 0 },
          },
          blocked_attempts: 0,
          bypasses: 0,
        },
      },
    });
    expect(browserFocusLines(s, NOW)).toBe("");
  });

  it("returns non-empty summary when tracked minutes < 1 but blocked > 0", () => {
    const today = fmtDate(NOW);
    const s = stateWithUsage({
      config: { mode: "study_blocks", blocklist: [], allowlist: [], block_yt_shorts: true, block_youtube_all: false },
      days: {
        [today]: {
          date: today,
          by_domain: {
            "tiktok.com": { category: "distraction", seconds: 0, visits: 0, blocked: 4 },
          },
          blocked_attempts: 4,
          bypasses: 1,
        },
      },
    });
    const out = browserFocusLines(s, NOW);
    expect(out).toContain("4 blocked attempts, 1 bypass");
  });

  it("computes study/research/reference + distraction + focus score + top 3 distractions + peak hours", () => {
    const d0 = fmtDate(NOW);
    const d2 = fmtDate(addDays(NOW, -2));
    const d6 = fmtDate(addDays(NOW, -6));
    const s = stateWithUsage({
      config: { mode: "study_blocks", blocklist: [], allowlist: [], block_yt_shorts: true, block_youtube_all: false },
      days: {
        [d0]: {
          date: d0,
          by_domain: {
            "artofproblemsolving.com": { category: "study", seconds: 3600, visits: 4, blocked: 0 }, // 60m
            "arxiv.org": { category: "research", seconds: 1800, visits: 2, blocked: 0 }, // 30m
            "youtube.com": { category: "distraction", seconds: 1800, visits: 5, blocked: 2 }, // 30m
            "reddit.com": { category: "distraction", seconds: 900, visits: 3, blocked: 1 }, // 15m
          },
          hourly_dist_sec: { "16": 1500, "21": 1200, "10": 60 },
          blocked_attempts: 3,
          bypasses: 1,
        },
        [d2]: {
          date: d2,
          by_domain: {
            "chatgpt.com": { category: "reference", seconds: 1800, visits: 3, blocked: 0 }, // 30m
            "instagram.com": { category: "distraction", seconds: 600, visits: 2, blocked: 2 }, // 10m
            "x.com": { category: "distraction", seconds: 300, visits: 1, blocked: 0 }, // 5m (4th -> excluded)
            "weather.com": { category: "neutral", seconds: 600, visits: 1, blocked: 0 },
          },
          hourly_dist_sec: { "21": 900 },
          blocked_attempts: 2,
          bypasses: 0,
        },
        [d6]: {
          date: d6,
          by_domain: {
            "khanacademy.org": { category: "study", seconds: 1800, visits: 2, blocked: 0 }, // 30m
          },
          blocked_attempts: 1,
          bypasses: 0,
        },
      },
    });

    // Study total: 60 + 30 + 30 + 30 = 150m; Distraction total: 30 + 15 + 10 + 5 = 60m
    // Focus score = round(150 / 210 * 100) = 71%
    const out = browserFocusLines(s, NOW);
    expect(out).toContain("150m study/research, 60m distraction (focus score 71%)");
    expect(out).toContain("6 blocked attempts, 1 bypass");
    expect(out).toContain("youtube.com (30m), reddit.com (15m), instagram.com (10m)");
    expect(out).not.toContain("x.com");
    expect(out).toContain("Peak distraction hours: 16:00, 21:00");
  });

  it("ignores days older than the trailing 7-day window", () => {
    const stale7 = fmtDate(addDays(NOW, -7)); // 7 days before today = outside i=0..6
    const stale12 = fmtDate(addDays(NOW, -12));
    const recent = fmtDate(addDays(NOW, -3));
    const s = stateWithUsage({
      config: { mode: "study_blocks", blocklist: [], allowlist: [], block_yt_shorts: true, block_youtube_all: false },
      days: {
        [stale7]: {
          date: stale7,
          by_domain: { "tiktok.com": { category: "distraction", seconds: 7200, visits: 10, blocked: 8 } },
          hourly_dist_sec: { "23": 7200 },
          blocked_attempts: 8,
          bypasses: 3,
        },
        [stale12]: {
          date: stale12,
          by_domain: { "netflix.com": { category: "distraction", seconds: 3600, visits: 2, blocked: 0 } },
          blocked_attempts: 0,
          bypasses: 0,
        },
        [recent]: {
          date: recent,
          by_domain: { "github.com": { category: "research", seconds: 1200, visits: 2, blocked: 0 } },
          blocked_attempts: 0,
          bypasses: 0,
        },
      },
    });

    const out = browserFocusLines(s, NOW);
    expect(out).toContain("20m study/research, 0m distraction (focus score 100%)");
    expect(out).not.toContain("tiktok.com");
    expect(out).not.toContain("netflix.com");
    expect(out).not.toContain("23:00");

    // If only stale days exist, returns ""
    delete s.browser_usage!.days[recent];
    expect(browserFocusLines(s, NOW)).toBe("");
  });
});

describe("contextSections Browser focus & habits", () => {
  it("omits Browser focus & habits when there is no tracked usage, and includes it when present", () => {
    const emptySec = contextSections(defaultState(), "how can I focus better?", NOW, false)
      .find((s) => s.name === "Browser focus & habits");
    expect(emptySec?.text).toBe("");

    const today = fmtDate(NOW);
    const s = stateWithUsage({
      config: { mode: "study_blocks", blocklist: ["tiktok.com"], allowlist: [], block_yt_shorts: true, block_youtube_all: false },
      days: {
        [today]: {
          date: today,
          by_domain: {
            "mit.edu": { category: "study", seconds: 2400, visits: 2, blocked: 0 },
            "reddit.com": { category: "distraction", seconds: 1200, visits: 4, blocked: 3 },
          },
          hourly_dist_sec: { "20": 1200 },
          blocked_attempts: 3,
          bypasses: 0,
        },
      },
    });

    const sections = contextSections(s, "help me stay focused", NOW, true);
    const bfSec = sections.find((sec) => sec.name === "Browser focus & habits");
    expect(bfSec).toBeDefined();
    expect(bfSec!.keep).toBe(4.7);
    expect(bfSec!.text).toContain("Browser focus & website usage (last 7 days; use to spot distraction triggers and coach habits):");
    expect(bfSec!.text).toContain("reddit.com (20m)");

    const fitted = fitContext(sections, BUDGETS.relay.long.context);
    expect(fitted.text).toContain("Browser focus & website usage");
    expect(fitted.text).toContain("20:00");
  });
});

describe("extensionView helpers & sheet", () => {
  const realDocument = (globalThis as { document?: unknown }).document;
  const realWindow = (globalThis as { window?: unknown }).window;

  afterEach(() => {
    (globalThis as { document?: unknown }).document = realDocument;
    (globalThis as { window?: unknown }).window = realWindow;
    vi.restoreAllMocks();
  });

  it("parseDomainList strips schemes, paths, ports, www, IPs, and duplicates", () => {
    expect(parseDomainList("https://www.reddit.com/r/all?x=1, http://tiktok.com:8080\nlocalhost\n127.0.0.1\nWWW.YouTube.com\nreddit.com"))
      .toEqual(["reddit.com", "tiktok.com", "youtube.com"]);
  });

  it("computeLocalBrowserInsights summarizes today, 7d, top domains, and hourly arrays", () => {
    const today = fmtDate(NOW);
    const stale = fmtDate(addDays(NOW, -9));
    const insights = computeLocalBrowserInsights({
      config: { mode: "study_blocks", blocklist: [], allowlist: [], block_yt_shorts: true, block_youtube_all: false },
      days: {
        [today]: {
          date: today,
          by_domain: {
            "docs.google.com": { category: "study", seconds: 3000, visits: 3, blocked: 0 },
            "youtube.com": { category: "distraction", seconds: 600, visits: 2, blocked: 1 },
          },
          hourly_study_sec: { "15": 3000 },
          hourly_dist_sec: { "21": 600 },
          blocked_attempts: 1,
          bypasses: 0,
        },
        [stale]: {
          date: stale,
          by_domain: { "twitch.tv": { category: "distraction", seconds: 3600, visits: 1, blocked: 0 } },
          blocked_attempts: 5,
          bypasses: 2,
        },
      },
    }, NOW);

    expect(insights.today_study_min).toBe(50);
    expect(insights.today_distraction_min).toBe(10);
    expect(insights.today_focus_score).toBe(83);
    expect(insights.week_focus_score).toBe(83);
    expect(insights.blocked_week).toBe(1);
    expect(insights.top_study_domains[0]).toMatchObject({ domain: "docs.google.com", minutes: 50 });
    expect(insights.top_distraction_domains[0]).toMatchObject({ domain: "youtube.com", minutes: 10 });
    expect(insights.hourly_study_min[15]).toBe(50);
    expect(insights.hourly_distraction_min[21]).toBe(10);
    expect(insights.peak_focus_hours).toEqual([15]);
    expect(insights.peak_distraction_hours).toEqual([21]);
  });

  it("renders dashboard, download links without token exposure, and saves rules via POST /api/usage/browser", async () => {
    // Minimal DOM stub for running h() in Vitest's node environment
    type FakeNode = {
      tag: string;
      attrs: Record<string, string>;
      children: FakeNode[];
      listeners: Record<string, ((e: unknown) => unknown)[]>;
      className: string;
      value: string;
      checked: boolean;
      disabled: boolean;
      textContent: string;
      setAttribute(k: string, v: string): void;
      appendChild(c: FakeNode): void;
      replaceChildren(...kids: (FakeNode | null)[]): void;
      addEventListener(type: string, fn: (e: unknown) => unknown): void;
      focus(): void;
      select(): void;
    };
    const makeNode = (tag: string, text = ""): FakeNode => {
      const node: FakeNode = {
        tag,
        attrs: {},
        children: [],
        listeners: {},
        className: "",
        value: "",
        checked: false,
        disabled: false,
        textContent: text,
        setAttribute(k, v) { node.attrs[k] = v; },
        appendChild(c) { node.children.push(c); },
        replaceChildren(...kids) {
          node.children = kids.filter((x): x is FakeNode => !!x);
        },
        addEventListener(type, fn) {
          (node.listeners[type] ??= []).push(fn);
        },
        focus() {},
        select() {},
      };
      return node;
    };
    (globalThis as { document: unknown }).document = {
      createElement: (tag: string) => makeNode(tag),
      createTextNode: (text: string) => makeNode("#text", text),
    };
    (globalThis as { window: unknown }).window = {
      location: { origin: "https://studyflow.example.test" },
    };

    const collectText = (n: FakeNode): string =>
      [n.textContent, ...n.children.map(collectText)].filter(Boolean).join(" ");
    const findAll = (n: FakeNode, pred: (x: FakeNode) => boolean): FakeNode[] => {
      const out = pred(n) ? [n] : [];
      for (const c of n.children) out.push(...findAll(c, pred));
      return out;
    };

    let capturedBody: FakeNode | null = null;
    const sheet = vi.fn((_title: string, body: Node) => {
      capturedBody = body as unknown as FakeNode;
      return () => {};
    });
    const toast = vi.fn();
    const api = vi.fn(async (_path: string, body?: unknown) => {
      if (body === undefined) {
        return {
          ok: true,
          usage: {
            config: {
              mode: "strict_study",
              blocklist: ["tiktok.com"],
              allowlist: ["mit.edu"],
              block_yt_shorts: true,
              block_youtube_all: true,
              updated_at: "2026-12-06T14:00:00",
            },
            days: {},
          },
          insights: {
            today_study_min: 90,
            today_distraction_min: 15,
            today_neutral_min: 5,
            today_focus_score: 86,
            week_study_min: 300,
            week_distraction_min: 60,
            week_focus_score: 83,
            blocked_today: 4,
            blocked_week: 12,
            bypasses_today: 0,
            bypasses_week: 2,
            top_study_domains: [{ domain: "mit.edu", minutes: 120, category: "study" }],
            top_distraction_domains: [{ domain: "tiktok.com", minutes: 40, category: "distraction", blocked: 9 }],
            peak_focus_hours: [15],
            peak_distraction_hours: [21],
            hourly_study_min: Array<number>(24).fill(0),
            hourly_distraction_min: Array<number>(24).fill(0),
            insights: ["Peak distractions occur around 21:00."],
          },
        };
      }
      return { ok: true, config: (body as { config: unknown }).config };
    });

    openExtensionSheet({ sheet, toast, api: api as unknown as ExtensionSheetDeps["api"] });
    await vi.waitFor(() => expect(api).toHaveBeenCalledWith("/api/usage/browser"));

    expect(sheet).toHaveBeenCalledTimes(1);
    const root = capturedBody!;
    const fullText = collectText(root);
    expect(fullText).toContain("86%");
    expect(fullText).toContain("83%");
    expect(fullText).toContain("mit.edu");
    expect(fullText).toContain("tiktok.com");
    expect(fullText).toContain("Peak distractions occur around 21:00.");
    expect(fullText).not.toContain("relay_token");

    const anchors = findAll(root, (x) => x.tag === "a");
    expect(anchors.map((a) => a.attrs.href)).toEqual([
      "/extensions/study-flow-chrome.zip",
      "/extensions/study-flow-firefox.zip",
      "/extensions/study-flow-safari.zip",
    ]);
    for (const a of anchors) {
      expect(a.attrs.download).toBeTruthy();
      expect(a.attrs.href).not.toContain("token");
    }

    const form = findAll(root, (x) => x.tag === "form")[0];
    expect(form).toBeDefined();
    await form.listeners.submit[0]({ preventDefault: () => {} });

    expect(api).toHaveBeenCalledWith("/api/usage/browser", {
      config: {
        mode: "strict_study",
        block_yt_shorts: true,
        block_youtube_all: true,
        blocklist: ["tiktok.com"],
        allowlist: ["mit.edu"],
      },
    });
    expect(toast).toHaveBeenCalledWith("Focus rules saved and synced to your extensions.", "ok");
  });

  it("handles offline / failed GET gracefully using cached state.browser_usage", async () => {
    type FakeNode = {
      tag: string;
      attrs: Record<string, string>;
      children: FakeNode[];
      listeners: Record<string, ((e: unknown) => unknown)[]>;
      className: string;
      value: string;
      checked: boolean;
      disabled: boolean;
      textContent: string;
      setAttribute(k: string, v: string): void;
      appendChild(c: FakeNode): void;
      replaceChildren(...kids: (FakeNode | null)[]): void;
      addEventListener(type: string, fn: (e: unknown) => unknown): void;
    };
    const makeNode = (tag: string, text = ""): FakeNode => {
      const node: FakeNode = {
        tag,
        attrs: {},
        children: [],
        listeners: {},
        className: "",
        value: "",
        checked: false,
        disabled: false,
        textContent: text,
        setAttribute(k, v) { node.attrs[k] = v; },
        appendChild(c) { node.children.push(c); },
        replaceChildren(...kids) { node.children = kids.filter((x): x is FakeNode => !!x); },
        addEventListener(type, fn) { (node.listeners[type] ??= []).push(fn); },
      };
      return node;
    };
    (globalThis as { document: unknown }).document = {
      createElement: (tag: string) => makeNode(tag),
      createTextNode: (text: string) => makeNode("#text", text),
    };
    (globalThis as { window: unknown }).window = {
      location: { origin: "https://studyflow.example.test" },
    };
    const collectText = (n: FakeNode): string =>
      [n.textContent, ...n.children.map(collectText)].filter(Boolean).join(" ");

    let capturedBody: FakeNode | null = null;
    const sheet = vi.fn((_title: string, body: Node) => {
      capturedBody = body as unknown as FakeNode;
      return () => {};
    });
    const toast = vi.fn();
    const api = vi.fn(async () => { throw new Error("network down"); });

    const today = fmtDate(new Date());
    const cached = stateWithUsage({
      config: { mode: "always", blocklist: ["youtube.com"], allowlist: [], block_yt_shorts: true, block_youtube_all: false },
      days: {
        [today]: {
          date: today,
          by_domain: { "khanacademy.org": { category: "study", seconds: 1800, visits: 2, blocked: 0 } },
          blocked_attempts: 2,
          bypasses: 0,
        },
      },
    });

    openExtensionSheet({ sheet, toast, api: api as unknown as ExtensionSheetDeps["api"], state: cached });
    await vi.waitFor(() => expect(collectText(capturedBody!)).toContain("Relay offline"));
    expect(collectText(capturedBody!)).toContain("100%");
    expect(collectText(capturedBody!)).toContain("khanacademy.org");
  });
});
