import { describe, expect, it } from "vitest";
import { defaultState } from "../src/core/types";
import { TRACKS, currentDay, dayLink, doneDays, setDone, trackLine } from "../src/core/tracks";
import { contextSections } from "../src/ai/llmClient";

const T = TRACKS[0];

describe("USAAIO 10-week plan", () => {
  it("has sessions 1..56 in order (2 ramp-up weeks of 4, then 8 weeks of 6), each with math and a lab", () => {
    expect(T.days.map((d) => d.day)).toEqual(Array.from({ length: 56 }, (_, i) => i + 1));
    for (const d of T.days) { expect(d.math.length).toBeGreaterThan(20); expect(d.lab.length).toBeGreaterThan(20); }
    const starts = [1, 5, 9, 15, 21, 27, 33, 39, 45, 51];
    expect(T.phases.map((p) => p.days)).toEqual(starts.map((s, i) => [s, (starts[i + 1] ?? 57) - 1]));
  });
  it("starts at Session 1 and advances", () => {
    const s = defaultState();
    expect(currentDay(s, T)?.day).toBe(1);
    setDone(s, T, 1, true, 1);
    expect(currentDay(s, T)?.day).toBe(2);
    expect(doneDays(s, T)).toEqual([1]);
    setDone(s, T, 1, false, 2);
    expect(currentDay(s, T)?.day).toBe(1);
  });
  it("links workbooks when they exist, else the Drive folder", () => {
    const t = { ...T, folder: "fold", files: { problems2026: "paper" } };
    expect(dayLink(t, { ...T.days[4], file: "day5" })!.url).toContain("/file/d/day5");
    const bare = { ...T.days[10], file: undefined };
    expect(dayLink(t, bare)!.url).toContain("/drive/folders/fold");
    expect(dayLink(t, { ...bare, fileKey: "problems2026" })!.label).toBe("Open 2026 paper");
  });
  it("tells the AI today's session", () => {
    const s = defaultState();
    expect(trackLine(s, T)).toContain("Session 1");
    const sec = contextSections(s, "what usaaio today", new Date(2026, 10, 27, 20, 0), false).find((x) => x.name === "USAAIO");
    expect(sec?.text).toContain("Vectors as lists");
  });
});
