import { Broker, HOLDS_POLICY, type HoldView, type PoolView, type QueueEngineView } from "@headroom/core";
import type { ErrorRecord } from "@mark1russell7/otel-ts/error";
import { captureTelemetry } from "@mark1russell7/rigor-testkit/otel";
import { SpanStatusCode, type Meter } from "@opentelemetry/api";
import { MeterProvider, MetricReader } from "@opentelemetry/sdk-metrics";
import { describe, expect, it } from "vitest";
import {
  GRANT_DIPS_METRIC,
  GRANT_HELD_METRIC,
  GRANT_HOLD_MARGIN_METRIC,
  GRANT_HOLDS_METRIC,
  GRANT_KIND_BREAKS_METRIC,
  GRANT_LOWERED_METRIC,
  GRANT_MARGIN_METRIC,
  GRANT_MEMBERS_METRIC,
  GRANT_POLICY_ATTRIBUTE,
  GRANT_SHORT_WINDOWS_METRIC,
  GRANT_STATED_METRIC,
  GRANT_YOUNG_METRIC,
  engineDifferenceLine,
  grantMetrics,
  holdMetrics,
  kindBreakLine,
  kindBreakMetrics,
  QUEUE_DIFFERENCE_ATTRIBUTE,
  QUEUE_ENGINE_ATTRIBUTE,
  QUEUE_ENGINE_DIFFERENCES_METRIC,
  QUEUE_ENGINE_METRIC,
  QUEUE_ENGINE_STARTS_METRIC,
  QUEUE_PICKS_ATTRIBUTE,
  queueEngineLine,
  queueEngineMetrics,
} from "./grant-metrics.ts";
import { METRIC_READ_SPAN, READ_FAILURES_METRIC, READ_SOURCE_ATTRIBUTE } from "./read-failures.ts";

/** A reader that collects when the test asks. */
class TestReader extends MetricReader {
  protected override async onShutdown(): Promise<void> {}
  protected override async onForceFlush(): Promise<void> {}
}

const VIEW: PoolView = { policy: HOLDS_POLICY, members: 4, marginMb: 2600, meanMb: 1800, sdMb: 340, dipsMb: 300, holdsMb: 7400 };

/** This function gives the last value and attributes of each metric, by name. */
async function collect(reader: TestReader): Promise<Map<string, { value: number; attributes: unknown }>> {
  const { resourceMetrics } = await reader.collect();
  const values = new Map<string, { value: number; attributes: unknown }>();
  for (const scope of resourceMetrics.scopeMetrics) {
    for (const metric of scope.metrics) for (const point of metric.dataPoints) values.set(metric.descriptor.name, { value: point.value as number, attributes: point.attributes });
  }
  return values;
}

describe("the metrics of the grant policy (h296)", () => {
  it("observes the pooled margin beside the room of the holds, the dips and the members, with the policy as an attribute", async () => {
    const reader = new TestReader();
    const provider = new MeterProvider({ readers: [reader] });
    let view: PoolView = VIEW;
    const metrics = grantMetrics(() => view, provider.getMeter("test"));
    const first = await collect(reader);
    const shadow = { [GRANT_POLICY_ATTRIBUTE]: "holds" };
    expect(Object.fromEntries(first)).toEqual({
      [GRANT_MARGIN_METRIC]: { value: 2600, attributes: shadow },
      [GRANT_HOLDS_METRIC]: { value: 7400, attributes: shadow },
      [GRANT_DIPS_METRIC]: { value: 300, attributes: shadow },
      [GRANT_MEMBERS_METRIC]: { value: 4, attributes: shadow },
    });
    view = { ...VIEW, policy: { mode: "pooled", level: 0.95 }, marginMb: 1900 };
    const second = await collect(reader);
    expect(second.get(GRANT_MARGIN_METRIC)).toEqual({ value: 1900, attributes: { [GRANT_POLICY_ATTRIBUTE]: "pooled p95" } });
    metrics.stop();
    await provider.shutdown();
  });

  it("gives no observation after the stop", async () => {
    const capture = captureTelemetry();
    grantMetrics(() => VIEW, capture.meterProvider.getMeter("stopped")).stop();
    expect(await capture.metricPoints()).toEqual([]);
    await capture.shutdown();
  });
});

