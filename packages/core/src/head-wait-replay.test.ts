import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { HEAD_WAIT_DEFAULT_MS } from "./broker.ts";
import { HOLDS_POLICY } from "./pool.ts";
import { poolReplay, type PoolLease, type PoolMemorySample, type PoolReplayRun, type StandingLease } from "./pool-replay.ts";

/**
 * The replay gates of the head wait (h316). The replay is the queue of 2026-12-12 07:35 to 08:31 UTC (h308): 85 leases and
 * 8 queued pushes. Each lease has its expected run at its request, as the run ladder of the engine gave it.
 *
 * - `long-hold-replay.json` has the memory samples and the leases of the history, with no names (h308).
 * - `head-wait-runs.json` has the expected run of each lease: the run of its real lease in the store at its request
 *   (`lease_keys.predicted_ms`). The workers get the 95th percentile of the last 25 runs of their command. The server and
 *   the driver run for days, so they have no end. 28 of the 85 leases ran past their expected run, by up to 8.1 minutes.
 *   The replay keeps the real run of each lease, so these overruns are in it.
 */
interface Fixture {
  readonly start: string;
  readonly memory: readonly (readonly [number, number])[];
  readonly leases: readonly (readonly [string, string | null, number, number, number, number, number | null, number, number | null])[];
}

interface Runs {
  readonly workerMs: number;
  readonly endless: readonly string[];
  readonly runs: Readonly<Record<string, number | null>>;
}

const fixture = JSON.parse(readFileSync(join(import.meta.dirname, "fixtures", "long-hold-replay.json"), "utf8")) as Fixture;
const runs = JSON.parse(readFileSync(join(import.meta.dirname, "fixtures", "head-wait-runs.json"), "utf8")) as Runs;
const START = Date.parse(fixture.start);
const STOP = START + 56 * 60_000;
const MINUTE = 60_000;
const OLD_HEAD_WAIT_MS = 10 * MINUTE;
const at = (seconds: number): number => START + seconds * 1000;
const hour = (h: number): number => Date.UTC(2026, 11, 12, h);
const WORKER_MB = 2400;

const memory: PoolMemorySample[] = fixture.memory.map(([seconds, availableMb]) => ({ at: at(seconds), totalMb: 28_310, availableMb }));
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
          runMs: runs.runs[id] ?? null,
          ...(parent === null ? {} : { parent }),
        },
      ],
);
const pushes = leases.filter((lease) => lease.id.startsWith("push-"));
// The young worker asked at 07:26:20 and waited first in the queue, so the replay gives its request at the start (h308).
const worker: PoolLease = { id: "worker-a", job: "worker", kind: null, amountMb: WORKER_MB, peakMb: 611, priority: 0, loanMs: null, requestedAt: START, grantedAt: at(570), endedAt: at(3 * 3600), parent: "driver", runMs: runs.workerMs, runKind: "worker" };
const endless = (id: string): number | null => (runs.endless.includes(id) ? Number.POSITIVE_INFINITY : null);
const standing: StandingLease[] = [
  { id: "server", job: "server", amountMb: 1024, usedMb: 778, slots: [{ start: hour(5), peak: 695 }, { start: hour(6), peak: 1043 }, { start: hour(7), peak: 1803 }], since: hour(0), grantedAt: hour(0), endedAt: Infinity, runMs: endless("server") },
  { id: "driver", job: "driver", amountMb: 150, usedMb: 210, slots: [{ start: hour(5), peak: 822 }, { start: hour(6), peak: 974 }, { start: hour(7), peak: 593 }], since: hour(0), grantedAt: hour(0), endedAt: Infinity, runMs: endless("driver") },
  { id: "worker-b", job: "worker", amountMb: 1000, usedMb: 435, slots: [{ start: hour(6), peak: 625 }, { start: hour(7), peak: 625 }], since: Date.UTC(2026, 11, 12, 6, 7, 33), grantedAt: Date.UTC(2026, 11, 12, 6, 7, 33), endedAt: Date.UTC(2026, 11, 12, 8, 9, 13), parent: "driver", runMs: runs.workerMs },
  { id: "worker-c", job: "worker", amountMb: WORKER_MB, usedMb: 435, slots: [{ start: hour(6), peak: 625 }, { start: hour(7), peak: 625 }], since: Date.UTC(2026, 11, 12, 6, 55, 29), grantedAt: Date.UTC(2026, 11, 12, 6, 55, 29), endedAt: Date.UTC(2026, 11, 12, 8, 13, 12), parent: "driver", runMs: runs.workerMs },
];

