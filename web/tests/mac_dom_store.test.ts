import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { normalize, RelayError, Store, type Transport } from "../src/core/store";
import { defaultState, type State } from "../src/core/types";

// ---------------------------------------------------------------------------
// Minimal fake DOM (vitest runs in node). Models just enough of the tree for
// dom.ts sheet(): parent/children/contains, attributes (inert), style,
// classList, focus tracking, querySelector(All) for the focus trap.
// ---------------------------------------------------------------------------

class FakeClassList {
  private set = new Set<string>();
  add(...cs: string[]) { for (const c of cs) this.set.add(c); }
  remove(...cs: string[]) { for (const c of cs) this.set.delete(c); }
  toggle(c: string, force?: boolean) {
    if (force === undefined) { this.set.has(c) ? this.set.delete(c) : this.set.add(c); }
    else if (force) this.set.add(c); else this.set.delete(c);
  }
  contains(c: string) { return this.set.has(c); }
  toString() { return [...this.set].join(" "); }
}

type Listener = (e: FakeEvent) => void;

class FakeEvent {
  target: FakeEl | null = null;
  currentTarget: FakeEl | null = null;
  defaultPrevented = false;
  key = "";
  shiftKey = false;
  private stopped = false;
  constructor(public type: string, init: { key?: string; shiftKey?: boolean } = {}) {
    this.key = init.key ?? "";
    this.shiftKey = init.shiftKey ?? false;
  }
  preventDefault() { this.defaultPrevented = true; }
  stopPropagation() { this.stopped = true; }
  get propagationStopped() { return this.stopped; }
}

class FakeEl {
  classList = new FakeClassList();
  style: Record<string, string> = {};
  dataset: Record<string, string> = {};
  children: FakeEl[] = [];
  parentElement: FakeEl | null = null;
  attributes = new Map<string, string>();
  listeners = new Map<string, Listener[]>();
  text = "";
  focused = false;
  offsetParent: FakeEl | null = null;
  value = "";
  checked = false;
  disabled = false;

  constructor(public tagName: string, public id = "") {
    this.tagName = tagName.toUpperCase();
  }
  get className() { return this.classList.toString(); }
  set className(v: string) {
    this.classList = new FakeClassList();
    for (const c of v.split(/\s+/).filter(Boolean)) this.classList.add(c);
  }
  get isConnected() {
    let n: FakeEl | null = this;
    while (n) { if (n === fakeDocument.documentElement) return true; n = n.parentElement; }
    return false;
  }
  appendChild<T extends FakeEl>(child: T): T {
    child.parentElement = this;
    this.children.push(child);
    return child;
  }
  append(...kids: (FakeEl | string)[]) {
    for (const k of kids) if (typeof k !== "string") this.appendChild(k);
  }
  remove() {
    if (this.parentElement) {
      const i = this.parentElement.children.indexOf(this);
      if (i >= 0) this.parentElement.children.splice(i, 1);
      this.parentElement = null;
    }
  }
  replaceChildren(...kids: FakeEl[]) {
    for (const c of this.children) c.parentElement = null;
    this.children = [];
    for (const k of kids) this.appendChild(k);
  }
  setAttribute(k: string, v: string) {
    this.attributes.set(k, v);
    if (k === "id") this.id = v;
    if (k === "class") this.className = v;
    if (k === "style") {
      for (const part of v.split(";")) {
        const [prop, val] = part.split(":").map((s) => s?.trim());
        if (prop && val) (this.style as Record<string, string>)[prop.replace(/-([a-z])/g, (_, c: string) => c.toUpperCase())] = val;
      }
    }
  }
  getAttribute(k: string) { return this.attributes.get(k) ?? null; }
  hasAttribute(k: string) { return this.attributes.has(k); }
  removeAttribute(k: string) { this.attributes.delete(k); }
  addEventListener(type: string, fn: Listener) {
    (this.listeners.get(type) ?? this.listeners.set(type, []).get(type)!).push(fn);
  }
  removeEventListener(type: string, fn: Listener) {
    const arr = this.listeners.get(type);
    if (arr) this.listeners.set(type, arr.filter((f) => f !== fn));
  }
  dispatch(type: string, ev = new FakeEvent(type)): FakeEvent {
    ev.target ??= this;
    ev.currentTarget = this;
    for (const fn of [...(this.listeners.get(type) ?? [])]) fn(ev);
    return ev;
  }
  click() { this.dispatch("click", new FakeEvent("click")); }
  focus() {
    fakeDocument.activeElement = this as unknown as HTMLElement;
    this.focused = true;
  }
  contains(node: FakeEl | null): boolean {
    let n: FakeEl | null = node;
    while (n) { if (n === this) return true; n = n.parentElement; }
    return false;
  }
  private walk(out: FakeEl[] = []): FakeEl[] {
    for (const c of this.children) { out.push(c); c.walk(out); }
    return out;
  }
  querySelectorAll(sel: string): FakeEl[] {
    // Supports the selectors dom.ts uses: tag lists, .class, [attr], :not(...)
    const parts = sel.split(",").map((s) => s.trim());
    return this.walk().filter((el) => parts.some((p) => matchesSimple(el, p)));
  }
  querySelector(sel: string): FakeEl | null { return this.querySelectorAll(sel)[0] ?? null; }
}