describe("the metrics of the long holds (h308)", () => {
  it("observes the stated memory, the holds, the lowered holds and the margin, and stops", async () => {
    const reader = new TestReader();
    const provider = new MeterProvider({ readers: [reader] });
    // 2026-12-12 08:30Z: four leases stated 4374 MB. A server and a worker held less after 30 minutes of measures.
    // One of the two is a young worker on the hold of its kind.
    let view: HoldView = { statedMb: 4374, heldMb: 2883, lowered: 2, young: 1, shortWindows: 1, margin: 1.25 };
    const metrics = holdMetrics(() => view, provider.getMeter("test"));
    expect(Object.fromEntries(await collect(reader))).toEqual({
      [GRANT_STATED_METRIC]: { value: 4374, attributes: {} },
      [GRANT_HELD_METRIC]: { value: 2883, attributes: {} },
      [GRANT_LOWERED_METRIC]: { value: 2, attributes: {} },
      [GRANT_SHORT_WINDOWS_METRIC]: { value: 1, attributes: {} },
      [GRANT_HOLD_MARGIN_METRIC]: { value: 1.25, attributes: {} },
      [GRANT_YOUNG_METRIC]: { value: 1, attributes: {} },
    });
    view = { ...view, heldMb: 4374, lowered: 0 };
    expect((await collect(reader)).get(GRANT_LOWERED_METRIC)?.value).toBe(0);
    metrics.stop();
    await provider.shutdown();
  });

  it("observes a held memory that is not above the stated memory for a lease with a claim above its amount", async () => {
    const reader = new TestReader();
    const provider = new MeterProvider({ readers: [reader] });
    const broker = new Broker({ isAlive: () => true });
    broker.request({ holder: "worker", job: "suite", amounts: { memory: 1024 }, claim: 3072, pid: 5 });
    broker.tick({ totalMb: 28_000, availableMb: 12_000, pools: {} });
    const metrics = holdMetrics(() => broker.holds(), provider.getMeter("test"));
    const values = await collect(reader);
    expect(values.get(GRANT_HELD_METRIC)?.value).toBe(3072);
    expect(values.get(GRANT_STATED_METRIC)?.value).toBe(3072);
    expect(values.get(GRANT_LOWERED_METRIC)?.value).toBe(0);
    metrics.stop();
    await provider.shutdown();
  });
});

describe.each([
  { source: "grant pool", start: (read: () => never, meter: Meter, report?: (record: ErrorRecord) => void) => grantMetrics(read, meter, report) },
  { source: "long holds", start: (read: () => never, meter: Meter, report?: (record: ErrorRecord) => void) => holdMetrics(read, meter, report) },
  { source: "queue engine", start: (read: () => never, meter: Meter, report?: (record: ErrorRecord) => void) => queueEngineMetrics(read, meter, report) },
])("a read of the $source that throws", ({ source, start }) => {
  it("gives one error record with its trace for each kind of error, and counts each failed read", async () => {
    const capture = captureTelemetry();
    const unregister = capture.register();
    const reader = new TestReader();
    const provider = new MeterProvider({ readers: [reader] });
    const reported: ErrorRecord[] = [];
    let error: Error = new TypeError("bad record 1");
    const metrics = start(
      () => {
        throw error;
      },
      provider.getMeter("test"),
      (record) => reported.push(record),
    );
    try {
      // No gauge has a value. The count of the failed reads is the only metric.
      expect(Object.fromEntries(await collect(reader))).toEqual({
        [READ_FAILURES_METRIC]: { value: 1, attributes: { [READ_SOURCE_ATTRIBUTE]: source, "error.type": "bug" } },
      });
      // The same kind with a different message gives no second record. The count goes on.
      error = new TypeError("bad record 2");
      expect((await collect(reader)).get(READ_FAILURES_METRIC)?.value).toBe(2);
      expect(await capture.logRecords()).toHaveLength(1);
      // A different kind gives a record of its own.
      error = new RangeError("out of range");
      await collect(reader);
      await collect(reader);

      const records = await capture.logRecords();
      expect(records.map((record) => record.attributes)).toMatchObject([
        { "exception.type": "TypeError", "exception.message": "bad record 1", [READ_SOURCE_ATTRIBUTE]: source },
        { "exception.type": "RangeError", "exception.message": "out of range", [READ_SOURCE_ATTRIBUTE]: source },
      ]);
      expect(records.map((record) => record.severityText)).toEqual(["ERROR", "ERROR"]);
      // Each record links to the failed span of its read, and the caller gets the same record.
      const spans = await capture.spans();
      expect(spans.map((span) => [span.name, span.status.code])).toEqual([
        [METRIC_READ_SPAN, SpanStatusCode.ERROR],
        [METRIC_READ_SPAN, SpanStatusCode.ERROR],
      ]);
      const traces = spans.map((span) => span.spanContext().traceId);
      expect(new Set(traces).size).toBe(2);
      expect(records.map((record) => record.spanContext?.traceId)).toEqual(traces);
      expect(reported.map((record) => record.traceId)).toEqual(traces);
    } finally {
      metrics.stop();
      unregister();
      await provider.shutdown();
      await capture.shutdown();
    }
  });
});

