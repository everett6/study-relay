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

describe("audit round-4 main.ts guards", () => {
  const src = (() => {
    const fs = require("fs") as typeof import("fs");
    const path = require("path") as typeof import("path");
    return fs.readFileSync(path.join(process.cwd(), "src/main.ts"), "utf8") as string;
  })();
  it("detaches the matrix keyboard when navigating away from Matrix/Tasks", () => {
    expect(src).toContain("detachMatrixKeyboard");
    expect(src).toContain('if (view !== "tasks" || tasksMode !== "matrix") detachMatrixKeyboard();');
    expect(src).not.toContain("addEventListener(\"keydown\", onMatrixKeydown)");
  });
  it("sequence-guards refreshWorksheets against out-of-order responses", () => {
    expect(src).toContain("wsRefreshSeq");
    expect(src).toContain("if (seq !== wsRefreshSeq) return;");
  });
  it("re-arms polling after transient sign-in failure, keeps cleared only on auth rejection", () => {
    expect(src).toContain("sessionCleared = !prevToken;");
    expect(src).toContain("if (!isAuthErrorText(store.lastError)) sessionCleared = false;");
    // Transient branch in finishSignIn clears the flag unconditionally.
    const idx = src.indexOf("Transient (offline/timeout): keep the new token");
    expect(idx).toBeGreaterThan(-1);
    expect(src.slice(idx, idx + 600)).toContain("sessionCleared = false;");
  });
  it("clears undo history on sign-out (direct call, no optional cast)", () => {
    expect(src).toContain("engine.clearUndo();");
    expect(src).not.toContain("clearUndo?.()");
  });
  it("dates new do-today pins so they expire overnight", () => {
    expect(src).toContain("do_today_date: fmtDate(now())");
  });
  it("validates download URLs before window.open", () => {
    expect(src).toContain("safeHref(fallbackUrl)");
    expect(src).toContain("safeHref(t.download_url)");
    expect(src).not.toContain("window.open(t.download_url");
    expect(src).not.toContain("window.open(fallbackUrl");
  });
  it("drops dead ws-search-input / data-preserve-focus focus checks", () => {
    expect(src).not.toContain("ws-search-input");
    expect(src).not.toContain("data-preserve-focus");
  });
});

describe("audit round 5 regression guards (source scan)", () => {
  const fs = require("fs") as typeof import("fs");
  const path = require("path") as typeof import("path");
  const read = (p: string) => fs.readFileSync(path.join(process.cwd(), p), "utf8") as string;

  it("extensionView Save restores the Refresh button and clears the loading banner", () => {
    const src = read("src/app/extensionView.ts");
    // Save's finally must re-enable Refresh (a bumped loadSeq makes the in-flight
    // GET's finally skip it) and never leave the "Loading…" banner stuck.
    const finallyIdx = src.indexOf("saveBtn.textContent = \"Save Focus Rules\";");
    expect(finallyIdx).toBeGreaterThan(-1);
    const tail = src.slice(finallyIdx, finallyIdx + 700);
    expect(tail).toContain("refreshBtn.disabled = false;");
    expect(tail).toContain('statusBanner.textContent = "Domain-only privacy');
  });

  it("studyGraphView renders bottlenecks inside renderLiveSections", () => {
    const src = read("src/app/studyGraphView.ts");
    expect(src).toContain("renderLiveSections = () => { renderBridgesSection(); renderClustersSection(); renderBottlenecksSection(); };");
    // the one-off initial renderBottlenecksSection() call before wiring is gone
    expect(src).not.toMatch(/^\s*renderBottlenecksSection\(\);\s*$/m);
  });

  it("studyGraphView Plan It refreshes live sections after planning", () => {
    const src = read("src/app/studyGraphView.ts");
    expect(src).toContain("await deps.onPlanTask?.(taskId)");
    expect(src).toContain("onChanged?.()");
  });

  it("classNotes clears the draft even when the sheet closed during save", () => {
    const src = read("src/app/classNotes.ts");
    // removeItem(DRAFT) + text.value = "" must run BEFORE the sheetClosed early return
    const clearIdx = src.indexOf("localStorage.removeItem(DRAFT);\n      text.value = \"\";");
    expect(clearIdx).toBeGreaterThan(-1);
    const guardIdx = src.indexOf("if (sheetClosed) return;", clearIdx);
    expect(guardIdx).toBeGreaterThan(clearIdx);
  });

  it("main.ts resets offlineAsked on sign-in and pairing", () => {
    const src = read("src/main.ts");
    expect(src).toContain("offlineAsked = false; // a fresh sign-in must be able to raise the offline-choice sheet again");
    expect(src).toContain("offlineAsked = false; // pairing into a fresh session re-arms the offline prompt");
  });

  it("styles.css keeps the compact-focus media query out of the phone block", () => {
    const css = read("src/styles.css");
    const phoneIdx = css.indexOf("@media (max-width: 420px)");
    const compactIdx = css.indexOf("@media (max-height: 860px)");
    expect(phoneIdx).toBeGreaterThan(-1);
    expect(compactIdx).toBeGreaterThan(phoneIdx);
    // The phone block must close before the compact block opens (no nesting).
    const between = css.slice(phoneIdx, compactIdx);
    expect(between.split("}").length - 1).toBeGreaterThanOrEqual(1);
  });
});
