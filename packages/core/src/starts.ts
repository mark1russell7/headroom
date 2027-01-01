/**
 * The process starts of each owner (H29). The AMD display driver leaks kernel memory for each new process, so the sessions
 * must see who starts the most processes.
 *
 * - The total of the computer is exact on Windows. Windows gives each new process the next sequence number. The change
 *   of the number of the newest process between two reads is the count of starts.
 * - The starts of an owner outside its jobs are a lower bound: the new processes that a read finds. A read every 10
 *   seconds misses most short processes.
 * - The starts of a leased job are exact. The job object of `headroom run` counts each process of the job, and the client
 *   reports the count with its heartbeat and its release.
 * - The holder of a lease decides the owner of the starts of its job, not the name of the job or the process tree. A
 *   shell between a session and its job can stop and break the tree. The tree decides only outside the leases.
 */

import type { Lease } from "./broker.ts";
import type { Owners } from "./resources.ts";
import type { TracedStarts } from "./trace.ts";
import type { OwnerKind, ProcessInfo } from "./types.ts";

/** The starts of one owner in one minute, as an average over the last 10 minutes. */
export interface OwnerStarts {
  /** The owner: `session:shop`, `mcp:vex`, `system` or `other`. */
  readonly owner: string;
  readonly kind: OwnerKind;
  /** All the starts of the owner in one minute: its jobs and its own commands. */
  readonly perMinute: number;
  /** The starts in one minute in the jobs of the owner. A job with a job object gives an exact count. */
  readonly jobsPerMinute: number;
  /** The new processes in one minute that the reads found outside the leases: the own commands of the owner, a lower bound. */
  readonly ownPerMinute: number;
}

/** The starts of one leased job, from the job object of `headroom run`. */
export interface JobStarts {
  /** The id of the lease. */
  readonly id: string;
  readonly job: string;
  readonly holder: string;
  /** The owner of the job, from its holder (`holderOwner`). */
  readonly owner: string;
  /** The processes that the job started so far. */
  readonly processes: number;
  /** The starts in one minute, as an average over the last 10 minutes. */
  readonly perMinute: number;
}

/** The process starts of the computer, of each owner and of each leased job. `Status.starts` gives them. */
export interface ProcessStarts {
  /** The starts of the computer in one minute, as an average over the reads of the last 10 minutes. */
  readonly perMinute: number;
  /** True: `perMinute` comes from the sequence numbers of Windows, and it is exact. False: it is a lower bound. */
  readonly exact: boolean;
  /**
   * The reads in the window with no sequence number, after a first read with one. The next read with a number counts the
   * starts of the miss too, so a miss does not make the rate a lower bound.
   */
  readonly sequenceMisses?: number;
  /** The time that the reads cover, at most 10 minutes. The churn alert needs the full window. */
  readonly spanMs: number;
  /** The owners, the most starts first. */
  readonly owners: readonly OwnerStarts[];
  /** The leased jobs with a count in the window, the most starts first. */
  readonly jobs: readonly JobStarts[];
  /**
   * The starts of the trace (H188): a name and a parent for each start in the trees of the traced owners. It is `null` or
   * absent before the first root of the trace, without a trace on the platform, and when the setting turns it off.
   */
  readonly traced?: TracedStarts | null | undefined;
}

/** The largest source of the starts of the computer, with no name of a session and no text of a command. */
export interface StartSourceName {
  /** `jobs` for the starts in the leased jobs. Else the kind of the owner whose own commands start the most processes. */
  readonly kind: OwnerKind | "jobs";
  /** The parent program and the program that it starts, for example `bash.exe > git.exe`. Without a trace, there is none. */
  readonly programs?: string | undefined;
}

/**
 * This function gives the largest source of the starts over the last 10 minutes, or `null` with no starts. The leased jobs
 * of all the owners are one source, and the own commands of each kind of owner are one source. The programs are the
 * pair of the trace with the most starts of that kind. The trace gives no pair for the jobs, because a job can have each kind.
 */
