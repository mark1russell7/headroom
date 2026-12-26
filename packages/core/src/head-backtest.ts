/**
 * The replay of the head wait over each hour of a history (h318).
 *
 * The first request of the queue keeps its place after a wait, the head wait. This module replays each hour of the
 * history on the real broker with some head waits. It then compares each hour with the replay of the old wait of 10 minutes.
 *
 * - Each hour is one replay of its own, so a fault in one hour does not move into the next hour.
 * - The arrivals of an hour are its requests, and the requests of an earlier hour that still waited at its start. The
 *   replay gives such a request at the start of the hour.
 * - The leases that ran at the start of the hour are standing leases. The broker holds their room until their real end.
 * - Each lease has the run that the ladder of the runs predicted at its request. It then runs its real time, so the
 *   overruns of the history are in the replay.
 * - A lease with a measured use keeps it. The sum of the peaks of the other leases is often more than the memory in use.
 *   The jobs have their peaks at different times. So the replay fits these peaks to the measured memory (`fitUses`).
 * - A job that ran past its predicted run has the time left of the longer past runs (H225), as in the engine. The past runs
 *   are the runs of the same job, then the runs of the size class of its memory, then all runs. The history has no key of a
 *   job, so the two sources of the key are not in the replay.
 * - The measured load of the other processes is the same for each head wait.
 * - The replay has only the memory. A wait for the start cap, a slot or a condition is not in it. So the report also gives
 *   the real waits of the hour.
 *
 * The gate has two parts, for each hour. The sum and the p95 of the waits do not go up. The longest wait of the largest
 * leases and the longest wait of a lease do not go up.
 *
 * A small change of the time of a tick changes the order of the grants, and thus the waits of a full hour. So each replay
 * runs on eleven grids of ticks. A measure goes up only when its low value over the grids is above the high value of the
 * old wait. Ranges that overlap are the noise of the replay, and no result. A change of 1 MB can move one grid far away.
 * Thus the low value and the high value leave out one grid at each end.
 */
import { withErrorKind } from "@mark1russell7/otel-ts/error-kind";
import { quantile } from "@mark1russell7/rigor-statistics";
import { HOLDS_POLICY } from "./pool.ts";
import { PEAK_RUNS, predictRunLeftMs } from "./predict.ts";
import { curveAt, poolReplay, REPLAY_TICK_MS, type PoolLease, type PoolMemorySample, type StandingLease, type UsePoint } from "./pool-replay.ts";

const MINUTE_MS = 60_000;
const HOUR_MS = 3_600_000;

/** The head waits of the replay: 0, 1, 2, 5 and 10 minutes. */
export const HEAD_BACKTEST_WAITS_MS: readonly number[] = [0, 1, 2, 5, 10].map((minutes) => minutes * MINUTE_MS);

/** The head wait that the gate compares with: the wait of 10 minutes before h316. */
export const HEAD_BACKTEST_BASE_MS: number = 10 * MINUTE_MS;

/** The time after the hour in which its waiting leases can still start. */
export const HEAD_BACKTEST_DRAIN_MS: number = HOUR_MS;

/** The ticks of the eleven grids of the replay, from 13 to 17 seconds, in ms. The spread over them is the noise of a measure. */
export const HEAD_BACKTEST_TICKS_MS: readonly number[] = Array.from({ length: 11 }, (_, index) => 13_000 + 400 * index);

/** The part of the grids below the low value of a measure, and above its high value: one grid of eleven. */
const OUTLIERS = 0.1;

/** The rise that has no practical effect: 1 minute, also in a sum of waits. */
export const HEAD_BACKTEST_SLACK_MS: number = MINUTE_MS;

/** The hour slots before the start that a standing lease gives to the broker. */
const STANDING_SLOTS = 3;

/** The past runs of a size class or of all jobs, as in `Store.runTimesOfSize`. */
const CLASS_RUNS = 50;

/** One hour of the history: the input of one replay. */
export interface HeadHour {
  readonly start: number;
  /** The leases that asked in the hour, or that still waited at its start. */
  readonly leases: readonly PoolLease[];
  /** The leases that ran at the start of the hour. */
  readonly standing: readonly StandingLease[];
  readonly memory: readonly PoolMemorySample[];
  /** The past runs of the job of each lease in ms, by the id of the lease. A job with no past run is not in the map. */
  readonly pastRuns: ReadonlyMap<string, readonly number[]>;
  /** The sum of the real waits of the leases in the hour, in ms. It has each cause of a wait, also the start cap, a slot and a condition. */
  readonly realSumMs: number;
}

