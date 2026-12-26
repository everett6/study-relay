import { afterEach, describe, expect, it } from "vitest";
import { Voice } from "../src/app/voice";

/** A SpeechRecognition stub whose onend never fires unless `fireEnd()` is called —
 *  the Safari wedge stop()/abort() must recover from. */
class StubRecognition {
  lang = ""; continuous = false; interimResults = false;
  onresult: ((e: never) => void) | null = null;
  onend: (() => void) | null = null;
  onerror: ((e: { error: string }) => void) | null = null;
  started = false; stopped = false; aborted = false;
  start(): void { this.started = true; }
  stop(): void { this.stopped = true; }
  abort(): void { this.aborted = true; }
  fireEnd(): void { this.onend?.(); }
}

/** Node environment: a minimal `window` global so Voice's Ctor lookup works. */
const g = globalThis as unknown as Record<string, unknown>;
if (!g.window) g.window = {};
const w = g.window as Record<string, unknown>;

afterEach(() => { delete w.SpeechRecognition; delete w.webkitSpeechRecognition; });

describe("Voice stop/abort settle cleanly (audit round 5)", () => {
  it("stop() resets listening and settles the pending listen() even when onend never fires", async () => {
    w.SpeechRecognition = StubRecognition;
    const v = new Voice();
    const p = v.listen(() => {});
    expect(v.listening).toBe(true);
    v.stop();
    expect(v.listening).toBe(false);
    expect((v as unknown as { listenPromise: unknown }).listenPromise).toBeNull();
    // The promise resolves (with "" — nothing heard) instead of hanging forever.
    await expect(p).resolves.toBe("");
    // A fresh listen() can start immediately (not wedged by the old promise).
    expect(v.listen(() => {})).toBeInstanceOf(Promise);
  });

  it("abort() resets listening and settles the pending listen()", async () => {
    w.SpeechRecognition = StubRecognition;
    const v = new Voice();
    const p = v.listen(() => {});
    v.abort();
    expect(v.listening).toBe(false);
    expect((v as unknown as { listenPromise: unknown }).listenPromise).toBeNull();
    await expect(p).resolves.toBe("");
  });

  it("stop() after onend already settled is a no-op on state", async () => {
    w.SpeechRecognition = StubRecognition;
    const v = new Voice();
    const p = v.listen(() => {});
    (v as unknown as { rec: StubRecognition }).rec.fireEnd();
    await expect(p).resolves.toBe("");
    expect(v.listening).toBe(false);
    v.stop(); // nothing pending: must not throw or resurrect state
    expect((v as unknown as { listenPromise: unknown }).listenPromise).toBeNull();
  });
});
