import type { KernelJumpCount } from "@headroom/core";
import { captureTelemetry } from "@mark1russell7/rigor-testkit/otel";
import { MeterProvider, MetricReader } from "@opentelemetry/sdk-metrics";
import { describe, expect, it } from "vitest";
import { KERNEL_JUMP_SIZE_METRIC, KERNEL_JUMPS_METRIC, kernelJumpMetrics } from "./kernel-jump-metrics.ts";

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

describe("the metrics of the jumps of the kernel memory", () => {
  it("observes the count of the jumps, and the size of the last one in bytes", async () => {
    const reader = new TestReader();
    const provider = new MeterProvider({ readers: [reader] });
    let count: KernelJumpCount = { jumps: 0, last: null };
    const metrics = kernelJumpMetrics(() => count, provider.getMeter("test"));
    expect(await collect(reader)).toEqual({ [KERNEL_JUMPS_METRIC]: 0 });
    count = { jumps: 1, last: { from: 0, to: 60_000, mb: 1740, nowMb: 4440, sizeMb: 365, pagedInRamMb: 1440, availableMb: -1740 } };
    expect(await collect(reader)).toEqual({ [KERNEL_JUMPS_METRIC]: 1, [KERNEL_JUMP_SIZE_METRIC]: 1740 * 1024 * 1024 });
    metrics.stop();
    await provider.shutdown();
  });

  it("gives its metrics to the capture of the telemetry, with no observation from a read that throws", async () => {
    const capture = captureTelemetry();
    const thrown = kernelJumpMetrics(() => {
      throw new Error("the engine is closed");
    }, capture.meterProvider.getMeter("thrown"));
    expect((await capture.metricPoints()).map((point) => point.name)).toEqual([]);
    thrown.stop();
    const live = kernelJumpMetrics(() => ({ jumps: 2, last: null }), capture.meterProvider.getMeter("live"));
    expect((await capture.metricPoints()).map((point) => point.name)).toEqual([KERNEL_JUMPS_METRIC]);
    live.stop();
    await capture.shutdown();
  });
});
