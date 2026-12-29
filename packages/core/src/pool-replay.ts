/**
 * The walk-forward replay of the grant policy of the memory (h296).
 *
 * The replay gives the real leases of a history to the real broker again, on a simulated clock, under one grant policy.
 * Thus two policies get the same requests, the same run times and the same load of the other processes.
 *
 * - The folds are days. The tables of the peak ratios of fold k come only from the leases that ended before its start.
 *   A fold with no table is not scored, because the pooled policy then keeps the rule of the holds.
 * - The store keeps the use of each lease at each minute (`UsePoint`). With `measured`, the replay gives each lease its
 *   measured use. A lease with no measure, for example a job of some seconds, keeps the model.
 * - The model of the use of a job over its run has one number, the ramp. Ramp 0 gives the peak from the grant. Ramp 1
 *   gives a straight line from 0 at the grant to the peak at the end. The replay of an old history runs at the two ends,
 *   and the gate holds only when it passes at each of them.
 * - The other load at each memory sample is the measured use of the computer, less the model use of the real leases.
 *   The replay keeps it, and adds the model use of the leases that it granted.
 * - The risk is the share of the memory samples at which the use of the granted jobs passes the budget. The budget is
 *   the memory less the load of the other processes and less the reserve.
 * - A standing lease was granted before the start, or by another path in the replay (h308). Its use is in the measured
 *   memory, so the replay adds none. The broker holds its room by its rule, and its inner leases draw from its hold.
 * - With the option `startCap`, the replay also has the start cap (`cap-replay.ts`). Each wait then has its parts: the
 *   memory, the first request and the cap.
 */

import { withErrorKind } from "@mark1russell7/otel-ts/error-kind";
import { bootstrapClusters, noiseFloor, quantile, sorted, type Interval } from "@mark1russell7/rigor-statistics";
import { Broker, type BrokerOptions, type Capacity, type Lease } from "./broker.ts";
import { ReplayCap, waitPart, type ReplayPools, type ReplayStartCap, type WaitPart, type WaitSplit } from "./cap-replay.ts";
import { POOL_MIN_RUNS, ratioTable, type GrantPolicy, type RatioTable } from "./pool.ts";
import { MEMORY } from "./types.ts";

/** The measured use of a lease at one time of its run. */
export interface UsePoint {
  /** The time from the grant of the lease, in ms. */
  readonly afterMs: number;
  readonly mb: number;
}

/** One lease of the history that the replay gives to the broker again. */
export interface PoolLease {
  readonly id: string;
  readonly job: string;
  /** The kind of the key of the job (H78), or `null` for a lease with no key. */
  readonly kind: string | null;
  /** The memory of the request, in MB. */
  readonly amountMb: number;
  /** The measured peak of the job, in MB, or `null` when no measure came. */
  readonly peakMb: number | null;
  readonly priority: number;
  /** The time limit of a loan (H219), or `null` for a lease that cannot borrow. */
  readonly loanMs: number | null;
  readonly requestedAt: number;
  readonly grantedAt: number;
  readonly endedAt: number;
  /** The id of the lease of the outer job (h290), a standing lease or a lease of the replay. A lease with no outer job has none. */
  readonly parent?: string | undefined;
  /**
   * The expected run of the job at its request, in ms (h316), as the run ladder of the engine gave it. `Infinity` gives a job
   * with no end, and `null` a job with no known run. With none, the replay gives the median of the runs of the same job
   * that ended before the fold.
   */
  readonly runMs?: number | null | undefined;
  /** The measured use of the job at each minute of its run, the oldest first. No value or an empty list gives the model. */
  readonly curve?: readonly UsePoint[] | undefined;
  /** The kind of the run: the young holds of a kind come from the own peaks of its past runs. A lease with no kind has none. */
  readonly runKind?: string | undefined;
}

/**
 * One standing lease of a replay (h308): a lease that the replay does not request. Its measured use is in the memory
 * samples. The replay adds it at its grant and releases it at its end.
 */
export interface StandingLease {
  readonly id: string;
  readonly job: string;
  readonly amountMb: number;
  /** The use of the job over the replay, in MB. */
  readonly usedMb: number;
  /** The peaks of the hour slots before the start (h232). A lease granted after the start gets its measures from its grant. */
  readonly slots: readonly { readonly start: number; readonly peak: number }[];
  /** The time of the first measure, for a lease granted before the start. */
  readonly since: number;
  readonly grantedAt: number;
  /** The end of the lease. `Infinity` gives a lease that runs after the replay. */
  readonly endedAt: number;
  readonly parent?: string | undefined;
  /** The expected run of the job, in ms (h316). `Infinity` gives a job with no end, for example a server. The default is `null`: no known run. */
  readonly runMs?: number | null | undefined;
}

