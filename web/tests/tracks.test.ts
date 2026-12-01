import { describe, expect, it } from "vitest";
import { defaultState } from "../src/core/types";
import { TRACKS, currentDay, dayLink, doneDays, setDone, trackFor, trackLine } from "../src/core/tracks";
import { contextSections } from "../src/ai/llmClient";

const phys = trackFor("PHYSICS")!, aime = trackFor("AIME")!;

describe("built-in session tracks", () => {
  it("each track numbers its sessions 1..n and every phase covers them exactly", () => {
    for (const t of TRACKS) {
      expect(t.days.map((d) => d.day)).toEqual(Array.from({ length: t.days.length }, (_, i) => i + 1));
      const covered = t.phases.flatMap((p) => Array.from({ length: p.days[1] - p.days[0] + 1 }, (_, i) => p.days[0] + i));
      expect(covered).toEqual(t.days.map((d) => d.day));
    }
  });
  it("physics starts at rotations and AIME at session 1", () => {
    const s = defaultState();
    expect(currentDay(s, phys)?.theme).toMatch(/Angular Kinematics/);
    expect(currentDay(s, aime)?.day).toBe(1);
  });
  it("progress is per track and does not touch USAAIO", () => {
    const s = defaultState();
    setDone(s, phys, 1, true, 5);
    expect(doneDays(s, phys)).toEqual([1]);
    expect(doneDays(s, aime)).toEqual([]);
    expect(s.usaaio).toBeUndefined();
    expect(currentDay(s, phys)?.day).toBe(2);
    setDone(s, aime, 1, true, 6);
    expect(s.tracks?.PHYSICS?.done).toEqual([1]);
    expect(s.tracks?.AIME?.updated_at).toBe(6);
  });
  it("no folder and no workbook means no link (never a broken link)", () => {
    const t = { ...phys, folder: "", files: {} };
    expect(dayLink(t, { ...t.days[0], file: undefined })).toBeNull();
    expect(dayLink(t, { ...t.days[0], file: "abc" })?.url).toContain("/file/d/abc");
  });
  it("tells the AI the next physics session when the goal exists", () => {
    const s = defaultState();
    s.buckets = [...s.buckets.filter((b) => b.key !== "PHYSICS"), { key: "PHYSICS", name: "Physics", target_hours: 2, load: 3 } as never];
    expect(trackLine(s, phys)).toContain("Session 1");
    const sec = contextSections(s, "physics today", new Date(2026, 10, 27, 20, 0), false).find((x) => x.name === "PHYSICS sessions");
    expect(sec?.text).toContain("Angular Kinematics");
  });
});
