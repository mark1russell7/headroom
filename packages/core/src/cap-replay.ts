/**
 * The start cap in the replay of the pool (`pool-replay.ts`), and the gates of a change of the cap.
 *
 * The replay gives the real leases of a history to the real broker again. With this module it also holds each lease by the
 * real rule of the start cap (`startCapConflict`) and gives the real passes (`StartCapPasses`). Thus one replay splits
 * each wait into the wait for memory, the wait for the first request and the wait for the cap.
 *
 * - The store keeps the starts of each run, not the time of each start. Thus the model spreads the starts of a job evenly
 *   over its run.
 * - The store keeps one start rate of the computer each minute, an average over 10 minutes. The starts outside the jobs
 *   are that rate less the model starts of the real leases in the same 10 minutes. The cap reads a window of 2 minutes.
 *   Thus the replay reads the sample whose window has the same middle, 4 minutes later.
 * - An average over 10 minutes does not show a small burst of starts, and it makes a large burst too long. Thus the store
 *   also keeps the rate over the 2 minutes of the cap. The replay uses that rate at each minute that has it.
 * - The kernel pools of the replay are the real pools, plus the cost of the starts that the replay made at other times.
 *   The forecast of the cap reads these pools, as the engine reads the real ones.
 * - The replay does not model the automatic drain. An hour with the pools at the level of the drain is no test of the cap.
 */

import { mean, quantile } from "@mark1russell7/rigor-statistics";
import type { Lease } from "./broker.ts";
import { averageRate, learnSpawn, percentile90, SPAWN_RUNS, windowStartRate, type RunStarts, type SpawnClass } from "./spawn.ts";
import { machineStartRate } from "./start-budget.ts";
import { expectedRate, FIRST_RUNS, START_CAP_PROGRESS_MS, START_CAP_WAIT_START, START_RATE_RULES, startCapConflict, StartCapPasses, type StartCap, type StartCapFacts, type StartCapHold, type StartRateRule } from "./start-cap.ts";
import { poolForecastError, RATE_STEP_MAX_MS, RECENT_STARTS_MS, startCost, startsFromRates, STARTS_WINDOW_MS, type PoolForecastError, type RatePoint, type StartCost } from "./starts.ts";
import { MEMORY } from "./types.ts";

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const MB_BYTES = 1_048_576;

/** The process starts of one lease of the history. */
export interface LeaseStarts {
  /** The processes that the job started in its run. */
  readonly processes: number;
  /** The spawn class of the lease at its request, from the runs that ended before. */
  readonly spawn: SpawnClass;
  /** The stated start budget of the lease (`--starts N`), or no field with none. */
  readonly startBudget?: number | undefined;
}

/** The facts of the start cap at one sample of the history. */
export interface StartSample {
  readonly at: number;
  /** The starts of the computer in one minute, an average over the last 10 minutes. `null` without a read. */
  readonly perMinute: number | null;
  /** The starts of the computer in one minute over the last 2 minutes, the window of the cap. No field or `null`: no read. */
  readonly recent?: number | null | undefined;
  /** The two kernel pools together, in MB. */
  readonly poolsMb: number;
  /** The cost of one start in the last hour, or `null` with no cost. */
  readonly cost: StartCost | null;
  /** The expected rate of a job with no runs, by each rule, or `null` with no first runs. */
  readonly prior: RunStarts | null;
}

/** The start cap of one replay. */
export interface ReplayStartCap {
  readonly cap: StartCap;
  /** The level of the automatic drain, in MB. 0 gives no forecast. */
  readonly levelMb: number;
  /** The limit of a spawn-heavy job. It is also the expected rate of a job with no runs when there are no first runs. */
  readonly heavyLimit: number;
  /** The rule of the expected rate of a lease. The default is `peak`. */
  readonly rateRule?: StartRateRule | undefined;
  /** The samples of the history, the oldest first. */
  readonly samples: readonly StartSample[];
  /** The starts of each lease, by its id. A lease with none has a job with no count: it counts only in the starts of the computer. */
  readonly starts: ReadonlyMap<string, LeaseStarts>;
  /** The starts of the computer (boots) in the history, the oldest first. The default is none: the last step of the cap applies. */
  readonly boots?: readonly number[] | undefined;
  /** The starts in one minute that a repair takes away outside the leases. The default is 0: the replay has the real rate. */
  readonly fewerPerMinute?: number | undefined;
}

