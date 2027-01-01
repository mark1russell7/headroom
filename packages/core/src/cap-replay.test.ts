import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { random } from "@mark1russell7/rigor-generators";
import { afterAll, describe, expect, it } from "vitest";
import type { Lease } from "./broker.ts";
import {
  bootsOf,
  capShareGate,
  countedFrom,
  otherStarts,
  poolForecastErrors,
  poolLevelGate,
  rateErrors,
  realCapWaits,
  recentOtherStarts,
  replayStartCap,
  StartFlow,
  waitPart,
  type CapHistory,
  type CapLeaseRow,
  type CapWait,
  type ReplayPools,
  type ReplayStartCap,
  type StartSample,
} from "./cap-replay.ts";
import { HOLDS_POLICY } from "./pool.ts";
import { poolReplay, type PoolLease, type PoolMemorySample, type PoolReplayRun } from "./pool-replay.ts";
import type { SpawnClass } from "./spawn.ts";
import { START_CAP_WAIT_START, type StartCapHold } from "./start-cap.ts";
import { RECENT_STARTS_SAMPLE } from "./starts.ts";
import { Store, readCapHistory } from "./store.ts";

// The histories of this file are synthetic. A seeded generator makes them, and no value comes from a computer.

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const START = 1_800_000_000_000;
const WINDOW = 10 * MINUTE;
const HOURS = 4;

/** One job of the synthetic history. */
interface Job {
  readonly id: string;
  readonly requestedAt: number;
  readonly runMs: number;
  readonly processes: number;
}

const learned = (perMinute: number): SpawnClass => ({ heavy: false, source: "history", perMinute, runs: 5 });

/** A seeded list of jobs: one each 2 minutes on average, with 200 to 2,400 starts in 1 to 8 minutes. */
function jobsOf(seed: string): Job[] {
  const draw = random(seed);
  const jobs: Job[] = [];
  for (let at = START + 20 * MINUTE, index = 0; at < START + (HOURS - 1) * HOUR; at += draw.range(0.5, 3.5) * MINUTE, index += 1) {
    jobs.push({ id: `j${index}`, requestedAt: Math.round(at), runMs: Math.round(draw.range(1, 8) * MINUTE), processes: draw.int(200, 2400) });
  }
  return jobs;
}

/** The records of a computer whose jobs waited `waits` ms: the leases, the memory and the start rates of each minute. */
function recorded(jobs: readonly Job[], waits: ReadonlyMap<string, number>, seed: string, amountMb = 1000): { leases: PoolLease[]; memory: PoolMemorySample[]; cap: ReplayStartCap } {
  const leases = jobs.map((job): PoolLease => {
    const grantedAt = job.requestedAt + (waits.get(job.id) ?? 0);
    return { id: job.id, job: "pnpm e2e", kind: "test", amountMb, peakMb: amountMb / 2, priority: 0, loanMs: null, requestedAt: job.requestedAt, grantedAt, endedAt: grantedAt + job.runMs };
  });
  const flow = new StartFlow();
  jobs.forEach((job, index) => flow.add(leases[index]?.grantedAt ?? 0, leases[index]?.endedAt ?? 0, job.processes));
  const draw = random(`${seed}-other`);
  const samples: StartSample[] = [];
  const memory: PoolMemorySample[] = [];
  let other = 600;
  for (let at = START; at < START + HOURS * HOUR; at += MINUTE) {
    // The starts outside the jobs change slowly, between 300 and 900 a minute.
    other = Math.min(900, Math.max(300, other + draw.range(-30, 30)));
    samples.push({ at, perMinute: other + (flow.between(at - WINDOW, at) * MINUTE) / WINDOW, poolsMb: 4000, cost: null, prior: null });
    let used = 0;
    for (const lease of leases) if (lease.grantedAt <= at && at < lease.endedAt) used += amountMb / 2;
    memory.push({ at, totalMb: 32_000, availableMb: 26_000 - used });
  }
  const starts = new Map(jobs.map((job) => [job.id, { processes: job.processes, spawn: learned(Math.round((job.processes * MINUTE) / job.runMs)) }]));
  return { leases, memory, cap: { cap: [{ afterMs: 0, perMinute: 1000 }], levelMb: 0, heavyLimit: 600, samples, starts } };
}

