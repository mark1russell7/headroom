import type { StartMisses } from "@headroom/core";
import { captureTelemetry } from "@mark1russell7/rigor-testkit/otel";
import { describe, expect, it } from "vitest";
import { MISSED_STARTS_METRIC, traceMetrics } from "./trace-metrics.ts";

describe("the metric of the missed starts", () => {
  it("gives one point for each reason, and none with no trace, after the stop or from a read that throws", async () => {
    const capture = captureTelemetry();
    const start = (name: string, read: () => StartMisses | null) => traceMetrics(read, capture.meterProvider.getMeter(name));
    start("stopped", () => ({ dropped: 1 })).stop();
    const others = [
      start("no trace", () => null),
      start("failing", () => {
        throw new Error("no engine");
      }),
      start("test", () => ({ dropped: 3 })),
    ];
    expect(await capture.metricPoints()).toEqual([{ name: MISSED_STARTS_METRIC, attributes: { "headroom.trace.miss.reason": "dropped" } }]);
    for (const each of others) each.stop();
    await capture.shutdown();
  });
});
