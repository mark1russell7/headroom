import { seedOf } from "@mark1russell7/rigor-generators";
import { uniformDouble } from "@mark1russell7/rigor-testkit/arbitrary";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { Broker, type Capacity } from "./broker.ts";

const SECOND = 1000;
const MINUTE = 60_000;
const LONG_RUN_MS = 30 * MINUTE;
const TICK_MS = 2 * SECOND;
/** The end of a run, from the first job. A job that waits longer gets no grant in the run. */
const HORIZON_MS = 6 * MINUTE;

/**
 * A long service: it holds its stated amount. At its start, it uses `peakFraction` of it. Then its use falls to
 * `dropFraction` of that peak, and stays there. After 30 minutes, its hold follows its peak (h308), and it lends the part
 * of its hold that it does not use.
 */
interface Lender {
  readonly statedMb: number;
  readonly peakFraction: number;
  readonly dropFraction: number;
}

/**
 * A short job: it arrives at `atS`, and after its grant, its use grows to a part of its amount in `rampS`. It runs for
 * `runS`. A job with `loanS` can borrow for that time. The use of a job does not go above its amount: the job limit holds it.
 */
interface Job {
  readonly atS: number;
  readonly amountMb: number;
  readonly useFraction: number;
  readonly rampS: number;
  readonly runS: number;
  readonly loanS: number | null;
}

/**
 * A computer: the reserve of the gate, the long services, and a burst of jobs. The memory of the computer is the reserve,
 * the stated amounts of the services and an extra part. Thus each service gets its grant, and the jobs fill the rest.
 */
interface World {
  readonly reserveMb: number;
  readonly extraMb: number;
  readonly lenders: readonly Lender[];
  readonly jobs: readonly Job[];
}

/**
 * This function runs a world on a broker with a reserve of `brokerReserveMb`, on a simulated clock. The available memory
 * is the memory of the computer less the real use of each running job. The broker reads the use of a lease one tick late,
 * as the sampler does. After each tick, the function checks the two rules of a loan. It gives the first break, or `null`,
 * and the count of loans that the broker granted.
 *
 * - (a) The loans do not borrow more than the unused part of the holds of the long services. After a tick with a grant,
 *   the free room of the broker plus the unused holds of the long services is 0 or more.
 * - (b) A grant does not take the reserve. Each granted job can grow to its amount, and each service keeps its use. Then
 *   the available memory stays at the reserve or above it.
 */
