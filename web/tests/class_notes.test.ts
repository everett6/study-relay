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
  spectralCentroidHz, zeroCrossingRate, highBandEnergyRatio, voiceSignatureFromSamples,
  analyzeAudioBlobVoice, mergeVoiceSignatures,
  tokenizeForKeywords, normalizeTeacherClassProfiles, classifyTeacherClass, updateTeacherClassProfile,
  loadTeacherProfiles, saveTeacherProfiles, loadAutoSendEnabled, saveAutoSendEnabled,
  buildOfflineSummary, queuePendingClassNote, loadPendingClassNote, loadPendingClassNotes, clearPendingClassNote,
  discardPendingClassNote, retryPendingClassNote, retryPendingClassNotes, finishClassAndSendToCloud, MAX_PENDING_SEND_ATTEMPTS,
  pickRecorderMimeType, inferAudioFileInfo, chunkBlobFromParts, audioBlobFilename, isFreeModelId,
  audioPartFilename, uploadClassAudioParts, PROFILE_LEARN_CONFIDENCE,
  reservoirAddFrame, reservoirVoiceSignature, MAX_VOICED_FRAMES, AudioLevelMeter, Dictation,
  type TeacherClassProfile, type VoiceSignature,
} from "../src/app/classNotes";
import { safeHref } from "../src/core/urls";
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
    expect(s).toEqual({ transcriber: "browser", drive: false, folderId: "", saveAudio: false, history: [], nodes: [], teacherProfiles: [], courseContexts: [] });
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
    // NEVER return paid models: a catalog with no :free model yields [].
    expect(normalizeFreeModels([{ id: "paid/model" }])).toEqual([]);
    expect(normalizeFreeModels(null)).toEqual([]);
    expect(isFreeModelId("x/y:free")).toBe(true);
    expect(isFreeModelId("")).toBe(true);
    expect(isFreeModelId("paid/model")).toBe(false);
    // Audit #524 #8: the openrouter/free auto-router is a valid free model too.
    expect(normalizeFreeModels([{ id: "openrouter/free", name: "Router" }, { id: "paid/model" }]))
      .toEqual([{ id: "openrouter/free", name: "Router" }]);
    expect(isFreeModelId("openrouter/free")).toBe(true);
  });

  it("distillTranscriptWithModel refuses to send a paid model id", async () => {
    const apiFn = vi.fn(async () => ({ choices: [{ message: { content: "# Summary" } }] }));
    await distillTranscriptWithModel("cells", "paid/model", "Bio", apiFn as never);
    const body = (apiFn.mock.calls[0] as unknown[])[1] as { model?: string };
    expect(body.model).toBeUndefined();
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

describe("acoustic voice features", () => {
  it("spectral centroid of a single-bin spectrum is that bin's frequency", () => {
    const mags = new Array(129).fill(0);
    mags[10] = 5; // bin 10 of fftSize 256 at 8000 Hz -> 312.5 Hz
    expect(spectralCentroidHz(mags, 8000, 256)).toBeCloseTo(312.5, 5);
    expect(spectralCentroidHz([], 8000)).toBe(0);
    expect(spectralCentroidHz([0, 0], 8000)).toBe(0);
    expect(spectralCentroidHz([1, 1], 0)).toBe(0);
  });

  it("zero-crossing rate counts sign changes", () => {
    expect(zeroCrossingRate([1, -1, 1, -1])).toBe(1);
    expect(zeroCrossingRate([1, 1, 1])).toBe(0);
    expect(zeroCrossingRate([])).toBe(0);
    expect(zeroCrossingRate([0.5])).toBe(0);
  });

  it("high-band energy ratio is 0 for low-only and 1 for high-only spectra", () => {
    const low = new Array(129).fill(0);
    low[2] = 4;
    expect(highBandEnergyRatio(low, 16000, 3000, 256)).toBe(0);
    const high = new Array(129).fill(0);
    high[100] = 4; // 6250 Hz
    expect(highBandEnergyRatio(high, 16000, 3000, 256)).toBe(1);
    expect(highBandEnergyRatio([0, 0], 16000)).toBe(0);
  });

  it("voiceSignatureFromSamples finds the centroid of a voiced sine and ignores silence", () => {
    const sr = 16000;
    const frames = 8;
    const size = 1024;
    const samples = new Float32Array(frames * size);
    for (let i = 0; i < samples.length; i++) {
      samples[i] = 0.5 * Math.sin(2 * Math.PI * 500 * i / sr);
    }
    const sig = voiceSignatureFromSamples(samples, sr, size);
    expect(sig).not.toBeNull();
    expect(sig!.centroid_hz).toBeGreaterThan(400);
    expect(sig!.centroid_hz).toBeLessThan(650);
    expect(sig!.samples).toBeGreaterThan(0);
    expect(sig!.zcr).toBeGreaterThan(0);
    expect(sig!.zcr).toBeLessThan(0.2);
    expect(voiceSignatureFromSamples(new Float32Array(4096), sr)).toBeNull();
    expect(voiceSignatureFromSamples([], sr)).toBeNull();
  });

  it("analyzeAudioBlobVoice returns null for an undecodable blob (unsupported in tests)", async () => {
    const blob = new Blob(["not audio"], { type: "audio/webm" });
    await expect(analyzeAudioBlobVoice(blob)).resolves.toBeNull();
  });

  it("mergeVoiceSignatures is sample-weighted and tolerant of missing sides", () => {
    const a: VoiceSignature = { centroid_hz: 1000, zcr: 0.1, energy: 0.2, samples: 3 };
    const b: VoiceSignature = { centroid_hz: 2000, zcr: 0.3, energy: 0.4, samples: 1 };
    const merged = mergeVoiceSignatures(a, b)!;
    expect(merged.centroid_hz).toBeCloseTo(1250, 5);
    expect(merged.samples).toBe(4);
    expect(mergeVoiceSignatures(undefined, b)).toEqual(b);
    expect(mergeVoiceSignatures(a, null)).toEqual(a);
    expect(mergeVoiceSignatures(null, null)).toBeUndefined();
  });
});

describe("teacher/class profile learning", () => {
  const bioText = "Mitosis chloroplast photosynthesis mitochondria enzyme substrate membrane";
  const mathText = "integral derivative polynomial theorem congruence modulo factorization";

  it("tokenizeForKeywords strips stopwords and short tokens", () => {
    const toks = tokenizeForKeywords("The mitochondria and the Krebs cycle!");
    expect(toks).toContain("mitochondria");
    expect(toks).not.toContain("the");
    expect(toks).not.toContain("and");
  });

  it("updateTeacherClassProfile creates a profile and learns keywords/hours/weekdays slowly", () => {
    const when = new Date(2026, 0, 5, 9, 0, 0); // Monday 09:00 local
    let profiles: TeacherClassProfile[] = [];
    profiles = updateTeacherClassProfile(profiles, { className: "AP Bio", teacher: "Dr. Rivera", text: bioText, when });
    expect(profiles).toHaveLength(1);
    expect(profiles[0].class_name).toBe("AP Bio");
    expect(profiles[0].teacher).toBe("Dr. Rivera");
    expect(profiles[0].note_count).toBe(1);
    expect(profiles[0].hours[9]).toBe(1);
    expect(profiles[0].weekdays[0]).toBe(1); // Monday
    expect(profiles[0].keywords.mitosis).toBeGreaterThan(0);
    expect(profiles[0].keywords.the).toBeUndefined();

    profiles = updateTeacherClassProfile(profiles, { className: "AP Bio", text: bioText, when });
    expect(profiles[0].note_count).toBe(2);
    expect(profiles[0].keywords.mitosis).toBeGreaterThan(0.5);
    // Second class gets its own profile.
    profiles = updateTeacherClassProfile(profiles, { className: "Algebra", text: mathText, when });
    expect(profiles).toHaveLength(2);
  });

  it("keyword weights decay and stay capped at the top 60", () => {
    let profiles = updateTeacherClassProfile([], { className: "Bio", text: bioText, when: new Date(2026, 0, 5, 9) });
    const before = profiles[0].keywords.mitosis;
    profiles = updateTeacherClassProfile(profiles, { className: "Bio", text: "totally unrelated vocabulary here", when: new Date(2026, 0, 6, 9) });
    expect(profiles[0].keywords.mitosis).toBeLessThan(before);
    const many = Array.from({ length: 120 }, (_, i) => `term${"x".repeat(1)}${i}word`).join(" ");
    const big = updateTeacherClassProfile([], { className: "Big", text: many, when: new Date(2026, 0, 5, 9) });
    expect(Object.keys(big[0].keywords).length).toBeLessThanOrEqual(60);
  });

  it("voice signature updates with a conservative rolling mean", () => {
    const v1: VoiceSignature = { centroid_hz: 1000, zcr: 0.1, energy: 0.2, samples: 5 };
    let profiles = updateTeacherClassProfile([], { className: "Bio", text: bioText, voice: v1, when: new Date(2026, 0, 5, 9) });
    expect(profiles[0].voice?.centroid_hz).toBe(1000);
    const v2: VoiceSignature = { centroid_hz: 2000, zcr: 0.3, energy: 0.4, samples: 5 };
    profiles = updateTeacherClassProfile(profiles, { className: "Bio", text: bioText, voice: v2, when: new Date(2026, 0, 6, 9) });
    // step = 1/min(20, 5+1) = 1/6 -> 1000 + 1000/6
    expect(profiles[0].voice!.centroid_hz).toBeCloseTo(1000 + 1000 / 6, 5);
    expect(profiles[0].voice!.samples).toBe(10);
  });

  it("confirmed updates bump confirmed_count; blank class names are rejected", () => {
    let profiles = updateTeacherClassProfile([], { className: "Bio", text: bioText, confirmed: true, when: new Date(2026, 0, 5, 9) });
    expect(profiles[0].confirmed_count).toBe(1);
    expect(updateTeacherClassProfile(profiles, { className: "  ", text: bioText })).toHaveLength(1);
    expect(updateTeacherClassProfile([], { className: "", text: bioText })).toEqual([]);
  });

  it("normalizeTeacherClassProfiles clamps junk and caps keywords/histograms", () => {
    const profiles = normalizeTeacherClassProfiles([
      { class_name: "Bio", teacher: "Rivera", keywords: { mitosis: 2, bad: -1, junk: "x" }, hours: [1, 2], weekdays: [3], voice: { centroid_hz: 1200, zcr: 2, energy: 9, samples: 4 }, note_count: 3 },
      { class_name: "" },
      { class_name: "Bio", teacher: "Rivera" },
    ]);
    expect(profiles).toHaveLength(1);
    expect(profiles[0].hours).toHaveLength(24);
    expect(profiles[0].weekdays).toHaveLength(7);
    expect(profiles[0].keywords).toEqual({ mitosis: 2 });
    expect(profiles[0].voice?.zcr).toBe(1);
    expect(profiles[0].voice?.energy).toBe(1);
    expect(normalizeTeacherClassProfiles(null)).toEqual([]);
  });

  it("profiles persist through storage helpers; auto-send defaults ON", () => {
    const store = new Map<string, string>();
    const storage = {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => { store.set(k, v); },
      removeItem: (k: string) => { store.delete(k); },
    };
    expect(loadAutoSendEnabled(storage)).toBe(true);
    saveAutoSendEnabled(false, storage);
    expect(loadAutoSendEnabled(storage)).toBe(false);
    saveAutoSendEnabled(true, storage);
    expect(loadAutoSendEnabled(storage)).toBe(true);

    const profiles = updateTeacherClassProfile([], { className: "Bio", text: bioText, when: new Date(2026, 0, 5, 9) });
    saveTeacherProfiles(profiles, storage);
    expect(loadTeacherProfiles(storage)[0].class_name).toBe("Bio");
    store.set("teacher_profiles", "{broken");
    expect(loadTeacherProfiles(storage)).toEqual([]);
  });
});

describe("classifyTeacherClass (multi-signal)", () => {
  function learnedProfiles(): TeacherClassProfile[] {
    let profiles: TeacherClassProfile[] = [];
    const mon9 = new Date(2026, 0, 5, 9, 0, 0);
    const tue10 = new Date(2026, 0, 6, 10, 0, 0);
    for (let i = 0; i < 4; i++) {
      profiles = updateTeacherClassProfile(profiles, {
        className: "AP Bio", teacher: "Dr. Rivera",
        text: "mitosis chloroplast photosynthesis mitochondria enzyme substrate membrane",
        voice: { centroid_hz: 1100, zcr: 0.12, energy: 0.2, samples: 10 }, when: mon9,
      });
      profiles = updateTeacherClassProfile(profiles, {
        className: "Algebra", teacher: "Mr. Chen",
        text: "integral derivative polynomial theorem congruence modulo factorization",
        voice: { centroid_hz: 2400, zcr: 0.3, energy: 0.5, samples: 10 }, when: tue10,
      });
    }
    return profiles;
  }

  it("classifies by vocabulary + teacher mention", () => {
    const profiles = learnedProfiles();
    const res = classifyTeacherClass({
      text: "Today mitosis and the chloroplast do photosynthesis with enzyme substrate work, as Dr. Rivera explained.",
      profiles, when: new Date(2026, 0, 12, 9, 15, 0),
    });
    expect(res.className).toBe("AP Bio");
    expect(res.teacher).toBe("Dr. Rivera");
    expect(res.confidence).toBeGreaterThan(0.2);
    expect(res.confidence).toBeLessThanOrEqual(0.95);
    expect(res.reasons.join(" ")).toMatch(/vocabulary|Rivera/i);
    expect(res.candidates[0].className).toBe("AP Bio");
  });

  it("voice signature alone can tip the classification", () => {
    const profiles = learnedProfiles();
    const res = classifyTeacherClass({
      text: "some generic words about the lesson today",
      voice: { centroid_hz: 1150, zcr: 0.13, energy: 0.22, samples: 8 },
      profiles, when: new Date(2026, 0, 12, 14, 0, 0),
    });
    expect(res.className).toBe("AP Bio");
    expect(res.reasons.join(" ")).toMatch(/voice/i);
  });

  it("schedule histogram + calendar event matching contribute", () => {
    const profiles = learnedProfiles();
    const bySchedule = classifyTeacherClass({
      text: "generic lesson words here",
      profiles, when: new Date(2026, 0, 12, 9, 30, 0), // Monday 09:30 -> AP Bio slot
    });
    expect(bySchedule.className).toBe("AP Bio");

    const events = [{
      id: "e1", title: "Algebra", kind: "event" as const,
      start: "2026-01-12T14:00:00", end: "2026-01-12T15:00:00",
    }];
    const byEvent = classifyTeacherClass({
      text: "generic lesson words here",
      profiles, when: new Date(2026, 0, 12, 14, 30, 0), events,
    });
    expect(byEvent.className).toBe("Algebra");
    expect(byEvent.reasons.join(" ")).toMatch(/calendar/i);
  });

  it("courseContexts syllabus/unit terms help when no profile exists yet", () => {
    const res = classifyTeacherClass({
      text: "We start limits and continuity, then epsilon delta proofs for functions.",
      profiles: [],
      courseContexts: [{
        course: "AP Calc", teacher: "Ms. Patel", current_unit: "Limits and Continuity",
        syllabus: "limits continuity epsilon delta functions derivatives integrals",
      }],
      when: new Date(2026, 0, 12, 11, 0, 0),
    });
    expect(res.className).toBe("AP Calc");
    expect(res.teacher).toBe("Ms. Patel");
  });

  it("confidence grows with evidence instead of overfitting one chunk", () => {
    const text = "mitosis chloroplast photosynthesis";
    const fresh = updateTeacherClassProfile([], { className: "AP Bio", text, when: new Date(2026, 0, 5, 9) });
    const mature = learnedProfiles();
    const a = classifyTeacherClass({ text, profiles: fresh, when: new Date(2026, 0, 12, 9) });
    const b = classifyTeacherClass({ text, profiles: mature, when: new Date(2026, 0, 12, 9) });
    expect(a.confidence).toBeGreaterThan(0);
    expect(b.confidence).toBeGreaterThan(a.confidence);
    expect(b.confidence).toBeLessThanOrEqual(0.95);
  });

  it("returns empty classification when there are no candidates", () => {
    const res = classifyTeacherClass({ text: "hello world", profiles: [] });
    expect(res.className).toBe("");
    expect(res.confidence).toBe(0);
    expect(res.candidates).toEqual([]);
  });
});

describe("end-of-class cloud pipeline", () => {
  function fakeStorage() {
    const store = new Map<string, string>();
    return {
      store,
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => { store.set(k, v); },
      removeItem: (k: string) => { store.delete(k); },
    };
  }

  it("buildOfflineSummary produces Summary + Key Concepts + Homework sections", () => {
    const md = buildOfflineSummary("Cells divide. Mitosis matters.", normalizeClassNoteNodes([{ label: "Mitosis", detail: "division" }]), "AP Bio");
    expect(md).toContain("# AP Bio");
    expect(md).toContain("## Summary");
    expect(md).toContain("## Key Concepts");
    expect(md).toContain("Mitosis");
    expect(md).toContain("## Action Items / Homework");
  });

  it("finishClassAndSendToCloud classifies, distills, learns and POSTs with auto_sent", async () => {
    const storage = fakeStorage();
    const profiles: TeacherClassProfile[] = [];
    const posts: Array<[string, unknown]> = [];
    const apiFn = vi.fn(async (path: string, body?: unknown) => {
      posts.push([path, body]);
      if (path === "/api/class-notes") return { name: "note.md", url: "https://drive/x" };
      if (path === "/api/llm/chat") return { choices: [{ message: { content: "# Summary\nCells divide.\n## Key Concepts\n- Mitosis — division\n## Action Items / Homework\n- Read ch 4 (due 2026-01-12)" } }] };
      return {};
    });
    const res = await finishClassAndSendToCloud({
      text: "mitosis chloroplast photosynthesis mitochondria enzyme",
      profiles, classes: ["AP Bio"], apiFn: apiFn as never, storage,
      courseContexts: [{ course: "AP Bio", teacher: "Dr. Rivera", current_unit: "Mitosis and Photosynthesis", syllabus: "mitosis chloroplast photosynthesis mitochondria enzyme substrate membrane" }],
      seconds: 2700, folderId: "FOLDER1",
      when: new Date(2026, 0, 5, 9, 0, 0),
    });
    expect(res.ok).toBe(true);
    expect(res.distilled).toBe(true);
    expect(res.classification.className).toBe("AP Bio");
    expect(res.profiles[0].class_name).toBe("AP Bio");
    expect(res.profiles[0].note_count).toBe(1);
    expect(res.nodes.some((n) => n.label.toLowerCase().includes("mitosis"))).toBe(true);
    const post = posts.find(([p]) => p === "/api/class-notes");
    expect(post).toBeTruthy();
    const body = post![1] as Record<string, unknown>;
    expect(body.class).toBe("AP Bio");
    expect(body.auto_sent).toBe(true);
    expect(body.classification_confidence).toBeGreaterThan(0);
    expect(String(body.summary)).toContain("# Summary");
    expect(body.teacher_profile).toMatchObject({ class_name: "AP Bio" });
    expect(body.seconds).toBe(2700);
    expect(body.folder_id).toBe("FOLDER1");
    expect(loadPendingClassNote(storage)).toBeNull();
    // Profiles persisted to storage.
    expect(loadTeacherProfiles(storage)).toHaveLength(1);
  });

  it("falls back to the offline summary when distillation fails, but still sends", async () => {
    const storage = fakeStorage();
    const apiFn = vi.fn(async (path: string) => {
      if (path === "/api/class-notes") return { name: "note.md" };
      throw new Error("model down");
    });
    const res = await finishClassAndSendToCloud({
      text: "mitosis chloroplast photosynthesis",
      className: "AP Bio", teacher: "Dr. Rivera",
      profiles: [], apiFn: apiFn as never, storage,
      when: new Date(2026, 0, 5, 9, 0, 0),
    });
    expect(res.ok).toBe(true);
    expect(res.distilled).toBe(false);
    expect(res.summary).toContain("## Key Concepts");
    expect(res.payload.teacher).toBe("Dr. Rivera");
    expect(res.payload.auto_sent).toBe(true);
  });

  it("queues the payload when the cloud POST fails and retry clears it", async () => {
    const storage = fakeStorage();
    const failing = vi.fn(async () => { throw new Error("drive down"); });
    const res = await finishClassAndSendToCloud({
      text: "mitosis chloroplast photosynthesis",
      className: "AP Bio", profiles: [], apiFn: failing as never, storage,
      onDistillTranscript: async () => "# Summary\nCells.",
      when: new Date(2026, 0, 5, 9, 0, 0),
    });
    expect(res.ok).toBe(false);
    expect(res.queued).toBe(true);
    expect(res.error).toMatch(/drive down/);
    const queued = loadPendingClassNote(storage);
    expect(queued?.class).toBe("AP Bio");
    expect(queued?.auto_sent).toBe(true);

    const succeeding = vi.fn(async () => ({ name: "note.md" }));
    await expect(retryPendingClassNote(succeeding as never, storage)).resolves.toBe(true);
    expect(loadPendingClassNote(storage)).toBeNull();
    clearPendingClassNote(storage);
    expect(loadPendingClassNote(storage)).toBeNull();
  });

  it("queue/load round-trips a pending payload and rejects corrupt entries", () => {
    const storage = fakeStorage();
    queuePendingClassNote({
      class: "AP Bio", auto_sent: true, text: "hello transcript",
      summary: "# Summary", queued_at: "2026-01-05T09:00:00.000Z",
    }, storage);
    expect(loadPendingClassNote(storage)?.text).toBe("hello transcript");
    storage.store.set("class_notes_pending_send", "{nope");
    expect(loadPendingClassNote(storage)).toBeNull();
    storage.store.set("class_notes_pending_send", JSON.stringify({ class: "Bio" }));
    expect(loadPendingClassNote(storage)).toBeNull();
  });

  it("queue is multi-slot: appends, dedupes by client_id, and discard removes one", () => {
    const storage = fakeStorage();
    queuePendingClassNote({ class: "Bio", auto_sent: true, text: "one", client_id: "c1", queued_at: "2026-01-05T09:00:00.000Z" }, storage);
    queuePendingClassNote({ class: "Math", auto_sent: true, text: "two", client_id: "c2", queued_at: "2026-01-05T10:00:00.000Z" }, storage);
    expect(loadPendingClassNotes(storage).map((p) => p.text)).toEqual(["one", "two"]);
    // Same client_id replaces instead of duplicating (lost-response retry).
    queuePendingClassNote({ class: "Bio", auto_sent: true, text: "one-v2", client_id: "c1", queued_at: "2026-01-05T09:05:00.000Z" }, storage);
    expect(loadPendingClassNotes(storage).map((p) => p.text)).toEqual(["two", "one-v2"]);
    discardPendingClassNote("c2", storage);
    expect(loadPendingClassNotes(storage).map((p) => p.text)).toEqual(["one-v2"]);
    // Legacy single-object shape still loads.
    storage.store.set("class_notes_pending_send", JSON.stringify({ class: "Bio", text: "legacy", queued_at: "2026-01-05T09:00:00.000Z" }));
    expect(loadPendingClassNote(storage)?.text).toBe("legacy");
  });

  it("retryPendingClassNotes drains all slots and caps poison payloads at 5 attempts", async () => {
    const storage = fakeStorage();
    queuePendingClassNote({ class: "Bio", auto_sent: true, text: "one", client_id: "c1", queued_at: "2026-01-05T09:00:00.000Z" }, storage);
    queuePendingClassNote({ class: "Math", auto_sent: true, text: "two", client_id: "c2", queued_at: "2026-01-05T10:00:00.000Z" }, storage);
    const failing = vi.fn(async () => { throw new Error("down"); });
    for (let i = 0; i < MAX_PENDING_SEND_ATTEMPTS; i++) {
      await expect(retryPendingClassNotes(failing as never, storage)).resolves.toBe(0);
    }
    expect(loadPendingClassNotes(storage)).toEqual([]); // poison discarded, not retried forever

    queuePendingClassNote({ class: "Bio", auto_sent: true, text: "one", client_id: "c1", queued_at: "2026-01-05T09:00:00.000Z" }, storage);
    queuePendingClassNote({ class: "Math", auto_sent: true, text: "two", client_id: "c2", queued_at: "2026-01-05T10:00:00.000Z" }, storage);
    const ok = vi.fn(async () => ({ name: "n.md" }));
    await expect(retryPendingClassNotes(ok as never, storage)).resolves.toBe(2);
    expect(loadPendingClassNotes(storage)).toEqual([]);
  });

  it("finishClassAndSendToCloud carries a stable client_id for idempotent retries", async () => {
    const storage = fakeStorage();
    const apiFn = vi.fn(async () => ({ name: "n.md" }));
    const res = await finishClassAndSendToCloud({
      text: "mitosis chloroplast", className: "AP Bio", profiles: [],
      apiFn: apiFn as never, storage, clientId: "fixed-123",
      onDistillTranscript: async () => "# Summary\nCells.",
      when: new Date(2026, 0, 5, 9, 0, 0),
    });
    expect(res.payload.client_id).toBe("fixed-123");
    const body = (apiFn.mock.calls[0] as unknown[])[1] as Record<string, unknown>;
    expect(body.client_id).toBe("fixed-123");
  });

  it("does not learn into a profile from a low-confidence classification (audit #524 #6)", async () => {
    const storage = fakeStorage();
    const apiFn = vi.fn(async () => ({ name: "n.md" }));
    const onProfilesChanged = vi.fn();
    // No className and no confirmedClass: classification runs on a bare classes[]
    // name with no learned evidence, so confidence stays below the learn threshold.
    const res = await finishClassAndSendToCloud({
      text: "some generic lesson words",
      classes: ["AP Bio"], profiles: [], apiFn: apiFn as never, storage,
      onDistillTranscript: async () => "# Summary\nGeneric.",
      when: new Date(2026, 0, 5, 9, 0, 0),
      onProfilesChanged,
    });
    expect(res.ok).toBe(true);
    expect(res.classification.confidence).toBeLessThan(PROFILE_LEARN_CONFIDENCE);
    // Nothing learned: no new profile, nothing persisted, payload carries no profile.
    // (onProfilesChanged still fires with the unchanged prior profiles — the session
    // callback is how the UI re-renders; only persistence/learning is gated.)
    expect(res.profiles).toEqual([]);
    expect(loadTeacherProfiles(storage)).toEqual([]);
    expect(res.payload.teacher_profile).toBeUndefined();
    expect(onProfilesChanged).toHaveBeenCalledWith([]);
  });

  it("learns when the class is confirmed even at low classifier confidence (audit #524 #6)", async () => {
    const storage = fakeStorage();
    const apiFn = vi.fn(async () => ({ name: "n.md" }));
    const res = await finishClassAndSendToCloud({
      text: "some generic lesson words",
      classes: ["AP Bio"], profiles: [], confirmedClass: true,
      apiFn: apiFn as never, storage,
      onDistillTranscript: async () => "# Summary\nGeneric.",
      when: new Date(2026, 0, 5, 9, 0, 0),
    });
    expect(res.ok).toBe(true);
    expect(res.profiles[0]?.class_name).toBe("AP Bio");
    expect(loadTeacherProfiles(storage)).toHaveLength(1);
  });

  it("does not persist learned profiles when the cloud POST fails (audit #524 #6)", async () => {
    const storage = fakeStorage();
    const failing = vi.fn(async () => { throw new Error("drive down"); });
    const onProfilesChanged = vi.fn();
    const res = await finishClassAndSendToCloud({
      text: "mitosis chloroplast photosynthesis",
      className: "AP Bio", teacher: "Dr. Rivera", profiles: [],
      apiFn: failing as never, storage,
      onDistillTranscript: async () => "# Summary\nCells.",
      when: new Date(2026, 0, 5, 9, 0, 0),
      onProfilesChanged,
    });
    expect(res.ok).toBe(false);
    expect(res.queued).toBe(true);
    // Storage stays untouched until a send succeeds, AND the returned profiles are
    // the PRIOR ones (verify-r3 RISK:8): callers assign result.profiles into their
    // session state, so handing back the unpersisted learned profile would poison
    // the next finish in the same session.
    expect(res.profiles).toEqual([]);
    expect(loadTeacherProfiles(storage)).toEqual([]);
    expect(onProfilesChanged).not.toHaveBeenCalled();
  });

  it("a sheet-copied predicted className does not count as explicit and does not learn at low confidence (verify-r3 BUG:4)", async () => {
    const storage = fakeStorage();
    const apiFn = vi.fn(async () => ({ name: "n.md" }));
    // Mirrors the sheet: prediction copied into the class input, passed back with
    // classNameExplicit:false. Bare classes[] name → confidence stays low.
    const res = await finishClassAndSendToCloud({
      text: "some generic lesson words",
      className: "AP Bio", classNameExplicit: false,
      classes: ["AP Bio"], profiles: [], apiFn: apiFn as never, storage,
      onDistillTranscript: async () => "# Summary\nGeneric.",
      when: new Date(2026, 0, 5, 9, 0, 0),
    });
    expect(res.ok).toBe(true);
    expect(res.classification.confidence).toBeLessThan(PROFILE_LEARN_CONFIDENCE);
    expect(res.profiles).toEqual([]);
    expect(res.payload.teacher_profile).toBeUndefined();
    expect(loadTeacherProfiles(storage)).toEqual([]);
  });

  it("existing profiles alone do not make a low-confidence guess learnable (verify-r3 BUG:4)", async () => {
    const storage = fakeStorage();
    const apiFn = vi.fn(async () => ({ name: "n.md" }));
    const existing: TeacherClassProfile[] = [{
      class_name: "Algebra", teacher: "Mr. Chen", keywords: { integral: 2 },
      hours: Array(24).fill(0), weekdays: Array(7).fill(0), note_count: 3, confirmed_count: 0,
      updated_at: "2026-01-01T00:00:00.000Z",
    }];
    const res = await finishClassAndSendToCloud({
      text: "some generic lesson words",
      className: "AP Bio", classNameExplicit: false,
      classes: ["AP Bio"], profiles: existing, apiFn: apiFn as never, storage,
      onDistillTranscript: async () => "# Summary\nGeneric.",
      when: new Date(2026, 0, 5, 9, 0, 0),
    });
    expect(res.ok).toBe(true);
    expect(res.classification.confidence).toBeLessThan(PROFILE_LEARN_CONFIDENCE);
    // Prior profiles returned unchanged; no AP Bio profile created from the guess.
    expect(res.profiles.map((p) => p.class_name)).toEqual(["Algebra"]);
    expect(res.profiles[0].note_count).toBe(3);
  });

  it("voiceSignatureFromSamples handles non-power-of-two frame sizes", () => {
    const sr = 16000;
    const samples = new Float32Array(8192);
    for (let i = 0; i < samples.length; i++) samples[i] = 0.5 * Math.sin(2 * Math.PI * 440 * i / sr);
    const sig = voiceSignatureFromSamples(samples, sr, 1000); // rounds down to 512
    expect(sig).not.toBeNull();
    expect(sig!.centroid_hz).toBeGreaterThan(300);
    expect(sig!.centroid_hz).toBeLessThan(600);
  });

  it("reservoir sampling keeps a uniform sample across the whole class (cap 2000, not last 60)", () => {
    const reservoir: VoiceSignature[] = [];
    let seen = 0;
    // Deterministic rand: always replace slot 0 once full — proves early frames
    // are not simply shifted out (old cap-60 behaviour kept only the tail).
    const rand = () => 0;
    for (let i = 0; i < 5000; i++) {
      seen = reservoirAddFrame(reservoir, seen, { centroid_hz: 1000 + i, zcr: 0.1, energy: 0.2, samples: 1 }, 2000, rand);
    }
    expect(seen).toBe(5000);
    expect(reservoir.length).toBe(2000);
    expect(reservoir.length).toBe(MAX_VOICED_FRAMES);
    // With rand()=0 every post-cap frame replaces slot 0, so slot 0 holds the LAST frame.
    expect(reservoir[0].centroid_hz).toBe(1000 + 4999);
    // Slot 1 was never replaced after filling: it still holds an early frame.
    expect(reservoir[1].centroid_hz).toBeLessThan(1000 + 2000);
    const sig = reservoirVoiceSignature(reservoir);
    expect(sig).not.toBeNull();
    expect(sig!.samples).toBe(2000);
  });

  it("AudioLevelMeter exposes reservoir-backed voiceSignature (inert without analyser)", () => {
    const m = new AudioLevelMeter();
    expect(m.voiceSignature()).toBeNull();
    expect(m.voicedFrameCount).toBe(0);
    expect(m.sampleVoice()).toBeNull();
  });
});

describe("Safari MediaRecorder MIME negotiation", () => {
  it("pickRecorderMimeType probes isTypeSupported in preference order", () => {
    const safariOnly = (m: string) => m === "audio/mp4";
    expect(pickRecorderMimeType(safariOnly)).toBe("audio/mp4");
    const chrome = (m: string) => m === "audio/webm;codecs=opus" || m === "audio/webm";
    expect(pickRecorderMimeType(chrome)).toBe("audio/webm;codecs=opus");
    expect(pickRecorderMimeType(() => false)).toBe("");
    expect(pickRecorderMimeType(undefined, "Mozilla/5.0 Safari/605.1")).toBe("audio/mp4");
    expect(pickRecorderMimeType(undefined, "Mozilla/5.0 Chrome/120 Safari/537")).toBe("");
  });

  it("inferAudioFileInfo maps mp4/aac->m4a, ogg, wav, webm and Safari-empty->m4a", () => {
    expect(inferAudioFileInfo("audio/mp4")).toEqual({ ext: "m4a", type: "audio/mp4" });
    expect(inferAudioFileInfo("audio/aac")).toEqual({ ext: "m4a", type: "audio/mp4" });
    expect(inferAudioFileInfo("audio/ogg;codecs=opus")).toEqual({ ext: "ogg", type: "audio/ogg" });
    expect(inferAudioFileInfo("audio/wav")).toEqual({ ext: "wav", type: "audio/wav" });
    expect(inferAudioFileInfo("audio/webm")).toEqual({ ext: "webm", type: "audio/webm" });
    expect(inferAudioFileInfo("", "Mozilla/5.0 Safari/605.1")).toEqual({ ext: "m4a", type: "audio/mp4" });
    expect(inferAudioFileInfo("", "Mozilla/5.0 Chrome/120")).toEqual({ ext: "webm", type: "audio/webm" });
  });

  it("chunkBlobFromParts never yields an empty type and audioBlobFilename infers extension", () => {
    const safariBlob = chunkBlobFromParts([new Blob(["x"])], "", "Mozilla/5.0 Safari/605.1");
    expect(safariBlob.type).toBe("audio/mp4");
    const webmBlob = chunkBlobFromParts([new Blob(["x"], { type: "audio/webm" })], "audio/webm;codecs=opus");
    expect(webmBlob.type).toBe("audio/webm");
    expect(audioBlobFilename(new Blob(["x"], { type: "audio/mp4" }), "chunk")).toBe("chunk.m4a");
    expect(audioBlobFilename(new Blob(["x"], { type: "audio/ogg" }), "recording")).toBe("recording.ogg");
  });

  it("ChunkRecorder.stopAndFlush resolves only after the final chunk is delivered", async () => {    const chunks: Blob[] = [];
    let fireStop: (() => void) | null = null;
    class FakeRecorder {
      state = "inactive";
      mimeType = "audio/mp4";
      ondataavailable: ((e: { data: Blob }) => void) | null = null;
      onstop: (() => void) | null = null;
      onerror: ((e: unknown) => void) | null = null;
      static isTypeSupported(m: string) { return m === "audio/mp4"; }
      start() { this.state = "recording"; this.ondataavailable?.({ data: new Blob(["audio"], { type: "audio/mp4" }) }); }
      stop() {
        this.state = "inactive";
        // Async onstop like a real MediaRecorder: flush must wait for it.
        fireStop = () => this.onstop?.();
      }
    }
    const g = globalThis as unknown as Record<string, unknown>;
    const prevMR = g.MediaRecorder;
    const prevNav = g.navigator;
    const prevWindow = g.window;
    const track = { stop: vi.fn() };
    const stream = { getTracks: () => [track] };
    g.MediaRecorder = FakeRecorder;
    Object.defineProperty(g, "navigator", {
      value: { mediaDevices: { getUserMedia: async () => stream }, userAgent: "Mozilla/5.0 Safari/605.1" },
      configurable: true,
    });
    // ChunkRecorder uses window.setTimeout for the chunk timer.
    if (!g.window) Object.defineProperty(g, "window", { value: g, configurable: true });
    try {
      const rec = new ChunkRecorder((b) => chunks.push(b), () => undefined);
      await rec.start();
      expect(rec.listening).toBe(true);
      let flushed = false;
      const flushP = rec.stopAndFlush().then(() => { flushed = true; });
      // Give microtasks a chance: flush must NOT resolve before onstop fires.
      await new Promise((r) => setTimeout(r, 20));
      expect(flushed).toBe(false);
      expect(chunks).toHaveLength(0);
      (fireStop as (() => void) | null)?.();
      await flushP;
      expect(flushed).toBe(true);
      // Final chunk delivered BEFORE flush resolved (ordering guarantee for drain).
      expect(chunks).toHaveLength(1);
      expect(chunks[0].type).toBe("audio/mp4");
    } finally {
      g.MediaRecorder = prevMR;
      if (prevNav) Object.defineProperty(g, "navigator", { value: prevNav, configurable: true });
      if (!prevWindow) delete g.window;
    }
  });
});

describe("Dictation generation guard (RISK:4)", () => {
  it("a late onend from a previous session cannot restart or re-notify the new session", async () => {
    const instances: Array<{
      start: () => void; stop: () => void;
      onend: (() => void) | null; onerror: ((e: { error: string }) => void) | null;
      onresult: unknown; lang: string; continuous: boolean; interimResults: boolean; starts: number;
    }> = [];
    class FakeRec {
      lang = ""; continuous = false; interimResults = false;
      onend: (() => void) | null = null;
      onerror: ((e: { error: string }) => void) | null = null;
      onresult: unknown = null;
      starts = 0;
      constructor() { instances.push(this); }
      start() { this.starts++; }
      stop() { /* late onend fired manually by the test */ }
    }
    const g = globalThis as unknown as Record<string, unknown>;
    const prevWindow = g.window;
    const prevNav = g.navigator;
    Object.defineProperty(g, "window", {
      value: { webkitSpeechRecognition: FakeRec }, configurable: true,
    });
    Object.defineProperty(g, "navigator", {
      value: { language: "en-US", userAgent: "Safari" }, configurable: true,
    });
    try {
      const stops: Array<string | undefined> = [];
      const finals: string[] = [];
      const dict = new Dictation((t) => finals.push(t), () => undefined, (err) => stops.push(err));
      dict.start();
      expect(instances).toHaveLength(1);
      const first = instances[0];
      // Stop session 1: stopAndFlush must settle via its own onend.
      const flush = dict.stopAndFlush();
      first.onend?.();
      await flush;
      expect(stops).toHaveLength(1);
      // Start session 2 (new recognizer, generation bumped).
      dict.start();
      expect(instances).toHaveLength(2);
      const second = instances[1];
      expect(second.starts).toBe(1);
      // Late onend/onerror from session 1 must be ignored entirely:
      // no restart of session 2's recognizer, no second onStop.
      first.onend?.();
      first.onerror?.({ error: "not-allowed" });
      await new Promise((r) => setTimeout(r, 30));
      expect(second.starts).toBe(1);
      expect(stops).toHaveLength(1);
      expect(dict.listening).toBe(true);
      dict.stop();
    } finally {
      if (prevWindow) Object.defineProperty(g, "window", { value: prevWindow, configurable: true });
      else delete g.window;
      if (prevNav) Object.defineProperty(g, "navigator", { value: prevNav, configurable: true });
    }
  });
});

describe("pending-send queue legacy attempt tracking", () => {
  function fakeStorage() {
    const store = new Map<string, string>();
    return {
      store,
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => { store.set(k, v); },
      removeItem: (k: string) => { store.delete(k); },
    };
  }

  it("legacy no-client_id entries increment attempts and are discarded at the cap", async () => {
    const storage = fakeStorage();
    // Legacy shape: single object, no client_id (the old `p === payload` bug).
    storage.store.set("class_notes_pending_send", JSON.stringify({
      class: "Bio", auto_sent: true, text: "legacy transcript", queued_at: "2026-01-05T09:00:00.000Z",
    }));
    const failing = vi.fn(async () => { throw new Error("down"); });
    for (let i = 0; i < MAX_PENDING_SEND_ATTEMPTS - 1; i++) {
      await retryPendingClassNotes(failing as never, storage);
      const left = loadPendingClassNotes(storage);
      expect(left).toHaveLength(1);
      expect(left[0].attempts).toBe(i + 1);
      expect(left[0].client_id).toBeUndefined();
    }
    await retryPendingClassNotes(failing as never, storage);
    expect(loadPendingClassNotes(storage)).toEqual([]);
  });

  it("classifyTeacherClass dedupes universe by class name (no duplicate candidates)", () => {
    let profiles: TeacherClassProfile[] = [];
    profiles = updateTeacherClassProfile(profiles, {
      className: "AP Bio", teacher: "Dr. Rivera", text: "mitosis chloroplast photosynthesis",
      when: new Date(2026, 0, 5, 9),
    });
    const res = classifyTeacherClass({
      text: "mitosis chloroplast photosynthesis",
      profiles,
      classes: ["AP Bio", "ap bio"],
      courseContexts: [{ course: "AP Bio", teacher: "Dr. Rivera", current_unit: "Mitosis", syllabus: "mitosis chloroplast" }],
      when: new Date(2026, 0, 12, 9),
    });
    const names = res.candidates.map((c) => c.className.toLowerCase());
    expect(new Set(names).size).toBe(names.length);
    expect(names.filter((n) => n === "ap bio")).toHaveLength(1);
  });

  it("lexical saturation runs on the raw hit sum, not a double-shrunk ratio (audit #524 #2)", () => {
    // A profile with MANY keywords: a short chunk matching only a few strong terms
    // must still score meaningfully. The old code divided by lexMax (sum of all
    // weights) and THEN saturated, shrinking partial matches to ~0.06.
    // Repeated terms build heavy weights (each occurrence adds, capped at 3/chunk
    // in updateTeacherClassProfile), so 20 notes of the same 3 terms make them
    // dominate the profile while 40 filler terms stay light.
    let profiles: TeacherClassProfile[] = [];
    for (let i = 0; i < 20; i++) {
      profiles = updateTeacherClassProfile(profiles, {
        className: "AP Bio", teacher: "Dr. Rivera",
        text: "mitosis mitosis mitosis chloroplast chloroplast chloroplast photosynthesis photosynthesis photosynthesis",
        when: new Date(2026, 0, 5, 9),
      });
    }
    profiles = updateTeacherClassProfile(profiles, {
      className: "AP Bio", teacher: "Dr. Rivera",
      text: Array.from({ length: 40 }, (_, i) => `term${i}`).join(" "),
      when: new Date(2026, 0, 6, 9),
    });
    const res = classifyTeacherClass({
      text: "mitosis chloroplast photosynthesis",
      profiles, when: new Date(2026, 0, 12, 9),
    });
    expect(res.className).toBe("AP Bio");
    // Raw-sum saturation: 3 heavy hits -> lexSat saturates toward 1 and the
    // vocabulary reason fires. The double-shrunk score (~0.06) would not.
    expect(res.reasons.join(" ")).toMatch(/vocabulary matches AP Bio/);
    expect(res.confidence).toBeGreaterThan(0.1);
  });
});

describe("audio backup parts (audit #524 #3)", () => {
  it("names numbered parts and keeps a single recording plain", () => {
    const mp4 = new Blob(["x"], { type: "audio/mp4" });
    expect(audioPartFilename(mp4, 0, 3)).toBe("recording-part01.m4a");
    expect(audioPartFilename(mp4, 2, 3)).toBe("recording-part03.m4a");
    expect(audioPartFilename(mp4, 0, 1)).toBe("recording.m4a");
    expect(audioPartFilename(mp4)).toBe("recording.m4a");
  });

  it("uploads chunks as separate numbered parts in order, never one concatenated blob", async () => {
    const chunks = [
      new Blob(["a"], { type: "audio/mp4" }),
      new Blob(["b"], { type: "audio/mp4" }),
      new Blob(["c"], { type: "audio/mp4" }),
    ];
    const seen: Array<{ idx: number; count: number; name: string }> = [];
    const upload = async (b: Blob, _cls: string, _folder: string, idx: number, count: number) => {
      seen.push({ idx, count, name: audioPartFilename(b, idx, count) });
      return { name: audioPartFilename(b, idx, count), url: "" };
    };
    const names = await uploadClassAudioParts(chunks, "AP Bio", "", upload);
    expect(seen.map((s) => s.idx)).toEqual([0, 1, 2]);
    expect(seen.every((s) => s.count === 3)).toBe(true);
    expect(names).toEqual(["recording-part01.m4a", "recording-part02.m4a", "recording-part03.m4a"]);
  });

  it("stops at the first failed part so the caller can warn", async () => {
    const chunks = [new Blob(["a"]), new Blob(["b"]), new Blob(["c"])];
    const calls: number[] = [];
    const upload = async (_b: Blob, _c: string, _f: string, idx: number) => {
      calls.push(idx);
      if (idx === 1) throw new Error("drive down");
      return { name: `part${idx}`, url: "" };
    };
    await expect(uploadClassAudioParts(chunks, "AP Bio", "", upload)).rejects.toThrow(/drive down/);
    expect(calls).toEqual([0, 1]);
  });
});

describe("safeHref URL allowlist (audit round 4)", () => {
  it("allows Drive/Docs links and same-origin /api/ URLs", () => {
    expect(safeHref("https://drive.google.com/file/d/abc/view")).toBe("https://drive.google.com/file/d/abc/view");
    expect(safeHref("https://docs.google.com/document/d/abc/edit")).toBe("https://docs.google.com/document/d/abc/edit");
    expect(safeHref("/api/worksheets/123/download")).toBe("/api/worksheets/123/download");
  });

  it("rejects javascript:/data:/arbitrary schemes and junk", () => {
    expect(safeHref("javascript:alert(1)")).toBeNull();
    expect(safeHref("data:text/html;base64,PHNjcmlwdD4=")).toBeNull();
    expect(safeHref("http://drive.google.com/file/d/abc")).toBeNull();
    expect(safeHref("https://evil.example.com/phish")).toBeNull();
    expect(safeHref("https://drive.google.com.evil.example.com/x")).toBeNull();
    expect(safeHref("")).toBeNull();
    expect(safeHref("   ")).toBeNull();
    expect(safeHref(undefined)).toBeNull();
    expect(safeHref(42)).toBeNull();
  });

  it("trims whitespace and strips control chars before checking", () => {
    expect(safeHref("  https://drive.google.com/file/d/abc  ")).toBe("https://drive.google.com/file/d/abc");
    expect(safeHref("java\tscript:alert(1)")).toBeNull();
  });
});

describe("class-notes sheet-close race guards (audit round 4)", () => {
  it("drain, recorder callback, save and finish all bail out once the sheet closes", async () => {
    const { readFileSync } = await import("node:fs");
    const src = readFileSync(new URL("../src/app/classNotes.ts", import.meta.url), "utf8");
    // ChunkRecorder.onstop must not queue work after close.
    expect(src).toContain("new ChunkRecorder((b) => { if (sheetClosed) return; pending.push");
    // drain() checks before transcribing and again after the await, before add()/learnFromText().
    expect(src).toContain("while (pending.length) {\n        if (sheetClosed) return;");
    expect(src).toContain("const txt = await transcribeAudioBlob(head.blob, whisperPrompt(), whisperLang);\n            if (sheetClosed) return;");
    // Save/finish handlers re-check after their awaits before touching DOM/localStorage.
    expect(src).toContain("saveBtn.onclick = async () => {\n    if (sheetClosed) return;");
    expect(src).toContain("if (sheetClosed) return;\n    saveBtn.disabled = true;");
    expect(src).toContain("await drain(MAX_CHUNK_ATTEMPTS);\n      if (sheetClosed) return;");
    // History + save-result links go through the allowlist, never raw it.url/r.url.
    expect(src).toContain("const safeUrl = it.url ? safeHref(it.url) : null;");
    expect(src).toContain("const safeRUrl = r.url ? safeHref(r.url) : null;");
    expect(src).not.toContain("href: it.url");
    expect(src).not.toContain("href: r.url");
  });
});
