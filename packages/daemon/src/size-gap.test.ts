import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Engine, Store, type JobKey, type Sampler } from "@headroom/core";
import { captureTelemetry } from "@mark1russell7/rigor-testkit/otel";
import { context, metrics, trace } from "@opentelemetry/api";
import { AsyncLocalStorageContextManager } from "@opentelemetry/context-async-hooks";
import { MeterProvider, MetricReader } from "@opentelemetry/sdk-metrics";
import fc from "fast-check";
import { readSinkAnswer, sinkRequest, type SinkLogsOutput } from "@procedures/sink";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AdmittedLease } from "./client.ts";
import { DeferredStarts } from "./deferred.ts";
import { startRealSink } from "./fixtures/real-sink.ts";
import { keyOfRun } from "./job-key.ts";
import { resourceProcedures } from "./procedures.ts";
import { PEAK_RATIO_METRIC, recordPeakRatio, SIZE_GAP_EVENT, SIZE_GAP_FACTOR, SIZE_GAPS_METRIC, sizeGapLine, sizeGapOf } from "./size-gap.ts";
import { LEASE_DECISION_SPAN, SERVICE_NAME } from "./spans.ts";
import { exportProcessors, startTelemetry } from "./telemetry.ts";

const undo: (() => void)[] = [];
afterEach(() => {
  for (const step of undo.splice(0).reverse()) step();
});

const sampler: Sampler = {
  memory: () => ({ totalMb: 28_000, availableMb: 20_000, commitMb: 30_000, commitLimitMb: 80_000, kernelPagedMb: 900, kernelNonpagedMb: 700 }),
  processes: () => [],
  close: () => undefined,
};
const JOB = "vitest run a.test.ts";

/** A reader that collects when the test asks. */
class TestReader extends MetricReader {
  protected override async onForceFlush(): Promise<void> {}
  protected override async onShutdown(): Promise<void> {}
}

/** This function captures the telemetry of a test. */
function captured() {
  const capture = captureTelemetry();
  context.setGlobalContextManager(new AsyncLocalStorageContextManager().enable());
  undo.push(() => context.disable(), capture.register());
  return capture;
}

const pointsOf = async (capture: ReturnType<typeof captured>, name: string) => (await capture.metricPoints()).filter((point) => point.name === name);

/** This function gives the procedures of an engine with three measured runs of the job: 480, 500 and 520 MB. */
function host() {
  const home = mkdtempSync(join(tmpdir(), "headroom-size-gap-"));
  undo.push(() => rmSync(home, { recursive: true, force: true }));
  mkdirSync(join(home, "shop", ".git"), { recursive: true });
  const engine = new Engine({ sampler, store: new Store(join(home, "gap.db")), sessionsDir: "/nowhere" });
  undo.push(() => engine.close());
  engine.tick();
  const key = keyOfRun(JOB.split(" "), join(home, "shop"), null, {}) as JobKey;
  for (const peakMb of [480, 500, 520]) {
    const past = engine.request({ holder: "tests", job: JOB, amounts: { memory: 600 }, ttlMs: 60_000, key });
    engine.release(past.id, "the job ended", peakMb, undefined, { code: 0, signal: null });
  }
  const deferred = new DeferredStarts({ leases: engine, launch: () => undefined, now: () => Date.now(), write: () => undefined });
  const procedures = resourceProcedures(engine, () => null, deferred);
  const call = async (name: string, input: Record<string, unknown>): Promise<AdmittedLease> => {
    const procedure = procedures.find((each) => each.path.join(".") === name);
    if (procedure === undefined) throw new Error(`no procedure ${name}`);
    const parsed = (procedure.input as unknown as { parse(value: unknown): unknown }).parse(input);
    return (await (procedure.handler as unknown as (value: unknown, context: unknown) => Promise<AdmittedLease>)(parsed, {})) as AdmittedLease;
  };
  const ask = (memory: number, more: Record<string, unknown> = {}): Promise<AdmittedLease> => call("resources.lease", { holder: "tests", job: JOB, amounts: { memory }, pid: process.pid, key, ...more });
  return { call, ask, key, engine };
}