function matchesSimple(el: FakeEl, sel: string): boolean {
  if (sel === "*") return true;
  // Strip :not(...) clauses (fake DOM has no inert/disabled filtering needs beyond presence)
  let s = sel.replace(/:not\([^)]*\)/g, "");
  const attrM = s.match(/\[([^\]=]+)(?:="([^"]*)")?\]/);
  if (attrM) {
    if (!el.hasAttribute(attrM[1])) return false;
    if (attrM[2] !== undefined && el.getAttribute(attrM[1]) !== attrM[2]) return false;
    s = s.replace(attrM[0], "");
  }
  if (s.startsWith(".")) return el.classList.contains(s.slice(1).split(".")[0]);
  if (s.includes(".")) {
    const [tag, cls] = s.split(".");
    return el.tagName === tag.toUpperCase() && el.classList.contains(cls);
  }
  if (s) return el.tagName === s.toUpperCase();
  return true;
}

class FakeDocument {
  documentElement = new FakeEl("html");
  body = new FakeEl("body");
  activeElement: unknown = null;
  private docListeners = new Map<string, Listener[]>();
  constructor() {
    this.documentElement.appendChild(this.body);
    this.body.style.overflow = "";
    this.documentElement.style.overflow = "";
  }
  createElement(tag: string) { return new FakeEl(tag); }
  createTextNode(text: string) { const el = new FakeEl("#text"); el.text = text; return el; }
  getElementById(id: string): FakeEl | null {
    const all = [this.documentElement, ...this.documentElement.querySelectorAll("*")];
    return all.find((el) => el.id === id) ?? null;
  }
  contains(node: unknown): boolean {
    return node instanceof FakeEl && node.isConnected;
  }
  addEventListener(type: string, fn: Listener) {
    (this.docListeners.get(type) ?? this.docListeners.set(type, []).get(type)!).push(fn);
  }
  removeEventListener(type: string, fn: Listener) {
    const arr = this.docListeners.get(type);
    if (arr) this.docListeners.set(type, arr.filter((f) => f !== fn));
  }
  dispatchDoc(type: string, ev: FakeEvent): FakeEvent {
    for (const fn of [...(this.docListeners.get(type) ?? [])]) fn(ev);
    return ev;
  }
}

let fakeDocument: FakeDocument;
let appEl: FakeEl;
let overlayEl: FakeEl;
let toastsEl: FakeEl;
let viewEl: FakeEl;
let dockEl: FakeEl;
let siblingEl: FakeEl;

function buildTree() {
  fakeDocument = new FakeDocument();
  appEl = new FakeEl("div", "app");
  viewEl = new FakeEl("main", "view");
  dockEl = new FakeEl("div");
  dockEl.className = "dock";
  overlayEl = new FakeEl("div", "overlay");
  const insideApp = new FakeEl("div", "inside-app-sibling");
  appEl.append(viewEl, dockEl, insideApp, overlayEl);
  toastsEl = new FakeEl("div", "toasts");
  siblingEl = new FakeEl("div", "body-sibling");
  fakeDocument.body.append(appEl, toastsEl, siblingEl);
  fakeDocument.activeElement = viewEl;
  viewEl.focus();
}