export function largestStartSource(starts: ProcessStarts): StartSourceName | null {
  const rates = new Map<OwnerKind | "jobs", number>();
  const add = (kind: OwnerKind | "jobs", rate: number): void => void rates.set(kind, (rates.get(kind) ?? 0) + rate);
  for (const owner of starts.owners) {
    add("jobs", owner.jobsPerMinute);
    add(owner.kind, owner.ownPerMinute);
  }
  let largest: OwnerKind | "jobs" | null = null;
  for (const [kind, rate] of rates) if (rate > (largest === null ? 0 : (rates.get(largest) ?? 0))) largest = kind;
  if (largest === null) return null;
  const pairs = new Map<string, number>();
  for (const source of starts.traced?.sources ?? []) {
    if (source.kind !== largest) continue;
    const pair = `${source.parent} > ${source.name}`;
    pairs.set(pair, (pairs.get(pair) ?? 0) + source.perMinute);
  }
  let programs: string | undefined;
  for (const [pair, rate] of pairs) if (rate > (programs === undefined ? 0 : (pairs.get(programs) ?? 0))) programs = pair;
  return { kind: largest, ...(programs === undefined ? {} : { programs }) };
}

/** The process starts before the first two reads: no rate and no owner. */
export const NO_STARTS: ProcessStarts = { perMinute: 0, exact: false, spanMs: 0, owners: [], jobs: [] };

const MINUTE_MS = 60_000;
/** The window of the rates. */
export const STARTS_WINDOW_MS: number = 10 * MINUTE_MS;
/** The window of the rate of the condition `starts<N` (H31): a short window, so a waiting lease starts soon after a burst ends. */
export const RECENT_STARTS_MS: number = 2 * MINUTE_MS;

/**
 * The id of the sample of the start rate over `RECENT_STARTS_MS`. The sample `procs` is an average over
 * `STARTS_WINDOW_MS`. The start cap reads the short window, so its replay needs the same window.
 */
export const RECENT_STARTS_SAMPLE = "procs:recent";
/** A process that the previous read did not have, and that started this long before it, is not new. The previous read missed it. */
const MISSED_MS = 5000;
/** The count of owners in `ProcessStarts.owners`. */
const OWNERS_KEPT = 10;

/** This function rounds to one decimal. */
const round = (value: number): number => Math.round(value * 10) / 10;

/**
 * This function tells if a process is new since the previous read. `before` is the start of the process with the same ID
 * in the previous read, or `undefined` when that read did not have the ID. A different start shows a new process with
 * the ID of an ended process. The idle process (ID 0) is not new at any time.
 */
export function isNewProcess(info: ProcessInfo, before: { readonly startedAt: number | undefined } | undefined, previousAt: number): boolean {
  if (info.pid === 0) return false;
  if (before === undefined) return info.startedAt === undefined || info.startedAt >= previousAt - MISSED_MS;
  return before.startedAt !== undefined && info.startedAt !== undefined && info.startedAt !== before.startedAt;
}

/** One read of the processes: its time, the time that it covers and the new processes that it found. */
interface StartRead {
  readonly at: number;
  readonly spanMs: number;
  /**
   * The exact starts of the computer since the last read with a sequence number, or `undefined`. After a miss, this count
   * covers more time than `spanMs`.
   */
  readonly starts: number | undefined;
  /** The time that `starts` covers: the time since the last read with a sequence number. */
  readonly startsSpanMs: number;
  /** True for a read with no sequence number after a read with one. */
  readonly missed: boolean;
  /** The new processes outside the leases, by owner. */
  readonly own: ReadonlyMap<string, number>;
  /** The new processes in each lease, by lease and owner. */
  readonly leased: ReadonlyMap<string, ReadonlyMap<string, number>>;
}

/** The reports of one leased job: `[at, processes]`, the oldest first. */
interface JobReports {
  readonly job: string;
  readonly holder: string;
  owner: string;
  kind: OwnerKind;
  points: (readonly [at: number, processes: number])[];
}

/**
 * This function gives the owner of the starts of a leased job from the holder of the lease. A session with the name of
 * the holder gives `session:<holder>`. Without that session, the holder is its own owner. The process tree does not
 * decide, because a shell between the session and the job can stop.
 */
export function holderOwner(holder: string, kindOf: ReadonlyMap<string, OwnerKind>): { readonly owner: string; readonly kind: OwnerKind } {
  const session = `session:${holder}`;
  if (kindOf.get(session) === "session") return { owner: session, kind: "session" };
  return { owner: holder, kind: kindOf.get(holder) ?? "other" };
}

function add(into: Map<string, number>, key: string, amount: number): void {
  into.set(key, (into.get(key) ?? 0) + amount);
}

/**
 * The tracker of the process starts. The engine gives it each read of the processes with the sequence number of
 * Windows, and each count of a job object from a client. It keeps the starts of the last live processes, the reads
 * of the last 10 minutes and the reports of the jobs of the last 10 minutes.
 */
