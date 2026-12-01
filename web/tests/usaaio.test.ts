import { describe, expect, it } from "vitest";
import { defaultState } from "../src/core/types";
import { TRACKS, currentDay, dayLink, doneDays, setDone, trackLine } from "../src/core/tracks";
import { contextSections } from "../src/ai/llmClient";

const T = TRACKS[0];

describe("USAAIO 30-day roadmap", () => {
  it("has days 1..30 in order, each with math and a lab", () => {
    expect(T.days.map((d) => d.day)).toEqual(Array.from({ length: 30 }, (_, i) => i + 1));
    for (const d of T.days) { expect(d.math.length).toBeGreaterThan(20); expect(d.lab.length).toBeGreaterThan(20); }
  });
  it("starts at Day 5 (days 1-4 already done) and advances", () => {
    const s = defaultState();
    expect(currentDay(s, T)?.day).toBe(5);
    setDone(s, T, 5, true, 1);
    expect(currentDay(s, T)?.day).toBe(6);
    expect(doneDays(s, T)).toEqual([1, 2, 3, 4, 5]);
    setDone(s, T, 2, false, 2);
    expect(currentDay(s, T)?.day).toBe(2);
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
    expect(trackLine(s, T)).toContain("Day 5");
    const sec = contextSections(s, "what usaaio today", new Date(2026, 10, 27, 20, 0), false).find((x) => x.name === "USAAIO");
    expect(sec?.text).toContain("Probability");
  });
});
