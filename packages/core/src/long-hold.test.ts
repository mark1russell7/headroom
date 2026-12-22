import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { random } from "@mark1russell7/rigor-generators";
import { describe, expect, it } from "vitest";
import { Broker, type BrokerOptions, type Capacity, type Lease } from "./broker.ts";
import { growthRatio, HOLD_GROWTHS_KEPT, HOLD_STEP_MB, holdMargin, LONG_HOLD_MARGIN, longHold, uncappedHold, type LongHoldInput } from "./long-hold.ts";
import { Store } from "./store.ts";

const MIN = 60_000;
const cap = (availableMb: number): Capacity => ({ totalMb: 28_000, availableMb, pools: {} });
const input = (fields: Partial<LongHoldInput>): LongHoldInput => ({ amount: 2400, recentPeak: 611, used: 453, margin: 1.25, step: 256, floor: null, claim: 0, ...fields });

/** This function gives a broker on a test clock, with a use for each lease. */
function brokerAt(clock: { now: number }, use: (lease: Lease) => number | null, options: BrokerOptions = {}): Broker {
  let next = 0;
  return new Broker({
    now: () => clock.now,
    newId: () => `l${++next}`,
    isAlive: () => true,
    used: (lease, id) => (id === "memory" ? use(lease) : null),
    reserveMb: 2048,
    ...options,
  });
}

/** This function steps the clock one minute at a time and ticks, for a count of minutes. */
function run(broker: Broker, clock: { now: number }, minutes: number, availableMb: number): void {
  for (let minute = 0; minute < minutes; minute++) {
    clock.now += MIN;
    broker.tick(cap(availableMb));
  }
}

describe("longHold (h308)", () => {
  it("gives the recent peak times the margin when that is the most", () => {
    expect(longHold(input({ recentPeak: 1000, used: 500 }))).toBe(1250);
  });

  it("gives the use plus the step for a small job", () => {
    // 2026-12-12 08:30Z: a headless worker stated 2400 MB, peaked at 611 MB and used 453 MB.
    expect(longHold(input({}))).toBeCloseTo(763.75);
    expect(longHold(input({ recentPeak: 100, used: 80 }))).toBe(80 + 256);
  });

  it("is never above the stated amount", () => {
    // 2026-12-12: a server stated 1024 MB and peaked at 1803 MB. H187 held 2254 MB for it.
    expect(longHold(input({ amount: 1024, recentPeak: 1803, used: 778 }))).toBe(1024);
    expect(uncappedHold(input({ amount: 1024, recentPeak: 1803, used: 778 }))).toBeCloseTo(2253.75);
  });

  it("is never below the floor of the command or the claim, up to the stated amount", () => {
    expect(longHold(input({ floor: 1500 }))).toBe(1500);
    expect(longHold(input({ floor: 3000 }))).toBe(2400);
    expect(longHold(input({ claim: 1800 }))).toBe(1800);
  });

  it("keeps each bound for seeded draws of the inputs", () => {
    for (let seed = 1; seed <= 400; seed++) {
      const draw = random(`h308-hold-${seed}`);
      const amount = draw.int(0, 8000);
      const fields = {
        amount,
        recentPeak: draw.int(0, 8000),
        used: draw.int(0, 8000),
        margin: 1 + draw.next(),
        step: draw.int(0, 512),
        floor: draw.next() < 0.3 ? null : draw.int(0, 8000),
        claim: draw.next() < 0.7 ? 0 : draw.int(0, amount),
      };
      const hold = longHold(fields);
      const why = `seed ${draw.seed}: ${JSON.stringify(fields)} gives ${hold}`;
      expect(hold, why).toBeLessThanOrEqual(fields.amount);
      expect(hold, why).toBeGreaterThanOrEqual(Math.min(fields.amount, fields.used + fields.step));
      expect(hold, why).toBeGreaterThanOrEqual(Math.min(fields.amount, fields.recentPeak * fields.margin));
      expect(hold, why).toBeGreaterThanOrEqual(Math.min(fields.amount, fields.floor ?? 0));
      expect(hold, why).toBeGreaterThanOrEqual(fields.claim);
      // A larger use never gives a smaller hold.
      expect(longHold({ ...fields, used: fields.used + draw.int(0, 500) }), why).toBeGreaterThanOrEqual(hold);
      // The old rule holds at least as much as the new rule with the same margin, when the step and the floor are 0.
      expect(uncappedHold({ ...fields, margin: LONG_HOLD_MARGIN }), why).toBeGreaterThanOrEqual(longHold({ ...fields, margin: LONG_HOLD_MARGIN, step: 0, floor: null }));
    }
  });
});