/**
 * The options of the broker that a replay can change. They are the rule of the long holds and its parts (h308), and
 * the peaks of the kinds. They are also the head wait and the backfill bound of the hold of the first request (h316).
 * The last one is the time left of a job that ran past its expected run (h318).
 */
export type ReplayBrokerOptions = Pick<BrokerOptions, "kindPeakOf" | "holdRule" | "holdMargin" | "holdStepMb" | "floorOf" | "headWaitMs" | "headWaitUnknownRunMs" | "guessedStart" | "backfillMs" | "runLeftMs">;

/** The part of the broker that a replay uses. A queue with these methods can take the place of the broker in a replay. */
export type ReplayBroker = Pick<Broker, "request" | "tick" | "release" | "restore" | "restorePeaks" | "forget" | "head">;

/** One memory sample of the history. */
export interface PoolMemorySample {
  readonly at: number;
  readonly totalMb: number;
  readonly availableMb: number;
}

/** The options of one replay run. */
export interface PoolReplayOptions {
  readonly policy: GrantPolicy;
  /** The shape of the use of a job over its run, from 0 to 1. */
  readonly ramp: number;
  /** True: a lease with a measured curve uses it, and only the other leases use the ramp. The default is false. */
  readonly measured?: boolean | undefined;
  readonly reserveMb: number;
  /** The start of each fold, the oldest first, and the end of the last fold as the last entry. */
  readonly folds: readonly number[];
  /** The time between two ticks with no other event. The default is 15 s. */
  readonly tickMs?: number | undefined;
  /** The factor of each ratio of the tables. The default is 1. A factor below 1 gives a margin that is too small: the flip of the gate. */
  readonly ratioScale?: number | undefined;
  /** The fewest runs of a kind that give the kind its own table. The default is `POOL_MIN_RUNS`. */
  readonly minRuns?: number | undefined;
  /** The time after the last fold in which the waiting leases can still start. The default is 6 hours. */
  readonly drainMs?: number | undefined;
  /** The leases that the replay does not request (h308). The default is none. */
  readonly standing?: readonly StandingLease[] | undefined;
  /** The options of the broker that the replay changes (h308). The default is the options of the engine. */
  readonly broker?: ReplayBrokerOptions | undefined;
  /** The maker of the queue of the replay. The default makes the broker of the engine. `comparePicks` then compares two queues. */
  readonly makeBroker?: ((options: BrokerOptions) => ReplayBroker) | undefined;
  /** The start cap of the replay. The default is none: no lease waits for it. */
  readonly startCap?: ReplayStartCap | undefined;
  /** The replay stops early when more leases than `most` waited longer than `capMs` for the cap (H200). The default is no early stop. */
  readonly stopLate?: { readonly capMs: number; readonly most: number; readonly counts: (id: string) => boolean } | undefined;
}

/** The wait of one lease in a replay run. */
export interface ReplayWait {
  readonly id: string;
  readonly fold: number;
  /** The hour of the request from the start of the first fold: the cluster of the bootstrap. */
  readonly hour: number;
  readonly waitMs: number;
  /** False for a lease that did not start before the end of the drain. Its wait is then a lower limit. */
  readonly granted: boolean;
  /** The parts of the wait, from the reason of the broker at each tick. */
  readonly split: WaitSplit;
  /** The time of the hold of the start cap, in ms: from the first wait for the cap to the end of the wait. */
  readonly capHoldMs: number;
}

/** One memory sample of a replay run. */
export interface ReplayMinute {
  readonly at: number;
  readonly fold: number;
  readonly hour: number;
  /** The sum of the model use of the jobs that the replay granted, in MB. */
  readonly usedMb: number;
  /** The memory less the load of the other processes, in MB. */
  readonly roomMb: number;
}

/** The record of one replay run. */
export interface PoolReplayRun {
  readonly policy: GrantPolicy;
  readonly ramp: number;
  /** True when the leases with a measured curve used it. */
  readonly measured: boolean;
  readonly reserveMb: number;
  readonly ratioScale: number;
  readonly waits: readonly ReplayWait[];
  readonly minutes: readonly ReplayMinute[];
  /** For each fold, true when it has a table of the peak ratios, so that the two policies differ. */
  readonly trained: readonly boolean[];
  /**
   * The least memory that the model leaves available at a tick in the folds, in MB (h308). Below 0, the jobs passed the
   * memory of the computer. Between 0 and the reserve, they used a part of the reserve.
   */
  readonly leastAvailableMb: number;
  /** The starts of later leases before a first request that kept its place (h316): the backfill starts of the hold of H178. */
  readonly backfills: number;
  /** The kernel pools at each memory sample. With no start cap, the list is empty. */
  readonly pools: readonly ReplayPools[];
  /** True: the replay stopped early, because too many leases waited for the cap. Then `waits` has only the leases before the stop. */
  readonly stopped: boolean;
}