const FOLDS = [START, START + HOURS * HOUR];

function replay(history: ReturnType<typeof recorded>, startCap: ReplayStartCap | undefined, reserveMb = 2048): PoolReplayRun {
  return poolReplay(history.leases, history.memory, { policy: HOLDS_POLICY, ramp: 0, reserveMb, folds: FOLDS, startCap });
}

/** The truth of a seed: the jobs under the cap with no wait in the records. Then the records of that truth, as a store keeps them. */
function truth(seed: string, amountMb = 1000, reserveMb = 2048): { history: ReturnType<typeof recorded>; holds: StartCapHold[] } {
  const jobs = jobsOf(seed);
  const free = recorded(jobs, new Map(), seed, amountMb);
  const run = replay(free, free.cap, reserveMb);
  const history = recorded(jobs, new Map(run.waits.map((wait) => [wait.id, wait.waitMs])), seed, amountMb);
  const grantedAt = new Map(history.leases.map((lease) => [lease.id, lease.grantedAt]));
  const holds = run.waits
    .filter((wait) => wait.capHoldMs > 0)
    .map((wait): StartCapHold => ({ leaseId: wait.id, job: "pnpm e2e", holder: "shop", since: (grantedAt.get(wait.id) ?? 0) - wait.capHoldMs, until: grantedAt.get(wait.id) ?? 0, outcome: "granted", reason: START_CAP_WAIT_START }));
  return { history, holds };
}

