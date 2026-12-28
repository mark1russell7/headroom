import { Broker, DEADLOCK_REASON, Engine, Store, type Capacity, type Lease, type Sampler } from "@headroom/core";
import { captureTelemetry, type TelemetryCapture } from "@mark1russell7/rigor-testkit/otel";
import { trace } from "@opentelemetry/api";
import { MeterProvider, MetricReader } from "@opentelemetry/sdk-metrics";
import { SimpleSpanProcessor } from "@opentelemetry/sdk-trace";
import type { AnyProcedure } from "@procedures/client";
import { afterEach, describe, expect, it } from "vitest";
import {
  DRAW_CHAIN_ATTRIBUTE,
  DRAW_FREE_ATTRIBUTE,
  DRAW_LENT_ATTRIBUTE,
  INNER_DEADLOCKS_METRIC,
  INNER_LENDS_METRIC,
  INNER_LENT_METRIC,
  INNER_OLDEST_WAIT_METRIC,
  INNER_PARENT_ENDS_METRIC,
  INNER_STUCK_METRIC,
  INNER_WAITING_METRIC,
  KEPT_LOANS_METRIC,
  LOANS_METRIC,
  innerMetrics,
} from "./inner-metrics.ts";
import { resourceProcedures } from "./procedures.ts";
import { LEASE_DECISION_SPAN } from "./spans.ts";
import { startTelemetry } from "./telemetry.ts";

// h243: the telemetry of the grants in a lease tree. The decision span of an inner lease has the parts of its memory. The
// metrics show the lent memory, the lends, the stuck inner leases and the cancels that end a cycle of waits.

const MINUTE = 60_000;

const sampler: Sampler = {
  memory: () => ({ totalMb: 28_000, availableMb: 3_000, commitMb: 30_000, commitLimitMb: 80_000, kernelPagedMb: 900, kernelNonpagedMb: 1000 }),
  processes: () => [],
  close: () => undefined,
};

const stops: (() => void | Promise<void>)[] = [];

afterEach(async () => {
  for (const stop of stops.splice(0).reverse()) await stop();
});

/** This function starts the context of the traces with the exporter of a capture, and stops it after the test. */
function capturedContext(): TelemetryCapture {
  const capture = captureTelemetry({ sdk: "external" });
  const context = startTelemetry({ version: "0.0.0-test", spanProcessors: [new SimpleSpanProcessor({ exporter: capture.spanExporter })], env: {} });
  stops.push(() => context.shutdown());
  return capture;
}

/** This function calls a procedure through its schema, as the daemon does with the body of a request, in the span of a caller. */
async function call<T>(procedures: readonly AnyProcedure[], path: string, input: unknown): Promise<T> {
  const procedure = procedures.find((each) => each.path.join(".") === path);
  if (procedure === undefined) throw new Error(`no procedure ${path}`);
  const parsed = (procedure.input as unknown as { parse(value: unknown): unknown }).parse(input);
  return trace.getTracer("test").startActiveSpan("caller", async (span) => {
    try {
      return (await (procedure.handler as unknown as (value: unknown, context: unknown) => Promise<T>)(parsed, {})) as T;
    } finally {
      span.end();
    }
  });
}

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

const cap = (availableMb: number): Capacity => ({ totalMb: 32_000, availableMb, pools: {} });