/** The default time between two ticks of the replay. */
export const REPLAY_TICK_MS = 15_000;

/** The default time after the last fold in which the waiting leases can still start. */
export const REPLAY_DRAIN_MS: number = 6 * 3_600_000;

const HOUR_MS = 3_600_000;

/** This function gives the model use of a job, in MB, at a time after its grant. */
export function useAt(peakMb: number, ramp: number, elapsedMs: number, runMs: number): number {
  if (runMs <= 0) return peakMb;
  return peakMb * (1 - ramp + ramp * Math.min(1, Math.max(0, elapsedMs) / runMs));
}

/**
 * This function gives the measured use of a job, in MB, at a time after its grant. Between two points, it is a straight
 * line. Before the first point it is the first use, and after the last point it is the last use. The curve is not empty.
 */
export function curveAt(curve: readonly UsePoint[], elapsedMs: number): number {
  let low = 0;
  let high = curve.length;
  // The first point after the time.
  while (low < high) {
    const middle = (low + high) >>> 1;
    if ((curve[middle]?.afterMs ?? 0) <= elapsedMs) low = middle + 1;
    else high = middle;
  }
  const before = curve[low - 1] ?? curve[0];
  const after = curve[low] ?? before;
  if (before === undefined || after === undefined) throw withErrorKind(new RangeError("The curve of a use needs one point at least"), "invalid");
  const span = after.afterMs - before.afterMs;
  return span <= 0 ? before.mb : before.mb + ((after.mb - before.mb) * Math.max(0, elapsedMs - before.afterMs)) / span;
}

/** This function gives the use of a lease of a replay at a time after its grant: its measured curve, or the model. */
function leaseUseAt(lease: PoolLease, options: Pick<PoolReplayOptions, "ramp" | "measured">, elapsedMs: number): number {
  if (options.measured === true && lease.curve !== undefined && lease.curve.length > 0) return curveAt(lease.curve, elapsedMs);
  return useAt(lease.peakMb ?? 0, options.ramp, elapsedMs, lease.endedAt - lease.grantedAt);
}

/** This function gives the part of the run time of the leases that has a measured curve, from 0 to 1. With no lease, it gives 0. */
export function measuredShare(leases: readonly PoolLease[]): number {
  let all = 0;
  let measured = 0;
  for (const lease of leases) {
    const run = Math.max(0, lease.endedAt - lease.grantedAt);
    all += run;
    if (lease.curve !== undefined && lease.curve.length > 0) measured += run;
  }
  return all === 0 ? 0 : measured / all;
}

/** The tables of the peak ratios (h296): one for each kind with enough runs, and one for all the runs. */
export interface PoolTables {
  readonly all: RatioTable | null;
  readonly byKind: ReadonlyMap<string, RatioTable>;
}

/** The options of the tables. */
export interface PoolTablesOptions {
  /** The factor of each ratio. The default is 1. */
  readonly ratioScale?: number | undefined;
  /** The fewest runs of a kind that give the kind its own table. The default is `POOL_MIN_RUNS`. */
  readonly minRuns?: number | undefined;
}

/**
 * This function gives the tables of the peak ratios from the leases that ended before a time (h296). The engine and the
 * replay use this one function, so the replay measures the tables that the engine uses. A lease with no peak, or with
 * no kind, adds to the table of all the runs only when it has a peak.
 */
export function poolTables(leases: readonly PoolLease[], before: number, options: PoolTablesOptions = {}): PoolTables {
  const scale = options.ratioScale ?? 1;
  const minRuns = options.minRuns ?? POOL_MIN_RUNS;
  const all: number[] = [];
  const kinds = new Map<string, number[]>();
  for (const lease of leases) {
    if (lease.endedAt >= before || lease.peakMb === null || !(lease.peakMb > 0) || !(lease.amountMb > 0)) continue;
    const ratio = (lease.peakMb / lease.amountMb) * scale;
    all.push(ratio);
    if (lease.kind === null) continue;
    const ratios = kinds.get(lease.kind) ?? [];
    ratios.push(ratio);
    kinds.set(lease.kind, ratios);
  }
  const byKind = new Map<string, RatioTable>();
  for (const [kind, ratios] of kinds) {
    const table = ratioTable(ratios, minRuns);
    if (table !== null) byKind.set(kind, table);
  }
  return { all: ratioTable(all, minRuns), byKind };
}