describe("the metrics of the queue engine", () => {
  it("observes the engine that picks, its starts and its differences by kind, and stops", async () => {
    const reader = new TestReader();
    const provider = new MeterProvider({ readers: [reader] });
    const view: QueueEngineView = { engine: "scheduler", picks: "broker", starts: 12, differences: { refused: 1, passed: 0, kept: 3 }, faults: 2 };
    const metrics = queueEngineMetrics(() => view, provider.getMeter("test"));
    const { resourceMetrics } = await reader.collect();
    const points = resourceMetrics.scopeMetrics.flatMap((scope) => scope.metrics.flatMap((metric) => metric.dataPoints.map((point) => [metric.descriptor.name, point.value, point.attributes] as const)));
    expect(points).toEqual([
      [QUEUE_ENGINE_METRIC, 1, { [QUEUE_ENGINE_ATTRIBUTE]: "scheduler", [QUEUE_PICKS_ATTRIBUTE]: "broker" }],
      [QUEUE_ENGINE_STARTS_METRIC, 12, {}],
      [QUEUE_ENGINE_DIFFERENCES_METRIC, 1, { [QUEUE_DIFFERENCE_ATTRIBUTE]: "refused" }],
      [QUEUE_ENGINE_DIFFERENCES_METRIC, 0, { [QUEUE_DIFFERENCE_ATTRIBUTE]: "passed" }],
      [QUEUE_ENGINE_DIFFERENCES_METRIC, 3, { [QUEUE_DIFFERENCE_ATTRIBUTE]: "kept" }],
    ]);
    metrics.stop();
    await provider.shutdown();
    const capture = captureTelemetry();
    queueEngineMetrics(() => view, capture.meterProvider.getMeter("stopped")).stop();
    expect(await capture.metricPoints()).toEqual([]);
    await capture.shutdown();
  });

  it("gives the lines of the log and of the command line", () => {
    const line = engineDifferenceLine({ leaseId: "l1", job: "j".repeat(300), kind: "kept", at: 1 });
    expect(line).toBe(`The scheduler engine differs from the rules of the broker at the lease l1 (${"j".repeat(120)}): it did not pick the lease, but the rules of the broker let it start. The way back: headroom config queue-engine --clear`);
    expect(queueEngineLine({ engine: "scheduler", picks: "broker", starts: 12, differences: { refused: 1, passed: 0, kept: 3 }, faults: 2 })).toBe(
      "queue-engine: scheduler. The broker picked at the last tick. Starts by the scheduler engine since the start of the daemon: 12. Differences from the rules of the broker: 4 (1 refused, 0 passed, 3 kept). Faults: 2.",
    );
    expect(queueEngineLine({ engine: "broker", picks: "broker", starts: 0, differences: { refused: 0, passed: 0, kept: 0 }, faults: 0 })).toContain("queue-engine: broker. Starts by");
    // An older daemon that still runs gives no count of the faults.
    expect(queueEngineLine({ engine: "broker", picks: "broker", starts: 0, differences: { refused: 0, passed: 0, kept: 0 } })).toContain("Faults: no read.");
  });
});

describe("the breaks of the young holds of a kind", () => {
  const event = { leaseId: "l1", id: "memory", kind: '["other","shop",".",true,"claude -p --name worker-<n>"]', used: 1240.4, held: 1001.7, amount: 2400 };

  it("counts each break", async () => {
    // The capture of the SDK gives the name and the attributes of each point. The reader gives the value of the counter.
    const capture = captureTelemetry();
    const captured = kindBreakMetrics(capture.meterProvider.getMeter("test"));
    captured.broke(event);
    expect(await capture.metricPoints()).toEqual([{ name: GRANT_KIND_BREAKS_METRIC, attributes: {} }]);
    await capture.shutdown();
    const reader = new TestReader();
    const provider = new MeterProvider({ readers: [reader] });
    const breaks = kindBreakMetrics(provider.getMeter("test"));
    breaks.broke(event);
    breaks.broke({ ...event, leaseId: "l2" });
    expect((await collect(reader)).get(GRANT_KIND_BREAKS_METRIC)?.value).toBe(2);
    await provider.shutdown();
  });

  it("gives a line of the log with the use, the hold of the kind and the stated memory", () => {
    expect(kindBreakLine(event)).toBe(
      'The young lease l1 used 1240 MB, above the hold of its kind (1002 MB). It holds its stated 2400 MB again. Kind: ["other","shop",".",true,"claude -p --name worker-<n>"]',
    );
    expect(kindBreakLine({ ...event, kind: "k".repeat(300) }).endsWith(`Kind: ${"k".repeat(120)}`)).toBe(true);
  });
});
