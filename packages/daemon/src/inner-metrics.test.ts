import { Broker, type Capacity, type InnerWaits, type Lease } from "@headroom/core";
import { captureTelemetry } from "@mark1russell7/rigor-testkit/otel";
import { MeterProvider, MetricReader, type DataPoint, type Histogram } from "@opentelemetry/sdk-metrics";
import { describe, expect, it } from "vitest";
import { INNER_OLDEST_WAIT_METRIC, INNER_WAIT_METRIC, INNER_WAITING_METRIC, innerMetrics } from "./inner-metrics.ts";

/** A reader that collects when the test asks. */
class TestReader extends MetricReader {
  protected override async onShutdown(): Promise<void> {}
  protected override async onForceFlush(): Promise<void> {}
}

const MINUTE = 60_000;
const cap = (availableMb: number): Capacity => ({ totalMb: 32_000, availableMb, pools: {} });

/** This function gives the last value of each gauge, by name, and the points of the histogram. */
async function collect(reader: TestReader): Promise<{ values: Map<string, number>; waits: DataPoint<Histogram>[] }> {
  const { resourceMetrics } = await reader.collect();
  const values = new Map<string, number>();
  const waits: DataPoint<Histogram>[] = [];
  for (const scope of resourceMetrics.scopeMetrics) {
    for (const metric of scope.metrics) {
      if (metric.descriptor.name === INNER_WAIT_METRIC) waits.push(...(metric.dataPoints as DataPoint<Histogram>[]));
      else for (const point of metric.dataPoints) values.set(metric.descriptor.name, point.value as number);
    }
  }
  return { values, waits };
}

describe("the metrics of the inner leases (h305)", () => {
  it("observes the inner leases that wait and the longest wait, and records the wait of each inner lease one time", async () => {
    let now = 1_000_000;
    let next = 0;
    const b = new Broker({ now: () => now, newId: () => `l${++next}`, isAlive: () => true, used: (lease, id) => (id === "memory" && lease.job === "claude" ? 430 : null), reserveMb: 1000 });
    const reader = new TestReader();
    const provider = new MeterProvider({ readers: [reader] });
    const metrics = innerMetrics(() => b.innerWaits(), provider.getMeter("test"));
    const worker = b.request({ holder: "w", job: "claude", amounts: { memory: 1000 }, pid: 10 });
    b.tick(cap(8000));
    // Free: 1718 - 1000 - 570 = 148. The inner lease of 1000 waits for 3 minutes, then the memory comes back.
    const inner = b.request({ holder: "w", job: "pnpm install", amounts: { memory: 1000 }, pid: 11, parent: worker.id });
    const stranger = b.request({ holder: "x", job: "vitest", amounts: { memory: 9000 }, pid: 12 });
    metrics.changed(b.tick(cap(1718)));
    now += 3 * MINUTE;
    const waiting = await collect(reader);
    // The stranger has no parent, so it is not an inner lease.
    expect(Object.fromEntries(waiting.values)).toEqual({ [INNER_WAITING_METRIC]: 1, [INNER_OLDEST_WAIT_METRIC]: 180 });
    expect(waiting.waits).toEqual([]);
    b.renew(worker.id);
    b.renew(inner.id);
    const granted = b.tick(cap(8000));
    expect(granted.map((lease: Lease) => lease.id)).toContain(inner.id);
    metrics.changed(granted);
    // A second change of the granted lease and its end add no second wait.
    metrics.changed([b.get(inner.id) as Lease]);
    metrics.changed([b.release(inner.id) as Lease]);
    // An inner lease that ends with no grant adds its wait to its end, with its state.
    const cancelled = b.request({ holder: "w", job: "tsc", amounts: { memory: 50_000 }, pid: 13, parent: worker.id });
    now += MINUTE;
    metrics.changed([b.release(cancelled.id) as Lease]);
    const after = await collect(reader);
    expect([after.values.get(INNER_WAITING_METRIC), after.values.get(INNER_OLDEST_WAIT_METRIC)]).toEqual([0, 0]);
    expect(after.waits.map((point) => [point.attributes, point.value.count, point.value.sum])).toEqual([
      [{ "headroom.lease.state": "granted" }, 1, 180],
      [{ "headroom.lease.state": "cancelled" }, 1, 60],
    ]);
    // The stranger of 9000 MB still waits, and it is in no count of the inner leases.
    expect(b.get(stranger.id)?.state).toBe("waiting");
    metrics.stop();
    await provider.shutdown();
  });

  it("gives its metrics to the capture of the telemetry, with no observation after the stop or from a read that throws", async () => {
    const capture = captureTelemetry();
    const stopped = innerMetrics((): InnerWaits => ({ waiting: 2, oldestMs: 1000 }), capture.meterProvider.getMeter("stopped"));
    stopped.stop();
    const metrics = innerMetrics(() => {
      throw new Error("no engine");
    }, capture.meterProvider.getMeter("test"));
    const lease = { id: "i", parent: "p", state: "granted", requestedAt: 0, grantedAt: 2000, endedAt: null } as unknown as Lease;
    metrics.changed([lease, { ...lease, id: "outer", parent: undefined } as Lease]);
    const points = await capture.metricPoints();
    expect(points).toEqual([{ name: INNER_WAIT_METRIC, attributes: { "headroom.lease.state": "granted" } }]);
    metrics.stop();
    await capture.shutdown();
  });
});