/** This function gives the table of a lease: the table of its kind, or the table of all the runs. */
export function tableOf(tables: PoolTables, kind: string | null): RatioTable | null {
  return (kind === null ? undefined : tables.byKind.get(kind)) ?? tables.all;
}

/** The tables and the run times that one fold learned from the leases that ended before its start. */
interface FoldModel extends PoolTables {
  readonly runMs: ReadonlyMap<string, number>;
}

/** This function gives the model of a fold from the leases that ended before a time. */
function foldModel(leases: readonly PoolLease[], before: number, scale: number, minRuns: number): FoldModel {
  const runs = new Map<string, number[]>();
  for (const lease of leases) {
    if (lease.endedAt >= before) continue;
    const list = runs.get(lease.job) ?? [];
    list.push(lease.endedAt - lease.grantedAt);
    runs.set(lease.job, list);
  }
  const runMs = new Map<string, number>();
  for (const [job, list] of runs) runMs.set(job, quantile(list, 0.5));
  return { ...poolTables(leases, before, { ratioScale: scale, minRuns }), runMs };
}

/** This function gives the index of the fold of a time, or -1 outside the folds. */
function foldOf(folds: readonly number[], at: number): number {
  for (let index = folds.length - 2; index >= 0; index -= 1) if (at >= (folds[index] ?? 0)) return at < (folds[index + 1] ?? 0) ? index : -1;
  return -1;
}

/**
 * This function gives the load of the other processes at each memory sample, in MB. It is the measured use of the
 * computer, less the use of the leases that ran at that time, as the replay takes it. It is at least 0.
 */
function otherLoads(leases: readonly PoolLease[], memory: readonly PoolMemorySample[], options: Pick<PoolReplayOptions, "ramp" | "measured">): number[] {
  const byGrant = [...leases].sort((a, b) => a.grantedAt - b.grantedAt);
  let next = 0;
  let running: PoolLease[] = [];
  return memory.map((sample) => {
    while (next < byGrant.length && (byGrant[next]?.grantedAt ?? 0) <= sample.at) running.push(byGrant[next++] as PoolLease);
    running = running.filter((lease) => lease.endedAt > sample.at);
    let used = 0;
    for (const lease of running) used += leaseUseAt(lease, options, sample.at - lease.grantedAt);
    return Math.max(0, sample.totalMb - sample.availableMb - used);
  });
}

/** The state of one lease in a replay run. */
interface Entry {
  readonly lease: PoolLease;
  readonly pid: number;
  readonly fold: number;
  readonly table: RatioTable | null;
  readonly runMs: number | null;
  grantedAt: number | null;
  endAt: number;
  done: boolean;
  /** The part of the wait that the last reason of the broker names, and the parts so far. */
  part: WaitPart;
  readonly split: Record<WaitPart, number>;
}

/**
 * This function replays a history under one grant policy (h296). The leases are the leases of the history that ran, with a
 * memory amount. The memory samples are the samples of the same time, the oldest first. The broker has the default
 * options of the engine, with the reserve and the policy of the options.
 */