describe("the start cap in the replay of the pool", () => {
  it.each(["cap-a", "cap-b", "cap-c"])("gives the cap share of a synthetic history back within 10 percent (seed %s)", (seed) => {
    // 20 GB of room for leases of 6 GB: the memory and the cap each hold some jobs.
    const { history, holds } = truth(seed, 6000, 12_000);
    // The samples of a computer have an error. Here it is at most 5 percent of each sample.
    const draw = random(`${seed}-noise`);
    const noisy: ReplayStartCap = { ...history.cap, samples: history.cap.samples.map((sample) => ({ ...sample, perMinute: (sample.perMinute ?? 0) * draw.range(0.95, 1.05) })) };
    const waitsWith = (cap: ReplayStartCap | undefined): CapWait[] => [...replay(history, cap, 12_000).waits];
    const minutes = (waits: readonly CapWait[]): number => waits.reduce((sum, wait) => sum + wait.capHoldMs, 0) / MINUTE;
    const real = realCapWaits(history.leases, holds);
    const back = waitsWith(noisy);
    const gate = capShareGate(real, back);
    expect(gate.realShare).toBeGreaterThan(0.4);
    expect(gate.realShare).toBeLessThan(0.9);
    expect(gate, JSON.stringify(gate)).toMatchObject({ passed: true });
    expect(Math.abs(minutes(back) / minutes(real) - 1)).toBeLessThan(0.1);
    // The flips: with no cap, and with a cap of double the rate, the replay does not give the share.
    expect(capShareGate(real, waitsWith(undefined))).toMatchObject({ replayShare: 0, passed: false });
    expect(capShareGate(real, waitsWith({ ...noisy, cap: [{ afterMs: 0, perMinute: 2000 }] })).passed).toBe(false);
  });

  it("splits each wait into its parts, and the parts add up to the wait", () => {
    // 9 GB of room for leases of 4 GB: some jobs wait for memory, some behind the first request and some for the cap.
    const jobs = jobsOf("split");
    const history = recorded(jobs, new Map(), "split", 4000);
    const { waits } = replay(history, history.cap, 12_000);
    const sums = { memoryMs: 0, firstMs: 0, capMs: 0 };
    for (const wait of waits) {
      const { memoryMs, firstMs, capMs, otherMs } = wait.split;
      expect(memoryMs + firstMs + capMs + otherMs, wait.id).toBeCloseTo(wait.waitMs, 3);
      expect(wait.capHoldMs, wait.id).toBeGreaterThanOrEqual(capMs);
      expect(wait.capHoldMs, wait.id).toBeLessThanOrEqual(wait.waitMs);
      sums.memoryMs += memoryMs;
      sums.firstMs += firstMs;
      sums.capMs += capMs;
    }
    expect(waits.length).toBe(jobs.length);
    expect(sums.memoryMs).toBeGreaterThan(MINUTE);
    expect(sums.capMs).toBeGreaterThan(MINUTE);
    // With no cap, no part of a wait is for the cap, and the run has no kernel pools.
    const none = replay(history, undefined, 12_000);
    expect(none.waits.every((wait) => wait.split.capMs === 0 && wait.capHoldMs === 0)).toBe(true);
    expect(none.pools).toEqual([]);
  });

  it("stops early only when more jobs than the limit waited too long for the cap (H200)", () => {
    const history = recorded(jobsOf("cap-a"), new Map(), "cap-a");
    const cap = { ...history.cap, cap: [{ afterMs: 0, perMinute: 800 }] };
    const full = replay(history, cap);
    const capMs = 2 * MINUTE;
    const late = full.waits.filter((wait) => wait.split.capMs > capMs).length;
    expect(late).toBeGreaterThan(3);
    const stopAt = (most: number, counts: (id: string) => boolean = () => true): PoolReplayRun =>
      poolReplay(history.leases, history.memory, { policy: HOLDS_POLICY, ramp: 0, reserveMb: 2048, folds: FOLDS, startCap: cap, stopLate: { capMs, most, counts } });
    const early = stopAt(1);
    expect(early.stopped).toBe(true);
    expect(early.waits.length).toBeLessThan(full.waits.length);
    expect(early.waits.filter((wait) => wait.split.capMs > capMs).length).toBeGreaterThan(1);
    // At the limit, and for jobs that do not count, the run is the full run.
    expect(full.stopped).toBe(false);
    expect(stopAt(late)).toEqual(full);
    expect(stopAt(0, () => false)).toEqual(full);
  });

  it("counts a job with no past run by the rate of the first runs, with the rule of the replay", () => {
    // The computer starts 700 a minute, and the cap is 1,000. A first run has a peak of 400 a minute, and 100 over the window.
    const job: Job = { id: "new", requestedAt: START + 30 * MINUTE, runMs: MINUTE, processes: 10 };
    const history = recorded([job], new Map(), "first");
    const samples = history.cap.samples.map((sample) => ({ ...sample, perMinute: 700, prior: { peak: 400, window: 100 } }));
    const starts = new Map([["new", { processes: 10, spawn: { heavy: false, source: "history", perMinute: null, runs: 0 } as const }]]);
    const held = (rateRule: "peak" | "window"): boolean => (replay(history, { ...history.cap, samples, starts, rateRule }).waits[0]?.capHoldMs ?? 0) > 0;
    expect({ peak: held("peak"), window: held("window") }).toEqual({ peak: true, window: false });
  });

  it("moves the kernel pools with the starts that the replay made earlier or later", () => {
    const { history } = truth("cap-a");
    const cost = { minutes: 60, growthMb: 100, starts: 50_000, bytesPerStart: 4096 };
    const samples = history.cap.samples.map((sample) => ({ ...sample, cost }));
    const { pools } = replay(history, { ...history.cap, cap: [], samples });
    const ahead = pools.map((each) => each.modelMb - each.realMb);
    // With the cap off, the jobs start earlier than in the records. At the end, both had the same starts.
    expect(Math.max(...ahead)).toBeGreaterThan(2);
    expect(Math.min(...ahead)).toBeGreaterThan(-0.01);
    expect(ahead.at(-1)).toBeCloseTo(0, 6);
  });
});

