import { HOLDS_POLICY, type HoldView, type PoolView } from "@headroom/core";
import { captureTelemetry } from "@mark1russell7/rigor-testkit/otel";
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
  GRANT_STATED_METRIC,
  GRANT_YOUNG_METRIC,
  grantMetrics,
  holdMetrics,
  kindBreakLine,
  kindBreakMetrics,
} from "./grant-metrics.ts";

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

  it("gives no observation after the stop or from a read that throws", async () => {
    const capture = captureTelemetry();
    grantMetrics(() => VIEW, capture.meterProvider.getMeter("stopped")).stop();
    const metrics = grantMetrics(() => {
      throw new Error("no engine");
    }, capture.meterProvider.getMeter("test"));
    expect(await capture.metricPoints()).toEqual([]);
    metrics.stop();
    await capture.shutdown();
  });
});

describe("the metrics of the long holds (h308)", () => {
  it("observes the stated memory, the holds, the lowered holds and the margin, and stops", async () => {
    const reader = new TestReader();
    const provider = new MeterProvider({ readers: [reader] });
    // 2026-12-12 08:30Z: four leases stated 4374 MB. A server and a worker held less after 30 minutes of measures.
    // h309: one of the two is a young worker on the hold of its kind.
    let view: HoldView = { statedMb: 4374, heldMb: 2883, lowered: 2, young: 1, margin: 1.25 };
    const metrics = holdMetrics(() => view, provider.getMeter("test"));
    expect(Object.fromEntries(await collect(reader))).toEqual({
      [GRANT_STATED_METRIC]: { value: 4374, attributes: {} },
      [GRANT_HELD_METRIC]: { value: 2883, attributes: {} },
      [GRANT_LOWERED_METRIC]: { value: 2, attributes: {} },
      [GRANT_HOLD_MARGIN_METRIC]: { value: 1.25, attributes: {} },
      [GRANT_YOUNG_METRIC]: { value: 1, attributes: {} },
    });
    view = { ...view, heldMb: 4374, lowered: 0 };
    expect((await collect(reader)).get(GRANT_LOWERED_METRIC)?.value).toBe(0);
    metrics.stop();
    await provider.shutdown();
  });

  it("gives no observation from a read that throws", async () => {
    const capture = captureTelemetry();
    const metrics = holdMetrics(() => {
      throw new Error("no engine");
    }, capture.meterProvider.getMeter("test"));
    expect(await capture.metricPoints()).toEqual([]);
    metrics.stop();
    await capture.shutdown();
  });
});

describe("the breaks of the young holds of a kind (h309)", () => {
  const event = { leaseId: "l1", id: "memory", kind: '["other","fleet",".",true,"claude -p --name worker-<n>"]', used: 1240.4, held: 1001.7, amount: 2400 };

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
      'The young lease l1 used 1240 MB, above the hold of its kind (1002 MB). It holds its stated 2400 MB again (h309). Kind: ["other","fleet",".",true,"claude -p --name worker-<n>"]',
    );
    expect(kindBreakLine({ ...event, kind: "k".repeat(300) }).endsWith(`Kind: ${"k".repeat(120)}`)).toBe(true);
  });
});