describe("growthRatio and holdMargin (h308)", () => {
  it("gives the use over the recent peak, rounded up to 0.01, and no growth with no peak", () => {
    expect(growthRatio(1803, 1043)).toBe(1.73);
    expect(growthRatio(500, 500)).toBe(1);
    expect(growthRatio(300, 0)).toBeNull();
  });

  it("gives the fallback below 72 growths, and the upper bound of the p95 interval from 72 growths", () => {
    expect(holdMargin([])).toBe(LONG_HOLD_MARGIN);
    expect(holdMargin(Array.from({ length: 71 }, () => 1.1))).toBe(LONG_HOLD_MARGIN);
    // With 72 values, the upper bound of p95 at the level 0.95 is the largest value.
    const growths = Array.from({ length: 72 }, (_, index) => 1 + index / 100);
    expect(holdMargin(growths)).toBe(1.71);
    // A margin is at least 1, so a hold is never below the recent peak.
    expect(holdMargin(Array.from({ length: 100 }, () => 0.8))).toBe(1);
  });

  it("lowers the margin when the long leases grow less", () => {
    const steady = Array.from({ length: 200 }, (_, index) => 1 + (index % 10) / 100);
    expect(holdMargin(steady)).toBe(1.09);
    expect(holdMargin(steady)).toBeLessThan(LONG_HOLD_MARGIN);
  });
});