describe("the telemetry of a grant in a lease tree (h243)", () => {
  it("gives the decision span of an inner lease the parts of its memory from its chain, from the free room and lent", async () => {
    const capture = capturedContext();
    const engine = new Engine({ sampler, store: new Store(":memory:"), sessionsDir: "/nowhere", reserveMb: 1000 });
    stops.push(() => engine.close());
    const procedures = resourceProcedures(engine);
    // The outer lease holds 1500 MB and uses none of it. Free: 3000 - 1000 - 1500 = 500.
    const outer = await call<Lease>(procedures, "resources.lease", { holder: "worker-24", job: "claude", amounts: { memory: 1500 }, ttlMs: 600_000 });
    // The inner lease of 1800 MB takes the 1500 MB of its parent and 300 MB of the free room.
    const inner = await call<Lease>(procedures, "resources.lease", { holder: "worker-24", job: "vitest", amounts: { memory: 1800 }, ttlMs: 600_000, parent: outer.id });
    expect([outer.state, inner.state]).toEqual(["granted", "granted"]);
    expect(engine.drawOf(inner.id)).toEqual({ chainMb: 1500, freeMb: 300, lentMb: 0 });
    const decisions = new Map((await capture.spans()).filter((span) => span.name === LEASE_DECISION_SPAN).map((span) => [span.attributes["headroom.lease.id"], span.attributes]));
    expect(decisions.get(inner.id)).toMatchObject({ "headroom.lease.parent": outer.id, [DRAW_CHAIN_ATTRIBUTE]: 1500, [DRAW_FREE_ATTRIBUTE]: 300, [DRAW_LENT_ATTRIBUTE]: 0 });
    // A lease with no parent has no parts.
    expect(decisions.get(outer.id)).toMatchObject({ "headroom.lease.id": outer.id });
    expect(decisions.get(outer.id)?.[DRAW_CHAIN_ATTRIBUTE]).toBeUndefined();
  });

  it("gives the span of a raise the priority before it, and who raised", async () => {
    const capture = capturedContext();
    const engine = new Engine({ sampler, store: new Store(":memory:"), sessionsDir: "/nowhere", reserveMb: 1000 });
    stops.push(() => engine.close());
    const lease = await call<Lease>(resourceProcedures(engine), "resources.lease", { holder: "site", job: "shots", amounts: { memory: 9000 }, ttlMs: 600_000 });
    await call(resourceProcedures(engine), "resources.raise", { id: lease.id.slice(0, 8), by: "site" });
    const span = (await capture.spans()).find((each) => "headroom.lease.raised" in each.attributes);
    expect(span?.attributes).toMatchObject({ "headroom.lease.id": lease.id, "headroom.lease.priority": 100, "headroom.lease.priority_before": 0, "headroom.lease.raised": true, "headroom.lease.raised_by": "site" });
  });

  it("observes the lent memory, the lends, the stuck inner leases and the cancel that ends a cycle of waits", async () => {
    let now = 1_000_000;
    let next = 0;
    const use = new Map<string, number>();
    const b = new Broker({ now: () => now, newId: () => `l${++next}`, isAlive: () => true, used: (lease, id) => (id === "memory" ? (use.get(lease.id) ?? 0) : null), reserveMb: 1000, deadlockMs: MINUTE });
    const reader = new TestReader();
    const provider = new MeterProvider({ readers: [reader] });
    stops.push(() => provider.shutdown());
    const metrics = innerMetrics(() => ({ ...b.innerWaits(), ...b.leaseTree() }), provider.getMeter("test"));
    stops.push(() => metrics.stop());
    const [w0, w1] = [0, 1].map((i) => {
      const worker = b.request({ holder: `w${i}`, job: "claude", amounts: { memory: 1000 }, pid: 10 + i });
      use.set(worker.id, 400);
      return worker;
    }) as [Lease, Lease];
    b.tick(cap(20_000));
    // Free: 2200 - 1000 - 600 - 600 = 0. The install of the second worker can never fit.
    const install = b.request({ holder: "w1", job: "pnpm install", amounts: { memory: 5000 }, pid: 21, parent: w1.id });
    now += 1000;
    const test = b.request({ holder: "w0", job: "vitest", amounts: { memory: 1000 }, pid: 20, parent: w0.id });
    b.tick(cap(2200));
    // The test takes the 600 MB of its worker and 400 MB of the idle hold of the second worker, which waits for its install.
    expect(b.get(test.id)?.state).toBe("granted");
    expect(b.drawOf(test.id)).toEqual({ chainMb: 600, freeMb: 0, lentMb: 400 });
    expect(await collect(reader)).toEqual({
      [INNER_WAITING_METRIC]: 1,
      [INNER_OLDEST_WAIT_METRIC]: 1,
      [INNER_LENT_METRIC]: 400,
      [INNER_LENDS_METRIC]: 1,
      [INNER_STUCK_METRIC]: 1,
      [INNER_DEADLOCKS_METRIC]: 0,
      [INNER_PARENT_ENDS_METRIC]: 0,
      [LOANS_METRIC]: 0,
      [KEPT_LOANS_METRIC]: 0,
    });
    now += MINUTE + 1;
    b.tick(cap(2200));
    expect(b.get(install.id)).toMatchObject({ state: "cancelled", reason: DEADLOCK_REASON });
    expect(await collect(reader)).toMatchObject({ [INNER_WAITING_METRIC]: 0, [INNER_LENT_METRIC]: 400, [INNER_STUCK_METRIC]: 0, [INNER_DEADLOCKS_METRIC]: 1 });
    // The end of the test gives the lent room back to the second worker.
    b.release(test.id);
    expect(await collect(reader)).toMatchObject({ [INNER_LENT_METRIC]: 0, [INNER_LENDS_METRIC]: 1 });
  });

  it("counts the loans, and the loans that used the room that a waiting inner lease keeps", async () => {
    let next = 0;
    const b = new Broker({ now: () => 1_000_000, newId: () => `l${++next}`, isAlive: () => true, used: () => 0, reserveMb: 1000 });
    const reader = new TestReader();
    const provider = new MeterProvider({ readers: [reader] });
    stops.push(() => provider.shutdown());
    const metrics = innerMetrics(() => ({ ...b.innerWaits(), ...b.leaseTree() }), provider.getMeter("test"));
    stops.push(() => metrics.stop());
    const worker = b.request({ holder: "w0", job: "claude", amounts: { memory: 1000 }, pid: 10 });
    b.tick(cap(20_000));
    b.request({ holder: "w0", job: "vitest", amounts: { memory: 9000 }, pid: 20, parent: worker.id });
    b.request({ holder: "fleet", job: "git push", amounts: { memory: 500 }, pid: 21, loanMs: 60_000 });
    b.tick(cap(3000));
    expect(await collect(reader)).toMatchObject({ [INNER_WAITING_METRIC]: 1, [LOANS_METRIC]: 1, [KEPT_LOANS_METRIC]: 1 });
  });

  it("counts the inner leases that ended with their outer lease (h321)", async () => {
    let next = 0;
    const b = new Broker({ now: () => 1_000_000, newId: () => `l${++next}`, isAlive: () => true, used: () => 0, reserveMb: 1000 });
    const reader = new TestReader();
    const provider = new MeterProvider({ readers: [reader] });
    stops.push(() => provider.shutdown());
    const metrics = innerMetrics(() => ({ ...b.innerWaits(), ...b.leaseTree() }), provider.getMeter("test"));
    stops.push(() => metrics.stop());
    const worker = b.request({ holder: "w0", job: "claude", amounts: { memory: 1000 }, pid: 10 });
    b.tick(cap(20_000));
    b.request({ holder: "w0", job: "vitest", amounts: { memory: 500 }, pid: 20, parent: worker.id });
    b.request({ holder: "w0", job: "tsc", amounts: { memory: 500 }, pid: 21, parent: worker.id });
    b.tick(cap(20_000));
    expect((await collect(reader))[INNER_PARENT_ENDS_METRIC]).toBe(0);
    b.release(worker.id);
    b.tick(cap(20_000));
    expect((await collect(reader))[INNER_PARENT_ENDS_METRIC]).toBe(2);
  });

  it("gives the metrics of the lease trees to the capture of the telemetry", async () => {
    const capture = captureTelemetry();
    const metrics = innerMetrics(() => ({ waiting: 0, oldestMs: null, lentMb: 0, lends: 0, deadlocks: 0, stuck: 0 }), capture.meterProvider.getMeter("test"));
    const names = (await capture.metricPoints()).map((point) => point.name).sort();
    expect(names).toEqual([INNER_DEADLOCKS_METRIC, INNER_LENT_METRIC, INNER_LENDS_METRIC, INNER_OLDEST_WAIT_METRIC, INNER_STUCK_METRIC, INNER_WAITING_METRIC].sort());
    metrics.stop();
    await capture.shutdown();
  });
});