/** The parts of the wait of one lease, in ms. Their sum is the wait. */
export interface WaitSplit {
  /** The wait for room in the memory. */
  readonly memoryMs: number;
  /** The wait behind the first request that keeps its place. */
  readonly firstMs: number;
  /** The wait for the start cap alone: the lease had its memory. */
  readonly capMs: number;
  /** The wait for another reason, for example a conflict with a lease. */
  readonly otherMs: number;
}

/** A part of the wait of a lease. */
export type WaitPart = "memory" | "first" | "cap" | "other";

/** This function gives the part of the wait that a reason of the broker names. */
export function waitPart(reason: string | null): WaitPart {
  if (reason === null) return "other";
  if (reason.startsWith(START_CAP_WAIT_START)) return "cap";
  if (reason.startsWith("waits for the first request")) return "first";
  return reason.startsWith(`waits for ${MEMORY}:`) || reason.startsWith("waits for the inner job") ? "memory" : "other";
}

/** The kernel pools at one sample of a replay. */
export interface ReplayPools {
  readonly at: number;
  /** The pools of the history, in MB. */
  readonly realMb: number;
  /** The pools of the replay, in MB: the real pools with the starts of the replay. */
  readonly modelMb: number;
}

/** One run in the model of the starts. */
interface StartRun {
  readonly from: number;
  readonly to: number;
  readonly processes: number;
}

/** The starts of a set of runs over time. Each run spreads its starts evenly from its grant to its end. */
export class StartFlow {
  #runs: StartRun[] = [];
  #endedStarts = 0;

  /** This function adds a run. A run with no length has one ms. */
  add(from: number, to: number, processes: number): void {
    this.#runs.push({ from, to: Math.max(to, from + 1), processes });
  }

  /** This function gives the starts in a window. The window cannot go back past the time of the last `prune`. */
  between(from: number, to: number): number {
    let sum = 0;
    for (const run of this.#runs) sum += (run.processes * Math.max(0, Math.min(run.to, to) - Math.max(run.from, from))) / (run.to - run.from);
    return sum;
  }

  /** This function gives all the starts up to a time. */
  total(at: number): number {
    return this.#endedStarts + this.between(Number.NEGATIVE_INFINITY, at);
  }

  /** This function drops the runs that ended before a time, and keeps their starts in the total. */
  prune(before: number): void {
    this.#runs = this.#runs.filter((run) => {
      if (run.to > before) return true;
      this.#endedStarts += run.processes;
      return false;
    });
  }
}

/** The grant and the end of one real lease. */
interface RealRun {
  readonly id: string;
  readonly grantedAt: number;
  readonly endedAt: number;
}

/** The time from the middle of the 2-minute window of the cap to the end of the 10-minute window with the same middle. */
const SAMPLE_LEAD_MS = (STARTS_WINDOW_MS - RECENT_STARTS_MS) / 2;

/**
 * This function gives the starts in one minute outside the leases of the replay at each sample. It is the measured rate
 * less the model starts of the real leases in the same window, and at least 0. The starts of a repair go off too.
 */
export function otherStarts(leases: readonly RealRun[], cap: ReplayStartCap): (number | null)[] {
  return othersOver(leases, cap, STARTS_WINDOW_MS, (sample) => sample.perMinute);
}

/** This function gives the starts outside the leases at each sample, from a rate over the window before the sample. */
function othersOver(leases: readonly RealRun[], cap: ReplayStartCap, windowMs: number, rateOf: (sample: StartSample) => number | null): (number | null)[] {
  const byGrant = [...leases].sort((a, b) => a.grantedAt - b.grantedAt);
  const flow = new StartFlow();
  let next = 0;
  return cap.samples.map((sample) => {
    for (let lease = byGrant[next]; lease !== undefined && lease.grantedAt < sample.at; lease = byGrant[++next]) flow.add(lease.grantedAt, lease.endedAt, cap.starts.get(lease.id)?.processes ?? 0);
    const from = sample.at - windowMs;
    flow.prune(from);
    const rate = rateOf(sample);
    return rate === null ? null : Math.max(0, rate - (flow.between(from, sample.at) * MINUTE_MS) / windowMs - (cap.fewerPerMinute ?? 0));
  });
}

