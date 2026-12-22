import { Engine, Store, type Sampler } from "@headroom/core";
import { captureTelemetry } from "@mark1russell7/rigor-testkit/otel";
import type { AnyProcedure } from "@procedures/client";
import { describe, expect, it } from "vitest";
import { waitForGrant, type AdmittedLease, type Connection } from "./client.ts";
import { LOW_SHARE_METRIC, recordLowShare } from "./fit-share-telemetry.ts";
import { resourceProcedures } from "./procedures.ts";

const memory = { totalMb: 28_000, availableMb: 2500, commitMb: 30_000, commitLimitMb: 80_000, kernelPagedMb: 900, kernelNonpagedMb: 1000 };
const sampler: Sampler = { memory: () => memory, processes: () => [], close: () => undefined };

/** This function calls a procedure through its schema, as the daemon does with the body of a request. */
async function call<T>(procedures: readonly AnyProcedure[], path: string, input: unknown): Promise<T> {
  const procedure = procedures.find((each) => each.path.join(".") === path);
  if (procedure === undefined) throw new Error(`no procedure ${path}`);
  const parsed = (procedure.input as unknown as { parse(value: unknown): unknown }).parse(input);
  return (await (procedure.handler as unknown as (value: unknown, context: unknown) => Promise<T>)(parsed, {})) as T;
}

describe("the line for a waiting job whose size did not fit lately", () => {
  it("comes with the answer of a size above each sample, and not with the answer of a size that fits", async () => {
    const store = new Store(":memory:");
    for (let minute = 1; minute <= 60; minute += 1) store.saveSample(Date.now() - minute * 60_000, memory, []);
    const engine = new Engine({ sampler, store, sessionsDir: "/nowhere" });
    engine.tick();
    const procedures = resourceProcedures(engine);
    const large = await call<AdmittedLease>(procedures, "resources.lease", { holder: "a", job: "large", amounts: { memory: 9000 }, ttlMs: 60_000 });
    expect(large.state).toBe("waiting");
    expect(large.lately).toContain("the size of 8.8 GB fitted in none of the samples");
    const small = await call<AdmittedLease>(procedures, "resources.lease", { holder: "a", job: "small", amounts: { memory: 200, lock: 1 }, ttlMs: 60_000 });
    expect(small.lately).toBeUndefined();
    engine.close();
  });

  it("goes to the owner one time, not at each answer of the wait", async () => {
    const lines: string[] = [];
    const waiting = { id: "x", job: "large", state: "waiting", reason: null, lately: "the size of 8.8 GB fitted in none of the samples" } as unknown as AdmittedLease;
    let calls = 0;
    const connection: Connection = {
      endpoint: "",
      call: async <T>() => (++calls < 3 ? waiting : { ...waiting, state: "granted" }) as T,
    };
    await waitForGrant(connection, waiting, Date.now() + 60_000, () => false, (line) => lines.push(line));
    expect(calls).toBe(3);
    expect(lines).toEqual(["headroom: large: the size of 8.8 GB fitted in none of the samples"]);
  });

  it("counts each answer with a low share", async () => {
    const capture = captureTelemetry();
    recordLowShare({ memoryMb: 9000, needMb: 10_024, samples: 60, fitted: 0, share: 0, mostMb: 2500, windowMs: 1 }, capture.meterProvider.getMeter("test"));
    const points = await capture.metricPoints();
    expect(points.map((point) => point.name)).toEqual([LOW_SHARE_METRIC]);
    await capture.shutdown();
  });
});
