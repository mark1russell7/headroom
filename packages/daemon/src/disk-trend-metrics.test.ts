import type { DiskTrend } from "@headroom/core";
import { captureTelemetry } from "@mark1russell7/rigor-testkit/otel";
import { describe, expect, it } from "vitest";
import { DISK_BURSTS_METRIC, DISK_FULL_METRIC, DISK_TREND_METRIC, diskTrendMetrics } from "./disk-trend-metrics.ts";

const flat: DiskTrend = { mbPerHour: 0, lowPerHour: -4, highPerHour: 3, minutesToFull: null, spanMinutes: 360, at: 0, freeMb: 1000, readings: 361, bursts: null };

describe("the metrics of the trend of the drives", () => {
  it("observes the slope with its interval and the bursts of each drive, and the time to full only of a clear loss", async () => {
    const capture = captureTelemetry();
    const loss: DiskTrend = { ...flat, mbPerHour: -2048, lowPerHour: -2100, highPerHour: -2000, minutesToFull: 240, bursts: { count: 3, largestMb: 3072, backMinutes: 12 } };
    const running = diskTrendMetrics(() => new Map([["C:", flat], ["D:", loss]]), capture.meterProvider.getMeter("test"));
    const points = await capture.metricPoints();
    const of = (name: string) => points.filter((point) => point.name === name).map((point) => point.attributes);
    expect(of(DISK_TREND_METRIC)).toHaveLength(6);
    expect(of(DISK_TREND_METRIC)).toContainEqual({ "system.filesystem.mountpoint": "D:", "headroom.disk.trend_part": "high" });
    expect(of(DISK_FULL_METRIC)).toEqual([{ "system.filesystem.mountpoint": "D:" }]);
    expect(of(DISK_BURSTS_METRIC)).toHaveLength(2);
    running.stop();
    await capture.shutdown();
  });

  it("gives no observation from a read that throws", async () => {
    const capture = captureTelemetry();
    const running = diskTrendMetrics(() => {
      throw new Error("the engine is closed");
    }, capture.meterProvider.getMeter("thrown"));
    expect(await capture.metricPoints()).toEqual([]);
    running.stop();
    await capture.shutdown();
  });
});
