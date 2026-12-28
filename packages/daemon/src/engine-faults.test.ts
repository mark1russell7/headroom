import { captureTelemetry } from "@mark1russell7/rigor-testkit/otel";
import { MeterProvider, MetricReader } from "@opentelemetry/sdk-metrics";
import { describe, expect, it } from "vitest";
import { ENGINE_FAULT_EVENT, ENGINE_FAULTS_METRIC, ENGINE_OPERATION_ATTRIBUTE, engineFaults, TRACE_CPU_METRIC, TRACE_LOSSES_METRIC, traceMetrics, UNREAD_METRIC, unreadMetric } from "./engine-faults.ts";

/** A reader that collects when the test asks. */
class TestReader extends MetricReader {
  protected override async onShutdown(): Promise<void> {}
  protected override async onForceFlush(): Promise<void> {}
}

describe("the telemetry of the faults of the engine", () => {
  it("counts each fault by its operation, and records the error of the first fault in a row", async () => {
    const capture = captureTelemetry();
    const record = engineFaults(capture.meterProvider.getMeter("test"), capture.loggerProvider.getLogger("test"));
    record({ operation: "reap.replay", error: new TypeError("the store is busy"), repeat: false });
    record({ operation: "reap.replay", error: new TypeError("the store is busy"), repeat: true });
    const points = (await capture.metricPoints()).filter((point) => point.name === ENGINE_FAULTS_METRIC);
    expect(points.map((point) => point.attributes)).toEqual([{ [ENGINE_OPERATION_ATTRIBUTE]: "reap.replay" }]);
    const records = await capture.logRecords();
    expect(records.map((each) => each.eventName)).toEqual([ENGINE_FAULT_EVENT]);
    expect(records[0]?.attributes).toMatchObject({ "exception.type": "TypeError", "exception.message": "the store is busy" });
    await capture.shutdown();
  });

  it("records a fault of the scheduler engine, which picks again at the next tick", async () => {
    const capture = captureTelemetry();
    engineFaults(capture.meterProvider.getMeter("test"), capture.loggerProvider.getLogger("test"))({ operation: "queue.pick", error: new RangeError("the engine is broken"), repeat: false });
    const [record] = await capture.logRecords();
    expect(record?.body).toBe("The operation queue.pick of the engine failed, and the engine tries it again: the engine is broken");
    expect(record?.attributes).toMatchObject({ [ENGINE_OPERATION_ATTRIBUTE]: "queue.pick", "exception.type": "RangeError" });
    await capture.shutdown();
  });

  it("observes the count of the processes with no details, and stops", async () => {
    const reader = new TestReader();
    const provider = new MeterProvider({ readers: [reader] });
    let reads = 0;
    const gauge = unreadMetric(() => 2 + ++reads, provider.getMeter("test"));
    const read = async (): Promise<unknown[]> => {
      const { resourceMetrics } = await reader.collect();
      return resourceMetrics.scopeMetrics.flatMap((scope) => scope.metrics.flatMap((metric) => metric.dataPoints.map((point) => [metric.descriptor.name, point.value])));
    };
    expect(await read()).toEqual([[UNREAD_METRIC, 3]]);
    gauge.stop();
    await read();
    expect(reads).toBe(1);
    await provider.shutdown();
  });

  it("observes the cost and the losses of the start trace, and nothing with no trace", async () => {
    const reader = new TestReader();
    const provider = new MeterProvider({ readers: [reader] });
    let cost: { cpuMs: number; losses: number } | null = null;
    const counters = traceMetrics(() => cost, provider.getMeter("test"));
    const read = async (): Promise<unknown[]> => {
      const { resourceMetrics } = await reader.collect();
      return resourceMetrics.scopeMetrics.flatMap((scope) => scope.metrics.flatMap((metric) => metric.dataPoints.map((point) => [metric.descriptor.name, point.value])));
    };
    expect(await read()).toEqual([]);
    cost = { cpuMs: 2500, losses: 3 };
    expect(await read()).toEqual([[TRACE_LOSSES_METRIC, 3], [TRACE_CPU_METRIC, 2.5]]);
    counters.stop();
    await provider.shutdown();
  });

  it("records a start trace that failed, with no word about a new try", async () => {
    const capture = captureTelemetry();
    engineFaults(capture.meterProvider.getMeter("test"), capture.loggerProvider.getLogger("test"))({ operation: "starts.trace", error: new Error("the kernel refused the process events (EPERM)"), repeat: false });
    const [record] = await capture.logRecords();
    expect(record?.body).toBe("The operation starts.trace of the engine failed, and it stays off until a change of its setting: the kernel refused the process events (EPERM)");
    await capture.shutdown();
  });
});