/** The measures of one hour at one head wait, on one grid of ticks. */
export interface HeadHourMeasures {
  readonly headWaitMs: number;
  readonly tickMs: number;
  readonly leases: number;
  readonly sumMs: number;
  readonly p95Ms: number;
  /** The longest wait of the leases with the largest amount of the hour. */
  readonly largestMs: number;
  readonly longestMs: number;
  /** The leases that did not start before the end of the drain. Their waits are lower limits. */
  readonly notStarted: number;
  readonly backfills: number;
}

/** The measures that the gate compares. */
export type HeadMeasure = "sumMs" | "p95Ms" | "largestMs" | "longestMs";

/** The measures of the first part of the gate, then the measures of the second part. */
export const HEAD_WAIT_MEASURES: readonly HeadMeasure[] = ["sumMs", "p95Ms"];
export const HEAD_STARVATION_MEASURES: readonly HeadMeasure[] = ["largestMs", "longestMs"];

/** One measure of one hour that went up against the old head wait. */
export interface HeadRise {
  readonly start: number;
  readonly measure: HeadMeasure;
  /** The high value of the old head wait over the grids. */
  readonly baseMs: number;
  /** The low value of this head wait over the grids. */
  readonly testMs: number;
}

/** The gate of one head wait over the hours. */
export interface HeadGate {
  readonly headWaitMs: number;
  readonly hours: number;
  /** The sum of all waits over the hours, at the old head wait and at this one: the median of the grids of each hour. */
  readonly baseSumMs: number;
  readonly sumMs: number;
  /** The rises of the first part: the sum and the p95 of the waits. */
  readonly waitRises: readonly HeadRise[];
  /** The rises of the second part: the longest wait of the largest leases and of a lease. */
  readonly starvationRises: readonly HeadRise[];
  readonly passed: boolean;
}

/**
 * This function gives a use curve to each lease that has a peak and no measured curve. At each memory sample, the
 * measured uses go off the memory in use. The leases with no measure share the rest. Each one gets a part in proportion to its peak, and at
 * most its peak. A lease with no sample in its run keeps no curve, so the replay gives it its peak.
 */
export function fitUses(leases: readonly PoolLease[], memory: readonly PoolMemorySample[]): PoolLease[] {
  const fitted = new Map<string, UsePoint[]>();
  const byGrant = [...leases].sort((a, b) => a.grantedAt - b.grantedAt);
  let next = 0;
  let running: PoolLease[] = [];
  for (const sample of memory) {
    for (let lease = byGrant[next]; lease !== undefined && lease.grantedAt <= sample.at; lease = byGrant[next]) {
      running.push(lease);
      next += 1;
    }
    running = running.filter((lease) => lease.endedAt > sample.at);
    let left = sample.totalMb - sample.availableMb;
    let peaks = 0;
    for (const lease of running) {
      if (lease.curve !== undefined && lease.curve.length > 0) left -= curveAt(lease.curve, sample.at - lease.grantedAt);
      else peaks += lease.peakMb ?? 0;
    }
    const share = peaks === 0 ? 0 : Math.min(1, Math.max(0, left) / peaks);
    for (const lease of running) {
      if (lease.peakMb === null || (lease.curve !== undefined && lease.curve.length > 0)) continue;
      const points = fitted.get(lease.id) ?? [];
      points.push({ afterMs: sample.at - lease.grantedAt, mb: lease.peakMb * share });
      fitted.set(lease.id, points);
    }
  }
  return leases.map((lease) => {
    const curve = fitted.get(lease.id);
    return curve === undefined ? lease : { ...lease, curve };
  });
}

/** This function gives the peaks of the clock hours before a time, from the measured use of a lease or from its peak. */
function slotsOf(lease: PoolLease, start: number): { start: number; peak: number }[] {
  const slots = new Map<number, number>();
  const oldest = Math.floor(start / HOUR_MS) * HOUR_MS - STANDING_SLOTS * HOUR_MS;
  for (const point of lease.curve ?? []) {
    const at = lease.grantedAt + point.afterMs;
    const slot = Math.floor(at / HOUR_MS) * HOUR_MS;
    if (at < start && slot >= oldest) slots.set(slot, Math.max(slots.get(slot) ?? 0, point.mb));
  }
  if (slots.size === 0 && lease.peakMb !== null) slots.set(Math.floor(lease.grantedAt / HOUR_MS) * HOUR_MS, lease.peakMb);
  return [...slots].map(([slot, peak]) => ({ start: slot, peak }));
}

