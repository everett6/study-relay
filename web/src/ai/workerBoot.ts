// Shared Web Worker bootstrap for the on-device model workers (llmWorker/lfmWorker):
// a postMessage helper plus the unhandled-rejection reporter both workers install.
export const workerPost = (m: unknown): void => { (self as unknown as Worker).postMessage(m); };
export const installWorkerErrorReporter = (): void => {
  self.addEventListener("unhandledrejection", (ev) => {
    ev.preventDefault();
    workerPost({ type: "error", error: String(ev.reason || "unhandled worker rejection") });
  });
};