export class StartTracker {
  readonly #windowMs: number;
  /** The start of each live process at the last read. */
  #last = new Map<number, number | undefined>();
  #lastAt: number | null = null;
  #lastSequence: number | undefined;
  /** The time of the first read since the start of the tracker or since a gap. The counts of the computer start here. */
  #countsFrom: number | null = null;
  /** The time of the last read with a sequence number. */
  #lastSequenceAt: number | null = null;
  #reads: StartRead[] = [];
  readonly #kinds = new Map<string, OwnerKind>();
  readonly #jobs = new Map<string, JobReports>();

  constructor(windowMs: number = STARTS_WINDOW_MS) {
    this.#windowMs = windowMs;
  }

  /**
   * This function adds one read of the processes. `sequence` is the sequence number of the newest process, when the
   * platform gives it. The first read only keeps the processes. The holder of a lease in `leases` decides the owner of
   * the new processes of that lease.
   */
  read(at: number, processes: readonly ProcessInfo[], owners: Owners, sequence?: number, leases: readonly Lease[] = []): void {
    const previousAt = this.#lastAt;
    if (previousAt !== null && at > previousAt) {
      const own = new Map<string, number>();
      const leased = new Map<string, Map<string, number>>();
      const holders = new Map(leases.map((each) => [each.id, each.holder]));
      for (const info of processes) {
        const before = this.#last.has(info.pid) ? { startedAt: this.#last.get(info.pid) } : undefined;
        if (!isNewProcess(info, before, previousAt)) continue;
        const lease = owners.leaseOf.get(info.pid);
        const holder = lease === undefined ? undefined : holders.get(lease);
        const tree = owners.ownerOf.get(info.pid) ?? "other";
        const { owner, kind } = holder === undefined ? { owner: tree, kind: owners.kindOf.get(tree) } : holderOwner(holder, owners.kindOf);
        this.#kinds.set(owner, kind ?? this.#kinds.get(owner) ?? "other");
        if (lease === undefined) {
          add(own, owner, 1);
          continue;
        }
        let byOwner = leased.get(lease);
        if (byOwner === undefined) {
          byOwner = new Map();
          leased.set(lease, byOwner);
        }
        add(byOwner, owner, 1);
      }
      // The newest live process can be older than the newest process of the previous read, so the number keeps its highest value.
      const known = sequence !== undefined && this.#lastSequence !== undefined && this.#lastSequenceAt !== null;
      const starts = known ? Math.max(0, sequence - (this.#lastSequence ?? sequence)) : undefined;
      const startsSpanMs = known ? at - (this.#lastSequenceAt ?? at) : 0;
      const missed = sequence === undefined && this.#lastSequence !== undefined;
      this.#reads = [...this.#reads.filter((each) => at - each.at < this.#windowMs), { at, spanMs: at - previousAt, starts, startsSpanMs, missed, own, leased }];
    }
    // Only the live processes stay, so the map does not grow.
    this.#last = new Map(processes.map((info) => [info.pid, info.startedAt]));
    this.#lastAt = at;
    this.#countsFrom ??= at;
    // 2026-11-17: a read with no number cleared the last number, so one miss made the next read miss too. The window then
    // gave a lower bound for 10 minutes. A miss keeps the last number and its time.
    if (sequence !== undefined) {
      this.#lastSequence = Math.max(sequence, this.#lastSequence ?? sequence);
      this.#lastSequenceAt = at;
    }
    this.#prune(at);
  }

  /**
   * This function adds a count of the job object of a lease: the processes that the job started so far. The holder of the
   * lease decides the owner of the job, also when the processes of the job ended before a read.
   */
  report(lease: Lease, at: number, processes: number, owners: Owners): void {
    const { owner, kind } = holderOwner(lease.holder, owners.kindOf);
    let entry = this.#jobs.get(lease.id);
    if (entry === undefined) {
      entry = { job: lease.job, holder: lease.holder, owner, kind, points: [] };
      // A job has no process at its grant.
      if (lease.grantedAt !== null && lease.grantedAt < at) entry.points.push([lease.grantedAt, 0]);
      this.#jobs.set(lease.id, entry);
    }
    entry.owner = owner;
    entry.kind = kind;
    const total = Math.max(processes, entry.points.at(-1)?.[1] ?? 0);
    const from = at - this.#windowMs;
    // The points of the window stay, with the newest point before the window as the base of the rate.
    const base = entry.points.findLastIndex((point) => point[0] <= from);
    entry.points = [...entry.points.slice(Math.max(0, base)), [at, total]];
  }

  /** This function gives the counts of a leased job in the window: `[at, processes]`, the oldest first (H47). The first point can be its grant. */
  points(id: string): readonly (readonly [at: number, processes: number])[] {
    return this.#jobs.get(id)?.points ?? [];
  }

  /**
   * This function marks a gap after a sleep of the computer (H30). The next read only keeps the processes and the sequence
   * number, so no rate spans the sleep. The count of each job starts again at the wake, because no process starts in a sleep.
   */
  gap(at: number): void {
    this.#lastAt = null;
    this.#lastSequence = undefined;
    this.#lastSequenceAt = null;
    for (const entry of this.#jobs.values()) {
      const last = entry.points.at(-1);
      entry.points = last === undefined ? [] : [[at, last[1]]];
    }
  }

  /** This function gives the starts of the computer, of each owner and of each leased job over the last 10 minutes. */
  summary(now: number): ProcessStarts {
    const reads = this.#reads.filter((each) => now - each.at < this.#windowMs);
    const spanMs = reads.reduce((sum, each) => sum + each.spanMs, 0);
    const rate = (count: number): number => (spanMs > 0 ? (count * MINUTE_MS) / spanMs : 0);
    const own = new Map<string, number>();
    const leased = new Map<string, Map<string, number>>();
    let exactStarts = 0;
    let exactSpanMs = 0;
    let misses = 0;
    for (const each of reads) {
      exactStarts += each.starts ?? 0;
      if (each.starts !== undefined) exactSpanMs += each.startsSpanMs;
      if (each.missed) misses++;
      for (const [owner, count] of each.own) add(own, owner, count);
      for (const [lease, byOwner] of each.leased) {
        let sums = leased.get(lease);
        if (sums === undefined) {
          sums = new Map();
          leased.set(lease, sums);
        }
        for (const [owner, count] of byOwner) add(sums, owner, count);
      }
    }
    const jobs: JobStarts[] = [];
    const jobsOf = new Map<string, number>();
    const kinds = new Map(this.#kinds);
    for (const [id, entry] of this.#jobs) {
      const last = entry.points.at(-1);
      // The rate uses the counts between the first and the last read of the computer. A newer count, or the starts of a job
      // from before the first read, are not in the count of the computer, so an owner had more starts than the computer.
      const counted = entry.points.findLast((point) => point[0] <= (this.#lastAt ?? now)) ?? last;
      const early = this.#countsFrom;
      const base =
        entry.points.findLast((point) => point[0] <= now - this.#windowMs && (early === null || point[0] >= early)) ??
        entry.points.find((point) => early === null || point[0] >= early) ??
        last;
      if (last === undefined || counted === undefined || base === undefined) continue;
      // The starts of the job in the window, over the span of the reads (as the own commands), or over the time from its
      // base point when that time is longer. 2026-12-05: the rate was over the time from the grant, so a job of 26 starts
      // read 6 seconds after its grant added 260 a minute to its owner, and not 2.6 over the 10 minutes of the window.
      const spanOfJobMs = Math.max(spanMs, now - base[0]);
      const perMinute = spanOfJobMs > 0 ? (Math.max(0, counted[1] - base[1]) * MINUTE_MS) / spanOfJobMs : 0;
      // The holder decides the owner of the job (`report`).
      const owner = entry.owner;
      if (!kinds.has(owner)) kinds.set(owner, entry.kind);
      jobs.push({ id, job: entry.job, holder: entry.holder, owner, processes: last[1], perMinute: round(perMinute) });
      add(jobsOf, owner, perMinute);
    }
    // A lease with no count (`--keep`, or no job object) gives the new processes of its tree, a lower bound.
    for (const [lease, byOwner] of leased) if (!this.#jobs.has(lease)) for (const [owner, count] of byOwner) add(jobsOf, owner, rate(count));
    const owners = [...new Set([...own.keys(), ...jobsOf.keys()])]
      .map((owner) => {
        const ownPerMinute = rate(own.get(owner) ?? 0);
        const jobsPerMinute = jobsOf.get(owner) ?? 0;
        return { owner, kind: kinds.get(owner) ?? "other", perMinute: round(ownPerMinute + jobsPerMinute), jobsPerMinute: round(jobsPerMinute), ownPerMinute: round(ownPerMinute) };
      })
      .filter((each) => each.perMinute > 0)
      .sort((a, b) => b.perMinute - a.perMinute)
      .slice(0, OWNERS_KEPT);
    // The rate is exact when a read of the window has a count from the sequence numbers. It covers the time of its counts.
    const exact = exactSpanMs > 0;
    const lowerBound = [...own.values()].reduce((sum, count) => sum + rate(count), 0) + [...jobsOf.values()].reduce((sum, value) => sum + value, 0);
    return {
      perMinute: round(exact ? (exactStarts * MINUTE_MS) / exactSpanMs : lowerBound),
      exact,
      sequenceMisses: misses,
      spanMs,
      owners,
      jobs: jobs.sort((a, b) => b.perMinute - a.perMinute || b.processes - a.processes),
    };
  }

  /**
   * This function gives the starts of the computer in one minute over the reads of the last `windowMs`, as a whole number.
   * It gives `null` before two reads. The rate is exact when a read of the window has a count from the sequence numbers.
   * Otherwise, it is a lower bound: the new processes that the reads found.
   */
  recent(now: number, windowMs: number = RECENT_STARTS_MS): number | null {
    const reads = this.#reads.filter((each) => now - each.at < windowMs);
    const spanMs = reads.reduce((sum, each) => sum + each.spanMs, 0);
    if (spanMs <= 0) return null;
    const counted = reads.filter((each) => each.starts !== undefined);
    const countedMs = counted.reduce((sum, each) => sum + each.startsSpanMs, 0);
    if (countedMs > 0) return Math.round((counted.reduce((sum, each) => sum + (each.starts ?? 0), 0) * MINUTE_MS) / countedMs);
    let count = 0;
    for (const each of reads) {
      for (const found of each.own.values()) count += found;
      for (const byOwner of each.leased.values()) for (const found of byOwner.values()) count += found;
    }
    return Math.round((count * MINUTE_MS) / spanMs);
  }

  /** This function removes the jobs with no count in the window, and the kinds of the owners that left the window. */
  #prune(now: number): void {
    for (const [id, entry] of this.#jobs) if ((entry.points.at(-1)?.[0] ?? 0) <= now - this.#windowMs) this.#jobs.delete(id);
    const owners = new Set<string>();
    for (const each of this.#reads) {
      for (const owner of each.own.keys()) owners.add(owner);
      for (const byOwner of each.leased.values()) for (const owner of byOwner.keys()) owners.add(owner);
    }
    for (const owner of this.#kinds.keys()) if (!owners.has(owner)) this.#kinds.delete(owner);
  }
}

/** This function writes a count for a person, as a whole number with commas: 9800 gives "9,800". */
export function countText(value: number): string {
  return Math.round(value).toLocaleString("en-US");
}

/**
 * This function gives the text of one owner, for example "session:client 410 (jobs 12, own commands 398, job e2e: 9,800 so
 * far)". An owner with no job gives only its name and its starts in one minute.
 */
export function ownerStartsText(owner: OwnerStarts, jobs: readonly JobStarts[]): string {
  const top = jobs.find((each) => each.owner === owner.owner);
  if (owner.jobsPerMinute <= 0 && top === undefined) return `${owner.owner} ${countText(owner.perMinute)}`;
  const job = top === undefined ? "" : `, job ${top.job}: ${countText(top.processes)} so far`;
  return `${owner.owner} ${countText(owner.perMinute)} (jobs ${countText(owner.jobsPerMinute)}, own commands ${countText(owner.ownPerMinute)}${job})`;
}

/** This function gives the owners with the most starts as text, at most `limit`, or "" when no owner starts one process in one minute. */
export function topStartsText(starts: ProcessStarts, limit: number): string {
  return starts.owners
    .filter((each) => each.perMinute >= 1)
    .slice(0, limit)
    .map((each) => ownerStartsText(each, starts.jobs))
    .join(", ");
}

/**
 * This function gives the line of `headroom status`, for example "Process starts: 820 a minute. Most (at least):
 * session:shop 410.". It gives `null` before two reads.
 */
export function startsLine(starts: ProcessStarts, limit = 3): string | null {
  if (starts.spanMs <= 0) return null;
  const most = topStartsText(starts, limit);
  const named = most === "" ? "" : ` Most${starts.exact ? " (at least)" : ""}: ${most}.`;
  return `Process starts: ${countText(starts.perMinute)} a minute${starts.exact ? "" : " (at least)"}.${named}`;
}

/** One sample of the start rate (the instance `procs`): the time in ms since the epoch, and the starts in one minute, or `null`. */
export type RatePoint = readonly [at: number, perMinute: number | null];

/** The longest step between two samples of the start rate that counts. A longer step is a gap, for example a sleep or a stop of the daemon. */
export const RATE_STEP_MAX_MS: number = 5 * MINUTE_MS;

/**
 * This function counts the process starts from `from` to `to` (H63). The input is the samples of the start rate, the oldest
 * first, for example the instance `procs` of the store, one sample each minute. Each step between two samples counts the
 * rate of its later sample over the part of the step in the window. A step longer than `RATE_STEP_MAX_MS` or with no rate
 * is a gap. The count covers the gaps at the rate of the steps, but it gives `null` when the steps cover less than 90 % of
 * the window.
 */
export function startsFromRates(points: readonly RatePoint[], from: number, to: number): number | null {
  if (!(to > from)) return null;
  let count = 0;
  let coveredMs = 0;
  for (let i = 1; i < points.length; i++) {
    const [before] = points[i - 1] as RatePoint;
    const [at, perMinute] = points[i] as RatePoint;
    if (perMinute === null || at - before > RATE_STEP_MAX_MS || at <= from || before >= to) continue;
    const stepMs = Math.min(at, to) - Math.max(before, from);
    count += (perMinute * stepMs) / MINUTE_MS;
    coveredMs += stepMs;
  }
  return coveredMs >= 0.9 * (to - from) ? (count * (to - from)) / coveredMs : null;
}

/** The growth of the two kernel pools against the process starts in one window (H63). */
export interface StartCost {
  /** The length of the window in minutes: the last hour, or less after a start of the computer or a wake. */
  readonly minutes: number;
  /** The growth of the non-paged pool and the paged pool together in the window, in MB. It is negative when the pools fell. */
  readonly growthMb: number;
  /** The process starts in the window. */
  readonly starts: number;
  /** The growth for each start in bytes, or `null` with no starts or no growth. */
  readonly bytesPerStart: number | null;
}

/** This function gives the cost of a process start in kernel memory from the growth of the pools and the starts of one window (H63). */
export function startCost(minutes: number, growthMb: number, starts: number): StartCost {
  const bytesPerStart = starts >= 1 && growthMb > 0 ? Math.round((growthMb * 1_048_576) / starts) : null;
  return { minutes: Math.round(minutes), growthMb: Math.round(growthMb), starts: Math.round(starts), bytesPerStart };
}

/** The growth of the kernel pools that the cost of one window forecast for the next window, against the real growth. */
export interface PoolForecastError {
  /** The cost of one start in the window before, times the starts of this window, in MB. */
  readonly forecastMb: number;
  /** The change of the kernel pools in this window, in MB. It is negative when the pools fell. */
  readonly realMb: number;
  /** The forecast less the real growth, in MB. Above 0, the forecast was too high. */
  readonly errorMb: number;
}

/**
 * This function compares the cost of a process start in one window with the kernel pools of the next window. It gives
 * `null` when the window before gave no cost: then the cap had no forecast.
 */
export function poolForecastError(before: StartCost, after: StartCost): PoolForecastError | null {
  if (before.bytesPerStart === null) return null;
  const forecastMb = (before.bytesPerStart * after.starts) / 1_048_576;
  return { forecastMb, realMb: after.growthMb, errorMb: forecastMb - after.growthMb };
}

/** This function writes a size in bytes for a person: "870 B", "3.6 KB". */
function bytesText(bytes: number): string {
  return bytes < 1024 ? `${Math.round(bytes)} B` : `${(bytes / 1024).toFixed(1)} KB`;
}

/**
 * This function gives the text of the cost of a process start (H63), for example "Process starts: 84,200 in the last 60
 * minutes. The kernel pools grew 310 MB in that time, 3.8 KB for each start. Fewer starts slow this growth with no reboot."
 */
export function startCostText(cost: StartCost): string {
  const head = `Process starts: ${countText(cost.starts)} in the last ${cost.minutes} minutes.`;
  if (cost.bytesPerStart !== null) {
    return `${head} The kernel pools grew ${countText(cost.growthMb)} MB in that time, ${bytesText(cost.bytesPerStart)} for each start. Fewer starts slow this growth with no reboot.`;
  }
  if (cost.growthMb < 0) return `${head} The kernel pools fell ${countText(-cost.growthMb)} MB in that time.`;
  return `${head} The kernel pools did not grow in that time.`;
}
