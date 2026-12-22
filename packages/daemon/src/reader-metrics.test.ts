import type { FlaggedReaderCount } from "@headroom/core";
import { captureTelemetry } from "@mark1russell7/rigor-testkit/otel";
import { describe, expect, it } from "vitest";
import { FLAGGED_READERS_METRIC, READER_NOTICES_METRIC, READER_RULE_ATTRIBUTE, readerMetrics } from "./reader-metrics.ts";

describe("the metrics of the search programs with a notice", () => {
  it("gives each metric one time for each rule, and nothing from a read that throws", async () => {
    const capture = captureTelemetry();
    const thrown = readerMetrics(() => {
      throw new Error("the engine is closed");
    }, capture.meterProvider.getMeter("thrown"));
    expect(await capture.metricPoints()).toEqual([]);
    thrown.stop();
    const count: FlaggedReaderCount = { now: { orphan: 1, rate: 0 }, total: { orphan: 3, rate: 2 } };
    const live = readerMetrics(() => count, capture.meterProvider.getMeter("live"));
    const points = (await capture.metricPoints()).map((point) => `${point.name} ${String(point.attributes[READER_RULE_ATTRIBUTE])}`).sort();
    expect(points).toEqual([`${FLAGGED_READERS_METRIC} orphan`, `${FLAGGED_READERS_METRIC} rate`, `${READER_NOTICES_METRIC} orphan`, `${READER_NOTICES_METRIC} rate`]);
    live.stop();
    await capture.shutdown();
  });
});
