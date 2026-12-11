import { describe, expect, it, vi } from "vitest";

// classNotes imports ../core/store (api) and ./dom — both pull in browser globals only
// at call time, so the pure helpers load fine in the node test environment.
import {
  CHUNK_OPTIONS, DEFAULT_CHUNK_MS, normalizeChunkMs, chunkLabel, formatElapsedTime,
  audioLevelFromBytes, audioLevelFromFloat, appendTranscriptText, extractDriveFolderId,
  normalizeClassNotesStatus, fetchClassNotesHistory, setClassNotesFolder, setClassNotesSaveAudio,
  normalizeFreeModels, extractChatText, buildDistillPrompt, parseDistilledHomework,
  distillTranscriptWithModel, ChunkRecorder,
  normalizeClassNoteNodes, mergeClassNoteNodes, buildNodePrompt, buildWhisperPrompt,
  extractNodesFromText, nodesFromDistill, parseDistilledConcepts, nodesFromMarkdown,
  serializeNodesMarkdown, nodesForClass, MAX_CLASS_NOTE_NODES, WHISPER_PROMPT_MAX,
} from "../src/app/classNotes";
import {
  normalizeLinkedAccount, normalizeLinkedAccounts, emptyDraft, draftToPayload,
  validateLinkedDraft, linkedInviteUrl, permissionSummary, formatLastUsed,
  fetchLinkedAccounts, createLinkedAccount, revokeLinkedAccount,
} from "../src/app/linkedAccountsView";

describe("chunk length helpers", () => {
  it("offers 30s, 60s and 3m with 3m as the default", () => {
    expect(CHUNK_OPTIONS.map((o) => o.ms)).toEqual([30_000, 60_000, 180_000]);
    expect(DEFAULT_CHUNK_MS).toBe(180_000);
    expect(chunkLabel(30_000)).toBe("30s");
    expect(chunkLabel(60_000)).toBe("60s");
    expect(chunkLabel(180_000)).toBe("3m");
  });

  it("normalizes unknown values back to the default", () => {
    expect(normalizeChunkMs(30_000)).toBe(30_000);
    expect(normalizeChunkMs("60000")).toBe(60_000);
    expect(normalizeChunkMs(45_000)).toBe(DEFAULT_CHUNK_MS);
    expect(normalizeChunkMs(undefined)).toBe(DEFAULT_CHUNK_MS);
    expect(normalizeChunkMs("soon")).toBe(DEFAULT_CHUNK_MS);
  });

  it("ChunkRecorder.setChunkMs only accepts the offered lengths", () => {
    const r = new ChunkRecorder(() => undefined, () => undefined);
    r.setChunkMs(60_000);
    expect(r.chunkMsValue).toBe(60_000);
    r.setChunkMs(999);
    expect(r.chunkMsValue).toBe(DEFAULT_CHUNK_MS);
  });
});

describe("elapsed timer + audio level helpers", () => {
  it("formats MM:SS and clamps junk to 00:00", () => {
    expect(formatElapsedTime(0)).toBe("00:00");
    expect(formatElapsedTime(9)).toBe("00:09");
    expect(formatElapsedTime(65)).toBe("01:05");
    expect(formatElapsedTime(3600)).toBe("60:00");
    expect(formatElapsedTime(-5)).toBe("00:00");
    expect(formatElapsedTime(Number.NaN)).toBe("00:00");
  });

  it("silence is level 0 and loud bytes approach 1", () => {
    expect(audioLevelFromBytes(new Uint8Array([128, 128, 128]))).toBe(0);
    expect(audioLevelFromBytes(new Uint8Array([255, 255, 255]))).toBeCloseTo(127 / 128, 5);
    expect(audioLevelFromBytes([])).toBe(0);
    expect(audioLevelFromFloat([0, 0])).toBe(0);
    expect(audioLevelFromFloat([0.5, -0.5])).toBeCloseTo(0.5, 5);
    expect(audioLevelFromFloat([2, 2])).toBe(1);
  });
});

describe("transcript state helpers", () => {
  it("appends pieces with a single joining space", () => {
    expect(appendTranscriptText("", "hello")).toBe("hello");
    expect(appendTranscriptText("hello", "world")).toBe("hello world");
    expect(appendTranscriptText("hello  ", "  world ")).toBe("hello world");
    expect(appendTranscriptText("hello", "   ")).toBe("hello");
    expect(appendTranscriptText("", "")).toBe("");
  });
});