export function poolReplay(leases: readonly PoolLease[], memory: readonly PoolMemorySample[], options: PoolReplayOptions): PoolReplayRun {
  const folds = options.folds;
  if (folds.length < 2) throw withErrorKind(new RangeError("The replay needs the start of one fold and its end at least"), "invalid");
  for (let index = 1; index < folds.length; index += 1) if (!((folds[index] ?? 0) > (folds[index - 1] ?? 0))) throw withErrorKind(new RangeError("The folds must go up in time"), "invalid");
  if (!(options.ramp >= 0 && options.ramp <= 1)) throw withErrorKind(new RangeError("The ramp must be from 0 to 1"), "invalid");
  const ran = leases.filter((lease) => lease.amountMb > 0 && lease.endedAt >= lease.grantedAt && lease.grantedAt >= lease.requestedAt);
  const scale = options.ratioScale ?? 1;
  const models = folds.slice(0, -1).map((start) => foldModel(ran, start, scale, options.minRuns ?? POOL_MIN_RUNS));
  const start = folds[0] ?? 0;
  const stop = folds[folds.length - 1] ?? 0;
  const tickMs = options.tickMs ?? REPLAY_TICK_MS;
  const drainEnd = stop + (options.drainMs ?? REPLAY_DRAIN_MS);
  const samples = memory.filter((sample) => sample.at >= start - HOUR_MS && sample.at < stop);
  const loads = otherLoads(ran, samples, options);
  const arrivals = ran.filter((lease) => lease.requestedAt >= start && lease.requestedAt < stop).sort((a, b) => a.requestedAt - b.requestedAt || a.id.localeCompare(b.id));

  const cap = options.startCap === undefined ? null : new ReplayCap(options.startCap, arrivals);

  let now = start;
  const entries = new Map<string, Entry>();
  const byPid = new Map<number, Entry>();
  const granted = new Set<Entry>();
  const useOf = (entry: Entry): number => (entry.grantedAt === null ? 0 : leaseUseAt(entry.lease, options, now - entry.grantedAt));
  let requestId = "";
  // h308: the standing leases, by id and by pid. Their pids come after the pids of the requests.
  const standing = [...(options.standing ?? [])].sort((a, b) => a.grantedAt - b.grantedAt);
  const standingById = new Map(standing.map((lease) => [lease.id, lease]));
  const standingPids = new Map(standing.map((lease, index) => [Number.MAX_SAFE_INTEGER - index, lease]));
  const standingEvents = [...standing.map((lease) => lease.grantedAt), ...standing.map((lease) => lease.endedAt)].filter((at) => at > start && Number.isFinite(at));
  const makeBroker = options.makeBroker ?? ((each: BrokerOptions): ReplayBroker => new Broker(each));
  const broker = makeBroker({
    now: () => now,
    newId: () => requestId,
    isAlive: (pid) => {
      const kept = standingPids.get(pid);
      if (kept !== undefined) return now < kept.endedAt;
      const entry = byPid.get(pid);
      return entry !== undefined && (entry.grantedAt === null || now < entry.endAt);
    },
    used: (lease, id) => {
      if (id !== MEMORY) return null;
      const kept = standingById.get(lease.id);
      if (kept !== undefined) return kept.usedMb;
      const entry = entries.get(lease.id);
      return entry === undefined || entry.grantedAt === null ? null : useOf(entry);
    },
    ...options.broker,
    reserveMb: options.reserveMb,
    // h316: a lease of the replay has its expected run, and a standing lease has its own.
    runMs: (lease) => {
      const entry = entries.get(lease.id);
      return entry === undefined ? (standingById.get(lease.id)?.runMs ?? null) : entry.runMs;
    },
    ...(cap === null ? {} : { groupConflict: (lease, others) => cap.conflict(lease, others) }),
    grant: options.policy,
    ratios: (lease) => entries.get(lease.id)?.table ?? null,
  });

  let sample = -1;
  const capacity = (): Capacity => {
    const current = samples[Math.max(0, sample)];
    const totalMb = current?.totalMb ?? 0;
    let usedMb = 0;
    for (const entry of granted) usedMb += useOf(entry);
    return { totalMb, availableMb: totalMb - (loads[Math.max(0, sample)] ?? 0) - usedMb, pools: {} };
  };

  const waits: ReplayWait[] = [];
  const minutes: ReplayMinute[] = [];
  const pools: ReplayPools[] = [];
  const unstarted = new Set<Entry>();
  const stopLate = options.stopLate;
  let late = 0;
  let stopped = false;
  /** This function adds the time of the last step to the part of each wait. */
  const splitWaits = (from: number, to: number): void => {
    for (const entry of unstarted) {
      const before = entry.split.cap;
      entry.split[entry.part] += Math.max(0, to - Math.max(from, entry.lease.requestedAt));
      if (stopLate !== undefined && before <= stopLate.capMs && entry.split.cap > stopLate.capMs && stopLate.counts(entry.lease.id)) late += 1;
    }
  };
  const waitOf = (entry: Entry, until: number, granted: boolean, capHoldMs: number): ReplayWait => {
    const { memory: memoryMs, first: firstMs, cap: capMs, other: otherMs } = entry.split;
    return { id: entry.lease.id, fold: entry.fold, hour: hourOf(entry.lease.requestedAt), waitMs: until - entry.lease.requestedAt, granted, split: { memoryMs, firstMs, capMs, otherMs }, capHoldMs };
  };
  const hourOf = (at: number): number => Math.floor((at - start) / HOUR_MS);
  let next = 0;
  let waiting = 0;
  let leastAvailableMb = Number.POSITIVE_INFINITY;
  const added = new Set<string>();
  const ended = new Set<string>();
  /** This function adds the standing leases of their grant time, and releases the standing leases at their end (h308). */
  const stand = (): void => {
    for (const [pid, lease] of standingPids) {
      if (!added.has(lease.id) && lease.grantedAt <= now && now < lease.endedAt) {
        added.add(lease.id);
        const kept: Lease = {
          id: lease.id,
          holder: "replay",
          job: lease.job,
          amounts: { [MEMORY]: lease.amountMb },
          priority: 0,
          pid,
          ttlMs: Number.MAX_SAFE_INTEGER,
          state: "granted",
          requestedAt: lease.grantedAt,
          grantedAt: lease.grantedAt,
          endedAt: null,
          heartbeatAt: now,
          reason: null,
          peakMb: null,
          ...(lease.parent === undefined ? {} : { parent: lease.parent }),
        };
        broker.restore([kept]);
        const peak = Math.max(0, ...lease.slots.map((slot) => slot.peak));
        if (lease.grantedAt <= start && lease.slots.length > 0) broker.restorePeaks([{ leaseId: lease.id, id: MEMORY, peak, since: lease.since, slots: lease.slots }]);
      }
      if (added.has(lease.id) && !ended.has(lease.id) && now >= lease.endedAt) {
        ended.add(lease.id);
        broker.release(lease.id);
      }
    }
  };
  // The sample at the start is the first row: the loop steps to it.
  while (sample + 1 < samples.length && (samples[sample + 1]?.at ?? 0) < start) sample += 1;
  for (let pid = 1; ; ) {
    let endAt = Number.POSITIVE_INFINITY;
    for (const entry of granted) endAt = Math.min(endAt, entry.endAt);
    const arrival = next < arrivals.length ? (arrivals[next]?.requestedAt ?? Number.POSITIVE_INFINITY) : Number.POSITIVE_INFINITY;
    const sampleAt = sample + 1 < samples.length ? (samples[sample + 1]?.at ?? Number.POSITIVE_INFINITY) : Number.POSITIVE_INFINITY;
    const standAt = Math.min(Number.POSITIVE_INFINITY, ...standingEvents.filter((each) => each > now));
    const at = Math.min(arrival, endAt, sampleAt, standAt, now + tickMs);
    if (at >= drainEnd || (at >= stop && waiting === 0 && granted.size === 0)) break;
    splitWaits(now, at);
    now = at;
    if (stopLate !== undefined && late > stopLate.most) {
      stopped = true;
      break;
    }
    cap?.moveTo(now);
    while (next < arrivals.length && (arrivals[next]?.requestedAt ?? 0) <= now) {
      const lease = arrivals[next++] as PoolLease;
      const fold = foldOf(folds, lease.requestedAt);
      const model = models[fold];
      const entry: Entry = {
        lease,
        pid: pid++,
        fold,
        table: model === undefined ? null : tableOf(model, lease.kind),
        runMs: lease.runMs === undefined ? (model?.runMs.get(lease.job) ?? null) : lease.runMs,
        grantedAt: null,
        endAt: Number.POSITIVE_INFINITY,
        done: false,
        part: "other",
        split: { memory: 0, first: 0, cap: 0, other: 0 },
      };
      unstarted.add(entry);
      entries.set(lease.id, entry);
      byPid.set(entry.pid, entry);
      requestId = lease.id;
      broker.request(
        {
          holder: "replay",
          job: lease.job,
          amounts: { [MEMORY]: lease.amountMb },
          priority: lease.priority,
          pid: entry.pid,
          ttlMs: Number.MAX_SAFE_INTEGER,
          ...(lease.loanMs === null ? {} : { loanMs: lease.loanMs }),
          ...(lease.parent === undefined ? {} : { parent: lease.parent }),
          ...(lease.runKind === undefined ? {} : { kind: lease.runKind }),
          startBudget: cap?.startBudgetOf(lease.id),
        },
        cap?.spawnOf(lease.id),
      );
      waiting += 1;
    }
    while (sample + 1 < samples.length && (samples[sample + 1]?.at ?? 0) <= now) sample += 1;
    stand();
    const room = capacity();
    if (now >= start && now < stop) leastAvailableMb = Math.min(leastAvailableMb, room.availableMb);
    for (const changed of broker.tick(room)) {
      const entry = entries.get(changed.id);
      if (entry === undefined || entry.done) continue;
      entry.part = waitPart(changed.reason);
      const first = entry.grantedAt === null;
      const runEnd = now + (entry.lease.endedAt - entry.lease.grantedAt);
      const capHoldMs = cap !== null && first ? cap.changed(changed, runEnd) : 0;
      if (changed.state !== "waiting") unstarted.delete(entry);
      if (changed.state === "granted" && entry.grantedAt === null) {
        entry.grantedAt = now;
        entry.endAt = runEnd;
        granted.add(entry);
        waiting -= 1;
        waits.push(waitOf(entry, now, true, capHoldMs));
      } else if (changed.state !== "granted" && changed.state !== "waiting") {
        entry.done = true;
        if (entry.grantedAt === null) {
          waiting -= 1;
          waits.push(waitOf(entry, now, false, capHoldMs));
        }
        granted.delete(entry);
        entries.delete(entry.lease.id);
        byPid.delete(entry.pid);
      }
    }
    broker.forget(now + 1);
    const current = samples[sample];
    if (current !== undefined && current.at === now && now >= start && now < stop) {
      let usedMb = 0;
      for (const entry of granted) usedMb += useOf(entry);
      minutes.push({ at: now, fold: foldOf(folds, now), hour: hourOf(now), usedMb, roomMb: current.totalMb - (loads[sample] ?? 0) });
      const kernel = cap?.pools() ?? null;
      if (kernel !== null) pools.push(kernel);
    }
  }
  const until = stopped ? now : drainEnd;
  for (const entry of entries.values()) {
    if (entry.grantedAt !== null || entry.done) continue;
    entry.split[entry.part] += Math.max(0, until - now);
    waits.push(waitOf(entry, until, false, cap === null || cap.openHoldMs(entry.lease.id) === 0 ? 0 : cap.openHoldMs(entry.lease.id) + until - now));
  }
  return {
    policy: options.policy,
    ramp: options.ramp,
    measured: options.measured === true,
    reserveMb: options.reserveMb,
    ratioScale: scale,
    waits,
    minutes,
    trained: models.map((model) => model.all !== null),
    leastAvailableMb,
    backfills: broker.head().backfills,
    pools,
    stopped,
  };
}

