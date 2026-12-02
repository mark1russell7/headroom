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

describe("the pace rule in the heartbeat answer (tracker related-tests-start-storm)", () => {
  it("gives a job with no --starts the pace rule of 2 times its budget from past runs, as the test run of 2026-11-30", async () => {
    const engine = new Engine({ sampler, store: new Store(":memory:"), sessionsDir: "/nowhere" });
    const procedures = resourceProcedures(engine);
    // The run before the storm: 5 starts. So the budget is the floor of 50, and the pace starts at 100.
    const before = await call<Lease>(procedures, "resources.lease", { holder: "session-a", job: "vitest run", amounts: { memory: 320 }, ttlMs: 60_000 });
    await call<Lease>(procedures, "resources.release", { id: before.id, processes: 5 });
    const storm = await call<Lease>(procedures, "resources.lease", { holder: "session-a", job: "vitest run", amounts: { memory: 320 }, ttlMs: 60_000 });
    const answer = await call<RenewAnswer>(procedures, "resources.renew", { id: storm.id, processes: 300 });
    expect(answer.pace).toEqual({ budget: 100, perMinute: 60, from: "2 times its start budget of 50 (from 1 of its runs by this holder)" });
    engine.close();
  });

  it("gives no pace rule to a job with --starts, and none to a job with no past runs", async () => {
    const engine = new Engine({ sampler, store: new Store(":memory:"), sessionsDir: "/nowhere" });
    const procedures = resourceProcedures(engine);
    const stated = await call<Lease>(procedures, "resources.lease", { holder: "h", job: "git push", amounts: {}, ttlMs: 60_000, startBudget: 100 });
    expect((await call<RenewAnswer>(procedures, "resources.renew", { id: stated.id, processes: 500 })).pace).toBeNull();
    const fresh = await call<Lease>(procedures, "resources.lease", { holder: "h", job: "a new job", amounts: {}, ttlMs: 60_000 });
    expect((await call<RenewAnswer>(procedures, "resources.renew", { id: fresh.id, processes: 500 })).pace).toBeNull();
    engine.close();
  });
});