beforeEach(() => {
  buildTree();
  (globalThis as unknown as { document: unknown }).document = fakeDocument;
  (globalThis as unknown as { HTMLElement: unknown }).HTMLElement = FakeEl;
  (globalThis as unknown as { requestAnimationFrame: unknown }).requestAnimationFrame = (cb: () => void) => { cb(); return 0; };
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  delete (globalThis as unknown as { document?: unknown }).document;
  delete (globalThis as unknown as { HTMLElement?: unknown }).HTMLElement;
  delete (globalThis as unknown as { requestAnimationFrame?: unknown }).requestAnimationFrame;
});

async function importDom() {
  vi.resetModules();
  return import("../src/app/dom");
}

function asNode(el: FakeEl): Node { return el as unknown as Node; }

function makeBody(label: string) {
  const doc = fakeDocument;
  const btn = doc.createElement("button");
  btn.className = "primary";
  btn.text = label;
  const wrap = doc.createElement("div");
  wrap.appendChild(btn);
  return wrap;
}

describe("sheet inert handling with #overlay inside #app (Mac click bug)", () => {
  it("never inerts #overlay, #app, or any ancestor containing it, and never inerts #toasts", async () => {
    const { sheet } = await importDom();
    const close = sheet("Title", asNode(makeBody("x")));
    // The overlay and everything containing it must stay clickable.
    expect(overlayEl.hasAttribute("inert")).toBe(false);
    expect(appEl.hasAttribute("inert")).toBe(false);
    expect(fakeDocument.body.hasAttribute("inert")).toBe(false);
    expect(fakeDocument.documentElement.hasAttribute("inert")).toBe(false);
    // Toasts stay usable above sheets.
    expect(toastsEl.hasAttribute("inert")).toBe(false);
    // Genuine background siblings ARE inerted (inside #app and at body level).
    expect(viewEl.hasAttribute("inert")).toBe(true);
    expect(dockEl.hasAttribute("inert")).toBe(true);
    expect(siblingEl.hasAttribute("inert")).toBe(true);
    close();
  });

  it("restores inert immediately on close (no 260ms leak) and makes the scrim click-through", async () => {
    const { sheet } = await importDom();
    const close = sheet("Title", asNode(makeBody("x")));
    const scrim = overlayEl.children[0];
    expect(scrim).toBeTruthy();
    close();
    // Synchronously after close(), before any timer fires:
    expect(viewEl.hasAttribute("inert")).toBe(false);
    expect(siblingEl.hasAttribute("inert")).toBe(false);
    expect(scrim.classList.contains("out")).toBe(true);
    expect(scrim.style.pointerEvents).toBe("none");
    expect(fakeDocument.documentElement.style.overflow).toBe("");
    // The exiting scrim is removed after the animation window.
    vi.advanceTimersByTime(300);
    expect(overlayEl.children.includes(scrim)).toBe(false);
  });

  it("nested sheets: closing the top sheet keeps the background inerted until the last close", async () => {
    const { sheet } = await importDom();
    const close1 = sheet("Outer", asNode(makeBody("outer")));
    const close2 = sheet("Inner", asNode(makeBody("inner")));
    expect(viewEl.hasAttribute("inert")).toBe(true);
    close2();
    // Still one sheet open: background stays inerted, no premature restore.
    expect(viewEl.hasAttribute("inert")).toBe(true);
    expect(overlayEl.hasAttribute("inert")).toBe(false);
    close1();
    expect(viewEl.hasAttribute("inert")).toBe(false);
    expect(siblingEl.hasAttribute("inert")).toBe(false);
    expect(appEl.hasAttribute("inert")).toBe(false);
  });

  it("quick reopen after close does not leak inert and double-close is a no-op", async () => {
    const { sheet } = await importDom();
    const close1 = sheet("One", asNode(makeBody("1")));
    close1();
    close1(); // idempotent
    const close2 = sheet("Two", asNode(makeBody("2")));
    expect(appEl.hasAttribute("inert")).toBe(false);
    expect(overlayEl.hasAttribute("inert")).toBe(false);
    expect(viewEl.hasAttribute("inert")).toBe(true);
    close2();
    expect(viewEl.hasAttribute("inert")).toBe(false);
    expect(fakeDocument.documentElement.style.overflow).toBe("");
  });

  it("restores focus to the opener when the stack empties, and to the next sheet when stacked", async () => {
    const { sheet } = await importDom();
    const opener = fakeDocument.createElement("button");
    viewEl.appendChild(opener);
    opener.focus();
    const close1 = sheet("Outer", asNode(makeBody("outer")));
    const innerBtn = fakeDocument.createElement("button");
    innerBtn.className = "primary";
    const innerBody = fakeDocument.createElement("div");
    innerBody.appendChild(innerBtn);
    const close2 = sheet("Inner", asNode(innerBody));
    close2();
    // Focus lands inside the still-open outer sheet, not on the (inert) opener.
    const outerCard = overlayEl.children[0].children[0];
    expect(outerCard.contains(fakeDocument.activeElement as FakeEl)).toBe(true);
    close1();
    expect(fakeDocument.activeElement).toBe(opener);
  });

  it("works when only #overlay exists (unit-test / minimal shell)", async () => {
    // Rebuild a minimal tree: body > #overlay only.
    fakeDocument = new FakeDocument();
    overlayEl = new FakeEl("div", "overlay");
    fakeDocument.body.appendChild(overlayEl);
    (globalThis as unknown as { document: unknown }).document = fakeDocument;
    const { sheet } = await importDom();
    const close = sheet("Solo", asNode(makeBody("solo")));
    expect(overlayEl.hasAttribute("inert")).toBe(false);
    expect(fakeDocument.body.hasAttribute("inert")).toBe(false);
    close();
    expect(overlayEl.hasAttribute("inert")).toBe(false);
  });

  it("scrim drag-close guard: click closes only when the press started on the scrim", async () => {
    const { sheet } = await importDom();
    sheet("Title", asNode(makeBody("x")));
    const scrim = overlayEl.children[0];
    const card = scrim.children[0];
    // Press began inside the card (e.g. text-selection drag), released on scrim: no close.
    const pressInCard = new FakeEvent("pointerdown");
    pressInCard.target = card;
    scrim.dispatch("pointerdown", pressInCard);
    scrim.dispatch("click");
    expect(scrim.classList.contains("out")).toBe(false);
    // Press on the scrim itself, then click: closes.
    scrim.dispatch("pointerdown");
    scrim.dispatch("click");
    expect(scrim.classList.contains("out")).toBe(true);
  });

  it("scrim click without a preceding scrim press does not close", async () => {
    const { sheet } = await importDom();
    const close = sheet("Title", asNode(makeBody("x")));
    const scrim = overlayEl.children[0];
    scrim.dispatch("click");
    expect(scrim.classList.contains("out")).toBe(false);
    close();
  });

  it("falls back to focusing the card when no focusSelector matches", async () => {
    const { sheet } = await importDom();
    const body = fakeDocument.createElement("div");
    const plainBtn = fakeDocument.createElement("button");
    plainBtn.text = "not primary, not an input";
    body.appendChild(plainBtn);
    const close = sheet("Title", asNode(body), { locked: true, focusSelector: ".does-not-exist" });
    const card = overlayEl.children[0].children[0];
    vi.advanceTimersByTime(50);
    expect((fakeDocument.activeElement as FakeEl) === card).toBe(true);
    close();
  });

  it("focus trap includes <summary> elements", async () => {
    const { sheet } = await importDom();
    const summary = fakeDocument.createElement("summary");
    summary.offsetParent = summary as unknown as FakeEl;
    const body = fakeDocument.createElement("div");
    body.appendChild(summary);
    const close = sheet("Title", asNode(body));
    const card = overlayEl.children[0].children[0];
    const closeBtn = card.querySelectorAll("button")[0];
    closeBtn.offsetParent = closeBtn as unknown as FakeEl;
    closeBtn.focus();
    const ev = new FakeEvent("keydown", { key: "Tab", shiftKey: true });
    fakeDocument.dispatchDoc("keydown", ev);
    // Shift+Tab from the first focusable wraps to the last — the <summary>.
    expect(fakeDocument.activeElement).toBe(summary);
    close();
  });
});

