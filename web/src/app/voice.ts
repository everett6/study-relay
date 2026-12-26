// Voice mode: browser speech recognition in, speech synthesis out. Audio is processed by
// the browser's own speech service; nothing is recorded or stored by the app.

type Rec = {
  lang: string; continuous: boolean; interimResults: boolean;
  start(): void; stop(): void; abort(): void;
  onresult: ((e: { resultIndex: number; results: ArrayLike<ArrayLike<{ transcript: string }> & { isFinal: boolean }> }) => void) | null;
  onend: (() => void) | null; onerror: ((e: { error: string }) => void) | null;
};

export function speechSupported(): boolean {
  const w = window as unknown as Record<string, unknown>;
  return !!(w.SpeechRecognition || w.webkitSpeechRecognition);
}

export class Voice {
  private rec: Rec | null = null;
  listening = false;
  private listenPromise: Promise<string> | null = null;
  /** Settles the in-flight listen() with the text heard so far (Safari's onend is unreliable). */
  private forceSettle: (() => void) | null = null;

  /** Listen for one utterance. onPartial gets live text; resolves with the final text ("" if nothing). */
  listen(onPartial: (t: string) => void): Promise<string> {
    if (this.listenPromise) return this.listenPromise;
    const w = window as unknown as Record<string, new () => Rec>;
    const Ctor = w.SpeechRecognition ?? w.webkitSpeechRecognition;
    if (!Ctor) return Promise.reject(new Error("Speech recognition isn't available in this browser (try Chrome, Edge or Safari)."));
    this.stopSpeaking();
    const p = new Promise<string>((resolve, reject) => {
      const rec = new Ctor();
      rec.lang = navigator.language || "en-US";
      rec.continuous = false;
      rec.interimResults = true;
      let finalText = "", interim = "";
      let settled = false;
      const settle = (v: string) => { if (settled) return; settled = true; this.listenPromise = null; this.listening = false; this.forceSettle = null; resolve(v); };
      const fail = (e: Error) => { if (settled) return; settled = true; this.listenPromise = null; this.listening = false; this.forceSettle = null; reject(e); };
      // Lets stop()/abort() settle the promise even when the browser never fires onend.
      this.forceSettle = () => settle((finalText || interim).trim());
      rec.onresult = (e) => {
        interim = "";
        for (let i = e.resultIndex; i < e.results.length; i++) {
          const r = e.results[i];
          const t = r[0].transcript.trim();
          if (r.isFinal) finalText = [finalText, t].filter(Boolean).join(" ");
          else interim = [interim, t].filter(Boolean).join(" ");
        }
        onPartial((finalText + " " + interim).trim());
      };
      rec.onerror = (e) => {
        if (e.error === "no-speech" || e.error === "aborted") settle("");
        else fail(new Error(e.error === "not-allowed" ? "Microphone permission was denied." : `Voice error: ${e.error}`));
      };
      rec.onend = () => { settle((finalText || interim).trim()); };
      this.rec = rec;
      this.listening = true;
      try { rec.start(); } catch (err) { fail(err instanceof Error ? err : new Error(String(err))); }
    });
    this.listenPromise = p;
    p.catch(() => { if (this.listenPromise === p) this.listenPromise = null; });
    return p;
  }

  /** Stop listening: ends the recognizer and settles the pending listen() promise
   *  with whatever was heard so far, so the mic state never wedges (Safari keeps
   *  `listening` true and the promise pending if only stop() is called). */
  stop(): void {
    const rec = this.rec;
    const settleNow = this.forceSettle;
    this.listening = false;
    this.listenPromise = null;
    this.rec = null;
    this.forceSettle = null;
    try { rec?.stop(); } catch { /* already stopped */ }
    settleNow?.(); // resolves the promise with the text heard so far
  }

  /** Hard cancel: abort the recognizer and settle the pending listen() promise ("" — nothing usable). */
  abort(): void {
    const rec = this.rec;
    const settleNow = this.forceSettle;
    this.listening = false;
    this.listenPromise = null;
    this.rec = null;
    this.forceSettle = null;
    try { rec?.abort(); } catch { /* noop */ }
    settleNow?.();
  }

  speak(text: string): Promise<void> {
    if (!("speechSynthesis" in window) || !text) return Promise.resolve();
    return new Promise((resolve) => {
      let settled = false;
      const cleaned = text.replace(/[*_#`]|[\u{1F300}-\u{1FAFF}]/gu, "");
      const done = () => { if (settled) return; settled = true; clearTimeout(timer); resolve(); };
      const timer = setTimeout(done, Math.min(30000, 3000 + cleaned.length * 120));
      try {
        const u = new SpeechSynthesisUtterance(cleaned);
        const voices = speechSynthesis.getVoices();
        u.voice = voices.find((v) => /en-US/.test(v.lang) && /Natural|Google|Samantha|Aria|Jenny/.test(v.name)) ?? voices.find((v) => v.lang.startsWith("en")) ?? null;
        u.rate = 1.05;
        u.onend = () => done();
        u.onerror = () => done();
        speechSynthesis.speak(u);
      } catch { done(); }
    });
  }

  stopSpeaking(): void { if ("speechSynthesis" in window) speechSynthesis.cancel(); }
}
