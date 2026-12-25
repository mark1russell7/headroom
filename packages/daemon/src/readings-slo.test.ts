import { readFileSync } from "node:fs";
import { join } from "node:path";
import { captureTelemetry } from "@mark1russell7/rigor-testkit/otel";
import { MeterProvider } from "@opentelemetry/sdk-metrics";
import { afterEach, describe, expect, it } from "vitest";
import { call, startTailnetHost, TAILNET_TOKEN } from "./fixtures/tailnet-host.ts";
import { budgetLeftQuery, CALL_DURATION_METRIC, CALL_METHOD_ATTRIBUTE, CALL_STATUS_ATTRIBUTE, errorShare, GOOD_STATUS, p95Query, READINGS_SLO, sloFile } from "./readings-slo.ts";
import { TAILNET_REFUSALS_METRIC } from "./tailnet.ts";
import { startTelemetry } from "./telemetry.ts";

const stops: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const stop of stops.splice(0).reverse()) await stop();
});

/** A point of a histogram, as the reader of the capture gives it. */
interface HistogramPoint {
  readonly attributes: Readonly<Record<string, unknown>>;
  readonly value: { readonly count: number; readonly buckets: { readonly boundaries: readonly number[] } };
}

describe("the target of readings.status", () => {
  it("uses points that the daemon records: a good call, a failed call and a boundary at the target", async () => {
    const capture = captureTelemetry({ sdk: "external" });
    const telemetry = startTelemetry({ version: "0.0.0-test", spanProcessors: [], meterProvider: (resource) => new MeterProvider({ resource, readers: [capture.metricReader] }), env: {} });
    stops.push(() => telemetry.shutdown());
    let broken = false;
    const host = await startTailnetHost(
      { address: "127.0.0.1", port: 0, token: TAILNET_TOKEN },
      {
        read: (readings) => {
          if (broken) throw new Error("the status is not readable");
          return readings;
        },
      },
    );
    stops.push(host.stop);
    const url = host.tailnet?.endpoint() ?? "";
    for (let each = 0; each < 3; each++) await call(url, TAILNET_TOKEN, ["readings", "status"]);
    broken = true;
    await expect(call(url, TAILNET_TOKEN, ["readings", "status"])).rejects.toThrow();
    await expect(call(url, "a-wrong-token", ["readings", "status"])).rejects.toThrow();

    const { resourceMetrics } = await capture.metricReader.collect();
    const found = resourceMetrics.scopeMetrics.flatMap((scope) => scope.metrics);
    const points = (found.find((each) => each.descriptor.name === CALL_DURATION_METRIC)?.dataPoints ?? []) as unknown as readonly HistogramPoint[];
    const ours = points.filter((point) => point.attributes[CALL_METHOD_ATTRIBUTE] === READINGS_SLO.method);
    const count = (good: boolean): number => ours.filter((point) => (point.attributes[CALL_STATUS_ATTRIBUTE] === GOOD_STATUS) === good).reduce((sum, point) => sum + point.value.count, 0);
    // The request with a wrong token is no call of the procedure: the fault of a caller does not use the budget.
    expect([count(true), count(false)]).toEqual([3, 1]);
    expect(found.find((each) => each.descriptor.name === TAILNET_REFUSALS_METRIC)?.dataPoints[0]?.value).toBe(1);
    // The query of the 95th percentile is exact only at a boundary of the buckets.
    for (const point of ours) expect(point.value.buckets.boundaries).toContain(READINGS_SLO.p95Ms / 1000);
  });

  it("has a budget, and its queries select the points by the procedure and the status", () => {
    expect(READINGS_SLO.objective).toBeGreaterThan(0);
    expect(errorShare(READINGS_SLO)).toBe(0.005);
    expect(budgetLeftQuery()).toBe(
      `1 - (sum(increase({"rpc.server.call.duration_count", service="headroom", rpc_method="readings.status", rpc_status_code!="OK"}[72h])) or vector(0)) / (sum(increase({"rpc.server.call.duration_count", service="headroom", rpc_method="readings.status"}[72h])) * 0.005)`,
    );
    expect(p95Query()).toBe(`histogram_quantile(0.95, sum by (le) (increase({"rpc.server.call.duration_bucket", service="headroom", rpc_method="readings.status"}[72h])))`);
  });

  it("is the same in docs/data/readings-slo.json", () => {
    const file: unknown = JSON.parse(readFileSync(join(import.meta.dirname, "../../../docs/data/readings-slo.json"), "utf8"));
    expect(file).toEqual(sloFile());
  });
});