/**
 * This function gives the starts in one minute outside the leases at each sample, over the 2 minutes of the cap. A sample
 * with no such rate gives `null`. It takes off the same starts as `otherStarts`.
 */
export function recentOtherStarts(leases: readonly RealRun[], cap: ReplayStartCap): (number | null)[] {
  return othersOver(leases, cap, RECENT_STARTS_MS, (sample) => sample.recent ?? null);
}

/**
 * This function gives the end of the line from each sample to the next, for the rates of `recentOtherStarts`. It gives `null` when one of the two samples has no such rate. A lease that started between the two samples can
 * make all its starts at once, but the model spreads them over its run. A rise that these starts can explain is not a rise
 * outside the leases, because the lease did not have them before its grant.
 */
function recentLineEnds(leases: readonly RealRun[], cap: ReplayStartCap, recentOthers: readonly (number | null)[]): (number | null)[] {
  const byGrant = [...leases].sort((a, b) => a.grantedAt - b.grantedAt);
  let next = 0;
  return cap.samples.map((sample, index) => {
    const end = cap.samples[index + 1];
    const from = recentOthers[index] ?? null;
    const to = recentOthers[index + 1] ?? null;
    if (end === undefined) return null;
    while ((byGrant[next]?.grantedAt ?? Number.POSITIVE_INFINITY) <= sample.at) next += 1;
    let hidden = 0;
    for (let at = next, lease = byGrant[at]; lease !== undefined && lease.grantedAt <= end.at; lease = byGrant[++at]) {
      const run = new StartFlow();
      const processes = cap.starts.get(lease.id)?.processes ?? 0;
      run.add(lease.grantedAt, lease.endedAt, processes);
      hidden += processes - run.total(end.at);
    }
    if (from === null || to === null || end.at - sample.at > RATE_STEP_MAX_MS) return null;
    return to <= from ? to : Math.max(from, to - (hidden * MINUTE_MS) / RECENT_STARTS_MS);
  });
}

/** The start cap of a replay over time. The replay moves it to each tick, and the broker asks it for each waiting lease. */
export class ReplayCap {
  readonly #options: ReplayStartCap;
  readonly #others: readonly (number | null)[];
  readonly #recentOthers: readonly (number | null)[];
  readonly #recentEnds: readonly (number | null)[];
  readonly #real: readonly RealRun[];
  readonly #realFlow = new StartFlow();
  readonly #flow = new StartFlow();
  readonly #passes = new StartCapPasses();
  readonly #holds = new Map<string, { readonly since: number; readonly requestedAt: number }>();
  #nextReal = 0;
  /** The index of the last sample at or before this time, and at or before the time of the middle sample. */
  #sample = -1;
  #middle = -1;
  #boot = -1;
  #now = Number.NEGATIVE_INFINITY;
  #ahead = 0;
  #bytesPerStart = 0;
  #shiftMb = 0;

  constructor(options: ReplayStartCap, leases: readonly RealRun[]) {
    this.#options = options;
    this.#real = [...leases].sort((a, b) => a.grantedAt - b.grantedAt);
    this.#others = otherStarts(leases, options);
    this.#recentOthers = recentOtherStarts(leases, options);
    this.#recentEnds = recentLineEnds(leases, options, this.#recentOthers);
  }

  /** This function gives the spawn class of a lease at its request. */
  spawnOf(id: string): SpawnClass | undefined {
    return this.#options.starts.get(id)?.spawn;
  }

  /** This function gives the stated start budget of a lease, or `undefined` with none. */
  startBudgetOf(id: string): number | undefined {
    return this.#options.starts.get(id)?.startBudget;
  }