describe("the model of the starts", () => {
  it("spreads the starts of a run evenly, and keeps the total after a prune", () => {
    const flow = new StartFlow();
    flow.add(0, 100, 50);
    flow.add(50, 50, 7);
    expect(flow.between(0, 50)).toBe(25);
    expect(flow.total(100)).toBe(57);
    flow.prune(100);
    expect(flow.between(0, 100)).toBe(0);
    expect(flow.total(100)).toBe(57);
  });

  it("gives the starts outside the leases as the measured rate less the jobs, and never less than 0", () => {
    const sample = (at: number, perMinute: number | null): StartSample => ({ at, perMinute, poolsMb: 0, cost: null, prior: null });
    const cap: ReplayStartCap = { cap: [], levelMb: 0, heavyLimit: 600, samples: [sample(WINDOW, 500), sample(WINDOW + 1, null), sample(2 * WINDOW, 100)], starts: new Map([["a", { processes: 2000, spawn: learned(1) }]]) };
    // 2,000 starts in the first 10 minutes are 200 a minute.
    const others = otherStarts([{ id: "a", grantedAt: 0, endedAt: WINDOW }], cap);
    expect(others).toEqual([300, null, 100]);
    expect(otherStarts([{ id: "a", grantedAt: 0, endedAt: WINDOW }], { ...cap, samples: [sample(WINDOW, 150)] })).toEqual([0]);
  });

  it.each([
    ["burst-a", 3000],
    ["burst-b", 3000],
    ["burst-a", 9000],
    ["burst-b", 9000],
  ] as const)("waits for a burst of starts as long as the real cap, with the rate of 2 minutes (seed %s, burst of %i)", (seed, burst) => {
    // Outside the jobs, the computer starts 400 a minute, with a burst in one minute each 12 minutes.
    const startsTo = (at: number): number => {
      const minute = (at - START) / MINUTE + 24;
      const cycle = Math.floor(minute / 12);
      return 400 * minute + burst * (cycle + Math.min(1, minute - cycle * 12));
    };
    const rateOver = (at: number, windowMs: number): number => ((startsTo(at) - startsTo(at - windowMs)) * MINUTE) / windowMs;
    const samplesEach = (stepMs: number, recent: boolean): StartSample[] =>
      Array.from({ length: (HOURS * HOUR) / stepMs }, (_, index) => START + index * stepMs).map((at) => ({ at, perMinute: rateOver(at, WINDOW), ...(recent ? { recent: rateOver(at, 2 * MINUTE) } : {}), poolsMb: 4000, cost: null, prior: null }));
    // The jobs of this test start no process, so the bursts are the only cause of a wait for the cap.
    const jobs = jobsOf(seed).map((job) => ({ ...job, processes: 0 }));
    const free = recorded(jobs, new Map(), seed);
    const starts = new Map(jobs.map((job) => [job.id, { processes: 0, spawn: learned(100) }]));
    const holdMinutes = (samples: readonly StartSample[]): number => replay(free, { ...free.cap, samples, starts }).waits.reduce((sum, wait) => sum + wait.capHoldMs, 0) / MINUTE;
    // The daemon reads the starts each 10 seconds, and it keeps one sample each minute.
    const real = holdMinutes(samplesEach(10_000, true));
    expect(real).toBeGreaterThan(10);
    expect(Math.abs(holdMinutes(samplesEach(MINUTE, true)) - real)).toBeLessThanOrEqual(0.1 * real);
    // The flip: the average of 10 minutes does not show the small burst, and it makes the large burst too long.
    const average = holdMinutes(samplesEach(MINUTE, false));
    if (burst === 3000) expect(average).toBe(0);
    else expect(average).toBeGreaterThan(1.5 * real);
  });

  /** The time of the hold of one job in a replay. The computer starts the given rates a minute, one sample each minute. */
  const holdOfOne = (requestedAfterMs: number, processes: number, perMinute: number, rates: (minute: number) => number): number => {
    const job: Job = { id: "one", requestedAt: START + requestedAfterMs, runMs: 10 * MINUTE, processes };
    const free = recorded([job], new Map(), "one");
    const samples = free.cap.samples.map((sample, minute): StartSample => ({ ...sample, recent: rates(minute) }));
    const { waits } = replay(free, { ...free.cap, samples, starts: new Map([["one", { processes, spawn: learned(perMinute) }]]) });
    expect(waits).toHaveLength(1);
    return waits[0]?.capHoldMs ?? Number.NaN;
  };

  it("ends the hold of a burst at the time that the rule of the cap gives, within one sample", () => {
    // 400 starts a minute, and 3,000 more in minute 30. Over 2 minutes, the rate is 1,900 up to minute 32, and it falls to
    // 400 at minute 33. A job of 100 a minute starts when the rate is 900: 2/3 of a minute after minute 32.
    const rates = (minute: number): number => (minute === 31 || minute === 32 ? 1900 : 400);
    const expected = (1 + 2 / 3) * MINUTE;
    expect(Math.abs(holdOfOne(31 * MINUTE, 0, 100, rates) - expected)).toBeLessThanOrEqual(MINUTE);
  });

  it("does not hold a job for its own starts after its grant", () => {
    // The job has 1,000 starts in its first minute, and the model spreads them over its 10 minutes. The sample after the
    // grant has 250 of them a minute. The real cap granted the job: 400 and 500 are under 1,000.
    expect(holdOfOne(30.5 * MINUTE, 1000, 500, (minute) => (minute === 31 ? 650 : minute === 32 ? 900 : 400))).toBe(0);
    // A rise that the starts of the job cannot explain comes from outside, and it holds the job.
    expect(holdOfOne(30.5 * MINUTE, 1000, 500, (minute) => (minute === 31 || minute === 32 ? 2400 : 400))).toBeGreaterThan(MINUTE);
  });

  it.each(["jobs-a", "jobs-b", "jobs-c"])("gives the hold minutes back when the jobs and the bursts start processes (seed %s)", (seed) => {
    // The jobs start a tenth of the processes of the other tests, next to a burst of 3,000 in one minute each 12 minutes.
    const jobs = jobsOf(seed).map((job) => ({ ...job, processes: Math.round(job.processes / 10) }));
    const burst = (at: number): number => {
      const minute = (at - START) / MINUTE + 24;
      const cycle = Math.floor(minute / 12);
      return 400 * minute + 3000 * (cycle + Math.min(1, minute - cycle * 12));
    };
    const historyOf = (waits: ReadonlyMap<string, number>): ReturnType<typeof recorded> => {
      const history = recorded(jobs, waits, seed);
      const flow = new StartFlow();
      for (const lease of history.leases) flow.add(lease.grantedAt, lease.endedAt, history.cap.starts.get(lease.id)?.processes ?? 0);
      const rate = (at: number, windowMs: number): number => ((burst(at) - burst(at - windowMs) + flow.between(at - windowMs, at)) * MINUTE) / windowMs;
      return { ...history, cap: { ...history.cap, samples: history.cap.samples.map((sample) => ({ ...sample, perMinute: rate(sample.at, WINDOW), recent: rate(sample.at, 2 * MINUTE) })) } };
    };
    const free = historyOf(new Map());
    const real = replay(free, free.cap);
    // The records of a computer whose jobs waited: each grant, and the starts of the jobs, are at a later time.
    const waited = historyOf(new Map(real.waits.map((wait) => [wait.id, wait.waitMs])));
    const minutes = (run: PoolReplayRun): number => run.waits.reduce((sum, wait) => sum + wait.capHoldMs, 0) / MINUTE;
    expect(minutes(real)).toBeGreaterThan(10);
    expect(Math.abs(minutes(replay(waited, waited.cap)) - minutes(real))).toBeLessThanOrEqual(0.1 * minutes(real));
  });

  it("takes the starts of the jobs off the rate of 2 minutes, and gives no value for a sample without it", () => {
    const cap: ReplayStartCap = {
      cap: [{ afterMs: 0, perMinute: 1000 }],
      levelMb: 0,
      heavyLimit: 600,
      samples: [
        { at: START + 2 * MINUTE, perMinute: 900, recent: 500, poolsMb: 0, cost: null, prior: null },
        { at: START + 3 * MINUTE, perMinute: 900, recent: 100, poolsMb: 0, cost: null, prior: null },
        { at: START + 4 * MINUTE, perMinute: 900, recent: null, poolsMb: 0, cost: null, prior: null },
        { at: START + 5 * MINUTE, perMinute: 900, poolsMb: 0, cost: null, prior: null },
      ],
      starts: new Map([["a", { processes: 800, spawn: learned(200) }]]),
    };
    // 800 starts in 4 minutes are 200 a minute.
    expect(recentOtherStarts([{ id: "a", grantedAt: START, endedAt: START + 4 * MINUTE }], cap)).toEqual([300, 0, null, null]);
  });

  it("reads the part of a wait from the reason of the broker", () => {
    expect([`${START_CAP_WAIT_START} of 1,000`, "waits for the first request x", "waits for memory: 2 GB", "waits for the inner job y", "waits for browser: 1", null].map(waitPart)).toEqual(["cap", "first", "memory", "memory", "other", "other"]);
  });
});

