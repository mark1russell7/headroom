import { defaultQueueEngine, Engine, HOLDS_POLICY, Store, type Config, type HeadView, type PoolView, type QueueEngineView, type Sampler } from "@headroom/core";
import { describe, expect, it } from "vitest";
import { resourceProcedures } from "./procedures.ts";

// h296: the grant policy is a procedure. config.set takes the policy as data, and resources.grant gives the pooled margin.

const sampler: Sampler = {
  memory: () => ({ totalMb: 28_000, availableMb: 9000, commitMb: 30_000, commitLimitMb: 80_000, kernelPagedMb: 900, kernelNonpagedMb: 700 }),
  processes: () => [],
  close: () => undefined,
};

describe("the procedures of the queue engine", () => {
  it("sets the engine through config.set, refuses an unknown engine at the input, and gives the view through resources.queue", async () => {
    const engine = new Engine({ sampler, store: new Store(":memory:"), now: () => 10_000_000, sessionsDir: "/nowhere" });
    const procedures = resourceProcedures(engine);
    const call = async <T>(path: string, input: unknown): Promise<T> => {
      const procedure = procedures.find((each) => each.path.join(".") === path);
      if (procedure === undefined) throw new Error(`no procedure ${path}`);
      const parsed = (procedure.input as unknown as { parse(value: unknown): unknown }).parse(input);
      return (await (procedure.handler as unknown as (value: unknown, context: unknown) => Promise<T>)(parsed, {})) as T;
    };
    const differences = { refused: 0, passed: 0, kept: 0 };
    expect(await call<QueueEngineView>("resources.queue", {})).toEqual({ engine: defaultQueueEngine(), picks: defaultQueueEngine(), starts: 0, differences, faults: 0 });
    expect((await call<Config>("config.set", { queueEngine: "scheduler" })).queueEngine).toBe("scheduler");
    expect(await call<QueueEngineView>("resources.queue", {})).toEqual({ engine: "scheduler", picks: "scheduler", starts: 0, differences, faults: 0 });
    await expect(call<Config>("config.set", { queueEngine: "other" })).rejects.toThrow();
    expect((await call<Config>("config.set", { queueEngine: "broker" })).queueEngine).toBe("broker");
    expect((await call<Config>("config.set", { queueEngine: null })).queueEngine).toBe(defaultQueueEngine());
    engine.close();
  });
});

describe("the procedures of the hold of the first request", () => {
  it("sets the rule of a guessed start through config.set, refuses an unknown rule at the input, and gives the view through resources.head", async () => {
    const engine = new Engine({ sampler, store: new Store(":memory:"), now: () => 10_000_000, sessionsDir: "/nowhere" });
    const procedures = resourceProcedures(engine);
    const call = async <T>(path: string, input: unknown): Promise<T> => {
      const procedure = procedures.find((each) => each.path.join(".") === path);
      if (procedure === undefined) throw new Error(`no procedure ${path}`);
      const parsed = (procedure.input as unknown as { parse(value: unknown): unknown }).parse(input);
      return (await (procedure.handler as unknown as (value: unknown, context: unknown) => Promise<T>)(parsed, {})) as T;
    };
    const view = { headWaitMs: 60_000, held: null, backfills: 0, guessedStart: "hold", guessedPasses: 0 };
    expect(await call<HeadView>("resources.head", {})).toEqual(view);
    expect((await call<Config>("config.set", { guessedStart: "pass" })).guessedStart).toBe("pass");
    expect(await call<HeadView>("resources.head", {})).toEqual({ ...view, guessedStart: "pass" });
    await expect(call<Config>("config.set", { guessedStart: "other" })).rejects.toThrow();
    expect((await call<Config>("config.set", { guessedStart: null })).guessedStart).toBe("hold");
    expect((await call<Config>("config.set", { startRateRule: "window" })).startRateRule).toBe("window");
    await expect(call<Config>("config.set", { startRateRule: "other" })).rejects.toThrow();
    expect((await call<Config>("config.set", { startRateRule: null })).startRateRule).toBe("peak");
    engine.close();
  });
});

describe("the procedures of the grant policy (h296)", () => {
  it("sets the policy through config.set, refuses a bad level at the input, and gives the view through resources.grant", async () => {
    const engine = new Engine({ sampler, store: new Store(":memory:"), now: () => 10_000_000, sessionsDir: "/nowhere" });
    const procedures = resourceProcedures(engine);
    const call = async <T>(path: string, input: unknown): Promise<T> => {
      const procedure = procedures.find((each) => each.path.join(".") === path);
      if (procedure === undefined) throw new Error(`no procedure ${path}`);
      const parsed = (procedure.input as unknown as { parse(value: unknown): unknown }).parse(input);
      return (await (procedure.handler as unknown as (value: unknown, context: unknown) => Promise<T>)(parsed, {})) as T;
    };
    expect((await call<PoolView>("resources.grant", {})).policy).toEqual(HOLDS_POLICY);
    const set = await call<Config>("config.set", { grantPolicy: { mode: "pooled", level: 0.99 } });
    expect(set.grantPolicy).toEqual({ mode: "pooled", level: 0.99 });
    expect(await call<PoolView>("resources.grant", {})).toEqual({ policy: { mode: "pooled", level: 0.99 }, members: 0, marginMb: 0, meanMb: 0, sdMb: 0, dipsMb: 0, holdsMb: 0 });
    await expect(call<Config>("config.set", { grantPolicy: { mode: "pooled", level: 1 } })).rejects.toThrow();
    await expect(call<Config>("config.set", { grantPolicy: { mode: "pooled" } })).rejects.toThrow();
    expect((await call<Config>("config.set", { grantPolicy: null })).grantPolicy).toEqual(HOLDS_POLICY);
    engine.close();
  });
});