// ---------------------------------------------------------------------------
// Store: pre-auth blank default must never overwrite server state
// ---------------------------------------------------------------------------

function fakeRelay(initial?: Partial<State>) {
  let version = 1;
  let doc: State = { ...defaultState(), ...(initial ?? {}) };
  const t: Transport = {
    async get() { return { version, state: structuredClone(doc) }; },
    async put(base, state) {
      if (base !== version) return { ok: false, version, state: structuredClone(doc) };
      doc = structuredClone(state);
      version++;
      return { ok: true, version };
    },
  };
  return {
    t,
    write(fn: (s: State) => void) { fn(doc); version++; },
    get doc() { return doc; },
    get version() { return version; },
  };
}

describe("store pre-auth defaultState protection", () => {
  it("a fresh store that only ever saw the blank default never overwrites the server doc on first pull", async () => {
    const relay = fakeRelay();
    relay.write((s) => { s.buckets[0].target_hours = 42; s.tasks.push({ id: "srv", source: "canvas", course: "Math", title: "Server task", cognitive_load: 3, llm_minutes: 30, estimated_minutes: 30, confidence: 0.5, recommended_45m_blocks: [], est_source: "heuristic", logged_minutes: 0, status: "open" } as unknown as State["tasks"][number]); });
    const store = new Store(relay.t, false);
    // Simulate the unauthenticated/fresh browser: load() pulls, but before any
    // successful pull the state is the blank default. Force version back to 0
    // with no synced flag to model "401/403 then later authed pull".
    (store as unknown as { syncedOnce: boolean }).syncedOnce = false;
    store.version = 0;
    await store.pull();
    expect(store.offline).toBeNull();
    expect(store.state.buckets[0].target_hours).toBe(42);
    expect(store.state.tasks.map((t) => t.id)).toContain("srv");
    expect(store.hasSynced).toBe(true);
  });

  it("pre-auth whole-document replace() against the blank default is dropped on rebase, plain edits survive", async () => {
    const relay = fakeRelay();
    relay.write((s) => { s.events.push({ id: "srv-ev", title: "Server event", kind: "event", start: "2026-11-19T19:00", end: "2026-11-19T21:00" }); });
    const store = new Store(relay.t, false);
    (store as unknown as { syncedOnce: boolean }).syncedOnce = false;
    store.version = 0;
    // A replace() authored pre-auth (e.g. undo of the blank default) ...
    const blank = defaultState();
    store.replace(blank);
    // ... plus a genuine field edit made before auth.
    store.update((s) => { s.buckets[0].target_hours = 7; });
    await store.pull();
    // Server event survives (blank replace did not wipe it) and the field edit replayed.
    expect(store.state.events.map((e) => e.id)).toContain("srv-ev");
    expect(store.state.buckets[0].target_hours).toBe(7);
    expect(store.offline).toBeNull();
  });

  it("markSystemSynced() opts a restored document into normal conflict handling", async () => {
    const relay = fakeRelay();
    const store = new Store(relay.t, false);
    await store.load();
    expect(store.hasSynced).toBe(true);
    store.markSystemSynced();
    expect(store.hasSynced).toBe(true);
    // Normal rebase still works after sync: remote + local both survive.
    relay.write((s) => s.events.push({ id: "mcp2", title: "Remote", kind: "event", start: "2026-11-19T19:00", end: "2026-11-19T21:00" }));
    store.update((s) => { s.buckets[0].target_hours = 9; });
    await store.flush();
    expect(relay.doc.events.map((e) => e.id)).toContain("mcp2");
    expect(relay.doc.buckets[0].target_hours).toBe(9);
  });

  it("unauthenticated pull failure leaves version 0 and does not mark synced", async () => {
    const failing: Transport = {
      get: () => Promise.reject(new RelayError("sync 401")),
      put: () => Promise.reject(new RelayError("sync 401")),
    };
    const store = new Store(failing, false);
    await store.load();
    expect(store.version).toBe(0);
    expect(store.hasSynced).toBe(false);
    expect(store.status).toBe("error");
  });
});