describe("the records of the store for the replay of the cap", () => {
  const row = (id: string, requestedAt: number, fields: Partial<CapLeaseRow> = {}): CapLeaseRow => ({
    id,
    job: "pnpm push",
    holder: "shop",
    requestedAt,
    grantedAt: requestedAt,
    endedAt: requestedAt + MINUTE,
    processes: 100,
    peakStartsPerMin: 180,
    spawn: { heavy: false, source: "history", perMinute: null, runs: 0 },
    ...fields,
  });
  const base: CapHistory = { leases: [], pools: [], rates: [], holds: [], cap: [{ afterMs: 0, perMinute: 1000 }], rateRule: "peak", rateRuleSince: null, levelMb: 6144, heavyLimit: 600 };

  it("learns the rate of each lease only from the runs that ended before its request", () => {
    const leases = [row("a", START), row("b", START + 2 * MINUTE, { peakStartsPerMin: 400 }), row("c", START + 2 * MINUTE + 1)];
    const cap = replayStartCap({ ...base, leases });
    expect(cap.starts.get("a")?.spawn).toMatchObject({ perMinute: null, runs: 0 });
    // The rule window counts the 100 starts of the run over the 2 minutes of the cap: 50 a minute.
    expect(cap.starts.get("b")?.spawn).toMatchObject({ perMinute: 180, windowPerMinute: 50, runs: 1 });
    expect(cap.starts.get("c")?.spawn).toMatchObject({ perMinute: 180, runs: 1 });
  });

  it("keeps the stated start budget of a run for the rule of the engine (H328)", () => {
    const cap = replayStartCap({ ...base, leases: [row("a", START, { startBudget: 40 }), row("b", START)] });
    expect(cap.starts.get("a")?.startBudget).toBe(40);
    expect(cap.starts.get("b")).not.toHaveProperty("startBudget");
  });

  it("takes the rate of a job with no runs from the first runs that ended before each sample", () => {
    const pools = [0, 2, 4].map((minute) => ({ at: START + minute * MINUTE, pagedMb: 2000, nonpagedMb: 1000 }));
    const cap = replayStartCap({ ...base, pools, leases: [row("a", START + MINUTE - 1000), row("no-first", START, { spawn: { heavy: false, source: "history", perMinute: 900, runs: 3 } })] });
    expect(cap.samples.map((sample) => sample.prior)).toEqual([null, { peak: 180, window: 50 }, { peak: 180, window: 50 }]);
    expect(cap.samples.map((sample) => sample.poolsMb)).toEqual([3000, 3000, 3000]);
  });

  it("finds a boot at a fall of the kernel pools to less than half", () => {
    const pools = [3000, 3100, 900, 950].map((pagedMb, index) => ({ at: START + index * MINUTE, pagedMb, nonpagedMb: 0 }));
    expect(bootsOf(pools)).toEqual([START + 2 * MINUTE]);
  });

  it("gives the errors of the two rules: a short job counts less with the rule window, and no rate is under the real one", () => {
    // Each run has the same 100 starts in one minute, with a peak of 180 a minute: 50 a minute over 2 minutes.
    const leases = Array.from({ length: 20 }, (_, index) => row(`l${index}`, START + index * 5 * MINUTE));
    const pools = Array.from({ length: 100 }, (_, index) => ({ at: START + index * MINUTE, pagedMb: 2000, nonpagedMb: 1000 }));
    const history = { ...base, leases, pools };
    const { all } = rateErrors(history, replayStartCap(history), START, START + 2 * HOUR);
    expect(all.map(({ rule, mean, underShare }) => ({ rule, mean, underShare }))).toEqual([
      { rule: "peak", mean: 130, underShare: 0 },
      { rule: "window", mean: 0, underShare: 0 },
    ]);
  });

  it("compares the cost of a start of each hour with the pools of the next hour", () => {
    // 100 starts a minute. The pools grow by 60 MB in the first hour and by 30 MB in each hour after it.
    const minutes = Array.from({ length: 241 }, (_, index) => index);
    const grown = (minute: number): number => (minute <= 60 ? minute : 60 + (minute - 60) / 2);
    const pools = minutes.map((minute) => ({ at: START + minute * MINUTE, pagedMb: 2000 + grown(minute), nonpagedMb: 1000 }));
    const rates = minutes.map((minute): [number, number] => [START + minute * MINUTE, 100]);
    const errors = poolForecastErrors(replayStartCap({ ...base, pools, rates }), START, START + 5 * HOUR);
    expect(errors.length).toBe(3);
    const [first, second] = errors;
    expect(first?.realMb).toBeCloseTo(30, 0);
    expect(first?.errorMb).toBeCloseTo(30, 0);
    expect(second?.errorMb).toBeCloseTo(0, 0);
  });
});

