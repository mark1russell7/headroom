import { Engine, Store, type Lease, type Sampler } from "@headroom/core";
import type { AnyProcedure } from "@procedures/client";
import { describe, expect, it } from "vitest";
import { resourceProcedures, type RenewAnswer } from "./procedures.ts";

const sampler: Sampler = {
  memory: () => ({ totalMb: 28_000, availableMb: 20_000, commitMb: 30_000, commitLimitMb: 80_000, kernelPagedMb: 900, kernelNonpagedMb: 1000 }),
  processes: () => [],
  close: () => undefined,
};

/** This function calls a procedure through its schema, as the daemon does with the body of a request. */
async function call<T>(procedures: readonly AnyProcedure[], path: string, input: unknown): Promise<T> {
  const procedure = procedures.find((each) => each.path.join(".") === path);
  if (procedure === undefined) throw new Error(`no procedure ${path}`);
  const parsed = (procedure.input as unknown as { parse(value: unknown): unknown }).parse(input);
  return (await (procedure.handler as unknown as (value: unknown, context: unknown) => Promise<T>)(parsed, {})) as T;
}

describe("the start budget in the heartbeat answer (H233 step 3)", () => {
  // Each fixture is the body of one heartbeat of a job with --starts 100, and the state that its answer gives.
  const fixtures = [
    { processes: 90, state: "under", eco: false, slow: null },
    { processes: 150, state: "over", eco: false, slow: null },
    { processes: 250, state: "slow", eco: true, slow: { cores: 1, reason: "the job started 250 processes, more than 2 times its start budget of 100" } },
  ] as const;

  it("takes --starts at the lease, and answers each heartbeat with the state of the job", async () => {
    const engine = new Engine({ sampler, store: new Store(":memory:"), sessionsDir: "/nowhere" });
    const procedures = resourceProcedures(engine);
    const lease = await call<Lease>(procedures, "resources.lease", { holder: "session-b", job: "git push", amounts: { memory: 320 }, ttlMs: 60_000, startBudget: 100 });
    expect(lease.startBudget).toBe(100);
    for (const fixture of fixtures) {
      const answer = await call<RenewAnswer>(procedures, "resources.renew", { id: lease.id, processes: fixture.processes });
      expect({ state: fixture.state, eco: answer.eco, slow: answer.slow }).toEqual({ state: fixture.state, eco: fixture.eco, slow: fixture.slow });
    }
    engine.close();
  });

  it("refuses a start budget that is not a whole number above 0", async () => {
    const engine = new Engine({ sampler, store: new Store(":memory:"), sessionsDir: "/nowhere" });
    const procedures = resourceProcedures(engine);
    await expect(call<Lease>(procedures, "resources.lease", { holder: "h", job: "j", amounts: {}, startBudget: 0 })).rejects.toThrow();
    await expect(call<Lease>(procedures, "resources.lease", { holder: "h", job: "j", amounts: {}, startBudget: 2.5 })).rejects.toThrow();
    engine.close();
  });
});