describe("the hold of a long lease in the broker (h308)", () => {
  it("lowers the hold of a long lease to its use plus the step, and keeps a young lease at its stated amount", () => {
    const clock = { now: 0 };
    const broker = brokerAt(clock, () => 453, { holdStepMb: 200 });
    const lease = broker.request({ holder: "worker", job: "worker-22", amounts: { memory: 2400 }, pid: 5 });
    broker.tick(cap(12_000));
    run(broker, clock, 29, 12_000);
    expect(broker.holdOf(lease.id, "memory")).toBe(2400);
    run(broker, clock, 2, 12_000);
    expect(broker.holdOf(lease.id, "memory")).toBe(453 + 200);
    expect(broker.free(cap(12_000))["memory"]).toBe(12_000 - 2048 - 200);
    expect(broker.holds()).toEqual({ statedMb: 2400, heldMb: 453 + 200, lowered: 1, young: 0, shortWindows: 0, margin: LONG_HOLD_MARGIN });
    // With the default step, the peak times the margin is the most.
    const plain = brokerAt(clock, () => 453);
    const other = plain.request({ holder: "worker", job: "worker-22", amounts: { memory: 2400 }, pid: 6 });
    plain.tick(cap(12_000));
    run(plain, clock, 31, 12_000);
    expect(plain.holdOf(other.id, "memory")).toBe(Math.max(453 * LONG_HOLD_MARGIN, 453 + HOLD_STEP_MB));
  });

  it("sums the stated and the held memory of a claim on one base, so the held sum is never above the stated sum", () => {
    const clock = { now: 0 };
    const broker = brokerAt(clock, () => 453);
    // `headroom run --mem 1g --claim 3g`: the lease takes its claim of 3072 MB at its grant.
    broker.request({ holder: "worker", job: "suite", amounts: { memory: 1024 }, claim: 3072, pid: 5 });
    broker.tick(cap(12_000));
    expect(broker.holds()).toEqual({ statedMb: 3072, heldMb: 3072, lowered: 0, young: 0, shortWindows: 0, margin: LONG_HOLD_MARGIN });
    // A long lease keeps its claim, and a worker beside it holds less than its stated amount.
    broker.request({ holder: "worker", job: "worker-22", amounts: { memory: 2400 }, pid: 6 });
    run(broker, clock, 32, 12_000);
    const view = broker.holds();
    expect(view).toEqual({ statedMb: 3072 + 2400, heldMb: 3072 + 453 * LONG_HOLD_MARGIN, lowered: 1, young: 0, shortWindows: 0, margin: LONG_HOLD_MARGIN });
    expect(view.heldMb).toBeLessThanOrEqual(view.statedMb);
  });

  it("counts a lease with a claim and no memory amount in the sums, and no lease without memory", () => {
    const broker = brokerAt({ now: 0 }, () => null);
    broker.request({ holder: "worker", job: "suite", amounts: { cpu: 2 }, claim: 3072, pid: 5 });
    broker.request({ holder: "worker", job: "lint", amounts: { cpu: 1 }, pid: 6 });
    broker.tick({ ...cap(12_000), pools: { cpu: 8 } });
    expect(broker.leases().filter((lease) => lease.state === "granted")).toHaveLength(2);
    expect(broker.holds()).toEqual({ statedMb: 3072, heldMb: 3072, lowered: 0, young: 0, shortWindows: 0, margin: LONG_HOLD_MARGIN });
  });

  it("caps the hold at the stated amount, and the old rule holds more", () => {
    const clock = { now: 0 };
    let used = 1803;
    const capped = brokerAt(clock, () => used);
    const uncapped = brokerAt(clock, () => used, { holdRule: uncappedHold });
    const a = capped.request({ holder: "server", job: "server", amounts: { memory: 1024 }, pid: 5 });
    const b = uncapped.request({ holder: "server", job: "server", amounts: { memory: 1024 }, pid: 5 });
    // The first tick grants the lease, and the next 31 ticks measure it for 30 minutes.
    for (let minute = 0; minute < 32; minute++) {
      if (minute === 5) used = 778;
      clock.now += MIN;
      capped.tick(cap(12_000));
      uncapped.tick(cap(12_000));
    }
    expect(capped.holdOf(a.id, "memory")).toBe(1024);
    expect(uncapped.holdOf(b.id, "memory")).toBeCloseTo(2253.75);
    expect((capped.free(cap(12_000))["memory"] ?? 0) - (uncapped.free(cap(12_000))["memory"] ?? 0)).toBeCloseTo(2253.75 - 1024);
  });

  it("keeps the hold at the floor of the command", () => {
    const clock = { now: 0 };
    const broker = brokerAt(clock, () => 453, { floorOf: () => 1500 });
    const lease = broker.request({ holder: "worker", job: "build", amounts: { memory: 2400 }, pid: 5 });
    broker.tick(cap(12_000));
    run(broker, clock, 31, 12_000);
    expect(broker.holdOf(lease.id, "memory")).toBe(1500);
  });

  it("gives the stated hold again at once when the use rises above the lowered hold, for a new long run", () => {
    const clock = { now: 0 };
    let used = 453;
    const broker = brokerAt(clock, () => used);
    const lease = broker.request({ holder: "worker", job: "worker-22", amounts: { memory: 2400 }, pid: 5 });
    broker.tick(cap(12_000));
    run(broker, clock, 31, 12_000);
    expect(broker.holdOf(lease.id, "memory")).toBe(453 * LONG_HOLD_MARGIN);
    used = 1500;
    run(broker, clock, 1, 12_000);
    expect(broker.holdOf(lease.id, "memory")).toBe(2400);
    run(broker, clock, 29, 12_000);
    expect(broker.holdOf(lease.id, "memory")).toBe(2400);
    run(broker, clock, 1, 12_000);
    expect(broker.holdOf(lease.id, "memory")).toBe(1500 * LONG_HOLD_MARGIN);
  });

  it("gives the largest growth after the long mark at the end of the lease", () => {
    const clock = { now: 0 };
    let used = 400;
    const broker = brokerAt(clock, () => used);
    const lease = broker.request({ holder: "worker", job: "worker-22", amounts: { memory: 2400 }, pid: 5 });
    broker.tick(cap(12_000));
    run(broker, clock, 31, 12_000);
    used = 480;
    run(broker, clock, 1, 12_000);
    used = 300;
    run(broker, clock, 1, 12_000);
    broker.takePeaks();
    broker.release(lease.id);
    broker.tick(cap(12_000));
    expect(broker.takePeaks().growths).toEqual([{ leaseId: lease.id, id: "memory", growth: 1.2 }]);
  });
});