describe("Drive folder + history helpers", () => {
  it("extracts a folder ID from a bare ID or a Drive URL", () => {
    expect(extractDriveFolderId("1AbC_def-1234567890")).toBe("1AbC_def-1234567890");
    expect(extractDriveFolderId("https://drive.google.com/drive/folders/1AbC_def-1234567890?usp=sharing"))
      .toBe("1AbC_def-1234567890");
    expect(extractDriveFolderId("  ")).toBe("");
    expect(extractDriveFolderId("not a folder")).toBe("");
  });

  it("normalizes the newer history shape", () => {
    const s = normalizeClassNotesStatus({
      transcriber: "groq", drive: true, folder_id: "F1", save_audio: true,
      history: [{ name: "2026-01-01 Bio.md", url: "https://drive/x", class: "AP Bio", created_at: "2026-01-01" }],
    });
    expect(s.transcriber).toBe("groq");
    expect(s.folderId).toBe("F1");
    expect(s.saveAudio).toBe(true);
    expect(s.history[0]).toMatchObject({ name: "2026-01-01 Bio.md", url: "https://drive/x", className: "AP Bio" });
  });

  it("normalizes the older status shape (no folder/history)", () => {
    const s = normalizeClassNotesStatus({ transcriber: "browser", drive: false });
    expect(s).toEqual({ transcriber: "browser", drive: false, folderId: "", saveAudio: false, history: [], nodes: [] });
    expect(normalizeClassNotesStatus(null).transcriber).toBe("browser");
  });

  it("fetchClassNotesHistory falls back from /history to /status", async () => {
    const apiFn = vi.fn(async (path: string) => {
      if (path.endsWith("/history")) throw new Error("404");
      return { transcriber: "groq", drive: true };
    });
    const s = await fetchClassNotesHistory(apiFn as never);
    expect(s.transcriber).toBe("groq");
    expect(apiFn.mock.calls.map((c) => c[0])).toEqual(["/api/class-notes/history", "/api/class-notes/status"]);
  });

  it("setClassNotesFolder posts the extracted ID and rejects junk", async () => {
    const apiFn = vi.fn(async () => ({}));
    await expect(setClassNotesFolder("https://drive.google.com/drive/folders/ABC1234567", apiFn as never))
      .resolves.toBe("ABC1234567");
    expect(apiFn).toHaveBeenCalledWith("/api/class-notes/folder", { folder_id: "ABC1234567" });
    await expect(setClassNotesFolder("two words", apiFn as never)).rejects.toThrow(/folder ID/i);
  });

  it("setClassNotesSaveAudio posts the backup toggle", async () => {
    const apiFn = vi.fn(async () => ({}));
    await setClassNotesSaveAudio(true, apiFn as never);
    expect(apiFn).toHaveBeenCalledWith("/api/class-notes/audio", expect.objectContaining({ save_audio: true }));
  });
});

describe("distillation helpers", () => {
  it("keeps only :free models when the catalog has any", () => {
    const models = normalizeFreeModels({ models: [{ id: "a/b:free", name: "B" }, { id: "paid/model" }] });
    expect(models).toEqual([{ id: "a/b:free", name: "B" }]);
    expect(normalizeFreeModels([{ id: "paid/model" }])).toHaveLength(1);
    expect(normalizeFreeModels(null)).toEqual([]);
  });

  it("extracts chat text from the relay response shapes", () => {
    expect(extractChatText({ choices: [{ message: { content: " hi " } }] })).toBe("hi");
    expect(extractChatText({ choices: [{ message: { content: [{ type: "text", text: "yo" }] } }] })).toBe("yo");
    expect(extractChatText({ text: "plain" })).toBe("plain");
    expect(extractChatText({})).toBe("");
  });

  it("builds a prompt demanding Summary / Key Concepts / Action Items", () => {
    const p = buildDistillPrompt("cells divide", "AP Bio");
    expect(p).toContain("# Summary");
    expect(p).toContain("## Key Concepts");
    expect(p).toContain("## Action Items / Homework");
    expect(p).toContain("cells divide");
  });

  it("parses homework bullets with due dates, ignoring other sections", () => {
    const md = [
      "# Summary", "Cells.", "## Key Concepts", "- mitosis",
      "## Action Items / Homework",
      "- Read chapter 4 (due 2026-01-12)",
      "1. Worksheet 3 due 2026-01-15",
      "- [ ] Lab report",
      "## Summary", "- not homework",
    ].join("\n");
    const tasks = parseDistilledHomework(md, "AP Bio");
    expect(tasks).toEqual([
      { title: "Read chapter 4", course: "AP Bio", due: "2026-01-12", note: "" },
      { title: "Worksheet 3", course: "AP Bio", due: "2026-01-15", note: "" },
      { title: "Lab report", course: "AP Bio", due: "", note: "" },
    ]);
  });

  it("distillTranscriptWithModel posts to /api/llm/chat and returns the text", async () => {
    const apiFn = vi.fn(async () => ({ choices: [{ message: { content: "# Summary\nCells." } }] }));
    await expect(distillTranscriptWithModel("cells", "x/y:free", "Bio", apiFn as never))
      .resolves.toContain("# Summary");
    const body = (apiFn.mock.calls[0] as unknown[])[1] as { model: string; messages: { content: string }[] };
    expect(body.model).toBe("x/y:free");
    expect(body.messages[1].content).toContain("cells");
  });
});