describe("sizeGapOf", () => {
  it("gives a difference only above the factor, with the same factor in the two directions", () => {
    expect(sizeGapOf(1000, 500)).toBeNull();
    expect(sizeGapOf(1001, 500)).toMatchObject({ direction: "over", factor: 1001 / 500 });
    expect(sizeGapOf(499, 1000)).toMatchObject({ direction: "under", factor: 1000 / 499 });
    const amount = fc.integer({ min: 1, max: 100_000 });
    fc.assert(
      fc.property(amount, amount, (stated, predicted) => {
        const gap = sizeGapOf(stated, predicted);
        const back = sizeGapOf(predicted, stated);
        if (gap === null) return back === null && Math.max(stated / predicted, predicted / stated) <= SIZE_GAP_FACTOR;
        return gap.factor > SIZE_GAP_FACTOR && back?.factor === gap.factor && back.direction !== gap.direction;
      }),
      { seed: 1229, numRuns: 500 },
    );
  });
});

describe("a typed size that is far from the prediction", () => {
  it("stays, and the answer, the span, the counter and the log tell the difference", async () => {
    const { ask } = host();
    const capture = captured();
    const lease = await trace.getTracer("test").startActiveSpan("caller", async (span) => {
      const asked = await ask(4000);
      span.end();
      return asked;
    });
    expect(lease.amounts["memory"]).toBe(4000);
    // The 90th percentile is 520 MB. 10% and 128 MB more is 700 MB, rounded up to 704 MB.
    expect(lease.sizeGap).toMatchObject({ direction: "over", statedMb: 4000, predictedMb: 704, rung: "job", runs: 3, interval: { lowMb: 480, highMb: 520, coverage: 0.5 } });
    const point = { "headroom.lease.size.gap": "over", "headroom.job.kind": "test" };
    expect((await pointsOf(capture, SIZE_GAPS_METRIC)).map((each) => each.attributes)).toEqual([point]);
    const records = (await capture.logRecords()).filter((each) => each.eventName === SIZE_GAP_EVENT);
    expect(records.map((each) => each.attributes)).toEqual([expect.objectContaining({ ...point, "headroom.lease.id": lease.id, "headroom.lease.stated_mb": 4000, "headroom.memory.suggested_mb": 704 })]);
    const spans = await capture.spans();
    expect(spans.some((span) => span.attributes["headroom.lease.size.gap"] === "over")).toBe(true);
    // The record is of the span of the lease decision, in the trace of the caller.
    const ids = (name: string) => spans.find((span) => span.name === name)?.spanContext();
    expect(records[0]?.spanContext).toMatchObject({ traceId: ids("caller")?.traceId, spanId: ids(LEASE_DECISION_SPAN)?.spanId });
  });

  it("comes back from a real sink as a log record with the trace of its lease decision", async () => {
    const folder = mkdtempSync(join(tmpdir(), "headroom-sink-logs-"));
    undo.push(() => rmSync(folder, { recursive: true, force: true }));
    // The sink in this process starts no telemetry of its own when a context operates.
    const first = startTelemetry({ version: "0.0.0-test", spanProcessors: [], env: {} });
    const sink = await startRealSink(join(folder, "sink.db"));
    try {
      await first.shutdown();
      // The export is the one of the daemon. Its exporters read the address from the environment of the process.
      vi.stubEnv("OTEL_EXPORTER_OTLP_ENDPOINT", sink.endpoint);
      undo.push(() => vi.unstubAllEnvs());
      const { spanProcessors, meterProvider, loggerProvider } = await exportProcessors(join(folder, "no-settings.env"));
      const telemetry = startTelemetry({ version: "0.0.0-test", spanProcessors, ...(meterProvider && { meterProvider }), ...(loggerProvider && { loggerProvider }) });
      const traceId = await trace.getTracer("test").startActiveSpan("caller", async (span) => {
        await host().ask(4000);
        span.end();
        return span.spanContext().traceId;
      });
      // The shutdown sends the records that wait.
      await telemetry.shutdown();
      const request = sinkRequest({ route: "logs", window: { since: Date.now() - 600_000, limit: 50, service: SERVICE_NAME } }, sink.endpoint);
      const answer = await fetch(request.url, { headers: { ...request.headers } });
      const { logs } = readSinkAnswer("logs", answer.status, await answer.text()) as SinkLogsOutput;
      expect(logs.filter((each) => each.eventName === SIZE_GAP_EVENT)).toEqual([expect.objectContaining({ service: SERVICE_NAME, traceId, spanId: expect.stringMatching(/^[0-9a-f]{16}$/) })]);
    } finally {
      await sink.stop();
    }
  });

  it("gives no note for a size near the prediction, for a job with no run, for a request with no key and for an amount of --mem auto", async () => {
    const { ask, key } = host();
    const capture = captured();
    const quiet = [await ask(704), await ask(1408), await ask(4000, { job: "tsc -p b", key: { ...key, kind: "typecheck", command: "tsc -p b" } }), await ask(4000, { key: undefined }), await ask(4000, { memoryAuto: true })];
    expect(quiet.map((lease) => lease.sizeGap)).toEqual([undefined, undefined, undefined, undefined, undefined]);
    expect(await pointsOf(capture, SIZE_GAPS_METRIC)).toEqual([]);
  });

  it("tells it for a detached job too", async () => {
    const { call, key } = host();
    const lease = await call("resources.defer", { holder: "tests", job: JOB, amounts: { memory: 4000 }, log: "/tmp/size-gap.log", key, start: { args: [], cwd: "/", env: {} } });
    expect(lease.sizeGap).toMatchObject({ direction: "over", factor: 4000 / 704 });
    const auto = await call("resources.defer", { holder: "tests", job: JOB, amounts: { memory: 4000 }, memoryAuto: true, log: "/tmp/size-gap.log", key, start: { args: [], cwd: "/", env: {} } });
    expect(auto.sizeGap).toBeUndefined();
  });

  it("gives one line to the caller", () => {
    const mb = (value: number): string => `${value} MB`;
    expect(sizeGapLine({ direction: "over", statedMb: 4000, predictedMb: 704, factor: 4000 / 704, rung: "job", runs: 3, interval: { lowMb: 480, highMb: 520, coverage: 0.5 } }, mb)).toBe(
      "headroom: the typed size of 4000 MB is 5.7 times over the prediction of 704 MB (rung job, 3 runs). The typed size stays. The next peak is from 480 MB to 520 MB, with a chance of 50%.",
    );
  });
});

