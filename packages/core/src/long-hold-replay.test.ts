import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { LOAN_MAX_DEFAULT_MS } from "./broker.ts";
import type { GuessedStartRule } from "./guessed-start.ts";
import { HOLD_STEP_MB, LONG_HOLD_MARGIN, longHold, uncappedHold } from "./long-hold.ts";
import { HOLDS_POLICY } from "./pool.ts";
import { poolReplay, type PoolLease, type PoolMemorySample, type PoolReplayRun, type ReplayBrokerOptions, type StandingLease } from "./pool-replay.ts";
import { amountOf, PEAK_RULE, PUSH_RULE } from "./predict.ts";
import { KIND_RUNS_MIN, kindPeak, youngHold } from "./young-hold.ts";

/**
 * The replay of 2026-12-12 07:35 to 08:31 UTC (h308). Eight queued pushes waited 13 to 35 minutes, while a server and the
 * long leases of a headless driver held room that they did not use.
 *
 * The fixture has the memory samples and the leases of the history, with no names. Each row of a lease is its key, its
 * outer lease, its memory, its priority, its loan, its request, its real grant, its end (seconds after the start) and
 * its peak. The standing leases come from the store of the same time: their amounts, their use at 08:30 and their slots.
 */
interface Fixture {
  readonly start: string;
  readonly memory: readonly (readonly [number, number])[];
  readonly leases: readonly (readonly [string, string | null, number, number, number, number, number | null, number, number | null])[];
}

const fixture = JSON.parse(readFileSync(join(import.meta.dirname, "fixtures", "long-hold-replay.json"), "utf8")) as Fixture;
const START = Date.parse(fixture.start);
const STOP = START + 56 * 60_000;
const at = (seconds: number): number => START + seconds * 1000;
const hour = (h: number): number => Date.UTC(2026, 11, 12, h);
const TOTAL_MB = 28_310;
const RESERVE_MB = 2048;

const memory: PoolMemorySample[] = fixture.memory.map(([seconds, availableMb]) => ({ at: at(seconds), totalMb: TOTAL_MB, availableMb }));
const leases: PoolLease[] = fixture.leases.flatMap(([id, parent, amountMb, priority, loanMs, requested, granted, ended, peakMb]) =>
  granted === null
    ? []
    : [
        {
          id,
          job: id,
          kind: null,
          amountMb,
          peakMb,
          priority,
          loanMs: loanMs === 0 ? null : loanMs,
          requestedAt: at(requested),
          grantedAt: at(granted),
          endedAt: at(ended),
          ...(parent === null ? {} : { parent }),
        },
      ],
);
const pushes = leases.filter((lease) => lease.id.startsWith("push-"));

/** The kind of the headless workers in the replay. */
const WORKER_KIND = "headless-worker";

/**
 * The released runs of the kind of the headless workers before the grant of the young worker, from the store. Each row
 * gives the end, the peak of the job object in MB and the count of the inner leases. Each run took 60 s or more.
 *
 * The peak of a run with an inner lease has the use of its inner jobs, so it is not an own peak. The store records the
 * parent of a lease from 2026-12-11 20:41 UTC. The runs before that time show 0 inner leases, but some of them ran inner jobs.
 */