  /** This function moves the cap to a time: the samples, the boots and the kernel pools. */
  moveTo(now: number): void {
    const { samples, starts, boots = [] } = this.#options;
    this.#now = now;
    while ((samples[this.#sample + 1]?.at ?? Number.POSITIVE_INFINITY) <= now) {
      this.#sample += 1;
      this.#bytesPerStart = samples[this.#sample]?.cost?.bytesPerStart ?? this.#bytesPerStart;
    }
    while ((samples[this.#middle + 1]?.at ?? Number.POSITIVE_INFINITY) <= now + SAMPLE_LEAD_MS) this.#middle += 1;
    for (let lease = this.#real[this.#nextReal]; lease !== undefined && lease.grantedAt <= now; lease = this.#real[++this.#nextReal]) this.#realFlow.add(lease.grantedAt, lease.endedAt, starts.get(lease.id)?.processes ?? 0);
    const ahead = this.#flow.total(now) - this.#realFlow.total(now);
    this.#shiftMb += ((ahead - this.#ahead) * this.#bytesPerStart) / MB_BYTES;
    this.#ahead = ahead;
    this.#flow.prune(now - RECENT_STARTS_MS);
    this.#realFlow.prune(now - RECENT_STARTS_MS);
    while ((boots[this.#boot + 1] ?? Number.POSITIVE_INFINITY) <= now) {
      this.#boot += 1;
      // A boot empties the pools, so the starts before it have no effect after it.
      this.#shiftMb = 0;
    }
  }

  /** This function gives the kernel pools of the replay at this time, or `null` before the first sample. */
  pools(): ReplayPools | null {
    const sample = this.#options.samples[this.#sample];
    return sample === undefined ? null : { at: this.#now, realMb: sample.poolsMb, modelMb: Math.max(0, sample.poolsMb + this.#shiftMb) };
  }

  /**
   * This function gives the starts outside the leases at this time, or `null` with no read. The rate over the window of the
   * cap comes first. Between two samples, it is on the line of `recentLineEnds`. A time with no such sample gets the average
   * over 10 minutes with the same middle.
   */
  #other(): number | null {
    const { samples } = this.#options;
    const sample = samples[this.#sample];
    const recent = this.#recentOthers[this.#sample] ?? null;
    if (sample !== undefined && recent !== null && this.#now - sample.at <= RATE_STEP_MAX_MS) {
      const next = samples[this.#sample + 1];
      const end = this.#recentEnds[this.#sample] ?? null;
      return next === undefined || end === null ? recent : recent + ((end - recent) * (this.#now - sample.at)) / (next.at - sample.at);
    }
    const middle = samples[this.#middle];
    return middle === undefined || Math.abs(middle.at - this.#now - SAMPLE_LEAD_MS) > RATE_STEP_MAX_MS ? null : (this.#others[this.#middle] ?? null);
  }

  /** This function gives the facts of the cap at this time, as the engine gives them. */
  facts(): StartCapFacts {
    const { cap, levelMb, heavyLimit, rateRule = "peak", samples, boots = [] } = this.#options;
    const sample = samples[this.#sample];
    const other = this.#other();
    const pools = this.pools();
    const forecast = sample === undefined || pools === null ? null : (machineStartRate({ levelMb, poolsMb: pools.modelMb }, sample.cost)?.perMinute ?? null);
    const waits = [...this.#holds].map(([id, hold]) => ({ id, ...hold }));
    return {
      now: this.#now,
      machine: other === null ? null : other + (this.#flow.between(this.#now - RECENT_STARTS_MS, this.#now) * MINUTE_MS) / RECENT_STARTS_MS,
      sinceBootMs: this.#now - (boots[this.#boot] ?? 0),
      cap,
      prior: sample?.prior?.[rateRule] ?? heavyLimit,
      heavyLimit,
      windowMs: RECENT_STARTS_MS,
      progressMs: START_CAP_PROGRESS_MS,
      forecast,
      pass: this.#passes.at(this.#now, forecast, waits),
      rateRule,
    };
  }

  /** This function tells why a lease waits for the cap at this time, or gives `null`. */
  conflict(lease: Lease, granted: readonly Lease[]): string | null {
    return startCapConflict(lease, granted, this.facts());
  }

  /**
   * This function records a change of a lease of the replay. `endAt` is the end of its run at a grant. At the end of a
   * hold of the cap, it gives the time of the hold, in ms. A hold goes from the first wait for the cap to the grant. With no
   * hold, it gives 0.
   */
  changed(lease: Lease, endAt: number): number {
    if (lease.state === "waiting") {
      if (waitPart(lease.reason) === "cap" && !this.#holds.has(lease.id)) this.#holds.set(lease.id, { since: this.#now, requestedAt: lease.requestedAt });
      return 0;
    }
    if (lease.state === "granted") this.#flow.add(this.#now, endAt, this.#options.starts.get(lease.id)?.processes ?? 0);
    const hold = this.#holds.get(lease.id);
    this.#passes.take(lease.id);
    this.#holds.delete(lease.id);
    return hold === undefined ? 0 : this.#now - hold.since;
  }

  /** This function gives the time of the open hold of a lease up to this time, in ms. */
  openHoldMs(id: string): number {
    const hold = this.#holds.get(id);
    return hold === undefined ? 0 : this.#now - hold.since;
  }
}

/** One run of the history of the cap, from the store. */
export interface CapLeaseRow {
  readonly id: string;
  readonly job: string;
  readonly holder: string;
  readonly requestedAt: number;
  readonly grantedAt: number;
  readonly endedAt: number;
  /** The processes that the job started, or `null` with no count. */
  readonly processes: number | null;
  readonly peakStartsPerMin: number | null;
  /** The spawn class at the end of the run. It tells the option of the run, and the count of the runs before it. */
  readonly spawn: SpawnClass | null;
  /** The stated start budget of the run (`--starts N`), or no field with none. */
  readonly startBudget?: number | undefined;
}

/** One sample of the kernel pools, in MB. */
export interface PoolsSample {
  readonly at: number;
  readonly pagedMb: number;
  readonly nonpagedMb: number;
}

/** The records of the store that the start cap of a replay reads. */
export interface CapHistory {
  /** The ended runs, also from before the window: they give the learned rates. */
  readonly leases: readonly CapLeaseRow[];
  readonly pools: readonly PoolsSample[];
  /** The start rate of the computer, one sample each minute. */
  readonly rates: readonly RatePoint[];
  /** The start rate over the 2 minutes of the cap, at the times of `pools`. A store from before this sample has none. */
  readonly recentRates?: readonly RatePoint[] | undefined;
  readonly holds: readonly StartCapHold[];
  readonly cap: StartCap;
  /** The rule of the expected start rate of the computer (the setting `startRateRule`). */
  readonly rateRule: StartRateRule;
  /** The time of the last change of that rule, or `null` with no change. The waits before it come from the other rule. */
  readonly rateRuleSince: number | null;
  readonly levelMb: number;
  readonly heavyLimit: number;
}

/** This function gives the start rates of one run, as the store gives them to the engine. */
function rowStarts(row: CapLeaseRow): RunStarts {
  const peak = row.peakStartsPerMin ?? averageRate(row.processes ?? 0, row.endedAt - row.grantedAt);
  return { peak, window: windowStartRate(peak, row.processes) };
}

/** The smallest part of the runs of an hour with a count of the process starts, for a replay of that hour. */
export const COUNTED_SHARE = 0.9;

/**
 * This function gives the time from which the store has the counts of the process starts. It is the start of the first
 * hour in which `COUNTED_SHARE` of the runs or more have a count, and not before `from`. It gives `null` with no such
 * hour. `counted` tells if a run has a count. Before that time, the replay has no starts of the jobs, so its cap holds fewer leases than the real cap.
 */
export function countedFrom(leases: readonly { readonly requestedAt: number; readonly counted: boolean }[], from: number, to: number): number | null {
  const hours = new Map<number, { runs: number; counted: number }>();
  for (const lease of leases) {
    if (lease.requestedAt < from || lease.requestedAt >= to) continue;
    const hour = Math.floor(lease.requestedAt / HOUR_MS);
    const sum = hours.get(hour) ?? { runs: 0, counted: 0 };
    hours.set(hour, { runs: sum.runs + 1, counted: sum.counted + (lease.counted ? 1 : 0) });
  }
  const full = [...hours].filter(([, sum]) => sum.counted >= COUNTED_SHARE * sum.runs).map(([hour]) => hour * HOUR_MS);
  return full.length === 0 ? null : Math.max(from, Math.min(...full));
}

/** This function tells if a run is a first run (H197): a job with no runs before it, and no option of the run. */
function isFirstRun(row: CapLeaseRow): boolean {
  return row.spawn !== null && row.spawn.runs === 0 && row.spawn.source !== "declared" && row.spawn.source !== "opted-out";
}

/**
 * This function finds the boots in the samples of the kernel pools. A boot empties the pools. Thus a
 * sample with less than half of the pools of the sample before it is the first one after a boot.
 */
export function bootsOf(pools: readonly PoolsSample[]): number[] {
  return pools.flatMap((sample, index) => {
    const before = pools[index - 1];
    return before !== undefined && sample.pagedMb + sample.nonpagedMb < (before.pagedMb + before.nonpagedMb) / 2 ? [sample.at] : [];
  });
}

/**
 * This function gives the start cap of a replay from the records of the store. Each value is walk-forward. The learned
 * rate of a lease comes from the runs that ended before its request. The rate of a job with no runs and the cost of a
 * start come from the records before each sample.
 */
export function replayStartCap(history: CapHistory, rateRule: StartRateRule = "peak"): ReplayStartCap {
  const counted = history.leases.filter((row) => row.processes !== null || row.peakStartsPerMin !== null).sort((a, b) => a.endedAt - b.endedAt);
  const byJob = new Map<string, CapLeaseRow[]>();
  for (const row of counted) {
    const rows = byJob.get(row.job);
    if (rows === undefined) byJob.set(row.job, [row]);
    else rows.push(row);
  }
  const starts = new Map<string, LeaseStarts>();
  for (const row of history.leases) {
    const before = (byJob.get(row.job) ?? []).filter((each) => each.endedAt < row.requestedAt).reverse();
    const own = before.filter((each) => each.holder === row.holder);
    const runs = (own.length > 0 ? own : before).slice(0, SPAWN_RUNS).map(rowStarts);
    const override = row.spawn?.source === "declared" ? true : row.spawn?.source === "opted-out" ? false : undefined;
    const spawn = learnSpawn(runs.map((run) => run.peak), history.heavyLimit, override, runs.map((run) => run.window));
    starts.set(row.id, { processes: row.processes ?? 0, spawn, ...(row.startBudget === undefined ? {} : { startBudget: row.startBudget }) });
  }
  const boots = bootsOf(history.pools);
  // One write saves the sample of the pools and the sample of the rate, so the two have the same time.
  const recents = new Map(history.recentRates ?? []);
  const firsts = counted.filter(isFirstRun);
  const seen: RunStarts[] = [];
  let prior: RunStarts | null = null;
  let first = 0;
  let rate = 0;
  let boot = -1;
  const samples = history.pools.map((sample, index): StartSample => {
    let grew = false;
    for (let row = firsts[first]; row !== undefined && row.endedAt < sample.at; row = firsts[++first]) {
      seen.push(rowStarts(row));
      grew = true;
    }
    if (grew) {
      const last = seen.slice(-FIRST_RUNS);
      prior = { peak: percentile90(last.map((run) => run.peak)) ?? 0, window: percentile90(last.map((run) => run.window)) ?? 0 };
    }
    while ((history.rates[rate + 1]?.[0] ?? Number.POSITIVE_INFINITY) <= sample.at) rate += 1;
    const read = history.rates[rate];
    while ((boots[boot + 1] ?? Number.POSITIVE_INFINITY) <= sample.at) boot += 1;
    const perMinute = read === undefined || read[0] > sample.at || sample.at - read[0] > RATE_STEP_MAX_MS ? null : read[1];
    return { at: sample.at, perMinute, recent: recents.get(sample.at) ?? null, poolsMb: sample.pagedMb + sample.nonpagedMb, cost: costAt(history, index, boots[boot] ?? Number.NEGATIVE_INFINITY), prior };
  });
  return { cap: history.cap, levelMb: history.levelMb, heavyLimit: history.heavyLimit, rateRule, samples, starts, boots };
}

/** This function gives the cost of a start in the hour before a sample, as the engine gives it (H63), or `null`. */
function costAt(history: CapHistory, index: number, bootedAt: number): StartCost | null {
  const sample = history.pools[index];
  if (sample === undefined) return null;
  let first = index;
  while ((history.pools[first - 1]?.at ?? Number.NEGATIVE_INFINITY) >= Math.max(sample.at - HOUR_MS, bootedAt)) first -= 1;
  const start = history.pools[first];
  if (start === undefined || sample.at - start.at <= 50 * MINUTE_MS) return null;
  const starts = startsFromRates(pointsBetween(history.rates, start.at - RATE_STEP_MAX_MS, sample.at), start.at, sample.at);
  return starts === null ? null : startCost((sample.at - start.at) / MINUTE_MS, sample.pagedMb + sample.nonpagedMb - start.pagedMb - start.nonpagedMb, starts);
}

/** This function gives the points of a sorted list in a window. */
function pointsBetween(points: readonly RatePoint[], from: number, to: number): readonly RatePoint[] {
  const indexOf = (at: number): number => {
    let low = 0;
    let high = points.length;
    while (low < high) {
      const middle = (low + high) >> 1;
      if ((points[middle]?.[0] ?? 0) < at) low = middle + 1;
      else high = middle;
    }
    return low;
  };
  return points.slice(indexOf(from), indexOf(to + 1));
}

/** The error of the expected start rates of one rule against the real rates. Each rate is in starts a minute over the window of the cap. */
export interface RateErrors {
  readonly rule: StartRateRule;
  readonly runs: number;
  /** The mean of the expected rate less the real rate. Above 0, the rule counts too many starts. */
  readonly mean: number;
  readonly p50: number;
  readonly p90: number;
  /** The share of the runs with a real rate above the expected rate. A 90th percentile misses 10 % of new runs. */
  readonly underShare: number;
}

/** This function gives the errors of a list of expected and real rates, or `null` for an empty list. */
function errorsOf(rule: StartRateRule, pairs: readonly { readonly expected: number; readonly real: number }[]): RateErrors | null {
  if (pairs.length === 0) return null;
  const errors = pairs.map((pair) => pair.expected - pair.real);
  return { rule, runs: errors.length, mean: mean(errors), p50: quantile(errors, 0.5), p90: quantile(errors, 0.9), underShare: errors.filter((error) => error < 0).length / errors.length };
}

/**
 * This function gives the errors of the expected start rates of the runs that were requested in a window, for each rule.
 * `firsts` has only the jobs with no runs before: their expected rate is the rate of a job with no runs.
 */
export function rateErrors(history: CapHistory, cap: ReplayStartCap, from: number, to: number): { readonly all: readonly RateErrors[]; readonly firsts: readonly RateErrors[] } {
  const rows = history.leases.filter((row) => row.processes !== null && row.requestedAt >= from && row.requestedAt < to).sort((a, b) => a.requestedAt - b.requestedAt);
  const pairsOf = (rule: StartRateRule, only: (spawn: SpawnClass) => boolean): { expected: number; real: number }[] => {
    let sample = -1;
    return rows.flatMap((row) => {
      while ((cap.samples[sample + 1]?.at ?? Number.POSITIVE_INFINITY) <= row.requestedAt) sample += 1;
      const spawn = cap.starts.get(row.id)?.spawn;
      const prior = cap.samples[sample]?.prior?.[rule];
      if (spawn === undefined || !only(spawn) || (spawn.perMinute === null && prior === undefined)) return [];
      return [{ expected: expectedRate({ spawn, startBudget: row.startBudget }, prior ?? 0, cap.heavyLimit, rule), real: rowStarts(row).window }];
    });
  };
  const read = (only: (spawn: SpawnClass) => boolean): RateErrors[] => START_RATE_RULES.flatMap((rule) => errorsOf(rule, pairsOf(rule, only)) ?? []);
  return { all: read(() => true), firsts: read((spawn) => spawn.source === "history" && spawn.perMinute === null) };
}

/**
 * This function gives the errors of the forecast of the kernel pools in a window, one for each hour. An hour with no cost
 * in the hour before it, or with a gap in the samples, has none.
 */
export function poolForecastErrors(cap: ReplayStartCap, from: number, to: number): PoolForecastError[] {
  const errors: PoolForecastError[] = [];
  let before: StartSample | undefined;
  for (const sample of cap.samples) {
    if (sample.at < from || sample.at >= to || (before !== undefined && sample.at - before.at < HOUR_MS)) continue;
    if (before !== undefined && before.cost !== null && sample.cost !== null && sample.at - before.at <= HOUR_MS + RATE_STEP_MAX_MS) {
      const error = poolForecastError(before.cost, sample.cost);
      if (error !== null) errors.push(error);
    }
    before = sample;
  }
  return errors;
}

/** The wait of one lease and the part of it under a hold of the cap. */
export interface CapWait {
  readonly id: string;
  readonly waitMs: number;
  readonly capHoldMs: number;
}

/** This function gives the real wait of each lease, and the part of it under a record of a hold of the cap. */
export function realCapWaits(leases: readonly { readonly id: string; readonly requestedAt: number; readonly grantedAt: number }[], holds: readonly StartCapHold[]): CapWait[] {
  const byLease = new Map<string, StartCapHold[]>();
  for (const hold of holds) byLease.set(hold.leaseId, [...(byLease.get(hold.leaseId) ?? []), hold]);
  return leases.map((lease) => {
    let held = 0;
    for (const hold of byLease.get(lease.id) ?? []) held += Math.max(0, Math.min(hold.until ?? lease.grantedAt, lease.grantedAt) - Math.max(hold.since, lease.requestedAt));
    return { id: lease.id, waitMs: lease.grantedAt - lease.requestedAt, capHoldMs: held };
  });
}

/** This function gives the share of the waits under a hold of the cap, or `null` with no wait. */
export function capShare(waits: readonly CapWait[]): number | null {
  const total = waits.reduce((sum, wait) => sum + wait.waitMs, 0);
  return total <= 0 ? null : waits.reduce((sum, wait) => sum + wait.capHoldMs, 0) / total;
}

/** The replay gives the real cap share when the difference is at most this part of the real share. */
export const CAP_SHARE_TOLERANCE = 0.1;

/** The gate of the replay against the history: the share of the waits under a hold of the cap. */
export interface CapShareGate {
  readonly realShare: number | null;
  readonly replayShare: number | null;
  readonly tolerance: number;
  /** `null` is no read: the history has no wait under a hold of the cap. */
  readonly passed: boolean | null;
}

/** This function gives the gate of the cap share. The two lists have the same leases. */
export function capShareGate(real: readonly CapWait[], replay: readonly CapWait[], tolerance: number = CAP_SHARE_TOLERANCE): CapShareGate {
  const realShare = capShare(real);
  const replayShare = capShare(replay);
  const passed = realShare === null || realShare === 0 ? null : replayShare !== null && Math.abs(replayShare - realShare) <= tolerance * realShare;
  return { realShare, replayShare, tolerance, passed };
}

/** The highest kernel pools of one hour, in MB: the history, the replay of the old rule and the replay of the new rule. */
export interface PoolLevelHour {
  readonly start: number;
  readonly realMb: number;
  readonly oldMb: number;
  readonly newMb: number;
}

/** The gate of the kernel pools: the new rule lets no hour pass the level. */
export interface PoolLevelGate {
  readonly levelMb: number;
  /** The hours in which the history and the replay of the old rule stay under the level. Only these hours test the new rule. */
  readonly tested: number;
  /** The tested hours in which the new rule passes the level. */
  readonly passedLevel: readonly PoolLevelHour[];
  /** The count of the hours at or above the level with the old rule too. */
  readonly overBefore: number;
  /** The largest rise of the pools in an hour from the old rule to the new rule, in MB. */
  readonly mostRiseMb: number;
  /** `null` is no read: there is no tested hour, or the level is off. */
  readonly passed: boolean | null;
}

/** This function gives the gate of the kernel pools from two replays of one history: the old rule and the new rule. */
export function poolLevelGate(old: readonly ReplayPools[], next: readonly ReplayPools[], levelMb: number): PoolLevelGate {
  const hours = new Map<number, { realMb: number; oldMb: number; newMb: number }>();
  const add = (rows: readonly ReplayPools[], key: "oldMb" | "newMb"): void => {
    for (const row of rows) {
      const start = Math.floor(row.at / HOUR_MS) * HOUR_MS;
      const hour = hours.get(start) ?? { realMb: 0, oldMb: 0, newMb: 0 };
      hour.realMb = Math.max(hour.realMb, row.realMb);
      hour[key] = Math.max(hour[key], row.modelMb);
      hours.set(start, hour);
    }
  };
  add(old, "oldMb");
  add(next, "newMb");
  const all = [...hours].sort((a, b) => a[0] - b[0]).map(([start, hour]) => ({ start, ...hour }));
  const tested = levelMb <= 0 ? [] : all.filter((hour) => hour.realMb < levelMb && hour.oldMb < levelMb);
  const passedLevel = tested.filter((hour) => hour.newMb >= levelMb);
  return {
    levelMb,
    tested: tested.length,
    passedLevel,
    overBefore: levelMb <= 0 ? 0 : all.length - tested.length,
    mostRiseMb: all.reduce((most, hour) => Math.max(most, hour.newMb - hour.oldMb), 0),
    passed: tested.length === 0 ? null : passedLevel.length === 0,
  };
}
