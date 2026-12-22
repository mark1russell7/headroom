import { describe, expect, it } from "vitest";
import { Broker, type Capacity } from "./broker.ts";

const MIN = 60_000;
const cap = (availableMb: number): Capacity => ({ totalMb: 16_000, availableMb, pools: {} });

function setup(runMs: Record<string, number>) {
  let now = 1_000_000;
  let next = 0;
  const broker = new Broker({ now: () => now, newId: () => `l${++next}`, isAlive: () => true, used: () => 0, reserveMb: 1000, runMs: (lease) => runMs[lease.job] ?? null });
  const hold = (job: string, memory: number): void => {
    broker.request({ holder: "h", job, amounts: { memory }, pid: 7 });
    broker.tick(cap(8000));
  };
  const startIn = (memory: number): number | null => broker.startIn({ holder: "h", job: "asked", amounts: { memory } }, cap(8000));
  return { broker, hold, startIn, advance: (ms: number) => (now += ms) };
}

describe("the expected start of a request", () => {
  it("is 0 for a request that starts at the next tick", () => {
    expect(setup({}).startIn(4000)).toBe(0);
  });

  it("is the first expected end after which the request fits", () => {
    const { hold, startIn, advance } = setup({ short: 2 * MIN, long: 10 * MIN });
    hold("short", 2000);
    hold("long", 4000);
    advance(MIN);
    expect(startIn(3000)).toBe(MIN);
    expect(startIn(6000)).toBe(9 * MIN);
  });

  it("is unknown when a lease with no known run holds the room, and never 0 for a request that waits", () => {
    const { hold, startIn } = setup({ over: 0 });
    hold("new", 5000);
    expect(startIn(4000)).toBeNull();
    const overdue = setup({ over: 0 });
    overdue.hold("over", 5000);
    expect(overdue.startIn(4000)).toBe(1);
  });

  it("is unknown for a request that is larger than the computer, and it changes no lease", () => {
    const { broker, hold, startIn } = setup({ short: MIN });
    hold("short", 5000);
    const before = broker.leases();
    expect(startIn(40_000)).toBeNull();
    startIn(4000);
    expect(broker.leases()).toEqual(before);
  });
});
