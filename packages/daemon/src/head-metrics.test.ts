import type { HeadView } from "@headroom/core";
import { captureTelemetry } from "@mark1russell7/rigor-testkit/otel";
import { MeterProvider, MetricReader } from "@opentelemetry/sdk-metrics";
import { describe, expect, it } from "vitest";
import { BACKFILLS_METRIC, GUESSED_PASSES_METRIC, GUESSED_START_ATTRIBUTE, GUESSED_START_METRIC, guessedStartLine, HEAD_HELD_METRIC, HEAD_HOLD_END_ATTRIBUTE, HEAD_HOLD_METRIC, HEAD_OVERRUNS_METRIC, HEAD_WAIT_METRIC, headMetrics } from "./head-metrics.ts";

/** A reader that collects when the test asks. */
class TestReader extends MetricReader {
  protected override async onShutdown(): Promise<void> {}
  protected override async onForceFlush(): Promise<void> {}
}

/** This function gives the last value of each metric, by name. */
async function collect(reader: TestReader): Promise<Record<string, number>> {
  const { resourceMetrics } = await reader.collect();
  const values: Record<string, number> = {};
  for (const scope of resourceMetrics.scopeMetrics) {
    for (const metric of scope.metrics) for (const point of metric.dataPoints) values[metric.descriptor.name] = point.value as number;
  }
  return values;
}

describe("the metrics of the hold of the first request (h316)", () => {
  it("observes the head wait in force, the first request that keeps its place and the backfill starts", async () => {
    const reader = new TestReader();
    const provider = new MeterProvider({ readers: [reader] });
    let view: HeadView = { headWaitMs: 60_000, held: "a", backfills: 4, guessedStart: "pass", guessedPasses: 3 };
    const metrics = headMetrics(() => view, provider.getMeter("test"));
    expect(await collect(reader)).toEqual({ [HEAD_WAIT_METRIC]: 60, [HEAD_HELD_METRIC]: 1, [BACKFILLS_METRIC]: 4, [GUESSED_PASSES_METRIC]: 3, [GUESSED_START_METRIC]: 1 });
    // The first request started: no lease keeps its place, and the count of the backfill starts stays.
    view = { headWaitMs: 60_000, held: null, backfills: 4, guessedStart: "pass", guessedPasses: 3 };
    expect(await collect(reader)).toEqual({ [HEAD_WAIT_METRIC]: 60, [HEAD_HELD_METRIC]: 0, [BACKFILLS_METRIC]: 4, [GUESSED_PASSES_METRIC]: 3, [GUESSED_START_METRIC]: 1 });
    metrics.stop();
    await provider.shutdown();
  });

  it("gives its metrics to the capture of the telemetry, with no observation after the stop or from a read that throws", async () => {
    const capture = captureTelemetry();
    const stopped = headMetrics(() => ({ headWaitMs: 60_000, held: null, backfills: 0, guessedStart: "pass", guessedPasses: 0 }), capture.meterProvider.getMeter("stopped"));
    stopped.stop();
    const failing = headMetrics(() => {
      throw new Error("no engine");
    }, capture.meterProvider.getMeter("failing"));
    const metrics = headMetrics(() => ({ headWaitMs: 60_000, held: null, backfills: 2, guessedStart: "pass", guessedPasses: 1 }), capture.meterProvider.getMeter("test"));
    const points = await capture.metricPoints();
    expect(points.map((point) => point.name).sort()).toEqual([BACKFILLS_METRIC, GUESSED_PASSES_METRIC, GUESSED_START_METRIC, HEAD_HELD_METRIC, HEAD_WAIT_METRIC]);
    failing.stop();
    metrics.stop();
    await capture.shutdown();
  });

  it("gives the rule of a guessed start as an attribute, and the line of the command", async () => {
    const reader = new TestReader();
    const provider = new MeterProvider({ readers: [reader] });
    const view: HeadView = { headWaitMs: 60_000, held: "a", backfills: 5, guessedStart: "hold", guessedPasses: 2 };
    const metrics = headMetrics(() => view, provider.getMeter("test"));
    const { resourceMetrics } = await reader.collect();
    const rule = resourceMetrics.scopeMetrics.flatMap((scope) => scope.metrics).find((metric) => metric.descriptor.name === GUESSED_START_METRIC);
    expect(rule?.dataPoints.map((point) => ({ attributes: point.attributes, value: point.value }))).toEqual([{ attributes: { [GUESSED_START_ATTRIBUTE]: "hold" }, value: 1 }]);
    expect(guessedStartLine(view)).toBe("guessed-start: hold. Starts before a first request that kept its place, since the start of the daemon: 5. Starts by the rule pass: 2.");
    metrics.stop();
    await provider.shutdown();
  });

  it("records the length of each ended hold, and its overruns past a reservation (h318)", async () => {
    const reader = new TestReader();
    const provider = new MeterProvider({ readers: [reader] });
    const metrics = headMetrics(() => ({ headWaitMs: 60_000, held: null, backfills: 0, guessedStart: "pass", guessedPasses: 0 }), provider.getMeter("test"));
    metrics.ended({ leaseId: "a", ms: 90_000, end: "granted", overruns: 2 });
    metrics.ended({ leaseId: "b", ms: 30_000, end: "granted", overruns: 0 });
    metrics.ended({ leaseId: "c", ms: 5000, end: "displaced", overruns: 1 });
    const { resourceMetrics } = await reader.collect();
    const points = (name: string): { attributes: unknown; value: unknown }[] =>
      resourceMetrics.scopeMetrics.flatMap((scope) => scope.metrics).filter((metric) => metric.descriptor.name === name).flatMap((metric) => metric.dataPoints.map((point) => ({ attributes: point.attributes, value: point.value })));
    // No attribute has the id of a lease: that id has no limit of values.
    expect(points(HEAD_HOLD_METRIC)).toMatchObject([
      { attributes: { [HEAD_HOLD_END_ATTRIBUTE]: "granted" }, value: { count: 2, sum: 120 } },
      { attributes: { [HEAD_HOLD_END_ATTRIBUTE]: "displaced" }, value: { count: 1, sum: 5 } },
    ]);
    expect(points(HEAD_OVERRUNS_METRIC)).toEqual([{ attributes: {}, value: 3 }]);
    metrics.stop();
    await provider.shutdown();
  });
});
