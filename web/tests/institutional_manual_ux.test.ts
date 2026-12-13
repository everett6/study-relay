import { describe, expect, it } from "vitest";
import { buildBlockState } from "../bench/block-cases";
import { NOW } from "../bench/cases";
import {
  dayCapacity, describeDayCapacity, durationPresetLabel, DURATION_PRESETS,
  findAutoSlot, isAuthErrorText, isClickJitter, nextFreeSlotForBlock,
  parsePairingToken, pickBestSlot, protectedMinutes,
} from "../src/app/blocks";
import { plan, scheduleQuality } from "../src/core/schedule";
import { defaultState, type State, type Task } from "../src/core/types";
import { parseLocal } from "../src/core/time";

const THU = "2026-11-19", FRI = "2026-11-20", SAT = "2026-11-21";
const task = (p: Partial<Task>): Task => ({
  id: p.id ?? "t1", source: "manual", course: "AP Physics C", title: "PS7", category: "homework",
  task_type: "HW", due_at: `${FRI}T23:59`, cognitive_load: 4, llm_minutes: 90, estimated_minutes: 90,
  human_minutes: null, confidence: 0.6, recommended_45m_blocks: [45, 45], est_source: "heuristic",
  logged_minutes: 0, status: "open", ...p,
});
const state = (tasks: Task[] = []): State => { const s = defaultState(); s.tasks = tasks; return s; };

describe("auth blank-schedule guard helpers", () => {
  it("recognises 401/403/unauthenticated relay errors", () => {
    expect(isAuthErrorText("sync 401")).toBe(true);
    expect(isAuthErrorText("Error: 403 Forbidden")).toBe(true);
    expect(isAuthErrorText("bad relay token")).toBe(true);
    expect(isAuthErrorText("unauthorized")).toBe(true);
    expect(isAuthErrorText("offline: network down")).toBe(false);
    expect(isAuthErrorText("")).toBe(false);
  });

  it("parses pairing links and raw tokens, rejects junk", () => {
    expect(parsePairingToken("https://relay.example.com/#pair=abcDEF123456_-xyz")).toBe("abcDEF123456_-xyz");
    expect(parsePairingToken("abcDEF123456_-xyz")).toBe("abcDEF123456_-xyz");
    expect(parsePairingToken("  https://x/#pair=tokentoken123  ")).toBe("tokentoken123");
    expect(parsePairingToken("short")).toBeNull();
    expect(parsePairingToken("not a token at all!!")).toBeNull();
    expect(parsePairingToken("")).toBeNull();
  });
});

describe("Mac click/drag jitter", () => {
  it("treats sub-6px movement as a click, deliberate drags as drags", () => {
    expect(isClickJitter(0, 0)).toBe(true);
    expect(isClickJitter(3, -4)).toBe(true);
    expect(isClickJitter(5, 5)).toBe(true);
    expect(isClickJitter(6, 0)).toBe(false);
    expect(isClickJitter(0, -12)).toBe(false);
    expect(isClickJitter(20, 2)).toBe(false);
  });
});

describe("duration presets", () => {
  it("covers 25m…2h with friendly labels", () => {
    expect([...DURATION_PRESETS]).toEqual([25, 30, 45, 60, 90, 120]);
    expect(durationPresetLabel(25)).toBe("25m");
    expect(durationPresetLabel(120)).toBe("2h");
  });
});

describe("institutional free-slot picker", () => {
  it("picks a clean slot with balance note and no dinner overlap", () => {
    const s = buildBlockState();
    const pick = pickBestSlot(s, SAT, 45, { now: NOW });
    expect("error" in pick).toBe(false);
    if ("error" in pick) return;
    expect(pick.start < pick.end).toBe(true);
    expect(pick.end <= "19:00" || pick.start >= "20:30").toBe(true); // dinner 19:00–20:30 protected
    expect(pick.balanceNote).toMatch(/balanced|Heavier/);
    expect(Array.isArray(pick.warnings)).toBe(true);
  });

  it("never offers dinner even when the day is otherwise full", () => {
    const s = state([task({})]);
    // fill every study window on Saturday except dinner with locked blocks
    for (const [a, b] of [["09:00", "19:00"], ["20:30", "22:30"]] as const) {
      s.blocks.push({ id: `fill-${a}`, date: SAT, start: `${SAT}T${a}`, end: `${SAT}T${b}`, kind: "bucket", bucket: "SCHOOL", title: "Kept", load: 3, quiet: false, locked: true, status: "planned" });
    }
    const slot = findAutoSlot(s, SAT, 45, { now: NOW });
    expect("error" in slot).toBe(true);
  });

  it("moves a block to the next free slot", () => {
    const s = buildBlockState();
    const b = s.blocks.find((x) => x.id === "sat-phys")!;
    const moved = nextFreeSlotForBlock(s, b.id, NOW);
    expect("error" in moved).toBe(false);
    if ("error" in moved) return;
    expect(moved.start > b.start.slice(11) || moved.date > b.date).toBe(true);
  });
});