const WORKER_RUNS: readonly (readonly [string, number, number])[] = [
  ["2026-12-11T17:26:05Z", 526.41, 0], ["2026-12-11T18:02:43Z", 1691.3, 0], ["2026-12-11T18:54:35Z", 1090.87, 0],
  ["2026-12-11T18:59:56Z", 797.68, 0], ["2026-12-11T19:13:02Z", 1697.51, 0], ["2026-12-11T19:23:37Z", 1019.09, 0],
  ["2026-12-11T20:40:20Z", 903.4, 0], ["2026-12-11T20:40:20Z", 855.8, 0], ["2026-12-11T20:42:29Z", 689.24, 0],
  ["2026-12-11T20:59:19Z", 701.43, 0], ["2026-12-11T21:02:27Z", 1549.8, 5], ["2026-12-11T22:51:52Z", 1593.11, 21],
  ["2026-12-12T00:13:36Z", 1345.95, 18], ["2026-12-12T00:45:00Z", 1659.5, 7], ["2026-12-12T01:18:33Z", 1618.6, 15],
  ["2026-12-12T01:43:40Z", 1850.41, 4], ["2026-12-12T03:18:49Z", 1557.18, 10], ["2026-12-12T04:05:20Z", 2035.57, 28],
  ["2026-12-12T04:09:24Z", 1755.72, 16], ["2026-12-12T04:10:50Z", 858.98, 8], ["2026-12-12T05:15:01Z", 1026.23, 28],
  ["2026-12-12T05:31:05Z", 1828.86, 12], ["2026-12-12T05:40:37Z", 1897.02, 14], ["2026-12-12T06:13:03Z", 536.61, 0],
  ["2026-12-12T06:58:31Z", 1139.63, 14],
];
/** The time from which the store records the parent of a lease. */
const PARENTS_SINCE = Date.UTC(2026, 11, 11, 20, 41);
/** The largest own peak of the headless workers on 2026-12-12 at 10:11 UTC, in MB. Their own peaks were 530 to 800 MB. */
const OWN_PEAK_MB = 800;

/**
 * This function gives the leases of the replay with the young worker. The worker asked at 07:26:20 and waited first in
 * the queue, so the replay gives its request at the start. Its real grant came at 07:44:30, and it ran after 08:30.
 */
function leasesOf(workerMb: number): PoolLease[] {
  const worker: PoolLease = { id: "worker-a", job: "worker", kind: null, amountMb: workerMb, peakMb: 611, priority: 0, loanMs: null, requestedAt: START, grantedAt: at(570), endedAt: at(3 * 3600), parent: "driver", runKind: WORKER_KIND };
  return [worker, ...leases];
}

/** This function gives the standing leases, with the memory that the headless driver states for each worker. */
function standing(workerMb: number): StandingLease[] {
  return [
    // A server: it asked for 1024 MB, used 778 MB and peaked at 1803 MB in the hour of 07:00.
    { id: "server", job: "server", amountMb: 1024, usedMb: 778, slots: [{ start: hour(5), peak: 695 }, { start: hour(6), peak: 1043 }, { start: hour(7), peak: 1803 }], since: hour(0), grantedAt: hour(0), endedAt: Infinity },
    // The headless driver states 150 MB. Its workers are its inner leases (h290).
    { id: "driver", job: "driver", amountMb: 150, usedMb: 210, slots: [{ start: hour(5), peak: 822 }, { start: hour(6), peak: 974 }, { start: hour(7), peak: 593 }], since: hour(0), grantedAt: hour(0), endedAt: Infinity },
    { id: "worker-b", job: "worker", amountMb: 1000, usedMb: 435, slots: [{ start: hour(6), peak: 625 }, { start: hour(7), peak: 625 }], since: Date.UTC(2026, 11, 12, 6, 7, 33), grantedAt: Date.UTC(2026, 11, 12, 6, 7, 33), endedAt: Date.UTC(2026, 11, 12, 8, 9, 13), parent: "driver" },
    { id: "worker-c", job: "worker", amountMb: workerMb, usedMb: 435, slots: [{ start: hour(6), peak: 625 }, { start: hour(7), peak: 625 }], since: Date.UTC(2026, 11, 12, 6, 55, 29), grantedAt: Date.UTC(2026, 11, 12, 6, 55, 29), endedAt: Date.UTC(2026, 11, 12, 8, 13, 12), parent: "driver" },
  ];
}

const OLD_RULE: ReplayBrokerOptions = { holdRule: uncappedHold };
const NEW_RULE: ReplayBrokerOptions = {};

/** This function runs the replay with a rule of the long holds and a stated memory of each worker. */
function replay(broker: ReplayBrokerOptions, workerMb: number): PoolReplayRun {
  return poolReplay(leasesOf(workerMb), memory, { policy: HOLDS_POLICY, ramp: 0, reserveMb: RESERVE_MB, folds: [START, STOP], standing: standing(workerMb), broker, drainMs: 30 * 60_000 });
}

