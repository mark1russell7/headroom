import type { Lease, StartCapHold, StartCapStatus, StartRateRule } from "@headroom/core";
import { captureTelemetry } from "@mark1russell7/rigor-testkit/otel";
import { MeterProvider, MetricReader, type DataPoint, type Histogram } from "@opentelemetry/sdk-metrics";
import { describe, expect, it } from "vitest";
import {
  START_CAP_HOLD_METRIC,
  START_CAP_NOTICES_METRIC,
  START_CAP_OLDEST_WAIT_METRIC,
  START_CAP_PASSES_METRIC,
  START_CAP_POOL_ERROR_METRIC,
  START_CAP_PRIOR_LEARNED_METRIC,
  START_CAP_PRIOR_METRIC,
  START_CAP_PROGRAMS_ATTRIBUTE,
  START_CAP_RATE_ERROR_METRIC,
  START_CAP_SIDE_ATTRIBUTE,
  START_CAP_SOURCE_ATTRIBUTE,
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

/** This function gives the points of one histogram: the attributes, the count and the sum. */
async function histogram(reader: TestReader, name: string): Promise<unknown[]> {
  const { resourceMetrics } = await reader.collect();
  const found = resourceMetrics.scopeMetrics.flatMap((scope) => scope.metrics).filter((metric) => metric.descriptor.name === name);
  return found.flatMap((metric) => (metric.dataPoints as DataPoint<Histogram>[]).map((point) => [point.attributes, point.value.count, point.value.sum]));
}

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
  it("gives the rate of a job with no counted run, with its source", async () => {
    const reader = new TestReader();
    const provider = new MeterProvider({ readers: [reader] });
    let status: StartCapStatus = { ...STATUS, priorFrom: "limit" };
    const stats = startCapMetrics(() => status, () => 0, provider.getMeter("test"));
    const read = async (): Promise<unknown[]> => {
      const { values } = await collect(reader);
      return [values.get(START_CAP_PRIOR_METRIC), values.get(START_CAP_PRIOR_LEARNED_METRIC)];
    };
    expect(await read()).toEqual([600, 0]);
    status = { ...STATUS, prior: 40, priorFrom: "first-runs" };
    expect(await read()).toEqual([40, 1]);
    stats.stop();
    await provider.shutdown();
  });

  it("observes the waiting leases, the longest wait, the passes and the notices, and records the wait of each hold", async () => {
    const reader = new TestReader();
    const provider = new MeterProvider({ readers: [reader] });
    let status: StartCapStatus = STATUS;
    const metrics = startCapMetrics(() => status, () => 0, provider.getMeter("test"));
    metrics.hold(HOLD);
    // An open hold has no wait yet.
    metrics.hold({ ...HOLD, leaseId: "b", until: null, outcome: null });
    const first = await collect(reader);
    expect(Object.fromEntries(first.values)).toEqual({
      [START_CAP_PRIOR_METRIC]: 600,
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

  it("records each hold with the largest source of the starts, and no name of a session or a job", async () => {
    const reader = new TestReader();
    const provider = new MeterProvider({ readers: [reader] });
    const metrics = startCapMetrics(() => null, () => 0, provider.getMeter("test"));
    metrics.hold({ ...HOLD, source: { kind: "session", programs: "claude.exe > git.exe" } });
    metrics.hold({ ...HOLD, source: { kind: "jobs" } });
    const points = await histogram(reader, START_CAP_HOLD_METRIC);
    expect(points).toEqual([
      [{ "headroom.start_cap.outcome": "passed", [START_CAP_SOURCE_ATTRIBUTE]: "session", [START_CAP_PROGRAMS_ATTRIBUTE]: "claude.exe > git.exe" }, 1, 300],
      [{ "headroom.start_cap.outcome": "passed", [START_CAP_SOURCE_ATTRIBUTE]: "jobs" }, 1, 300],
    ]);
    expect(JSON.stringify(points)).not.toMatch(/shop|e2e/);
    metrics.stop();
    await provider.shutdown();
  });

  it("records the error of the expected rate of each lease at the end of its run, and the error of the kernel pools", async () => {
    const reader = new TestReader();
    const provider = new MeterProvider({ readers: [reader] });
    let rule: StartRateRule = "window";
    const expected = new Map([["high", 240], ["low", 20], ["none", 100]]);
    const metrics = startCapMetrics(() => null, (lease) => expected.get(lease.id) ?? 0, provider.getMeter("test"), () => rule);
    const lease = (id: string, fields: Partial<Lease>): Lease => ({ id, requestedAt: 0, grantedAt: 1_000, endedAt: null, ...fields }) as unknown as Lease;
    const learned = { heavy: false, source: "history", perMinute: 240, runs: 3 } as const;
    metrics.changed([lease("high", { state: "waiting" })]);
    metrics.changed([lease("high", { state: "granted", spawn: learned }), lease("low", { state: "granted" }), lease("none", { state: "granted" })]);
    // The error keeps the rule of the grant.
    rule = "peak";
    // A live class of the run does not change the rate that the cap expected at the grant.
    expected.set("high", 5_000);
    metrics.changed([lease("high", { state: "granted", spawn: { ...learned, source: "live", perMinute: 5_000 } })]);
    const ended = { state: "released", endedAt: 61_000 } as const;
    // 100 starts are 50 a minute over the 2 minutes of the cap. With no count, a run gives no error.
    metrics.changed([lease("high", { ...ended, processes: 100, peakStartsPerMin: 180 }), lease("low", { ...ended, processes: 100, peakStartsPerMin: 180 }), lease("none", ended)]);
    metrics.poolForecast({ forecastMb: 500, realMb: 300, errorMb: 200 });
    metrics.poolForecast({ forecastMb: 100, realMb: 130, errorMb: -30 });
    const ofGrant = { "headroom.start_cap.rate.rule": "window" };
    expect(await histogram(reader, START_CAP_RATE_ERROR_METRIC)).toEqual([
      [{ ...ofGrant, [START_CAP_SIDE_ATTRIBUTE]: "over", "headroom.start_cap.rate.known": true }, 1, 190],
      [{ ...ofGrant, [START_CAP_SIDE_ATTRIBUTE]: "under", "headroom.start_cap.rate.known": false }, 1, 30],
    ]);
    expect(await histogram(reader, START_CAP_POOL_ERROR_METRIC)).toEqual([
      [{ [START_CAP_SIDE_ATTRIBUTE]: "over" }, 1, 200],
      [{ [START_CAP_SIDE_ATTRIBUTE]: "under" }, 1, 30],
    ]);
    metrics.stop();
    await provider.shutdown();
  });

  it("gives its metrics to the capture of the telemetry, with no observation after the stop or from a read that throws", async () => {
    const capture = captureTelemetry();
    const stopped = startCapMetrics(() => STATUS, () => 0, capture.meterProvider.getMeter("stopped"));
    stopped.stop();
    const metrics = startCapMetrics(() => {
      throw new Error("no engine");
    }, () => 0, capture.meterProvider.getMeter("test"));
    metrics.hold({ ...HOLD, outcome: "granted" });
    const points = await capture.metricPoints();
    expect(points).toEqual([{ name: START_CAP_HOLD_METRIC, attributes: { "headroom.start_cap.outcome": "granted" } }]);
    metrics.stop();
    await capture.shutdown();
  });
});
