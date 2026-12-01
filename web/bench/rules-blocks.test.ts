// The same block messages with no model at all (what the student gets when the free AI is out of requests).
import { describe, expect, it } from "vitest";
import { LLMClient } from "../src/ai/llmClient";
import { Engine } from "../src/app/engine";
import { Store } from "../src/core/store";
import { NOW } from "./cases";
import { BLOCK_CASES, buildBlockState } from "./block-cases";
import { HELDOUT } from "./heldout-cases";

describe("block messages without a model", () => {
  it.each([["first set", BLOCK_CASES, 27], ["second set", HELDOUT, 1]] as const)("%s", async (name, cases, min) => {
    let pass = 0;
    const out: string[] = [];
    for (const [i, c] of cases.entries()) {
      const store = new Store(null, false);
      store.state = buildBlockState();
      if (c.prior) store.state.ai_memory = [{ role: "user", content: c.prior[0] }, { role: "assistant", content: c.prior[1] }];
      const engine = new Engine(store, new LLMClient(), () => NOW);
      const before = structuredClone(store.state);
      const said = (await engine.run(c.text)).map((r) => r.text).join(" ");
      const ok = c.check(store.state, before, said);
      if (ok) pass++; else out.push(`FAIL #${i} ${c.text}\n   ${engine.lastTrace.slice(2).join(" / ").slice(0, 200)} :: ${said.slice(0, 160)}`);
    }
    console.log(`${out.join("\n")}\nrules-only ${name} ${pass}/${cases.length}`);
    expect(pass).toBeGreaterThanOrEqual(min);
  });
});
