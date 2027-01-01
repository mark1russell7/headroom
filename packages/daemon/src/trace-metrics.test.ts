import type { RecordedStarts, StartMisses } from "@headroom/core";
import { captureTelemetry } from "@mark1russell7/rigor-testkit/otel";
import { describe, expect, it } from "vitest";
import { JOB_STARTS_METRIC, jobStartMetrics, MISSED_STARTS_METRIC, missedStartMetrics } from "./trace-metrics.ts";

describe("the metric of the missed starts", () => {
  it("gives one point for each reason, and none with no trace, after the stop or from a read that throws", async () => {
    const capture = captureTelemetry();
    const start = (name: string, read: () => StartMisses | null) => missedStartMetrics(read, capture.meterProvider.getMeter(name));
    start("stopped", () => ({ dropped: 1, gone: 0, refused: 0, failed: 0 })).stop();
    const others = [
      start("no trace", () => null),
      start("failing", () => {
        throw new Error("no engine");
      }),
      start("test", () => ({ dropped: 3, gone: 2, refused: 0, failed: 1 })),
    ];
    expect(await capture.metricPoints()).toEqual(
      ["dropped", "gone", "refused", "failed"].map((reason) => ({ name: MISSED_STARTS_METRIC, attributes: { "headroom.trace.miss.reason": reason } })),
    );
    for (const each of others) each.stop();
    await capture.shutdown();
  });
});

describe("the metric of the starts of the ended jobs", () => {
  it("gives the starts with a program and without one, and no point with no trace or from a read that throws", async () => {
    const capture = captureTelemetry();
    const start = (name: string, read: () => RecordedStarts | null) => jobStartMetrics(read, capture.meterProvider.getMeter(name));
    start("stopped", () => ({ named: 1, unnamed: 1 })).stop();
    const others = [
      start("no trace", () => null),
      start("failing", () => {
        throw new Error("no engine");
      }),
      start("test", () => ({ named: 7, unnamed: 2 })),
    ];
    expect(await capture.metricPoints()).toEqual([true, false].map((named) => ({ name: JOB_STARTS_METRIC, attributes: { "headroom.trace.named": named } })));
    for (const each of others) each.stop();
    await capture.shutdown();
  });
});
