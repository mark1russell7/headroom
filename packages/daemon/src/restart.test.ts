import { fakeClock, type SyncFakeClock } from "@mark1russell7/algebra/clock";
import { MeterProvider, MetricReader, type DataPoint, type Histogram } from "@opentelemetry/sdk-metrics";
import { describe, expect, it } from "vitest";
import {
  IDLE_RESTART_BOUND_MAX_MS,
  IDLE_RESTART_BOUND_MS,
  IDLE_RESTART_TRIGGER_ATTRIBUTE,
  IDLE_RESTART_WAIT_METRIC,
  IdleRestart,
  idleRestartLine,
  recordIdleRestart,
  type IdleRestartStart,
} from "./restart.ts";

interface Fixture {
  readonly idle: IdleRestart;
  readonly clock: SyncFakeClock;
  readonly starts: IdleRestartStart[];
  restarts(): number;
  setWaiting(n: number): void;
  setNow(ms: number): void;
}

function fixture(waiting: number = 0, boundMs?: number): Fixture {
  const starts: IdleRestartStart[] = [];
  let queue = waiting;
  let now = 1_000;
  // The test clock of algebra: the time moves only when the test moves it.
  const clock = fakeClock(50_000);
  const idle = new IdleRestart({ waiting: () => queue, restart: (start) => void starts.push(start), now: () => now, clock, boundMs });
  return {
    idle,
    clock,
    starts,
    restarts: () => starts.length,
    setWaiting: (n) => void (queue = n),
    setNow: (ms) => void (now = ms),
  };
}

describe("IdleRestart", () => {
  it("does nothing when no restart waits", () => {
    const { idle, restarts } = fixture();
    expect(idle.tick()).toBe(false);
    expect(restarts()).toBe(0);
  });

  it("restarts at the first tick when no lease waits", () => {
    const { idle, restarts } = fixture();
    expect(idle.ask()).toEqual({ pending: { askedAt: 1_000, boundAt: 1_000 + IDLE_RESTART_BOUND_MS }, restarting: false, waiting: 0 });
    expect(idle.tick()).toBe(true);
    expect(restarts()).toBe(1);
    expect(idle.state()).toEqual({ pending: null, restarting: true, waiting: 0 });
  });

  it("does not restart while a lease waits, and restarts when the queue is empty", () => {
    const { idle, restarts, setWaiting } = fixture(2);
    expect(idle.ask().waiting).toBe(2);
    expect(idle.tick()).toBe(false);
    expect(idle.tick()).toBe(false);
    expect(restarts()).toBe(0);
    expect(idle.pending()).toEqual({ askedAt: 1_000, boundAt: 1_000 + IDLE_RESTART_BOUND_MS });
    setWaiting(0);
    expect(idle.tick()).toBe(true);
    expect(restarts()).toBe(1);
  });

  it("cancels a restart that waits", () => {
    const { idle, restarts, setWaiting } = fixture(1);
    idle.ask();
    expect(idle.cancel().pending).toBeNull();
    setWaiting(0);
    expect(idle.tick()).toBe(false);
    expect(restarts()).toBe(0);
  });

  it("keeps the time of the first request", () => {
    const { idle, setNow } = fixture(1);
    idle.ask();
    setNow(5_000);
    expect(idle.ask().pending?.askedAt).toBe(1_000);
  });

  it("restarts one time, and ignores a request during the restart", () => {
    const { idle, restarts } = fixture();
    idle.ask();
    idle.tick();
    expect(idle.ask()).toEqual({ pending: null, restarting: true, waiting: 0 });
    expect(idle.tick()).toBe(false);
    expect(restarts()).toBe(1);
  });

  it("takes a new request after a restart that did not start", () => {
    const { idle, restarts } = fixture();
    idle.ask();
    idle.tick();
    idle.failed();
    expect(idle.ask().pending).not.toBeNull();
    expect(idle.tick()).toBe(true);
    expect(restarts()).toBe(2);
  });
});

