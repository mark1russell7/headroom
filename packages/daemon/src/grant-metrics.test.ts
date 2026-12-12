import { HOLDS_POLICY, type PoolView } from "@headroom/core";
import { captureTelemetry } from "@mark1russell7/rigor-testkit/otel";
import { MeterProvider, MetricReader } from "@opentelemetry/sdk-metrics";
import { describe, expect, it } from "vitest";
import { GRANT_DIPS_METRIC, GRANT_HOLDS_METRIC, GRANT_MARGIN_METRIC, GRANT_MEMBERS_METRIC, GRANT_POLICY_ATTRIBUTE, grantMetrics } from "./grant-metrics.ts";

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