/** This function tells if a memory sample of a run is over the budget: the use passes the room less the reserve. */
function isOver(minute: ReplayMinute, reserveMb: number): boolean {
  return minute.usedMb > minute.roomMb - reserveMb;
}

/** The measures of one replay run over its scored folds. */
export interface PoolRunMeasures {
  readonly leases: number;
  readonly minutes: number;
  /** The p90 of the waits, in minutes. */
  readonly waitP90Min: number;
  /** The share of the memory samples over the budget: the use passes the room less the reserve. */
  readonly risk: number;
  /** The share of the memory samples at which the use passes the room: the reserve is gone too. */
  readonly riskNoReserve: number;
  /** The share of the leases that did not start before the end of the drain. */
  readonly notStarted: number;
  /** The p90 of the waits and the risk of each scored fold. */
  readonly folds: readonly { readonly fold: number; readonly waitP90Min: number; readonly risk: number }[];
}

/** This function gives the measures of a run over the folds that a test scores. */
export function poolRunMeasures(run: PoolReplayRun, scored: ReadonlySet<number>): PoolRunMeasures {
  const waits = run.waits.filter((wait) => scored.has(wait.fold));
  const minutes = run.minutes.filter((minute) => scored.has(minute.fold));
  const p90 = (list: readonly ReplayWait[]): number => (list.length === 0 ? 0 : quantile(list.map((wait) => wait.waitMs / 60_000), 0.9, "higher"));
  const share = (list: readonly ReplayMinute[], reserveMb: number): number => (list.length === 0 ? 0 : list.filter((minute) => isOver(minute, reserveMb)).length / list.length);
  return {
    leases: waits.length,
    minutes: minutes.length,
    waitP90Min: p90(waits),
    risk: share(minutes, run.reserveMb),
    riskNoReserve: share(minutes, 0),
    notStarted: waits.length === 0 ? 0 : waits.filter((wait) => !wait.granted).length / waits.length,
    folds: sorted([...scored]).map((fold) => ({
      fold,
      waitP90Min: p90(waits.filter((wait) => wait.fold === fold)),
      risk: share(
        minutes.filter((minute) => minute.fold === fold),
        run.reserveMb,
      ),
    })),
  };
}