/** This function gives the wait of each queued push in whole minutes, in the order of the requests. */
function pushWaits(run: PoolReplayRun): number[] {
  return pushes.map((push) => {
    const wait = run.waits.find((each) => each.id === push.id);
    return wait === undefined ? Number.NaN : Math.round(wait.waitMs / 60_000);
  });
}

/** This function gives the count of the leases that did not start before the end of the drain. */
function notStarted(run: PoolReplayRun): number {
  return run.waits.filter((wait) => !wait.granted).length;
}

describe("the replay of the queued pushes of 2026-12-12 (h308)", () => {
  // The real waits of the pushes, in minutes.
  const real = pushes.map((push) => Math.round((push.grantedAt - push.requestedAt) / 60_000));

  it("has the real waits of the eight pushes", () => {
    expect(real).toEqual([35, 35, 33, 34, 28, 27, 16, 13]);
  });

  it("grants the pushes in minutes with the new rule and workers of 1000 MB, and each job keeps out of the reserve", () => {
    const run = replay(NEW_RULE, 1000);
    const waits = pushWaits(run);
    // The six pushes before 08:00 waited for the holds. They now wait 2 minutes at most.
    expect(Math.max(...waits.slice(0, 6))).toBeLessThanOrEqual(2);
    // The pushes of 3000 MB and 1600 MB at 08:02 wait for the measured memory: 4129 MB less the reserve is less than 3000 MB.
    expect(Math.max(...waits.slice(6))).toBeLessThanOrEqual(16);
    expect(notStarted(run)).toBe(0);
    expect(run.leastAvailableMb).toBeGreaterThanOrEqual(RESERVE_MB);
  });

  it("keeps the use of each standing lease below its lowered hold plus the reserve", () => {
    for (const lease of standing(1000)) {
      const peak = Math.max(lease.usedMb, ...lease.slots.map((slot) => slot.peak));
      const hold = longHold({ amount: lease.amountMb, recentPeak: peak, used: lease.usedMb, margin: LONG_HOLD_MARGIN, step: HOLD_STEP_MB, floor: null, claim: 0 });
      expect(peak, lease.id).toBeLessThanOrEqual(hold + RESERVE_MB);
    }
  });

  it("gives the long waits with the old rule, also with workers of 1000 MB (the flip)", () => {
    for (const workerMb of [2400, 1000]) {
      const run = replay(OLD_RULE, workerMb);
      // The hold of the server is 1803 x 1.25 = 2254 MB, above its stated 1024 MB. The queue does not empty in the drain.
      expect(Math.max(...pushWaits(run)), `${workerMb}`).toBeGreaterThanOrEqual(20);
      expect(notStarted(run), `${workerMb}`).toBeGreaterThan(0);
    }
  });
});

/**
 * The gate of the young hold of a known kind, with workers that state 2400 MB. The bounds are the bounds of the gate with
 * workers of 1000 MB: the six pushes before 08:00 wait 2 minutes at most, and the two pushes of 08:02 wait 16 minutes
 * at most for the measured memory.
 */
