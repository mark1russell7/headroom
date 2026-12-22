import { Engine, Store, type Lease, type Sampler } from "@headroom/core";
import { captureTelemetry } from "@mark1russell7/rigor-testkit/otel";
import { trace } from "@opentelemetry/api";
import { SimpleSpanProcessor } from "@opentelemetry/sdk-trace";
import type { AnyProcedure } from "@procedures/client";
import { describe, expect, it } from "vitest";
import { jobKey, NO_FACTS } from "./job-key.ts";
import { resourceProcedures, type RenewAnswer } from "./procedures.ts";
import { JobPacer } from "./start-pace.ts";
import { startTelemetry } from "./telemetry.ts";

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

describe("the start budget of a test job with more files than its earlier runs", () => {
  const argv = ["npx", "vitest", "run", "--related", "src/a.ts"];
  const facts = { ...NO_FACTS, repo: "shop", folder: "." };
  const few = jobKey(argv, facts);
  const heavy = jobKey(argv, facts, undefined, { SHOP_SPAWN_HEAVY: "1" });
  const files = jobKey([...argv, "src/b.ts", "src/c.ts"], facts);

  /** This function runs one job to its end, with a count of its starts, and gives the answer of its heartbeat and its pauses. */
  async function run(procedures: readonly AnyProcedure[], key: unknown, processes: number): Promise<{ answer: RenewAnswer; pauses: number }> {
    const lease = await call<Lease>(procedures, "resources.lease", { holder: "session-a", job: "npx vitest", amounts: { memory: 320 }, ttlMs: 60_000, key });
    const answer = await call<RenewAnswer>(procedures, "resources.renew", { id: lease.id, processes });
    // The pacer of the client, on a job object with that count of starts.
    const pacer = new JobPacer({ processes: () => processes, suspend: () => 1 }, 0, null, () => undefined, { everyMs: 0, now: () => 0 });
    pacer.answer(answer.pace);
    const pauses = pacer.pace?.pauses ?? 0;
    pacer.stop();
    await call<Lease>(procedures, "resources.release", { id: lease.id, processes, exitCode: 0 });
    return { answer, pauses };
  }

  it.each([["with the heavy tests", heavy, 388], ["with more files", files, 210]] as const)("runs a job %s above the budget of the smaller runs with no pause", async (_name, key, processes) => {
    const engine = new Engine({ sampler, store: new Store(":memory:"), sessionsDir: "/nowhere" });
    const procedures = resourceProcedures(engine);
    // The runs of fewer tests: 68 starts give a budget of 85, as on 2026-12-12.
    for (let at = 0; at < 4; at += 1) await run(procedures, few, 68);
    const { answer, pauses } = await run(procedures, key, processes);
    expect(pauses).toBe(0);
    expect(answer.slow).toBeNull();
    expect(answer.pace?.budget).toBe(2000);
    // The set of tests has its own budget after 3 runs, and the smaller set keeps its budget and its pauses.
    await run(procedures, key, processes);
    await run(procedures, key, processes);
    expect((await run(procedures, key, processes)).answer.pace?.budget).toBe(2 * Math.ceil(1.25 * processes));
    expect((await run(procedures, few, 300)).pauses).toBe(1);
    engine.close();
  });

  it("still pauses a storm of a new set of tests", async () => {
    const engine = new Engine({ sampler, store: new Store(":memory:"), sessionsDir: "/nowhere" });
    const procedures = resourceProcedures(engine);
    await run(procedures, few, 68);
    expect((await run(procedures, heavy, 5082)).pauses).toBe(1);
    engine.close();
  });

  it("puts the budget and its rung on the span of the heartbeat", async () => {
    // The context of the daemon, with the span exporter of the capture.
    const capture = captureTelemetry({ sdk: "external" });
    const context = startTelemetry({ version: "0.0.0-test", spanProcessors: [new SimpleSpanProcessor({ exporter: capture.spanExporter })], env: {} });
    const engine = new Engine({ sampler, store: new Store(":memory:"), sessionsDir: "/nowhere" });
    const procedures = resourceProcedures(engine);
    await run(procedures, few, 68);
    await trace.getTracer("test").startActiveSpan("heartbeat", async (span) => {
      await run(procedures, heavy, 388);
      span.end();
    });
    const span = (await capture.spans()).find((each) => each.name === "heartbeat");
    expect(span?.attributes).toMatchObject({ "headroom.start_budget.rung": "new-tests", "headroom.start_budget.limit": 1000, "headroom.start_budget.runs": 1 });
    engine.close();
    await context.shutdown();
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
