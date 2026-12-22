import { Engine, Store, type EndedWait, type Sampler } from "@headroom/core";
import { MeterProvider, MetricReader } from "@opentelemetry/sdk-metrics";
import { expect, it } from "vitest";
import { WAIT_CAUSE_ATTRIBUTE, WAIT_CAUSE_METRIC, WAIT_GRANTED_ATTRIBUTE, waitCauseMetrics } from "./wait-cause-metrics.ts";

class TestReader extends MetricReader {
  protected override async onShutdown(): Promise<void> {}
  protected override async onForceFlush(): Promise<void> {}
}

const sampler: Sampler = {
  memory: () => ({ totalMb: 28_000, availableMb: 2_000, commitMb: 30_000, commitLimitMb: 80_000, kernelPagedMb: 900, kernelNonpagedMb: 1000 }),
  processes: () => [],
  close: () => undefined,
};

it("counts the wait of each lease by cause at its grant or its end", async () => {
  let now = Date.UTC(2026, 11, 22);
  const reader = new TestReader();
  const provider = new MeterProvider({ readers: [reader] });
  const store = new Store(":memory:");
  const engine = new Engine({ sampler, store, sessionsDir: "/nowhere", reserveMb: 1000, now: () => now });
  try {
    const waits: EndedWait[] = [];
    engine.onWaitEnd((wait) => void waits.push(wait));
    const off = engine.onWaitEnd(waitCauseMetrics(provider.getMeter("test")));
    const request = (job: string, memory: number) => engine.request({ holder: "h", job, amounts: { memory }, ttlMs: 600_000 });
    const long = request("long", 800);
    const next = request("next", 700);
    const gone = request("gone", 900);
    engine.tick();
    now += 90_000;
    engine.release(gone.id, "stopped");
    now += 30_000;
    engine.release(long.id, "done");
    engine.tick();
    expect(engine.get(next.id)?.state).toBe("granted");
    const { resourceMetrics } = await reader.collect();
    const points = resourceMetrics.scopeMetrics
      .flatMap((scope) => scope.metrics)
      .filter((metric) => metric.descriptor.name === WAIT_CAUSE_METRIC)
      .flatMap((metric) => metric.dataPoints.map((point) => ({ value: point.value, attributes: point.attributes })));
    expect(points).toEqual([
      { value: 90, attributes: { [WAIT_CAUSE_ATTRIBUTE]: "memory", [WAIT_GRANTED_ATTRIBUTE]: false } },
      { value: 120, attributes: { [WAIT_CAUSE_ATTRIBUTE]: "memory", [WAIT_GRANTED_ATTRIBUTE]: true } },
    ]);
    // The parts of the lease in the metric are its wait in the store.
    const granted = store.lease(next.id);
    expect((granted?.grantedAt ?? 0) - (granted?.requestedAt ?? 0)).toBe(120_000);
    expect(waits.map((wait) => wait.leaseId)).toEqual([long.id, gone.id, next.id]);
    off();
  } finally {
    engine.close();
    await provider.shutdown();
  }
});
