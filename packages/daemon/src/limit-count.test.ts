import { Engine, Store, type Sampler, type Suggestion } from "@headroom/core";
import { captureTelemetry } from "@mark1russell7/rigor-testkit/otel";
import { metrics } from "@opentelemetry/api";
import { expect, it } from "vitest";
import { memoryAutoLine } from "./job-key.ts";
import { LIMIT_STOPS_METRIC, limitStopText, sendRelease } from "./limit-count.ts";
import { resourceProcedures } from "./procedures.ts";

const sampler: Sampler = {
  memory: () => ({ totalMb: 28_000, availableMb: 20_000, commitMb: 30_000, commitLimitMb: 80_000, kernelPagedMb: 900, kernelNonpagedMb: 700 }),
  processes: () => [],
  close: () => undefined,
};

it("says that the lease limit stopped the job, gives the limit and names --mem (H266)", () => {
  expect(limitStopText(832)).toBe("headroom: the lease limit of 832 MB stopped the job. Ask for more memory, for example --mem 1280m. The next --mem auto of this job asks for more than the limit.");
});

it("records the mark of a release, counts it, and gives a larger amount (H266)", async () => {
  const capture = captureTelemetry();
  metrics.setGlobalMeterProvider(capture.meterProvider);
  const store = new Store(":memory:");
  const engine = new Engine({ sampler, store, sessionsDir: "/nowhere" });
  try {
    engine.tick();
    const procedures = resourceProcedures(engine);
    const call = async <T>(path: readonly string[], input: unknown): Promise<T> => {
      const procedure = procedures.find((each) => each.path.join(".") === path.join("."));
      if (procedure === undefined) throw new Error(`no procedure ${path.join(".")}`);
      const parsed = (procedure.input as unknown as { parse(value: unknown): unknown }).parse(input);
      return (await (procedure.handler as unknown as (value: unknown, context: unknown) => Promise<T>)(parsed, {})) as T;
    };
    const run = async (usage: Readonly<Record<string, number>>): Promise<string> => {
      const lease = engine.request({ holder: "shop", job: "tests", amounts: { memory: 832 }, ttlMs: 60_000 });
      await sendRelease({ call }, { id: lease.id, peakMb: usage["peakMb"], usage, exitCode: 134 });
      return lease.id;
    };
    await run({ peakMb: 592 });
    expect((await capture.metricPoints()).some((point) => point.name === LIMIT_STOPS_METRIC)).toBe(false);
    const id = await run({ peakMb: 832, limitStopMb: 832 });
    expect(store.lease(id)?.usage).toEqual({ peakMb: 832, limitStopMb: 832 });
    expect((await capture.metricPoints()).some((point) => point.name === LIMIT_STOPS_METRIC)).toBe(true);
    const suggestion = await call<Suggestion>(["resources", "suggest"], { job: "tests", holder: "shop" });
    expect(suggestion.memoryMb).toBe(1280);
    expect(memoryAutoLine(suggestion, null, 1024, (value) => `${value} MB`)).toContain("The lease limit of 832 MB stopped one of them");
  } finally {
    engine.close();
    metrics.disable();
  }
});

it("sends the release without the mark to a daemon of an older version (H266)", async () => {
  const sent: unknown[] = [];
  const connection = {
    call: async <T>(_path: readonly string[], input: unknown): Promise<T> => {
      sent.push(input);
      if (sent.length === 1) throw Object.assign(new Error("unknown key"), { code: "VALIDATION_ERROR" });
      return undefined as T;
    },
  };
  await sendRelease(connection, { id: "a", usage: { peakMb: 832, limitStopMb: 832 } });
  expect(sent).toEqual([{ id: "a", usage: { peakMb: 832, limitStopMb: 832 } }, { id: "a", usage: { peakMb: 832 } }]);
  const down = { call: async <T>(): Promise<T> => Promise.reject(Object.assign(new Error("down"), { code: "NETWORK_ERROR" })) };
  await expect(sendRelease(down, { id: "a", usage: { limitStopMb: 832 } })).rejects.toThrow("down");
});