/** This function gives a read of the points of the peak ratio. */
function ratios() {
  const reader = new TestReader();
  metrics.setGlobalMeterProvider(new MeterProvider({ readers: [reader] }));
  undo.push(() => metrics.disable());
  return async () => {
    const { resourceMetrics } = await reader.collect();
    const found = resourceMetrics.scopeMetrics.flatMap((scope) => scope.metrics).find((metric) => metric.descriptor.name === PEAK_RATIO_METRIC);
    return (found?.dataPoints ?? []).map((each) => [each.attributes, each.value]);
  };
}

describe("the peak of a released job over its prediction", () => {
  it("compares with the floor when it is larger, because --mem auto gives the floor then", async () => {
    const points = ratios();
    const row = { key: { kind: "test" }, rung: "job", runs: 3, predictedMb: 500, floorMb: 884 } as unknown as ReturnType<Engine["leaseKeyRow"]>;
    recordPeakRatio({ leaseKeyRow: () => row }, { id: "a", peakMb: 442 });
    expect(await points()).toEqual([[expect.anything(), expect.objectContaining({ count: 1, sum: 0.5 })]]);
  });

  it("stops no release when the read of the prediction fails", async () => {
    const { call, ask, engine } = host();
    const points = ratios();
    const lease = await ask(704);
    const read = vi.spyOn(engine, "leaseKeyRow").mockImplementation(() => {
      throw new Error("database is locked");
    });
    expect(await call("resources.release", { id: lease.id, reason: "the job ended", peakMb: 352, exitCode: 0 })).toMatchObject({ id: lease.id, peakMb: 352 });
    expect(read).toHaveBeenCalled();
    expect(await points()).toEqual([]);
  });

  it("gives one point for each lease, also when the release comes two times", async () => {
    const { call, ask } = host();
    const points = ratios();
    const lease = await ask(704);
    const release = { id: lease.id, reason: "the job ended", peakMb: 352, exitCode: 0 };
    await call("resources.release", release);
    await call("resources.release", release);
    expect(await points()).toEqual([[{ "headroom.job.kind": "test", "headroom.memory.rung": "job" }, expect.objectContaining({ count: 1, sum: 352 / 704 })]]);
  });
});