describe("capacity header", () => {
  it("breaks a day into scheduled vs protected vs open", () => {
    const s = buildBlockState();
    const cap = dayCapacity(s, SAT, NOW);
    expect(cap.scheduledMin).toBeGreaterThan(0);
    expect(cap.protectedMin).toBeGreaterThan(0);
    expect(cap.openMin).toBeGreaterThanOrEqual(0);
    expect(describeDayCapacity(cap)).toMatch(/scheduled · .* protected · .* open/);
    expect(protectedMinutes(s, SAT)).toBe(cap.protectedMin);
  });
});

describe("schedule quality (cognitive-load pacing)", () => {
  it("flags back-to-back overload without breaks and late high-load work", () => {
    const s = state([]);
    const mk = (id: string, a: string, b: string, load: number) => ({
      id, date: THU, start: `${THU}T${a}`, end: `${THU}T${b}`, kind: "task" as const, task_id: "x",
      bucket: "SCHOOL", title: id, load, quiet: false, locked: false, status: "planned" as const,
    });
    const blocks = [mk("a", "16:15", "17:15", 5), mk("b", "17:15", "18:15", 5), mk("c", "21:30", "22:15", 5)];
    const q = scheduleQuality(s, blocks, NOW);
    expect(q.overloads.length).toBeGreaterThan(0);
    expect(q.offPeakHighLoad.map((x) => x.title)).toContain("c");
    expect(q.summary).toMatch(/overload|quiet hours/);
    expect(q.dayLoads).toEqual([{ date: THU, minutes: 165 }]);
  });

  it("reports clean pacing for a spaced plan", () => {
    const s = state([]);
    const q = scheduleQuality(s, [], NOW);
    expect(q.overloads).toEqual([]);
    expect(q.summary).toMatch(/clean pacing/);
  });

  it("planner keeps dinner/school/sleep protected (regression)", () => {
    const r = plan(state([task({})]), NOW, { newId: () => "n1" });
    for (const b of r.blocks) {
      const s0 = b.start.slice(11), e0 = b.end.slice(11);
      expect(e0 <= "19:00" || s0 >= "20:30").toBe(true);
      expect(e0 <= "22:30").toBe(true);
      expect(parseLocal(b.end).getTime()).toBeGreaterThan(parseLocal(b.start).getTime());
    }
  });
});

