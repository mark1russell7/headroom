import { captureTelemetry } from "@mark1russell7/rigor-testkit/otel";
import { NO_NIGHT, type NetworkCost, type NightState } from "@headroom/core";
import { describe, expect, it } from "vitest";
import { CONDITION_ATTRIBUTE, CONDITION_WAITS_METRIC, conditionMetrics, NETWORK_METERED_METRIC, NETWORK_ONLINE_METRIC, NIGHT_METRIC, GRID_METRIC } from "./condition-metrics.ts";

describe("the metrics of the conditions (H39)", () => {
  it("gives the waiting leases of each condition and the state of the network, and no value for an unknown state", async () => {
    const capture = captureTelemetry();
    let network: NetworkCost | null = { online: true, metered: null };
    let night: NightState = NO_NIGHT;
    const started = conditionMetrics({ conditionWaits: () => new Map([["unmetered", 2], ["ac", 0]]), networkCost: () => network, nightNow: () => night, gridNow: () => (network?.metered === true ? { gramsPerKwh: 251, rank: 0.4 } : null) }, capture.meterProvider.getMeter("test"));
    const read = async (): Promise<Record<string, unknown>> => {
      const { resourceMetrics } = await capture.metricReader.collect();
      const points = resourceMetrics.scopeMetrics.flatMap((scope) => scope.metrics.flatMap((metric) => metric.dataPoints.map((point) => [`${metric.descriptor.name} ${String(point.attributes[CONDITION_ATTRIBUTE] ?? "")}`.trim(), point.value] as const)));
      return Object.fromEntries(points);
    };
    expect(await read()).toEqual({ [`${CONDITION_WAITS_METRIC} unmetered`]: 2, [`${CONDITION_WAITS_METRIC} ac`]: 0, [NETWORK_ONLINE_METRIC]: 1 });
    network = { online: false, metered: true };
    night = { hours: "22:00-07:00", active: true, nextAt: null };
    expect(await read()).toMatchObject({ [NETWORK_ONLINE_METRIC]: 0, [NETWORK_METERED_METRIC]: 1, [NIGHT_METRIC]: 1, [GRID_METRIC]: 251 });
    started.stop();
  });
});