function runWorld(world: World, brokerReserveMb: number = world.reserveMb): { broken: string | null; loans: number } {
  const T0 = 1_000_000;
  let now = T0;
  let next = 0;
  const baseMb = world.reserveMb + world.lenders.reduce((sum, lender) => sum + lender.statedMb, 0) + world.extraMb;
  const alive = new Set<number>();
  // The real use of each running lease, and the use that the broker reads: the real use at the previous tick.
  const realUse = new Map<string, () => number>();
  const reading = new Map<string, number>();
  const broker = new Broker({
    now: () => now,
    newId: () => `l${++next}`,
    isAlive: (pid) => alive.has(pid),
    used: (lease, id) => (id === "memory" ? (reading.get(lease.id) ?? null) : null),
    longRunMs: LONG_RUN_MS,
    reserveMb: brokerReserveMb,
  });
  const at = (): Capacity => {
    let used = 0;
    for (const use of realUse.values()) used += use();
    return { totalMb: baseMb + 4096, availableMb: baseMb - used, pools: {} };
  };
  const read = (): void => {
    reading.clear();
    for (const [id, use] of realUse) reading.set(id, use());
  };

  // The long services start at their peaks, then use less, and run past the long run. Thus they lend the unused parts of
  // their holds.
  let warm = true;
  const lenders = world.lenders.map((lender, index) => {
    const peakMb = Math.round(lender.statedMb * lender.peakFraction);
    const usedMb = Math.round(peakMb * lender.dropFraction);
    const lease = broker.request({ holder: "service", job: `service ${index}`, amounts: { memory: lender.statedMb }, pid: 10_000 + index });
    alive.add(10_000 + index);
    return { id: lease.id, usedMb, use: () => (warm ? peakMb : usedMb) };
  });
  // A service uses memory only after its grant. A use before the grant takes the room of its own grant.
  broker.tick(at());
  if (lenders.some((lender) => broker.get(lender.id)?.state !== "granted")) return { broken: "a long service got no grant", loans: 0 };
  for (const lender of lenders) realUse.set(lender.id, lender.use);
  read();
  broker.tick(at());
  warm = false;
  now += LONG_RUN_MS + MINUTE;
  read();
  broker.tick(at());
  if (lenders.some((lender) => broker.get(lender.id)?.state !== "granted")) return { broken: "a long service got no grant", loans: 0 };
  let loans = 0;

  const start = now;
  const jobOf = new Map<string, { job: Job; pid: number }>();
  const ends = new Map<string, number>();
  let arrived = 0;
  const order = world.jobs.map((job, index) => ({ job, index })).sort((a, b) => a.job.atS - b.job.atS || a.index - b.index);
  while (now - start <= HORIZON_MS) {
    for (; arrived < order.length && (order[arrived]?.job.atS ?? 0) * SECOND <= now - start; arrived += 1) {
      const { job, index } = order[arrived] as { job: Job; index: number };
      const lease = broker.request({
        holder: "fleet",
        job: `job ${index}`,
        amounts: { memory: job.amountMb },
        pid: index + 1,
        ...(job.loanS === null ? {} : { loanMs: job.loanS * SECOND }),
      });
      // The client of a job runs while its lease waits, so its process is alive from the request.
      alive.add(index + 1);
      jobOf.set(lease.id, { job, pid: index + 1 });
    }
    // A job that ran its time exits, and its memory comes back at once. The broker sees the exit at its next tick.
    for (const [id, end] of ends) {
      if (end > now) continue;
      alive.delete(jobOf.get(id)?.pid ?? -1);
      realUse.delete(id);
      ends.delete(id);
    }
    const capacity = at();
    let granted = false;
    for (const lease of broker.tick(capacity)) {
      const entry = jobOf.get(lease.id);
      if (entry === undefined) continue;
      if (lease.state === "granted" && !ends.has(lease.id) && !realUse.has(lease.id)) {
        granted = true;
        if (lease.loan !== undefined) loans += 1;
        const grantedAt = now;
        const finalMb = Math.round(entry.job.amountMb * entry.job.useFraction);
        alive.add(entry.pid);
        realUse.set(lease.id, () => Math.round(finalMb * Math.min(1, (now - grantedAt) / (entry.job.rampS * SECOND))));
        ends.set(lease.id, now + entry.job.runS * SECOND);
      } else if (lease.state !== "granted" && lease.state !== "waiting") {
        // The end of a loan stops the job.
        alive.delete(entry.pid);
        realUse.delete(lease.id);
        ends.delete(lease.id);
      }
    }
    const leases = broker.leases().filter((lease) => lease.state === "granted");
    // The free room counts the full hold of each granted lease, so a free room under 0 is the memory that the loans
    // borrow at this time. The recorded part of a loan is not that measure: it stays at its value of the grant until the
    // time limit, also when other jobs end and give room back.
    if (granted) {
      const unused = lenders.reduce((sum, lender) => sum + Math.max(0, (broker.holdOf(lender.id, "memory") ?? 0) - lender.usedMb), 0);
      const free = broker.free(capacity)["memory"] ?? 0;
      if (free + unused < 0) return { broken: `at ${(now - start) / SECOND} s, the loans borrow ${-free} MB, above the ${unused} MB that the services do not use`, loans };
    }
    const lenderIds = new Set(lenders.map((lender) => lender.id));
    let worstMb = baseMb;
    for (const lease of leases) worstMb -= lenderIds.has(lease.id) ? (lenders.find((lender) => lender.id === lease.id)?.usedMb ?? 0) : (lease.amounts["memory"] ?? 0);
    if (worstMb < world.reserveMb) {
      return { broken: `at ${(now - start) / SECOND} s, the granted jobs at their amounts leave ${worstMb} MB available, under the reserve of ${world.reserveMb} MB`, loans };
    }
    read();
    const waiting = broker.leases().some((lease) => lease.state === "waiting");
    if (arrived === order.length && ends.size === 0 && !waiting) break;
    now += TICK_MS;
  }
  return { broken: null, loans };
}

