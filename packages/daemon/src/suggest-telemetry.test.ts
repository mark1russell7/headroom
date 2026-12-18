import { Engine, Store, type JobKey, type Lease, type Sampler, type Suggestion } from "@headroom/core";
import { captureTelemetry } from "@mark1russell7/rigor-testkit/otel";
import { metrics, trace } from "@opentelemetry/api";
import { MeterProvider, MetricReader, type DataPoint } from "@opentelemetry/sdk-metrics";
import { SimpleSpanProcessor } from "@opentelemetry/sdk-trace";
import type { AnyProcedure } from "@procedures/client";
import { afterEach, describe, expect, it } from "vitest";
import { callWithKey, type Connection } from "./client.ts";
import { resourceProcedures } from "./procedures.ts";
import { SUGGEST_SPAN, SUGGESTIONS_METRIC } from "./suggest-telemetry.ts";
import { startTelemetry } from "./telemetry.ts";

const sampler: Sampler = {
  memory: () => ({ totalMb: 28_000, availableMb: 20_000, commitMb: 30_000, commitLimitMb: 80_000, kernelPagedMb: 900, kernelNonpagedMb: 1000 }),
  processes: () => [],
  close: () => undefined,
};

const KEY: JobKey = { kind: "push", repo: "shop", lock: "0123456789abcdef", filter: null, warm: true, packages: 800, command: "git push origin a" };

const stops: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  for (const stop of stops.splice(0).reverse()) await stop();
});

/** A reader that collects when the test asks. */
class TestReader extends MetricReader {
  protected override async onShutdown(): Promise<void> {}
  protected override async onForceFlush(): Promise<void> {}
}

/** This function calls a procedure through its schema, as the daemon does. */
async function call<T>(procedures: readonly AnyProcedure[], path: string, input: unknown): Promise<T> {
  const procedure = procedures.find((each) => each.path.join(".") === path);
  if (procedure === undefined) throw new Error(`no procedure ${path}`);
  const parsed = (procedure.input as unknown as { parse(value: unknown): unknown }).parse(input);
  return (await (procedure.handler as unknown as (value: unknown, context: unknown) => Promise<T>)(parsed, {})) as T;
}

describe("the telemetry of --mem auto", () => {
  it("gives the kind, the rung and the amount of a push to a span and a counter, with no repository and no command", async () => {
    const capture = captureTelemetry({ sdk: "external" });
    const telemetry = startTelemetry({ version: "0.0.0-test", spanProcessors: [new SimpleSpanProcessor({ exporter: capture.spanExporter })], env: {} });
    stops.push(() => telemetry.shutdown());
    const reader = new TestReader();
    const provider = new MeterProvider({ readers: [reader] });
    metrics.disable();
    metrics.setGlobalMeterProvider(provider);
    stops.push(() => provider.shutdown(), () => metrics.disable());

    const engine = new Engine({ sampler, store: new Store(":memory:"), sessionsDir: "/nowhere" });
    const procedures = resourceProcedures(engine);
    const lease = await call<Lease>(procedures, "resources.lease", { holder: "shop", job: "push-a", amounts: { memory: 1400 }, ttlMs: 60_000, key: KEY });
    engine.release(lease.id, "the job ended", 1052, undefined, { code: 0, signal: null });
    const suggestion = await trace.getTracer("test").startActiveSpan("caller", async (span) => {
      const answer = await call<Suggestion>(procedures, "resources.suggest", { job: "push-b", holder: "shop", key: { ...KEY, command: "git push origin b" } });
      span.end();
      return answer;
    });
    expect(suggestion).toMatchObject({ rung: "key", runs: 1, peakMb: 1052, memoryMb: 1408 });

    const span = (await capture.spans()).find((each) => each.name === SUGGEST_SPAN);
    expect(span?.attributes).toEqual({ "headroom.job.kind": "push", "headroom.memory.rung": "key", "headroom.memory.runs": 1, "headroom.memory.suggested_mb": 1408 });
    const { resourceMetrics } = await reader.collect();
    const points = resourceMetrics.scopeMetrics.flatMap((scope) => scope.metrics).filter((metric) => metric.descriptor.name === SUGGESTIONS_METRIC).flatMap((metric) => metric.dataPoints as DataPoint<number>[]);
    expect(points.map((point) => [point.value, point.attributes])).toEqual([[1, { "headroom.job.kind": "push", "headroom.memory.rung": "key" }]]);
  });
});

describe("callWithKey", () => {
  /** This function gives a daemon that refuses some kinds, and the kinds that it saw. */
  function daemon(refuse: readonly string[], code: string): { connection: Connection; kinds: (string | undefined)[] } {
    const kinds: (string | undefined)[] = [];
    const connection: Connection = {
      endpoint: "http://127.0.0.1:1",
      call: async <T>(_path: readonly string[], input: unknown): Promise<T> => {
        const kind = (input as { key?: JobKey }).key?.kind;
        kinds.push(kind);
        if (kind !== undefined && refuse.includes(kind)) throw Object.assign(new Error("refused"), { code });
        return "answer" as T;
      },
    };
    return { connection, kinds };
  }

  it("sends a push as the kind other to a daemon that does not know the kind push", async () => {
    const { connection, kinds } = daemon(["push"], "VALIDATION_ERROR");
    expect(await callWithKey(connection, ["resources", "lease"], { key: KEY })).toBe("answer");
    expect(kinds).toEqual(["push", "other"]);
  });

  it("does not repeat another error, another kind or a request that the daemon takes", async () => {
    const floor = daemon(["push"], "PEAK_FLOOR");
    await expect(callWithKey(floor.connection, ["resources", "lease"], { key: KEY })).rejects.toMatchObject({ code: "PEAK_FLOOR" });
    expect(floor.kinds).toEqual(["push"]);
    const test = daemon(["test"], "VALIDATION_ERROR");
    await expect(callWithKey(test.connection, ["resources", "lease"], { key: { ...KEY, kind: "test" } })).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
    expect(test.kinds).toEqual(["test"]);
    const current = daemon([], "VALIDATION_ERROR");
    await callWithKey(current.connection, ["resources", "lease"], { key: KEY });
    expect(current.kinds).toEqual(["push"]);
  });
});