describe("the time from which the store has the counts of the starts", () => {
  const run = (minute: number, counted: boolean) => ({ requestedAt: START + minute * MINUTE, counted });

  it("is the first hour with a count for 90 percent of the runs, and not before the window", () => {
    const old = [run(0, false), run(30, false)];
    const mixed = Array.from({ length: 10 }, (_, index) => run(60 + index, index < 8));
    const full = Array.from({ length: 10 }, (_, index) => run(120 + index, index > 0));
    const all = [...old, ...mixed, ...full];
    const end = START + 3 * HOUR;
    // The second hour has 80 percent of the counts, and the third has 90.
    expect(countedFrom(all, START, end)).toBe(START + 2 * HOUR);
    expect(countedFrom(all, START + 2 * HOUR + 2 * MINUTE, end)).toBe(START + 2 * HOUR + 2 * MINUTE);
    // A run after the end does not count, and a window with no counted hour has no time.
    expect(countedFrom(all, START, START + 2 * HOUR)).toBeNull();
    expect(countedFrom([], START, end)).toBeNull();
  });
});

describe("the gates of a change of the start cap", () => {
  const wait = (waitMs: number, capHoldMs: number): { id: string; waitMs: number; capHoldMs: number } => ({ id: "a", waitMs, capHoldMs });

  it("passes at a difference of at most 10 percent of the real share, and gives no read with no hold", () => {
    const real = [wait(100, 60)];
    expect(capShareGate(real, [wait(100, 65)]).passed).toBe(true);
    expect(capShareGate(real, [wait(100, 55)]).passed).toBe(true);
    expect(capShareGate(real, [wait(100, 67)]).passed).toBe(false);
    expect(capShareGate(real, [wait(100, 53)]).passed).toBe(false);
    expect(capShareGate([wait(100, 0)], [wait(100, 0)]).passed).toBeNull();
    expect(capShareGate([], []).passed).toBeNull();
  });

  it("counts only the part of a hold in the wait of the lease", () => {
    const hold: StartCapHold = { leaseId: "a", job: "x", holder: "y", since: 0, until: 500, outcome: "granted", reason: "" };
    expect(realCapWaits([{ id: "a", requestedAt: 100, grantedAt: 400 }], [hold])).toEqual([{ id: "a", waitMs: 300, capHoldMs: 300 }]);
    expect(realCapWaits([{ id: "a", requestedAt: 100, grantedAt: 400 }], [{ ...hold, since: 300, until: null }])).toEqual([{ id: "a", waitMs: 300, capHoldMs: 100 }]);
  });

  it("fails when the new rule lets the kernel pools pass the level in an hour under it, and only then", () => {
    const hour = (index: number, modelMb: number, realMb = modelMb): ReplayPools => ({ at: index * HOUR, realMb, modelMb });
    const old = [hour(0, 5000), hour(1, 6200), hour(2, 5900)];
    const safe = poolLevelGate(old, [hour(0, 5100, 5000), hour(1, 6300, 6200), hour(2, 6000, 5900)], 6144);
    expect(safe).toMatchObject({ passed: true, tested: 2, overBefore: 1, mostRiseMb: 100 });
    const bad = poolLevelGate(old, [hour(0, 5100, 5000), hour(1, 6300, 6200), hour(2, 6144, 5900)], 6144);
    expect(bad).toMatchObject({ passed: false, passedLevel: [{ start: 2 * HOUR, newMb: 6144 }] });
    // Each hour above the level before, or no level, gives no read.
    expect(poolLevelGate([hour(1, 6200)], [hour(1, 6200)], 6144).passed).toBeNull();
    expect(poolLevelGate(old, old, 0).passed).toBeNull();
  });
});