/** This function gives the standing lease of a lease that ran at a time. */
function standingOf(lease: PoolLease, start: number, ids: ReadonlySet<string>): StandingLease {
  const usedMb = lease.curve !== undefined && lease.curve.length > 0 ? curveAt(lease.curve, start - lease.grantedAt) : (lease.peakMb ?? 0);
  return {
    id: lease.id,
    job: lease.job,
    amountMb: lease.amountMb,
    usedMb,
    slots: slotsOf(lease, start),
    since: lease.grantedAt,
    grantedAt: lease.grantedAt,
    endedAt: lease.endedAt,
    runMs: lease.runMs ?? null,
    ...(lease.parent !== undefined && ids.has(lease.parent) ? { parent: lease.parent } : {}),
  };
}

/** This function gives the size class of an amount of memory: the next power of 2, as in `Store.runTimesOfSize`. */
function sizeClass(amountMb: number): number {
  return Math.ceil(Math.log2(amountMb));
}

/** This function gives the past runs of each lease, the newest first. They ended before a time, and come from the first source with a run. */
function pastRunsOf(leases: readonly { readonly id: string; readonly job: string; readonly amountMb: number }[], ended: readonly PoolLease[], start: number): Map<string, readonly number[]> {
  const runs = new Map<string, number[]>();
  const add = (source: string, ms: number, limit: number): void => {
    const list = runs.get(source) ?? [];
    if (list.length < limit) list.push(ms);
    runs.set(source, list);
  };
  for (const lease of ended) {
    if (lease.endedAt >= start) continue;
    const ms = lease.endedAt - lease.grantedAt;
    add(`job ${lease.job}`, ms, PEAK_RUNS);
    add(`size ${sizeClass(lease.amountMb)}`, ms, CLASS_RUNS);
    add("all", ms, CLASS_RUNS);
  }
  const past = new Map<string, readonly number[]>();
  for (const lease of leases) {
    const list = runs.get(`job ${lease.job}`) ?? runs.get(`size ${sizeClass(lease.amountMb)}`) ?? runs.get("all");
    if (list !== undefined) past.set(lease.id, list);
  }
  return past;
}

/**
 * This function gives the hours of a history from `since` to `until`. An hour with no request or no memory sample is not
 * in the list. A lease whose outer job is not in its hour has no outer job in the replay.
 */
export function headHours(history: readonly PoolLease[], memory: readonly PoolMemorySample[], since: number, until: number): HeadHour[] {
  const leases = fitUses(history, memory);
  const newestEnd = [...history].sort((a, b) => b.endedAt - a.endedAt);
  const hours: HeadHour[] = [];
  for (let start = Math.ceil(since / HOUR_MS) * HOUR_MS; start + HOUR_MS <= until; start += HOUR_MS) {
    const stop = start + HOUR_MS;
    const samples = memory.filter((sample) => sample.at >= start - 5 * MINUTE_MS && sample.at < stop);
    const asked = leases.filter((lease) => lease.requestedAt < stop && lease.grantedAt >= start && (lease.requestedAt >= start || lease.grantedAt > start));
    if (samples.length === 0 || !asked.some((lease) => lease.requestedAt >= start)) continue;
    const ran = leases.filter((lease) => lease.grantedAt < start && lease.endedAt > start);
    const ids = new Set([...asked, ...ran].map((lease) => lease.id));
    const arrivals = asked.map((lease): PoolLease => {
      const { parent, ...rest } = lease;
      return { ...rest, requestedAt: Math.max(start, lease.requestedAt), runMs: lease.runMs ?? null, ...(parent !== undefined && ids.has(parent) ? { parent } : {}) };
    });
    hours.push({ start, leases: arrivals, standing: ran.map((lease) => standingOf(lease, start, ids)), memory: samples, pastRuns: pastRunsOf([...asked, ...ran], newestEnd, start), realSumMs: arrivals.reduce((sum, lease) => sum + lease.grantedAt - lease.requestedAt, 0) });
  }
  return hours;
}

