import { fakeClock } from "@mark1russell7/service/testing";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { periodSchedule, startLoop } from "./loops.ts";

/** This function lets the settles of the rounds run. */
const settle = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

describe("a background loop", () => {
  it("makes its first round after one period, and then one round each period", async () => {
    const clock = fakeClock();
    const at: number[] = [];
    const running = startLoop({ name: "test", everyMs: 100, clock }, () => void at.push(clock.now()));
    const start = clock.now();
    for (let step = 0; step < 7; step += 1) {
      clock.advance(50);
      await settle();
    }
    expect(at.map((time) => time - start)).toEqual([100, 200, 300]);
    running.stop();
  });

  it("does not start a round while the last round is open, and the grid does not move", async () => {
    await fc.assert(
      fc.asyncProperty(fc.integer({ min: 1, max: 45 }), async (steps) => {
        const clock = fakeClock();
        const start = clock.now();
        let open = 0;
        const starts: number[] = [];
        const running = startLoop({ name: "test", everyMs: 100, clock }, async () => {
          open += 1;
          expect(open).toBe(1);
          starts.push(clock.now() - start);
          await new Promise<void>((resolve) => void clock.after(steps * 10, resolve));
          open -= 1;
        });
        for (let step = 0; step < 100; step += 1) {
          clock.advance(10);
          await settle();
        }
        running.stop();
        expect(starts.length).toBeGreaterThan(1);
        expect(starts.every((time) => time % 100 === 0)).toBe(true);
      }),
      { numRuns: 15 },
    );
  });

  it("goes on after a round that fails, and gives each error to the reader", async () => {
    const clock = fakeClock();
    const errors: unknown[] = [];
    let rounds = 0;
    const running = startLoop({ name: "test", everyMs: 100, firstMs: 0, clock, onError: (error) => errors.push(error) }, () => {
      rounds += 1;
      if (rounds === 2) throw new Error("the store is closed");
    });
    for (let step = 0; step < 4; step += 1) {
      await settle();
      clock.advance(100);
    }
    await settle();
    expect(rounds).toBeGreaterThanOrEqual(4);
    expect(errors).toEqual([new Error("the store is closed")]);
    running.stop();
  });

  it("makes a round at once at a wake, and none after the stop", async () => {
    const clock = fakeClock();
    let rounds = 0;
    const running = startLoop({ name: "test", everyMs: 1000, clock }, () => void (rounds += 1));
    running.wake();
    clock.advance(0);
    await settle();
    expect(rounds).toBe(1);
    running.stop();
    running.stop();
    running.wake();
    clock.advance(5000);
    await settle();
    expect(rounds).toBe(1);
  });

  it("has a timer that lets the process end, unless the caller holds it", () => {
    expect(periodSchedule({ everyMs: 5 })).toMatchObject({ from: "start", hold: false, overlap: "skip", lanes: 1, jitter: 0, backoff: null });
    expect(periodSchedule({ everyMs: 5, from: "end", hold: true })).toMatchObject({ from: "end", hold: true });
  });
});