describe("the young hold of a known kind in the replay of 2026-12-12", () => {
  /** This function gives the rule with a peak of the kind of the workers. `null` is a kind with too few runs. */
  const kindRule = (peakMb: number | null): ReplayBrokerOptions => ({ kindPeakOf: (lease) => (lease.kind === WORKER_KIND ? peakMb : null) });

  it("grants the pushes in minutes with workers of 2400 MB, and each job starts and keeps out of the reserve", () => {
    const run = replay(kindRule(OWN_PEAK_MB), 2400);
    const waits = pushWaits(run);
    expect(Math.max(...waits.slice(0, 6))).toBeLessThanOrEqual(2);
    expect(Math.max(...waits.slice(6))).toBeLessThanOrEqual(16);
    expect(notStarted(run)).toBe(0);
    expect(run.leastAvailableMb).toBeGreaterThanOrEqual(RESERVE_MB);
  });

  it("keeps the use of the young worker below its hold plus the reserve", () => {
    const hold = youngHold({ amount: 2400, kindPeak: OWN_PEAK_MB, margin: LONG_HOLD_MARGIN, floor: null, claim: 0 });
    expect(hold).toBe(1000);
    const worker = leasesOf(2400).find((lease) => lease.id === "worker-a");
    expect(worker?.peakMb ?? Number.NaN).toBeLessThanOrEqual(hold + RESERVE_MB);
  });

  it("keeps the use of each lease of the replay below its hold plus the reserve", () => {
    const over = (reserveMb: number): string[] => [
      ...leasesOf(2400).filter((lease) => {
        const hold = lease.runKind === WORKER_KIND ? youngHold({ amount: lease.amountMb, kindPeak: OWN_PEAK_MB, margin: LONG_HOLD_MARGIN, floor: null, claim: 0 }) : lease.amountMb;
        return !((lease.peakMb ?? 0) <= hold + reserveMb);
      }),
      ...standing(2400).filter((lease) => {
        const peak = Math.max(lease.usedMb, ...lease.slots.map((slot) => slot.peak));
        return !(peak <= longHold({ amount: lease.amountMb, recentPeak: peak, used: lease.usedMb, margin: LONG_HOLD_MARGIN, step: HOLD_STEP_MB, floor: null, claim: 0 }) + reserveMb);
      }),
    ].map((lease) => lease.id);
    expect(leasesOf(2400).length + standing(2400).length).toBeGreaterThan(90);
    expect(over(RESERVE_MB)).toEqual([]);
    // With no reserve, the check finds the leases that passed their stated amount. The young worker is not one of them.
    expect(over(0)).toEqual(expect.arrayContaining(["push-28", "job-70", "job-74", "job-80", "inner-61"]));
    expect(over(0)).not.toContain("worker-a");
  });

  it("gives the long waits with no kind, and with a kind that has too few runs (the flip)", () => {
    for (const rule of [NEW_RULE, kindRule(null)]) expect(pushWaits(replay(rule, 2400))).toEqual([36, 35, 5, 5, 22, 27, 14, 14]);
  });

  it("keeps the long waits with the peaks of the runs from before the parent links, so the store does not take them", () => {
    // These runs have no inner lease in the store, but the largest peaks have the use of inner jobs: 1697.51 x 1.25 = 2122 MB.
    const all = kindPeak(WORKER_RUNS.filter(([, , inner]) => inner === 0).map(([, peak]) => peak));
    expect(all).toBe(1697.51);
    expect(Math.max(...pushWaits(replay(kindRule(all), 2400)).slice(0, 6))).toBe(36);
    // From the parent links to the grant, at most three runs have an own peak. So on that day, the kind had too few runs.
    const own = WORKER_RUNS.filter(([ended, , inner]) => Date.parse(ended) >= PARENTS_SINCE && inner === 0).map(([, peak]) => peak);
    expect(own).toEqual([689.24, 701.43, 536.61]);
    expect(own.length).toBeLessThan(KIND_RUNS_MIN);
    expect(kindPeak(own)).toBeNull();
  });
});

/**
 * The bound of the two pushes of 08:02 with no loan. The memory samples of 08:00 and 08:05 have 4129 MB and 4114 MB
 * available, so 2081 MB at most are above the reserve. The sample of 08:10 has 4894 MB.
 */