/** This function replays one hour with one head wait on one grid of ticks, and gives its measures. */
export function headHourMeasures(hour: HeadHour, headWaitMs: number, reserveMb: number, tickMs: number = REPLAY_TICK_MS): HeadHourMeasures {
  const none = (): readonly number[] => [];
  const runLeftMs = (lease: { readonly id: string }, elapsedMs: number): number | null =>
    predictRunLeftMs({ own: () => hour.pastRuns.get(lease.id) ?? [], job: none, key: none, repo: none, size: none, all: none }, elapsedMs).ms;
  const run = poolReplay(hour.leases, hour.memory, {
    policy: HOLDS_POLICY,
    ramp: 0,
    measured: true,
    reserveMb,
    folds: [hour.start, hour.start + HOUR_MS],
    standing: hour.standing,
    broker: { headWaitMs, runLeftMs },
    tickMs,
    drainMs: HEAD_BACKTEST_DRAIN_MS,
  });
  const amounts = new Map(hour.leases.map((lease) => [lease.id, lease.amountMb]));
  const largestMb = Math.max(0, ...amounts.values());
  const waits = run.waits.map((wait) => wait.waitMs);
  return {
    headWaitMs,
    tickMs,
    leases: waits.length,
    sumMs: waits.reduce((sum, wait) => sum + wait, 0),
    p95Ms: waits.length === 0 ? 0 : quantile(waits, 0.95, "higher"),
    largestMs: Math.max(0, ...run.waits.filter((wait) => amounts.get(wait.id) === largestMb).map((wait) => wait.waitMs)),
    longestMs: Math.max(0, ...waits),
    notStarted: run.waits.filter((wait) => !wait.granted).length,
    backfills: run.backfills,
  };
}

/** One hour with its measures at each head wait and on each grid of ticks. */
export interface HeadHourRow {
  readonly start: number;
  readonly realSumMs: number;
  readonly measures: readonly HeadHourMeasures[];
}

/** This function replays each hour with each head wait on each grid of ticks. */
export function headBacktest(hours: readonly HeadHour[], reserveMb: number, waitsMs: readonly number[] = HEAD_BACKTEST_WAITS_MS, ticksMs: readonly number[] = HEAD_BACKTEST_TICKS_MS): HeadHourRow[] {
  return hours.map((hour) => ({
    start: hour.start,
    realSumMs: hour.realSumMs,
    measures: waitsMs.flatMap((headWaitMs) => ticksMs.map((tickMs) => headHourMeasures(hour, headWaitMs, reserveMb, tickMs))),
  }));
}

/** This function gives the values of a measure of an hour at a head wait, one for each grid of ticks. */
export function headValues(row: HeadHourRow, headWaitMs: number, measure: HeadMeasure): number[] {
  const values = row.measures.filter((each) => each.headWaitMs === headWaitMs).map((each) => each[measure]);
  if (values.length === 0) throw withErrorKind(new RangeError(`The row has no replay with a head wait of ${headWaitMs} ms`), "invalid");
  return values;
}

/** This function gives the high value of a measure over the grids: the highest value, less one grid of eleven. The low value is the high value of the negative values. */
function highValue(values: readonly number[]): number {
  return quantile(values, 1 - OUTLIERS, "higher");
}

/** The options of the gate of the head wait. */
export interface HeadGateOptions {
  /** The head wait that the gate compares with. The default is `HEAD_BACKTEST_BASE_MS`. */
  readonly baseMs?: number | undefined;
  /** The rise with no practical effect. The default is `HEAD_BACKTEST_SLACK_MS`. */
  readonly slackMs?: number | undefined;
}

/** This function gives the gate of one head wait over the rows of `headBacktest`. The rows must have the two head waits. */
export function headGate(rows: readonly HeadHourRow[], headWaitMs: number, options: HeadGateOptions = {}): HeadGate {
  const baseWaitMs = options.baseMs ?? HEAD_BACKTEST_BASE_MS;
  const slackMs = options.slackMs ?? HEAD_BACKTEST_SLACK_MS;
  const rises = (measures: readonly HeadMeasure[]): HeadRise[] =>
    rows.flatMap((row) =>
      measures.flatMap((measure) => {
        const baseMs = highValue(headValues(row, baseWaitMs, measure));
        const testMs = -highValue(headValues(row, headWaitMs, measure).map((value) => -value));
        return testMs - baseMs > slackMs ? [{ start: row.start, measure, baseMs, testMs }] : [];
      }),
    );
  const sumOf = (waitMs: number): number => rows.reduce((sum, row) => sum + quantile(headValues(row, waitMs, "sumMs"), 0.5), 0);
  const waitRises = rises(HEAD_WAIT_MEASURES);
  const starvationRises = rises(HEAD_STARVATION_MEASURES);
  return { headWaitMs, hours: rows.length, baseSumMs: sumOf(baseWaitMs), sumMs: sumOf(headWaitMs), waitRises, starvationRises, passed: waitRises.length === 0 && starvationRises.length === 0 };
}
