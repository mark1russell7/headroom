import type { StartCapHold, StartCapStatus } from "@headroom/core";
import { captureTelemetry } from "@mark1russell7/rigor-testkit/otel";
import { MeterProvider, MetricReader, type DataPoint, type Histogram } from "@opentelemetry/sdk-metrics";
import { describe, expect, it } from "vitest";
import {
  START_CAP_HOLD_METRIC,
  START_CAP_NOTICES_METRIC,
  START_CAP_OLDEST_WAIT_METRIC,
  START_CAP_PASSES_METRIC,
  START_CAP_WAITING_METRIC,
  startCapMetrics,
} from "./start-cap-metrics.ts";

/** A reader that collects when the test asks. */
class TestReader extends MetricReader {
  protected override async onShutdown(): Promise<void> {}
  protected override async onForceFlush(): Promise<void> {}
}

const PASS = { boundMs: 300_000, gapMs: 120_000, oldestMs: 420_000, lastPassAt: 1_000, passes: 2, notices: 5, sources: [] };

const STATUS: StartCapStatus = {
  steps: [{ afterMs: 0, perMinute: 1000 }],
  sinceBootMs: 3 * 3_600_000,
  machine: 1_200,
  waiting: 3,
  prior: 600,
  forecast: null,
  cap: 1000,
  pass: PASS,
};

const HOLD: StartCapHold = { leaseId: "a", job: "pnpm e2e", holder: "shop", since: 1_000, until: 301_000, outcome: "passed", reason: "waits for the start cap" };

/** This function gives the last value of each metric, by name, and the points of the histogram. */
async function collect(reader: TestReader): Promise<{ values: Map<string, number>; holds: DataPoint<Histogram>[] }> {
  const { resourceMetrics } = await reader.collect();
  const values = new Map<string, number>();
  const holds: DataPoint<Histogram>[] = [];
  for (const scope of resourceMetrics.scopeMetrics) {
    for (const metric of scope.metrics) {
      if (metric.descriptor.name === START_CAP_HOLD_METRIC) holds.push(...(metric.dataPoints as DataPoint<Histogram>[]));
      else for (const point of metric.dataPoints) values.set(metric.descriptor.name, point.value as number);
    }
  }
  return { values, holds };
}

describe("the metrics of the start cap (H294)", () => {
  it("observes the waiting leases, the longest wait, the passes and the notices, and records the wait of each hold", async () => {
    const reader = new TestReader();
    const provider = new MeterProvider({ readers: [reader] });
    let status: StartCapStatus = STATUS;
    const metrics = startCapMetrics(() => status, provider.getMeter("test"));
    metrics.hold(HOLD);
    // An open hold has no wait yet.
    metrics.hold({ ...HOLD, leaseId: "b", until: null, outcome: null });
    const first = await collect(reader);
    expect(Object.fromEntries(first.values)).toEqual({
      [START_CAP_WAITING_METRIC]: 3,
      [START_CAP_OLDEST_WAIT_METRIC]: 420,
      [START_CAP_PASSES_METRIC]: 2,
      [START_CAP_NOTICES_METRIC]: 5,
    });
    expect(first.holds.map((point) => [point.attributes, point.value.count, point.value.sum])).toEqual([[{ "headroom.start_cap.outcome": "passed" }, 1, 300]]);
    // No lease waits: the longest wait is 0.
    status = { ...STATUS, waiting: 0, pass: { ...PASS, oldestMs: null } };
    const second = await collect(reader);
    expect([second.values.get(START_CAP_WAITING_METRIC), second.values.get(START_CAP_OLDEST_WAIT_METRIC)]).toEqual([0, 0]);
    metrics.stop();
    await provider.shutdown();
  });

  it("gives its metrics to the capture of the telemetry, with no observation after the stop or from a read that throws", async () => {
    const capture = captureTelemetry();
    const stopped = startCapMetrics(() => STATUS, capture.meterProvider.getMeter("stopped"));
    stopped.stop();
    const metrics = startCapMetrics(() => {
      throw new Error("no engine");
    }, capture.meterProvider.getMeter("test"));
    metrics.hold({ ...HOLD, outcome: "granted" });
    const points = await capture.metricPoints();
    expect(points).toEqual([{ name: START_CAP_HOLD_METRIC, attributes: { "headroom.start_cap.outcome": "granted" } }]);
    metrics.stop();
    await capture.shutdown();
  });
});