describe("normalize preserves class-note knowledge fields", () => {
  it("preserves and sanitizes class_note_nodes", () => {
    const input = {
      ...defaultState(),
      class_note_nodes: [
        { id: "n1", class_name: "Calc", label: "Derivatives", detail: "d/dx", kind: "concept", subject: "Math", source: "transcript", seen_count: 3, last_seen_at: "2026-01-01", updated_at: 123 },
        { id: "", class_name: "Calc", label: "Derivatives" }, // dupe label+class
        { label: "" },
        "junk",
        { id: "n2", class_name: "Bio", label: "Cells", kind: "bogus", source: "bogus" },
      ],
    } as unknown as State;
    const out = normalize(input);
    expect(out.class_note_nodes).toHaveLength(2);
    expect(out.class_note_nodes![0]).toMatchObject({ id: "n1", class_name: "Calc", label: "Derivatives", kind: "concept", seen_count: 3 });
    expect(out.class_note_nodes![1].label).toBe("Cells");
    expect(out.class_note_nodes![1].kind).toBeUndefined();
  });

  it("preserves teacher_profiles and course_contexts with caps and finite numbers", () => {
    const input = {
      ...defaultState(),
      teacher_profiles: [
        {
          class_name: "AP Calc", teacher: "Ms. Lee", subject: "Math",
          keywords: { derivative: 0.9, junk: "nope" },
          hours: [8, 9, "x"], weekdays: [1, 2], voice: { centroid_hz: 180, zcr: 0.1, energy: 0.5, samples: 4 },
          note_count: 3, confirmed_count: 1, updated_at: "2026-01-01",
        },
        { class_name: "", teacher: "" },
      ],
      course_contexts: [
        { course: "AP Calc", course_id: "c1", teacher: "Ms. Lee", period: "P2", syllabus: "Limits...", current_unit: "Derivatives", modules: ["Limits", { name: "Deriv", n: 2 }], announcements: ["Quiz Fri"], updated_at: "2026-01-01" },
      ],
    } as unknown as State;
    const out = normalize(input) as unknown as Record<string, unknown>;
    const profiles = out.teacher_profiles as Array<Record<string, unknown>>;
    expect(profiles).toHaveLength(1);
    expect(profiles[0].class_name).toBe("AP Calc");
    expect(profiles[0].keywords).toEqual({ derivative: 0.9 });
    expect(profiles[0].hours).toEqual([8, 9]);
    expect(profiles[0].voice).toMatchObject({ centroid_hz: 180, samples: 4 });
    const contexts = out.course_contexts as Array<Record<string, unknown>>;
    expect(contexts).toHaveLength(1);
    expect(contexts[0].teacher).toBe("Ms. Lee");
    expect(contexts[0].current_unit).toBe("Derivatives");
    expect(Array.isArray(contexts[0].modules)).toBe(true);
  });

  it("omits knowledge fields entirely when absent (older documents)", () => {
    const out = normalize(defaultState()) as unknown as Record<string, unknown>;
    expect("class_note_nodes" in out).toBe(false);
    expect("teacher_profiles" in out).toBe(false);
    expect("course_contexts" in out).toBe(false);
  });
});

