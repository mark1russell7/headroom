import { captureTelemetry } from "@mark1russell7/rigor-testkit/otel";
import { describe, expect, it } from "vitest";
import { BOUND_ATTRIBUTE, DRIVE_LOSS_METRIC, POOL_ATTRIBUTE, POOL_LOW_METRIC, trendMetrics } from "./trend-metrics.ts";

describe("the metrics of the trends", () => {
  it("gives the slope and the interval of each drive, and the lowest size of each pool", async () => {
    const capture = captureTelemetry();
    const trend = { perHour: 100, low: 60, high: 140, coverage: 0.98, hours: 6, tau: 1, at: 0, value: -4000, clear: true };
    const started = trendMetrics({ trendReadings: () => ({ drives: new Map([["D:", trend]]), pools: new Map([["paged", { lowMb: 4100, growthMb: null }]]) }) }, capture.meterProvider.getMeter("test"));
    const { resourceMetrics } = await capture.metricReader.collect();
    const points = resourceMetrics.scopeMetrics.flatMap((scope) => scope.metrics.flatMap((metric) => metric.dataPoints.map((point) => [metric.descriptor.name, point.attributes[BOUND_ATTRIBUTE] ?? point.attributes[POOL_ATTRIBUTE], point.value])));
    expect(points).toEqual([[DRIVE_LOSS_METRIC, "slope", 100], [DRIVE_LOSS_METRIC, "low", 60], [DRIVE_LOSS_METRIC, "high", 140], [POOL_LOW_METRIC, "paged", 4100]]);
    started.stop();
  });
});
