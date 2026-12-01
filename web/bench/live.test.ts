// Live score on the block messages. Skipped unless RELAY and RELAY_TOKEN are set (uses the relay's model).
import { appendFileSync } from "node:fs";
import { describe, it } from "vitest";
import { LLMClient } from "../src/ai/llmClient";
import { Engine } from "../src/app/engine";
import { Store } from "../src/core/store";
import { NOW } from "./cases";
import * as ask from "./ask-cases";
import * as blocks from "./block-cases";

const { RELAY, RELAY_TOKEN, BENCH_OUT } = process.env;
const only = process.env.BENCH_ONLY?.split(",").map(Number);
describe.skipIf(!RELAY || !RELAY_TOKEN).each([["blocks", blocks], ["ask", ask]] as const)("live %s", (_name, { BLOCK_CASES, buildBlockState }) => {
  it("score", async () => {
    const real = globalThis.fetch;
    globalThis.fetch = ((i: RequestInfo | URL, init?: RequestInit) => {
      const headers = new Headers(init?.headers);
      headers.set("X-Relay-Token", RELAY_TOKEN!);
      return real(typeof i === "string" && i.startsWith("/") ? RELAY + i : i, { ...init, headers });
    }) as typeof fetch;
    const log = (s: string) => { console.log(s); if (BENCH_OUT) appendFileSync(BENCH_OUT, `${s}\n`); };
    let pass = 0, seen = 0, rules = 0;
    for (const [i, c] of BLOCK_CASES.entries()) {
      if (only && !only.includes(i)) continue;
      const llm = new LLMClient();
      if (!(await llm.load("native", { token: RELAY_TOKEN }))) throw new Error(llm.status.text);
      const store = new Store(null, false);
      store.state = buildBlockState();
      if (c.prior) store.state.ai_memory = [{ role: "user", content: c.prior[0] }, { role: "assistant", content: c.prior[1] }];
      const engine = new Engine(store, llm, () => NOW);
      const before = structuredClone(store.state);
      const t = Date.now();
      const replies = await engine.run(c.text);
      const said = [engine.lastReply, ...replies.map((r) => r.text)].join(" ");
      const ok = c.check(store.state, before, said);
      seen++; if (ok) pass++;
      if (engine.lastVia !== "llm") rules++;
      log(`[${llm.status.modelLabel ?? "?"}${llm.lastError ? ` ERR ${llm.lastError.slice(0, 120)}` : ""}] ${ok ? "PASS" : "FAIL"} #${i} ${Date.now() - t}ms ${engine.lastVia} | ${c.text}${ok ? "" : `\n     want: ${c.expect}\n     ${engine.lastTrace.slice(1).join(" / ").slice(0, 420)}\n     said: ${said.slice(0, 260)}`}`);
    }
    log(`SCORE ${pass}/${seen} (not answered by the model: ${rules})`);
  }, 30 * 60_000);
});