describe("the history of the cap from a store file", () => {
  const folder = mkdtempSync(join(tmpdir(), "headroom-cap-history-"));
  afterAll(() => rmSync(folder, { recursive: true, force: true }));

  it("reads the runs, the settings and the holds, and no lease after the end", () => {
    const path = join(folder, "headroom.db");
    const store = new Store(path);
    const lease = (id: string, requestedAt: number): Lease =>
      ({ id, holder: "shop", job: "pnpm push", amounts: { memory: 1000 }, priority: 0, state: "released", requestedAt, grantedAt: requestedAt + 1000, endedAt: requestedAt + MINUTE, heartbeatAt: requestedAt, pid: null, ttlMs: 1000, reason: "done", peakMb: null, processes: 80, peakStartsPerMin: 120, spawn: learned(100) }) as unknown as Lease;
    store.saveLease({ ...lease("a", START), startBudget: 90 });
    store.saveLease(lease("late", START + HOUR));
    store.openCapHold({ leaseId: "a", job: "pnpm push", holder: "shop", since: START, reason: START_CAP_WAIT_START });
    store.closeCapHold("a", START + 1000, "granted");
    // The default with no setting is no change, so it has no time.
    store.setStartRateRule("peak", START - HOUR);
    expect(readCapHistory(path, START + 30 * MINUTE)).toMatchObject({ rateRule: "peak", rateRuleSince: null });
    store.setStartRateRule("window", START);
    store.setStartRateRule("window", START + MINUTE);
    const memory = { totalMb: 32_000, availableMb: 24_000, commitMb: 20_000, commitLimitMb: 64_000, kernelPagedMb: 2000, kernelNonpagedMb: 1000 };
    store.saveSample(START, memory, [], undefined, [{ id: "procs", capacity: null, used: 900, free: null }]);
    store.saveSample(START + MINUTE, memory, [], undefined, [{ id: "procs", capacity: null, used: 900, free: null }, { id: RECENT_STARTS_SAMPLE, capacity: null, used: 2400, free: null }]);
    store.close();
    const history = readCapHistory(path, START + 30 * MINUTE);
    expect(history.recentRates).toEqual([[START + MINUTE, 2400]]);
    // A sample from before this rate keeps the average only.
    expect(replayStartCap(history).samples).toMatchObject([{ perMinute: 900, recent: null }, { perMinute: 900, recent: 2400 }]);
    expect(history.leases).toEqual([{ id: "a", job: "pnpm push", holder: "shop", requestedAt: START, grantedAt: START + 1000, endedAt: START + MINUTE, processes: 80, peakStartsPerMin: 120, spawn: learned(100), startBudget: 90 }]);
    expect(history.holds).toMatchObject([{ leaseId: "a", since: START, until: START + 1000, outcome: "granted" }]);
    expect(history.heavyLimit).toBeGreaterThan(0);
    expect(history).toMatchObject({ rateRule: "window", rateRuleSince: START });
    expect(history.cap.length).toBeGreaterThan(0);
  });
});