/**
 * The margin of practical effect of the risk: 0.1 points. It is under 1.5 minutes a day more of use in the reserve.
 * It is 7% of the risk of the holds in the replay of 12-11 (1.4%). The reserve is for this use, so a smaller rise is no harm.
 */
export const RISK_MARGIN = 0.001;

/** The options of the gate of a policy against the rule of the holds. */
export interface PoolGateOptions {
  /**
   * The A/A run: the rule of the holds again, on a second grid of ticks (`tickMs`). The difference of its risk from the
   * risk of the holds in each scored fold gives the noise of the replay. Without it, the floor is the margin.
   */
  readonly aa?: PoolReplayRun | undefined;
  /** The margin of practical effect of the risk. The default is `RISK_MARGIN`. */
  readonly riskMargin?: number | undefined;
  /** The level of each interval. The default is 0.95. */
  readonly level?: number | undefined;
  /** The count of the bootstrap runs. The default is 2000. */
  readonly runs?: number | undefined;
  readonly seed?: number | string | undefined;
}

/** The result of the gate of a policy against the rule of the holds, in one replay model (h296). */
export interface PoolGate {
  readonly ramp: number;
  /** True when the two runs used the measured curves of the leases. */
  readonly measured: boolean;
  readonly scoredFolds: readonly number[];
  readonly holds: PoolRunMeasures;
  readonly policy: PoolRunMeasures;
  /** The change of the p90 of the waits, in minutes: the policy less the holds, with its interval over the hour clusters. */
  readonly waitChange: Interval;
  /** The change of the risk: the policy less the holds, with its interval over the hour clusters. */
  readonly riskChange: Interval;
  /**
   * The noise floor of the risk. It is 2 standard deviations of the A/A differences of the risk in the scored folds.
   * When the margin of practical effect is larger, the floor is that margin.
   */
  readonly riskFloor: number;
  readonly waitDown: boolean;
  readonly riskHeld: boolean;
  readonly passed: boolean;
}