describe("the bound of the wait for an idle queue (h297)", () => {
  it("restarts when the queue empties before the bound, with the trigger idle", () => {
    const { idle, clock, starts, setWaiting } = fixture(10);
    idle.ask();
    for (let minute = 1; minute <= 9; minute++) {
      clock.tick(60_000);
      expect(idle.tick()).toBe(false);
    }
    setWaiting(0);
    clock.tick(30_000);
    expect(idle.tick()).toBe(true);
    expect(starts).toEqual([{ trigger: "idle", waiting: 0, waitedMs: 570_000 }]);
  });

  it("restarts at the bound while leases still wait, with the trigger bound", () => {
    // 2026-12-12: 10 leases waited for memory the whole time, and the deploy waited more than 90 minutes.
    const { idle, clock, starts } = fixture(10);
    idle.ask();
    clock.tick(IDLE_RESTART_BOUND_MS - 1);
    expect(idle.tick()).toBe(false);
    expect(idle.pending()).not.toBeNull();
    clock.tick(1);
    expect(idle.tick()).toBe(true);
    expect(starts).toEqual([{ trigger: "bound", waiting: 10, waitedMs: IDLE_RESTART_BOUND_MS }]);
    expect(idle.state()).toEqual({ pending: null, restarting: true, waiting: 10 });
    clock.tick(IDLE_RESTART_BOUND_MS);
    expect(idle.tick()).toBe(false);
    expect(starts).toHaveLength(1);
  });

  it("takes the bound of the request, and of the options", () => {
    const asked = fixture(3);
    asked.idle.ask(120_000);
    expect(asked.idle.pending()).toEqual({ askedAt: 1_000, boundAt: 121_000 });
    asked.clock.tick(119_999);
    expect(asked.idle.tick()).toBe(false);
    asked.clock.tick(1);
    expect(asked.idle.tick()).toBe(true);

    const options = fixture(3, 60_000);
    options.idle.ask();
    options.clock.tick(60_000);
    expect(options.idle.tick()).toBe(true);
    expect(options.starts[0]?.trigger).toBe("bound");
  });

  it("restarts at the next tick with a bound of 0", () => {
    const { idle, starts } = fixture(4);
    idle.ask(0);
    expect(idle.tick()).toBe(true);
    expect(starts).toEqual([{ trigger: "bound", waiting: 4, waitedMs: 0 }]);
  });

  it("keeps the earlier bound of two requests", () => {
    const { idle, clock } = fixture(2);
    idle.ask(600_000);
    clock.tick(60_000);
    expect(idle.ask(900_000).pending).toEqual({ askedAt: 1_000, boundAt: 601_000 });
    expect(idle.ask(120_000).pending).toEqual({ askedAt: 1_000, boundAt: 181_000 });
    clock.tick(119_999);
    expect(idle.tick()).toBe(false);
    clock.tick(1);
    expect(idle.tick()).toBe(true);
  });

  it("counts the bound on the monotonic clock, not on the wall clock", () => {
    const { idle, setNow } = fixture(5);
    idle.ask();
    setNow(1_000 + 10 * IDLE_RESTART_BOUND_MS);
    expect(idle.tick()).toBe(false);
  });

  it("refuses a bound that is not an integer from 0 to 24 hours", () => {
    const { idle } = fixture(1);
    for (const bad of [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, IDLE_RESTART_BOUND_MAX_MS + 1]) expect(() => idle.ask(bad)).toThrow(RangeError);
    expect(idle.pending()).toBeNull();
  });
});

describe("idleRestartLine", () => {
  it("tells an idle queue", () => expect(idleRestartLine({ trigger: "idle", waiting: 0, waitedMs: 5_000 })).toBe("No lease waits, so the restart for an idle queue starts."));
  it("tells the bound, the leases that wait and their hand-off", () =>
    expect(idleRestartLine({ trigger: "bound", waiting: 10, waitedMs: 600_000 })).toBe(
      "The bound of the wait for an idle queue passed after 10 min, and 10 leases still wait. The restart starts. Each lease that waits keeps its place in the store, and each detached job that waits gets a client (h297).",
    ));
});

/** A reader that collects when the test asks. */
class TestReader extends MetricReader {
  protected override async onShutdown(): Promise<void> {}
  protected override async onForceFlush(): Promise<void> {}
}

describe("recordIdleRestart", () => {
  it("records the wait of each restart with its trigger", async () => {
    const reader = new TestReader();
    const meter = new MeterProvider({ readers: [reader] }).getMeter("test");
    recordIdleRestart({ trigger: "bound", waiting: 10, waitedMs: 600_000 }, meter);
    recordIdleRestart({ trigger: "idle", waiting: 0, waitedMs: 30_000 }, meter);
    const { resourceMetrics } = await reader.collect();
    const points: DataPoint<Histogram>[] = resourceMetrics.scopeMetrics
      .flatMap((scope) => scope.metrics)
      .filter((metric) => metric.descriptor.name === IDLE_RESTART_WAIT_METRIC)
      .flatMap((metric) => metric.dataPoints as DataPoint<Histogram>[]);
    const byTrigger = new Map(points.map((point) => [point.attributes[IDLE_RESTART_TRIGGER_ATTRIBUTE], point.value]));
    expect(byTrigger.get("bound")).toMatchObject({ count: 1, sum: 600 });
    expect(byTrigger.get("idle")).toMatchObject({ count: 1, sum: 30 });
  });
});
