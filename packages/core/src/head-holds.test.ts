import { seedOf } from "@mark1russell7/rigor-generators";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { Broker, type Capacity } from "./broker.ts";
import { HeadHolds } from "./head-holds.ts";

const MINUTE = 60_000;
const CAPACITY: Capacity = { totalMb: 16_000, availableMb: 8000, pools: {} };

describe("the record of the holds of the first request (h318)", () => {
  it("gives the length of each hold with its end", () => {
    const holds = new HeadHolds();
    const states: Record<string, string> = { a: "waiting", b: "waiting", c: "waiting" };
    const tick = (leaseId: string | null, now: number): void => holds.tick(leaseId === null ? null : { leaseId, startAt: null }, now, (id) => states[id]);
    tick("a", 0);
    tick("a", 30_000);
    expect(holds.take()).toEqual([]);
    // Another request goes first, then it starts, and then the last one leaves the queue.
    tick("b", 40_000);
    states["b"] = "granted";
    tick("c", 50_000);
    delete states["c"];
    tick(null, 70_000);
    expect(holds.take()).toEqual([
      { leaseId: "a", ms: 40_000, end: "displaced", overruns: 0 },
      { leaseId: "b", ms: 10_000, end: "granted", overruns: 0 },
      { leaseId: "c", ms: 20_000, end: "gone", overruns: 0 },
    ]);
    expect(holds.take()).toEqual([]);
  });

  it("counts each reserved start that passed while the request waited", () => {
    const holds = new HeadHolds();
    const tick = (now: number, startAt: number | null): void => holds.tick({ leaseId: "a", startAt }, now, () => "waiting");
    tick(0, 60_000);
    // An earlier or later start of a next tick does not move the promise.
    tick(15_000, 90_000);
    tick(60_000, 90_000);
    tick(75_000, 120_000);
    tick(135_000, null);
    // The time of the tick as the start is no promise: a lease with no known run can end at each time.
    tick(150_000, 150_000);
    tick(165_000, 165_000);
    holds.tick(null, 180_000, () => "granted");
    expect(holds.take()).toEqual([{ leaseId: "a", ms: 180_000, end: "granted", overruns: 2 }]);
  });

  it("gives holds that do not overlap and that fill the time with a first request (property)", () => {
    const step = fc.record({ dt: fc.integer({ min: 0, max: 60_000 }), id: fc.option(fc.constantFrom("a", "b", "c")), start: fc.option(fc.integer({ min: 0, max: 2_000_000 })) });
    fc.assert(
      fc.property(fc.array(step, { minLength: 1, maxLength: 40 }), (steps) => {
        const holds = new HeadHolds();
        let now = 0;
        let held = 0;
        let last: string | null = null;
        for (const each of steps) {
          now += each.dt;
          if (last !== null) held += each.dt;
          holds.tick(each.id === null ? null : { leaseId: each.id, startAt: each.start }, now, () => "waiting");
          last = each.id;
        }
        holds.tick(null, now, () => "waiting");
        const ended = holds.take();
        expect(ended.reduce((sum, hold) => sum + hold.ms, 0)).toBe(held);
        for (const hold of ended) expect(hold.overruns).toBeLessThanOrEqual(steps.length);
      }),
      { seed: seedOf("h318-head-holds"), numRuns: 200 },
    );
  });
});

describe("the holds of the broker (h318)", () => {
  it("gives the hold of a first request with one overrun of the lease before it", () => {
    let now = 1_000_000;
    let next = 0;
    const broker = new Broker({ now: () => now, newId: () => `l${++next}`, isAlive: () => true, used: () => 0, reserveMb: 1000, runMs: () => 5 * MINUTE, runLeftMs: () => 3 * MINUTE });
    const build = broker.request({ holder: "a", job: "build", amounts: { memory: 5000 }, pid: 7 });
    broker.tick(CAPACITY);
    const gate = broker.request({ holder: "b", job: "gate", amounts: { memory: 7000 }, pid: 8 });
    broker.tick(CAPACITY);
    // The hold starts after 1 minute of wait. The build must end at 5 minutes, and it ends at 7 minutes.
    for (const minutes of [2, 4, 6]) {
      now = 1_000_000 + minutes * MINUTE;
      broker.tick(CAPACITY);
    }
    expect(broker.takeHeadHolds()).toEqual([]);
    now = 1_000_000 + 7 * MINUTE;
    broker.release(build.id);
    broker.tick(CAPACITY);
    expect(broker.get(gate.id)?.state).toBe("granted");
    expect(broker.takeHeadHolds()).toEqual([{ leaseId: gate.id, ms: 5 * MINUTE, end: "granted", overruns: 1 }]);
  });
});