describe("the growths in the store (h308)", () => {
  it("keeps the growth of a granted lease over a restart, and the growths of the ended leases for the margin", () => {
    const store = new Store(join(mkdtempSync(join(tmpdir(), "headroom-h308-")), "growths.db"));
    try {
      store.saveLease({ id: "a", holder: "worker", job: "build", amounts: { memory: 2400 }, priority: 0, pid: 5, ttlMs: 60_000, state: "granted", requestedAt: 1, grantedAt: 1, endedAt: null, heartbeatAt: 1, reason: null, peakMb: null });
      store.saveLeasePeaks({ saved: [{ leaseId: "a", id: "memory", peak: 611, since: 1, slots: [{ start: 0, peak: 611 }], growth: 1.2 }], dropped: [] });
      expect(store.leasePeaks()).toEqual([{ leaseId: "a", id: "memory", peak: 611, since: 1, slots: [{ start: 0, peak: 611 }], growth: 1.2 }]);
      store.saveLeasePeaks({ saved: [], dropped: [], growths: [{ leaseId: "b", id: "memory", growth: 1.4 }] }, 10);
      store.saveLeasePeaks({ saved: [], dropped: [], growths: [{ leaseId: "c", id: "memory", growth: 1.1 }] }, 20);
      expect(store.holdGrowths("memory")).toEqual([1.1, 1.4]);
      expect(store.holdGrowths("disk")).toEqual([]);
    } finally {
      store.close();
    }
  });

  it("keeps at most the last 500 growths of each resource after a prune, and none before the time of the leases", () => {
    const store = new Store(":memory:");
    try {
      const end = (id: string, resource: string, at: number): void =>
        store.saveLeasePeaks({ saved: [], dropped: [], growths: [{ leaseId: id, id: resource, growth: 1 + at / 10_000 }] }, at);
      for (let at = 1; at <= HOLD_GROWTHS_KEPT + 40; at += 1) end(`m${at}`, "memory", at);
      for (let at = 1; at <= 30; at += 1) end(`d${at}`, "disk:C:", at);
      const all = Number.MAX_SAFE_INTEGER;
      // The prune time is before each row, so only the count of each resource removes rows.
      store.prune(0);
      expect(store.holdGrowths("memory", all)).toHaveLength(HOLD_GROWTHS_KEPT);
      expect(store.holdGrowths("memory", all).at(-1)).toBeCloseTo(1 + 41 / 10_000);
      expect(store.holdGrowths("disk:C:", all)).toHaveLength(30);
      // The second time is the time of the leases. The samples of the memory go before the first time, the growths do not.
      store.prune(1000, 21);
      expect(store.holdGrowths("memory", all)).toHaveLength(HOLD_GROWTHS_KEPT);
      expect(store.holdGrowths("disk:C:", all)).toHaveLength(10);
    } finally {
      store.close();
    }
  });
});