/**
 * The generated worlds. The reserve is 512 to 2048 MB. One to three long services hold 800 to 3000 MB each. Each uses 30
 * to 100 % of it at its start, and then 20 to 100 % of that peak.
 *
 * A burst of up to 30 jobs arrives in 2 minutes. Each job takes 100 to 1500 MB, with a real use of 0 to 100 % of the
 * amount. One job in 2 can borrow, for 5 to 60 seconds. The bursts of 2026-12-12 had 13 loans in 31 seconds.
 */
const worlds = fc.record({
  reserveMb: fc.integer({ min: 512, max: 2048 }),
  extraMb: fc.integer({ min: 0, max: 1500 }),
  lenders: fc.array(
    fc.record({ statedMb: fc.integer({ min: 800, max: 3000 }), peakFraction: uniformDouble({ min: 0.3, max: 1 }), dropFraction: uniformDouble({ min: 0.2, max: 1 }) }),
    { minLength: 1, maxLength: 3 },
  ),
  jobs: fc.array(
    fc.record({
      atS: fc.integer({ min: 0, max: 120 }),
      amountMb: fc.integer({ min: 100, max: 1500 }),
      useFraction: uniformDouble({ min: 0, max: 1 }),
      rampS: fc.integer({ min: 1, max: 20 }),
      runS: fc.integer({ min: 2, max: 60 }),
      loanS: fc.option(fc.integer({ min: 5, max: 60 }), { nil: null, freq: 2 }),
    }),
    { minLength: 1, maxLength: 30, size: "max" },
  ),
});
const SEED = seedOf("loan fits the computer");

describe("a loan grants only memory that the computer has (H219)", () => {
  it("borrows no more than the unused holds, and takes no part of the reserve, in each burst of loans", { timeout: 60_000 }, () => {
    let withLoans = 0;
    fc.assert(
      fc.property(worlds, (world) => {
        const { broken, loans } = runWorld(world);
        if (loans > 0) withLoans += 1;
        return broken === null;
      }),
      { seed: SEED, numRuns: 200 },
    );
    // The rules see loans: a gate with no loans would pass with no check.
    expect(withLoans).toBeGreaterThanOrEqual(40);
  });

  it("finds a grant that takes the reserve when the broker keeps no reserve (the flip)", { timeout: 60_000 }, () => {
    const result = fc.check(
      fc.property(worlds, (world) => runWorld(world, 0).broken === null),
      // The first failure is the flip. A shrink of the world is not necessary.
      { seed: SEED, numRuns: 200, endOnFailure: true },
    );
    expect(result.failed).toBe(true);
    const counterexample = result.counterexample?.[0];
    expect(counterexample === undefined ? null : runWorld(counterexample, 0).broken).toMatch(/under the reserve/);
  });

  it("grants a burst of loans up to the unused hold of a service, and no further", () => {
    // The fixture of 2026-11-21: one service holds 2048 MB, with a peak of 1700 MB and a use of 625 MB. Its hold stays at
    // 2048 MB, so it lends 1423 MB. The free room is 200 MB. 8 jobs of 600 MB arrive in 8 seconds, each with a loan of 10
    // seconds. Two loans fit at a time, and the loans that end at their limits stop their jobs.
    const world: World = {
      reserveMb: 2048,
      extraMb: 200,
      lenders: [{ statedMb: 2048, peakFraction: 1700 / 2048, dropFraction: 625 / 1700 }],
      jobs: Array.from({ length: 8 }, (_, index) => ({ atS: index, amountMb: 600, useFraction: 1, rampS: 2, runS: 20, loanS: 10 })),
    };
    const { broken, loans } = runWorld(world);
    expect(broken).toBeNull();
    expect(loans).toBeGreaterThanOrEqual(4);
  });
});