/** This function runs the replay with a head wait, and with the peak of the kind of the young worker. `null` is no known kind. */
function replay(headWaitMs: number, kindPeakMb: number | null = null): PoolReplayRun {
  const kindPeakOf = (lease: { readonly kind?: string | undefined }): number | null => (lease.kind === "worker" ? kindPeakMb : null);
  return poolReplay([worker, ...leases], memory, { policy: HOLDS_POLICY, ramp: 0, reserveMb: 2048, folds: [START, STOP], standing, broker: { headWaitMs, kindPeakOf }, drainMs: 30 * MINUTE });
}

/** A wait in minutes, to 0.1 minute. */
const minutes = (ms: number): number => Math.round(ms / 6000) / 10;

/** The measures of the gates: the sum of the waits of the pushes, the wait of the largest lease and the longest wait. */
function measures(run: PoolReplayRun): { pushSum: number; largest: number; longest: number; notStarted: number } {
  const amountOf = new Map([worker, ...leases].map((lease) => [lease.id, lease.amountMb]));
  const largestMb = Math.max(...run.waits.map((wait) => amountOf.get(wait.id) ?? 0));
  const pushSum = pushes.reduce((sum, push) => sum + (run.waits.find((wait) => wait.id === push.id)?.waitMs ?? Number.NaN), 0);
  return {
    pushSum: minutes(pushSum),
    largest: Math.max(...run.waits.filter((wait) => amountOf.get(wait.id) === largestMb).map((wait) => minutes(wait.waitMs))),
    longest: Math.max(...run.waits.map((wait) => minutes(wait.waitMs))),
    notStarted: run.waits.filter((wait) => !wait.granted).length,
  };
}

/**
 * The replay gate (h316): the 8 pushes wait at most 52 minutes in sum. The no-starvation gate: the largest
 * lease waits at most 13 minutes, each lease waits at most 26 minutes, and each lease starts. The bounds are the
 * measures of the 1-minute head wait, rounded up to the next minute.
 */
function gates(run: PoolReplayRun): { replay: boolean; starvation: boolean } {
  const measure = measures(run);
  return { replay: measure.pushSum <= 52, starvation: measure.largest <= 13 && measure.longest <= 26 && measure.notStarted === 0 };
}

describe("the head wait on the replay of the queued pushes of 2026-12-12 (h316)", () => {
  it("has a default of 1 minute", () => {
    expect(HEAD_WAIT_DEFAULT_MS).toBe(MINUTE);
  });

  it("gives the 8 pushes a sum of waits of 51.4 minutes, and no lease waits more than 25.9 minutes", () => {
    const run = replay(HEAD_WAIT_DEFAULT_MS);
    expect(measures(run)).toEqual({ pushSum: 51.4, largest: 13, longest: 25.9, notStarted: 0 });
    expect(gates(run)).toEqual({ replay: true, starvation: true });
    // The leases that went before a first request that kept its place.
    expect(run.backfills).toBeGreaterThan(0);
  });

  it("fails each gate with the old head wait of 10 minutes (the flip)", () => {
    const run = replay(OLD_HEAD_WAIT_MS);
    // h243: the 25 inner leases of the workers go first in the queue and keep their free room. Thus with the old head
    // wait, the pushes wait 0.9 minutes more in sum (140.3 before). The 1-minute head wait gives the same measures.
    expect(measures(run)).toEqual({ pushSum: 141.2, largest: 12.7, longest: 40, notStarted: 0 });
    expect(gates(run)).toEqual({ replay: false, starvation: false });
  });

  it("cuts the waits more with the young hold of a known kind: 31.5 minutes in sum, and no wait above 15.6 minutes", () => {
    // The own peaks of the workers were at most 800 MB, so the young worker of 2400 MB holds 1000 MB. The largest lease
    // (3000 MB) waits 2.4 minutes longer, because a push of 2000 MB starts 26 minutes sooner and runs before it.
    const run = replay(HEAD_WAIT_DEFAULT_MS, 800);
    expect(measures(run)).toEqual({ pushSum: 31.5, largest: 15.4, longest: 15.6, notStarted: 0 });
    const waits = pushes.map((push) => minutes(run.waits.find((wait) => wait.id === push.id)?.waitMs ?? Number.NaN));
    expect(Math.max(...waits.slice(0, 6))).toBeLessThanOrEqual(2);
    expect(run.leastAvailableMb).toBeGreaterThanOrEqual(2048);
  });
});
