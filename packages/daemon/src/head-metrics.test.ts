import type { HeadView } from "@headroom/core";
import { captureTelemetry } from "@mark1russell7/rigor-testkit/otel";
import { MeterProvider, MetricReader } from "@opentelemetry/sdk-metrics";
import { describe, expect, it } from "vitest";
import { BACKFILLS_METRIC, HEAD_HELD_METRIC, HEAD_WAIT_METRIC, headMetrics } from "./head-metrics.ts";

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
    let view: HeadView = { headWaitMs: 60_000, held: "a", backfills: 4 };
    const metrics = headMetrics(() => view, provider.getMeter("test"));
    expect(await collect(reader)).toEqual({ [HEAD_WAIT_METRIC]: 60, [HEAD_HELD_METRIC]: 1, [BACKFILLS_METRIC]: 4 });
    // The first request started: no lease keeps its place, and the count of the backfill starts stays.
    view = { headWaitMs: 60_000, held: null, backfills: 4 };
    expect(await collect(reader)).toEqual({ [HEAD_WAIT_METRIC]: 60, [HEAD_HELD_METRIC]: 0, [BACKFILLS_METRIC]: 4 });
    metrics.stop();
    await provider.shutdown();
  });

  it("gives its metrics to the capture of the telemetry, with no observation after the stop or from a read that throws", async () => {
    const capture = captureTelemetry();
    const stopped = headMetrics(() => ({ headWaitMs: 60_000, held: null, backfills: 0 }), capture.meterProvider.getMeter("stopped"));
    stopped.stop();
    const failing = headMetrics(() => {
      throw new Error("no engine");
    }, capture.meterProvider.getMeter("failing"));
    const metrics = headMetrics(() => ({ headWaitMs: 60_000, held: null, backfills: 2 }), capture.meterProvider.getMeter("test"));
    const points = await capture.metricPoints();
    expect(points.map((point) => point.name).sort()).toEqual([BACKFILLS_METRIC, HEAD_HELD_METRIC, HEAD_WAIT_METRIC]);
    failing.stop();
    metrics.stop();
    await capture.shutdown();
  });
});