describe("class-note concept nodes", () => {
  it("normalizes junk, clamps lengths and dedupes case-insensitively", () => {
    const nodes = normalizeClassNoteNodes([
      { label: "  Mitosis  ", detail: "cell division", seen_count: 3 },
      { label: "mitosis", detail: "x".repeat(400) },
      { label: "" },
      "ATP synthase",
      { label: "x".repeat(200) },
    ], "AP Bio");
    expect(nodes.map((n) => n.label.toLowerCase())).toContain("mitosis");
    expect(nodes.find((n) => n.label === "Mitosis")?.detail?.length).toBeLessThanOrEqual(240);
    expect(nodes.find((n) => n.label.length === 80)).toBeTruthy();
    expect(nodesForClass(nodes, "AP Bio").length).toBeGreaterThan(0);
  });

  it("merge increments seen_count, keeps richer detail and caps at 200", () => {
    const a = normalizeClassNoteNodes([{ label: "Momentum", seen_count: 2 }]);
    const b = normalizeClassNoteNodes([{ label: "momentum", detail: "p=mv", seen_count: 3 }]);
    const merged = mergeClassNoteNodes(a, b, "2026-12-11T00:00:00.000Z");
    expect(merged).toHaveLength(1);
    expect(merged[0].seen_count).toBe(5);
    expect(merged[0].detail).toBe("p=mv");
    const many = Array.from({ length: 260 }, (_, i) => ({ label: `Term ${i}` }));
    expect(mergeClassNoteNodes([], normalizeClassNoteNodes(many))).toHaveLength(MAX_CLASS_NOTE_NODES);
  });

  it("buildNodePrompt respects the 400-char Whisper cap and puts nodes first", () => {
    const nodes = normalizeClassNoteNodes([
      { label: "Photosynthesis", detail: "light reactions", seen_count: 9 },
      { label: "Chloroplast", seen_count: 1 },
    ]);
    const p = buildNodePrompt(nodes, "AP Bio", "and then the chloroplast does the thing ".repeat(30));
    expect(p.length).toBeLessThanOrEqual(WHISPER_PROMPT_MAX);
    expect(p).toContain("Photosynthesis");
    expect(p.indexOf("Photosynthesis")).toBeLessThan(p.indexOf("Chloroplast"));
    expect(buildWhisperPrompt({ nodes: [], transcript: "hello world" })).toBe("hello world");
    expect(buildNodePrompt([], "", "")).toBe("");
  });

  it("extractNodesFromText learns known labels, curated concepts and repeated capitalised terms", () => {
    const existing = normalizeClassNoteNodes([{ label: "Mitosis", seen_count: 1 }], "AP Bio");
    const out = extractNodesFromText(
      "Mitosis splits the cell. We saw momentum and impulse in physics. Krebs Cycle Krebs Cycle again.",
      existing, "AP Bio", "2026-12-11T00:00:00.000Z",
    );
    const labels = out.map((n) => n.label);
    expect(labels).toContain("Mitosis");
    expect(out.find((n) => n.label === "Mitosis")?.seen_count).toBeGreaterThan(1);
    expect(labels.some((l) => l.toLowerCase().includes("momentum"))).toBe(true);
    expect(labels).toContain("Krebs Cycle");
  });

  it("nodesFromDistill / nodesFromMarkdown / serialize round-trip", () => {
    const fromDistill = nodesFromDistill({ concepts: ["Vieta's Formulas", " Vieta's Formulas "] }, "AIME");
    expect(fromDistill).toHaveLength(1);
    expect(fromDistill[0].source).toBe("distill");
    const md = ["## Key Concepts", "- **Modular Arithmetic** — congruences mod p", "- Counting", "## Action Items / Homework", "- not a concept"].join("\n");
    expect(parseDistilledConcepts(md)).toHaveLength(2);
    const fromMd = nodesFromMarkdown(md, "AIME");
    expect(fromMd.find((n) => n.label.includes("Modular"))?.detail).toContain("congruences");
    const ser = serializeNodesMarkdown(fromMd);
    expect(ser).toContain("## Concept Nodes");
    expect(ser).toContain("Modular Arithmetic");
    expect(serializeNodesMarkdown([])).toBe("");
  });

  it("status payload carries persisted nodes", () => {
    const s = normalizeClassNotesStatus({ transcriber: "groq", nodes: [{ label: "ATP", class_name: "AP Bio", seen_count: 4 }] });
    expect(s.nodes).toHaveLength(1);
    expect(s.nodes[0]).toMatchObject({ label: "ATP", class_name: "AP Bio", seen_count: 4 });
  });
});

