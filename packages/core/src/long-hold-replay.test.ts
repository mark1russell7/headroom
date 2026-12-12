import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { HOLD_STEP_MB, LONG_HOLD_MARGIN, longHold, uncappedHold } from "./long-hold.ts";
import { HOLDS_POLICY } from "./pool.ts";
import { poolReplay, type PoolLease, type PoolMemorySample, type PoolReplayRun, type ReplayBrokerOptions, type StandingLease } from "./pool-replay.ts";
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

/** The kind of the headless workers (h309): the command of their key with no variable arguments, as the store gives it. */
const WORKER_KIND =
  '["other","fleet",".",true,"claude -p --output-format stream-json --verbose --include-hook-events --permission-mode auto --permission-prompts none --session-id <id> --name worker-<n> --model opus --effort high --max-turns <n> --strict-mcp-config --mcp-config <abs>/.mcp.json"]';

/**
 * The released runs of the kind of the headless workers, from the store (h309). They are from 2026-12-11 to the end of the
 * replay. Each row gives the end, the peak of the job object in MB and the count of the inner leases. Each run took 60 s or more.
 *
 * The peak of a run with an inner lease has the use of its inner jobs, so it is not an own peak. The fill of step 17
 * does not take it, and the replay does not take it. The parent links started at 2026-12-11 20:41 UTC. The runs before
 * then show 0 inner leases, but some of them ran inner jobs, so their peaks are above their own peaks.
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
  ["2026-12-12T06:58:31Z", 1139.63, 14], ["2026-12-12T08:09:13Z", 1231.09, 20], ["2026-12-12T08:13:12Z", 1821.49, 22],
];

/**
 * This function gives the peak of the kind of the workers at a grant (h309). It takes only the runs that ended before the
 * grant and had no inner lease, so the replay does not look ahead.
 */
function workerPeakAt(grantedAt: number): number | null {
  return kindPeak(WORKER_RUNS.filter(([ended, , inner]) => Date.parse(ended) < grantedAt && inner === 0).map(([, peak]) => peak));
}

/**
 * This function gives the leases of the replay with the young worker. The worker asked at 07:26:20 and waited first in
 * the queue, so the replay gives its request at the start. Its real grant came at 07:44:30, and it ran after 08:30.
 */
function leasesOf(workerMb: number): PoolLease[] {
  // h309: the worker has the kind of the headless workers.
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

describe("the young hold of a known kind in the replay of 2026-12-12 (h309)", () => {
  // h309: the young lease of a known kind holds the peak of its kind times the margin from its first measure. The peak
  // of the kind comes only from the runs that ended before the grant.
  const KIND_RULE: ReplayBrokerOptions = {
    kindPeakOf: (lease) => (lease.kind === WORKER_KIND && lease.grantedAt !== null ? workerPeakAt(lease.grantedAt) : null),
  };
  const GRANT = Date.UTC(2026, 11, 12, 7, 44, 30);

  it("has no peak of the kind before five runs, and 11 runs with no inner lease before the grant of the young worker", () => {
    // The cold start: at 19:00 UTC of 2026-12-11 the kind had four runs, so a young worker held its stated amount.
    expect(workerPeakAt(Date.UTC(2026, 11, 11, 19))).toBeNull();
    expect(WORKER_RUNS.filter(([ended, , inner]) => Date.parse(ended) < Date.UTC(2026, 11, 11, 19) && inner === 0)).toHaveLength(KIND_RUNS_MIN - 1);
    expect(WORKER_RUNS.filter(([ended, , inner]) => Date.parse(ended) < GRANT && inner === 0)).toHaveLength(11);
    // With 11 runs, the 95th percentile is the largest peak. The hold is 1697.51 x 1.25 MB, 278 MB below the stated 2400 MB.
    expect(workerPeakAt(GRANT)).toBe(1697.51);
    expect(workerPeakAt(STOP)).toBe(1697.51);
    expect(youngHold({ amount: 2400, kindPeak: 1697.51, margin: LONG_HOLD_MARGIN, floor: null, claim: 0 })).toBeCloseTo(2121.89);
  });

  it("does not cut the waits of the pushes on this day: the measured waits, with each job out of the reserve", () => {
    const run = replay(KIND_RULE, 2400);
    // Measured: the hold of 2122 MB is too high to let the pushes in. The first six pushes wait up to 39 minutes, so
    // the gate of 2 minutes is not met. The fifth push starts at once, and the order of the grants moves the others.
    expect(pushWaits(run)).toEqual([39, 39, 5, 5, 0, 30, 17, 17]);
    expect(notStarted(run)).toBe(0);
    expect(run.leastAvailableMb).toBeGreaterThanOrEqual(RESERVE_MB);
  });

  it("keeps the use of the young worker below its hold, so it does not go over its hold plus the reserve", () => {
    const hold = youngHold({ amount: 2400, kindPeak: workerPeakAt(GRANT) ?? 0, margin: LONG_HOLD_MARGIN, floor: null, claim: 0 });
    expect(611).toBeLessThanOrEqual(hold);
  });

  it("gives the long waits with workers of 2400 MB and no kind (the flip)", () => {
    expect(pushWaits(replay(NEW_RULE, 2400))).toEqual([36, 35, 5, 5, 22, 27, 14, 14]);
  });
});