describe("the bound of the two pushes of 08:02 with no loan in the replay of 2026-12-12", () => {
  const LATE = ["push-55", "push-56"];
  /** This function gives the replay in which each lease states the amount of `states`, with the options of `broker`. */
  const sized = (states: (lease: PoolLease) => number, broker: ReplayBrokerOptions): PoolReplayRun => {
    const list = leasesOf(2400).map((lease) => ({ ...lease, amountMb: states(lease) }));
    return poolReplay(list, memory, { policy: HOLDS_POLICY, ramp: 0, reserveMb: RESERVE_MB, folds: [START, STOP], standing: standing(2400), broker, drainMs: 30 * 60_000 });
  };
  const workers: ReplayBrokerOptions = { kindPeakOf: (lease) => (lease.kind === WORKER_KIND ? OWN_PEAK_MB : null) };
  const lateWaits = (run: PoolReplayRun): number[] => LATE.map((id) => (run.waits.find((wait) => wait.id === id)?.waitMs ?? Number.NaN) / 1000);
  // The lease of `--mem auto` for a push at 08:02, from the peaks of the six pushes that the replay ended before it.
  const pushAuto = amountOf(pushes.slice(0, 6).map((push) => push.peakMb ?? 0), PUSH_RULE) ?? 0;

  it("cuts their waits from 13 to 8 minutes with the auto lease of the pushes and the peak of each inner job times the margin", () => {
    expect(pushAuto).toBe(1792);
    // The history has no past runs of the inner jobs. So each one states its own peak of this run times the margin of `--mem auto`.
    // A live rule knows only the peaks of past runs, so its waits can be longer.
    const auto = (lease: PoolLease): number => {
      if (LATE.includes(lease.id)) return pushAuto;
      return lease.id.startsWith("inner-") && lease.peakMb !== null ? Math.min(lease.amountMb, amountOf([lease.peakMb], PUSH_RULE) ?? lease.amountMb) : lease.amountMb;
    };
    expect(Math.min(...lateWaits(sized((lease) => lease.amountMb, workers)))).toBeGreaterThan(12 * 60);
    const run = sized(auto, workers);
    expect(Math.max(...lateWaits(run))).toBeLessThanOrEqual(8 * 60);
    expect(Math.max(...pushWaits(run).slice(0, 6))).toBeLessThanOrEqual(2);
    expect(notStarted(run)).toBe(0);
    expect(run.leastAvailableMb).toBeGreaterThanOrEqual(RESERVE_MB);
  });

  it("gives 2 minutes with no loan only with the later peak of each job and no margin, which no rule knows at the request", () => {
    const exact = (factor: number): PoolReplayRun =>
      sized((lease) => (lease.id === "worker-a" ? lease.amountMb : Math.min(lease.amountMb, (lease.peakMb ?? lease.amountMb) * factor)), {
        ...workers,
        ...(factor === 1 ? { holdMargin: () => 1, holdStepMb: 0 } : {}),
      });
    expect(Math.max(...lateWaits(exact(1)))).toBeLessThanOrEqual(120);
    // With the margin of the push leases, the first of the two waits until the memory sample of 08:10.
    expect(lateWaits(exact(PUSH_RULE.factor))[0]).toBe(440);
  });
});

/**
 * The gate of the two pushes of 08:02. They ask with `--mem auto --loan 2m`. The amount and the time limit come only from the
 * six pushes that ended before their requests. Each other job keeps the request of the history, with workers of 2400 MB.
 *
 * At 08:02:40, 2081 MB are above the reserve. The unused holds have 1327 MB of them, and a waiting inner job keeps the other
 * 754 MB. That inner job needs 1536 MB, so it cannot start before 08:05. A loan can use both parts: the young worker lends
 * the unused part of the hold of its kind, and the loan ends before the inner job can fit.
 */