describe("imp-web-ui audit fixes (#523 #1-3,#9-11,#13-15,#17-19)", () => {
  it("resolveStudyGraphState accepts both a snapshot and a () => State getter", async () => {
    const { resolveStudyGraphState } = await import("../src/app/studyGraphView");
    const st = defaultState();
    const now = () => new Date();
    const base = { now, sheet: vi.fn(), toast: vi.fn(), api: vi.fn() } as unknown as Record<string, unknown>;
    expect(resolveStudyGraphState({ ...base, state: st } as never)).toBe(st);
    let cur = st;
    const getterDeps = { ...base, state: () => cur } as never;
    expect(resolveStudyGraphState(getterDeps)).toBe(st);
    const fresh = defaultState();
    cur = fresh;
    expect(resolveStudyGraphState(getterDeps)).toBe(fresh);
  });

  it("fetchLinkedAccounts distinguishes unsupported 404 from transient errors", async () => {
    const { fetchLinkedAccounts, isUnsupportedLinkedAccountsError } = await import("../src/app/linkedAccountsView");
    expect(isUnsupportedLinkedAccountsError(new Error("404 /api/linked/accounts"))).toBe(true);
    expect(isUnsupportedLinkedAccountsError(new Error("500 Internal Server Error"))).toBe(false);
    await expect(fetchLinkedAccounts((async () => { throw new Error("404 /api/linked/accounts"); }) as never))
      .resolves.toEqual({ supported: false, accounts: [] });
    const transient = await fetchLinkedAccounts((async () => { throw new Error("Failed to fetch"); }) as never);
    expect(transient.supported).toBe(false);
    expect((transient as { error?: string }).error).toContain("Failed to fetch");
  });
});