/**
 * This function gives the gate of a policy against the rule of the holds (h296). The two runs replay the same history
 * with the same model. The scored folds are the folds with a table in the run of the policy. The gate has two parts:
 *
 * - The high end of the interval of the change of the p90 wait is below 0.
 * - The high end of the interval of the change of the risk is at or below the noise floor of the risk. The floor is the
 *   A/A noise of the replay, or the margin of practical effect.
 *
 * The intervals are cluster bootstraps over the hours of the history, because the leases and the samples of one hour
 * share their load.
 */
export function poolGate(holds: PoolReplayRun, policy: PoolReplayRun, options: PoolGateOptions = {}): PoolGate {
  if (holds.ramp !== policy.ramp || holds.measured !== policy.measured || holds.reserveMb !== policy.reserveMb) throw withErrorKind(new RangeError("The two runs of a gate must use the same model"), "invalid");
  const scored = new Set(policy.trained.flatMap((trained, fold) => (trained ? [fold] : [])));
  const base = poolRunMeasures(holds, scored);
  const test = poolRunMeasures(policy, scored);
  const bootstrap = { level: options.level ?? 0.95, runs: options.runs ?? 2000, seed: options.seed ?? "h296-pool-gate" };

  const baseWaits = new Map(holds.waits.map((wait) => [wait.id, wait]));
  const paired = policy.waits.flatMap((wait) => {
    const other = baseWaits.get(wait.id);
    return other === undefined || !scored.has(wait.fold) ? [] : [{ hour: wait.hour, policyMin: wait.waitMs / 60_000, holdsMin: other.waitMs / 60_000 }];
  });
  const waitChange = bootstrapClusters(
    paired,
    (row) => String(row.hour),
    (rows) =>
      rows.length === 0
        ? Number.NaN
        : quantile(
            rows.map((row) => row.policyMin),
            0.9,
            "higher",
          ) -
          quantile(
            rows.map((row) => row.holdsMin),
            0.9,
            "higher",
          ),
    bootstrap,
  );

  const baseMinutes = new Map(holds.minutes.map((minute) => [minute.at, minute]));
  const samples = policy.minutes.flatMap((minute) => {
    const other = baseMinutes.get(minute.at);
    return other === undefined || !scored.has(minute.fold) ? [] : [{ hour: minute.hour, policy: isOver(minute, policy.reserveMb) ? 1 : 0, holds: isOver(other, holds.reserveMb) ? 1 : 0 }];
  });
  const riskChange = bootstrapClusters(
    samples,
    (row) => String(row.hour),
    (rows) => (rows.length === 0 ? Number.NaN : rows.reduce((sum, row) => sum + row.policy - row.holds, 0) / rows.length),
    bootstrap,
  );
  // h296: the first run used the spread of the risk of the holds from day to day (2.2 points). That floor passed a policy
  // with no margin, so the floor is the noise of the replay: the A/A run of the holds on a second grid of ticks.
  const margin = options.riskMargin ?? RISK_MARGIN;
  const aa = options.aa === undefined ? null : poolRunMeasures(options.aa, scored);
  const differences = aa === null ? [] : aa.folds.map((fold, index) => fold.risk - (base.folds[index]?.risk ?? 0));
  const riskFloor = differences.length >= 2 ? noiseFloor(differences, { minimum: 2, margin }) : margin;
  const waitDown = waitChange.high < 0;
  const riskHeld = riskChange.high <= riskFloor;
  return { ramp: policy.ramp, measured: policy.measured, scoredFolds: sorted([...scored]), holds: base, policy: test, waitChange, riskChange, riskFloor, waitDown, riskHeld, passed: waitDown && riskHeld };
}
