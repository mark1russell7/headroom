import type { UnownedIo } from "@headroom/core";
import { captureTelemetry } from "@mark1russell7/rigor-testkit/otel";
import { describe, expect, it } from "vitest";
import { ioMetrics, UNOWNED_IO_METRIC, unownedText } from "./io-metrics.ts";

describe("the metric of the bytes with no owner", () => {
  it("gives one point for each direction with bytes, and none after the stop or from a read that throws", async () => {
    const capture = captureTelemetry();
    const start = (name: string, read: () => UnownedIo) => ioMetrics(read, capture.meterProvider.getMeter(name));
    start("stopped", () => ({ read: 1, write: 1 })).stop();
    const failing = start("failing", () => {
      throw new Error("no engine");
    });
    const running = start("test", () => ({ read: 0.2, write: null }));
    expect(await capture.metricPoints()).toEqual([{ name: UNOWNED_IO_METRIC, attributes: { "disk.io.direction": "read" } }]);
    failing.stop();
    running.stop();
    await capture.shutdown();
  });

  it("gives the text of the status line", () => {
    expect([unownedText(0.123), unownedText(0.001), unownedText(null), unownedText(undefined)]).toEqual([" No owner: 12 %.", "", "", ""]);
  });
});