describe("main.ts shell regression guards (source scan)", () => {
  // main.ts is a DOM shell; these guards pin the audit fixes without a browser.
  const src = (() => {
    const fs = require("fs") as typeof import("fs");
    const path = require("path") as typeof import("path");
    return fs.readFileSync(path.join(process.cwd(), "src/main.ts"), "utf8") as string;
  })();
  it("never double-stringifies api() payloads", () => {
    expect(src).not.toContain('api("/api/worksheets/seed", { method: "POST"');
    expect(src).not.toContain('api("/api/worksheets/folders", {\n      method: "POST"');
    expect(src).not.toContain('body: JSON.stringify({\n          email_provider');
    expect(src).toContain('api("/api/worksheets/seed", seed)');
    expect(src).toContain("if (ok) close()");
  });
  it("gates first render on boot and keeps live filters alive", () => {
    expect(src).toContain("let bootPending = true");
    expect(src).toContain("bootPending = false");
    expect(src).toContain("mx-search-input");
    expect(src).toContain("data-preserve-focus");
    expect(src).toContain("setSelectionRange");
  });
  it("keeps overlays modal and connections free of nested buttons", () => {
    expect(src).toContain('"aria-modal": "true"');
    expect(src).toContain('class: `free-model-choice');
    expect(src).not.toContain('h("button", {\n        type: "button",\n        class: `free-model-choice');
    expect(src).toContain("cfg.email_provider");
    expect(src).toContain("bcol-add-btn");
    expect(src).toContain("clearLocalSession");
    expect(src).toContain("mergeTasks(st.tasks, incoming, submitted, fetchedCourses)");
  });
  it("restores the composed message and attachments when an ask turn throws (#523 #4)", () => {
    expect(src).toContain("savedAttachments");
    expect(src).toContain("input.value = typed");
    expect(src).toContain("URL.createObjectURL(file)");
  });
  it("routes voice through the shared askInFlight mutex (#523 #5)", () => {
    expect(src).toContain("while (askInFlight && active)");
    expect(src).toContain("askInFlight = true;\n      let replies: Reply[];");
  });
  it("re-asks the offline conflict when its sheet is dismissed unsettled (#523 #6)", () => {
    expect(src).toContain("let settled = false;");
    expect(src).toContain("onClose: () => { if (!settled) offlineAsked = false; }");
  });
  it("marks tokenHintShown before opening login on sign-out so rAF render can't stack a duplicate (#523 #7)", () => {
    const signOut = src.slice(src.indexOf('"Sign out"') - 600, src.indexOf('"Sign out"'));
    expect(signOut).toContain("tokenHintShown = true;");
    expect(signOut).toContain("sessionCleared = true;");
    expect(signOut.indexOf("tokenHintShown = true;")).toBeLessThan(signOut.indexOf("openLoginSheet();"));
    expect(src).toContain("if (sessionCleared) {");
    expect(src).toContain("try { await store.load(); }");
    expect(src).toContain('ok = store.status === "synced";');
    expect(src).toContain("sessionCleared = false; // signed in + load()ed");
  });
  it("only accepts an inbox item after its Event prefill ask succeeds with a change (#523 #8)", () => {
    expect(src).toContain("pendingInboxAcceptId = it.id");
    expect(src).toContain('engine.setInboxStatus(pendingInboxId, "accepted")');
    expect(src).toContain("const changed = replies.some((r) => r.tone === \"ok\")");
    // the Event button itself must no longer accept eagerly (slice just its own handler)
    const eventBtn = src.slice(src.indexOf('onclick: () => { const inp = document.getElementById("ask")'), src.indexOf('"Event")'));
    expect(eventBtn).toContain("pendingInboxAcceptId = it.id");
    expect(eventBtn).not.toContain("setInboxStatus");
  });
  it("keys worksheet fallbacks on loaded flags, not array length (#523 #12)", () => {
    expect(src).toContain("wsFoldersLoaded");
    expect(src).toContain("wsLoaded ? wsWorksheets");
    expect(src).toContain("wsFoldersLoaded ? wsFolders");
    expect(src).not.toContain("s.worksheets?.length ? s.worksheets : wsWorksheets");
    expect(src).not.toContain("s.drive_folders?.length ? s.drive_folders : wsFolders");
  });
  it("passes a live state getter to the study graph sheet (#523 #10)", () => {
    expect(src).toContain("state: () => store.state,");
  });
  it("downloads task worksheets by worksheetId when no item/url is pre-set (#523 #13)", () => {
    expect(src).toContain("worksheetDownloadById");
    expect(src).toContain("downloadWorksheetFile(worksheetId, \"pdf\"");
    expect(src).toContain("else if (t.worksheet_id) void worksheetDownloadById(t.worksheet_id, t.title, t.download_url);");
  });
  it("lets touch drag-select engage past the movement threshold (#523 #16)", () => {
    expect(src).not.toContain("if (isTouch && !ghostShown) return;");
    expect(src).toContain("touch drag-select was dead");
  });
  it("signs in cleanly across devices with a session cookie (unreadable lockout removed)", () => {
    // The old #529 #1 unreadable-banner lockout is gone: IDB is a best-effort cache
    // (store.cacheUnavailable) and must never block sign-in/sync. Instead pin the
    // cross-device sign-in contract: clear stale auth errors before verifying,
    // accept a same-version pull (synced + non-auth error), and keep the browser
    // signed in via the HttpOnly cookie endpoints.
    expect(src).not.toContain("unreadable-banner");
    expect(src).not.toContain("renderUnreadableBanner");
    expect(src).not.toContain('"unreadable"');
    expect(src).toContain('store.lastError = "";');
    expect(src).toContain('const ok = store.status === "synced";');
    expect(src).toContain('postSessionCookie("/api/session")');
    expect(src).toContain('postSessionCookie("/api/logout")');
    expect(src).toContain('credentials: "same-origin"');
    expect(src).toContain("Sign in to load your schedule");
  });
  it("keeps zero innerHTML in the shell", () => {
    expect(src).not.toContain("innerHTML");
  });
  it("renders SVG icons in the SVG namespace (xmlns guard)", () => {
    const fs = require("fs") as typeof import("fs");
    const path = require("path") as typeof import("path");
    const domSrc = fs.readFileSync(path.join(process.cwd(), "src/app/dom.ts"), "utf8") as string;
    // DOMParser("image/svg+xml") needs xmlns or icons render blank (null namespace).
    expect(domSrc).toContain('xmlns="http://www.w3.org/2000/svg"');
    expect(domSrc).not.toContain("innerHTML");
    expect(domSrc).toContain("closeTopSheet");
  });
});