describe("linkedAccountsView helpers", () => {
  it("normalizes snake_case accounts and defaults auto-schedule to Inbox approval", () => {
    const a = normalizeLinkedAccount({
      id: "acc1", label: "Mom", can_add_tasks: true, can_add_events: false,
      can_view_schedule: true, last_used_at: "2026-01-02T00:00:00Z", token: "tok1",
    });
    expect(a).toMatchObject({
      id: "acc1", label: "Mom", canAddTasks: true, canAddEvents: false,
      canViewSchedule: true, autoSchedule: false, token: "tok1",
    });
    expect(normalizeLinkedAccount({})).toBeNull();
    expect(normalizeLinkedAccounts({ accounts: [{ id: "x", name: "Dad" }] })[0].label).toBe("Dad");
    expect(normalizeLinkedAccounts(null)).toEqual([]);
  });

  it("draft payload uses the relay's snake_case field names", () => {
    expect(draftToPayload({ label: " Tutor ", canAddTasks: true, canAddEvents: false, canViewSchedule: true, autoSchedule: true }))
      .toEqual({ label: "Tutor", can_add_tasks: true, can_add_events: false, can_view_schedule: true, auto_schedule: true });
    expect(emptyDraft("Dad").autoSchedule).toBe(false);
  });

  it("validates the contributor name", () => {
    expect(validateLinkedDraft(emptyDraft("  "))).toMatch(/name/i);
    expect(validateLinkedDraft(emptyDraft("Mom"))).toBe("");
    expect(validateLinkedDraft(emptyDraft("x".repeat(61)))).toMatch(/60/);
  });

  it("builds /linked#<token> invite URLs", () => {
    expect(linkedInviteUrl("tok123", "https://relay.example")).toBe("https://relay.example/linked#tok123");
  });

  it("summarizes permissions and formats last-used", () => {
    const a = normalizeLinkedAccount({ id: "1", label: "Mom", can_add_tasks: true, can_view_schedule: true })!;
    expect(permissionSummary(a)).toContain("can add tasks");
    expect(permissionSummary(a)).toContain("Inbox approval");
    expect(formatLastUsed("")).toBe("never used");
    expect(formatLastUsed("not-a-date")).toBe("not-a-date");
    expect(formatLastUsed("2026-01-02T15:04:00")).not.toBe("never used");
  });

  it("fetchLinkedAccounts reports unsupported when the endpoint is absent", async () => {
    const apiFn = vi.fn(async () => { throw new Error("404 /api/linked/accounts"); });
    await expect(fetchLinkedAccounts(apiFn as never)).resolves.toEqual({ supported: false, accounts: [] });
  });

  it("createLinkedAccount posts snake_case and returns the token-bearing account", async () => {
    const apiFn = vi.fn(async () => ({ id: "new1", label: "Dad", token: "t9" }));
    const created = await createLinkedAccount(emptyDraft("Dad"), apiFn as never);
    expect(created.token).toBe("t9");
    expect(apiFn).toHaveBeenCalledWith("/api/linked/accounts", expect.objectContaining({ label: "Dad", can_add_tasks: true }));
    await expect(createLinkedAccount(emptyDraft(""), apiFn as never)).rejects.toThrow(/name/i);
  });

  it("revokeLinkedAccount deletes exactly that account's URL", async () => {
    const deleteFn = vi.fn(async () => ({}));
    await revokeLinkedAccount("acc 1", deleteFn as never);
    expect(deleteFn).toHaveBeenCalledWith("/api/linked/accounts/acc%201");
  });
});