describe("the two pushes of 08:02 on a loan in the replay of 2026-12-12", () => {
  const LATE = ["push-55", "push-56"];
  const run = (requests: (lease: PoolLease) => PoolLease, kindPeakMb: number | null, guessedStart: GuessedStartRule = "hold"): PoolReplayRun =>
    poolReplay(leasesOf(2400).map(requests), memory, {
      policy: HOLDS_POLICY,
      ramp: 0,
      reserveMb: RESERVE_MB,
      folds: [START, STOP],
      standing: standing(2400),
      broker: { kindPeakOf: (lease) => (lease.kind === WORKER_KIND ? kindPeakMb : null), guessedStart },
      drainMs: 30 * 60_000,
    });
  const waitsOf = (each: PoolReplayRun): Map<string, number> => new Map(each.waits.map((wait) => [wait.id, wait.waitMs / 1000]));
  const past = pushes.slice(0, 6);
  // `--mem auto` of a push takes the larger amount of the two rules.
  const peaks = past.map((push) => push.peakMb ?? Number.NaN);
  const autoMb = Math.max(amountOf(peaks, PUSH_RULE) ?? Number.NaN, amountOf(peaks, PEAK_RULE) ?? Number.NaN);
  const onLoan = (lease: PoolLease): PoolLease => (LATE.includes(lease.id) ? { ...lease, amountMb: Math.min(lease.amountMb, autoMb), loanMs: LOAN_MAX_DEFAULT_MS } : lease);
  const before = run((lease) => lease, OWN_PEAK_MB);
  const after = run(onLoan, OWN_PEAK_MB);

  it("takes the amount and the time limit of the loan only from pushes that ended before the requests", () => {
    const waits = waitsOf(after);
    const asked = Math.min(...pushes.slice(6).map((push) => push.requestedAt));
    for (const push of past) expect(push.requestedAt + (waits.get(push.id) ?? Number.NaN) * 1000 + push.endedAt - push.grantedAt, push.id).toBeLessThan(asked);
    expect(autoMb).toBe(1792);
    expect(Math.max(...past.map((push) => push.endedAt - push.grantedAt))).toBe(62_000);
    expect(62_000).toBeLessThan(LOAN_MAX_DEFAULT_MS);
  });

  it("starts the two pushes in 2 minutes, and no other lease waits longer than before", () => {
    const [old, now] = [waitsOf(before), waitsOf(after)];
    expect(pushes.map((push) => old.get(push.id))).toEqual([91, 0, 0, 17, 0, 0, 763, 770]);
    expect(pushes.map((push) => now.get(push.id))).toEqual([91, 0, 0, 17, 0, 0, 0, 22]);
    expect(Math.max(...pushes.map((push) => now.get(push.id) ?? Number.NaN))).toBeLessThanOrEqual(120);
    expect([...old].filter(([id, wait]) => !((now.get(id) ?? Number.NaN) <= wait))).toEqual([]);
    const sum = (waits: Map<string, number>): number => [...waits.values()].reduce((all, wait) => all + wait, 0);
    expect([sum(old), sum(now)]).toEqual([4512, 2899]);
  });

  it("starts each job, and leaves the reserve free at each tick of the replay", () => {
    expect(notStarted(after)).toBe(0);
    expect(after.leastAvailableMb).toBeGreaterThanOrEqual(RESERVE_MB);
    // The loans use memory that was free in the replay before.
    expect(after.leastAvailableMb).toBeLessThan(before.leastAvailableMb);
  });

  it("has only requests that hold the later peak of their job, with the reserve", () => {
    // The peaks are facts of the history, so this test does not depend on the broker. The two loans stay below their amounts.
    for (const push of pushes.slice(6)) expect(push.peakMb ?? Number.NaN, push.id).toBeLessThanOrEqual(onLoan(push).amountMb);
    for (const lease of leasesOf(2400).map(onLoan)) {
      const hold = lease.runKind === WORKER_KIND ? youngHold({ amount: lease.amountMb, kindPeak: OWN_PEAK_MB, margin: LONG_HOLD_MARGIN, floor: null, claim: 0 }) : lease.amountMb;
      expect(lease.peakMb ?? 0, lease.id).toBeLessThanOrEqual(hold + RESERVE_MB);
    }
  });

  it("gives long waits with the same requests and no kind of the workers (the flip)", () => {
    const waits = waitsOf(run(onLoan, null));
    expect(Math.min(...LATE.map((id) => waits.get(id) ?? Number.NaN))).toBeGreaterThan(12 * 60);
    expect(Math.max(...past.map((push) => waits.get(push.id) ?? Number.NaN))).toBeGreaterThan(30 * 60);
  });

  /** The requests of a live push: a known run from its past runs, a loan, or the two of them. */
  const KNOWN: Readonly<Record<string, (push: PoolLease) => PoolLease>> = {
    run: (push) => ({ ...push, runMs: 62_000 }),
    loan: (push) => ({ ...onLoan(push), loanMs: LOAN_MAX_DEFAULT_MS }),
    both: (push) => ({ ...onLoan(push), loanMs: LOAN_MAX_DEFAULT_MS, runMs: 62_000 }),
  };
  const known = (name: string, rule: GuessedStartRule): PoolReplayRun => run((lease) => (lease.id.startsWith("push-") ? (KNOWN[name]?.(lease) ?? lease) : lease), OWN_PEAK_MB, rule);
  const pushSeconds = (each: PoolReplayRun): (number | undefined)[] => {
    const waits = waitsOf(each);
    return pushes.map((push) => waits.get(push.id));
  };

  it("starts each push in 2 minutes when it has a loan and a known run, with the rule pass of a guessed start", () => {
    for (const name of ["loan", "both"]) {
      const on = known(name, "pass");
      expect(pushSeconds(on), name).toEqual([0, 1, 0, 0, 0, 0, 0, 22]);
      expect(Math.max(...pushSeconds(on).map((wait) => wait ?? Number.NaN)), name).toBeLessThanOrEqual(120);
      expect(notStarted(on), name).toBe(0);
      expect(on.leastAvailableMb, name).toBeGreaterThanOrEqual(RESERVE_MB);
    }
    // A push with a known run and no loan has the waits of a push with no known run.
    expect(pushSeconds(known("run", "pass"))).toEqual([91, 0, 0, 17, 0, 0, 763, 770]);
  });

  it("gives the pushes before 07:55 waits of 4 to 8 minutes with the rule hold (the flip)", () => {
    // The first request keeps its place after its long wait. The broker takes each job with no known run as a job that can end
    // at any time, so it expects the first request at once. A later job with a known run, or with the end of a loan, then waits.
    expect(pushSeconds(known("run", "hold"))).toEqual([407, 438, 324, 326, 0, 0, 763, 770]);
    expect(pushSeconds(known("loan", "hold"))).toEqual([407, 373, 279, 296, 0, 0, 0, 22]);
    expect(pushSeconds(known("both", "hold"))).toEqual([407, 373, 279, 296, 0, 0, 0, 22]);
  });

  it("gives no longer sum and no longer largest wait of all leases with the rule pass", () => {
    const facts = (each: PoolReplayRun): number[] => {
      const waits = [...waitsOf(each).values()];
      return [waits.reduce((all, wait) => all + wait, 0), Math.max(...waits)];
    };
    expect(["run", "loan", "both"].map((name) => facts(known(name, "hold")))).toEqual([[5710, 770], [3957, 672], [3957, 672]]);
    expect(["run", "loan", "both"].map((name) => facts(known(name, "pass")))).toEqual([[4373, 770], [2696, 672], [2696, 672]]);
  });

  it("gives the two pushes longer waits when the inner jobs ask for less, because an inner job that starts holds the room", () => {
    // An inner job lends nothing before its first 30 minutes.
    const lateOf = (amountMb: (lease: PoolLease) => number): (number | undefined)[] => {
      const waits = waitsOf(run((lease) => (lease.id.startsWith("inner-") ? { ...lease, amountMb: Math.min(lease.amountMb, amountMb(lease)) } : onLoan(lease)), OWN_PEAK_MB));
      return LATE.map((id) => waits.get(id));
    };
    // The later peak of each inner job with the margin of a job, and with the margin of a push.
    for (const rule of [PEAK_RULE, PUSH_RULE]) expect(lateOf((lease) => amountOf([lease.peakMb ?? lease.amountMb], rule) ?? lease.amountMb)).toEqual([140, 162]);
    // One amount for each inner job.
    expect(lateOf(() => 704)).toEqual([440, 448]);
  });
});
