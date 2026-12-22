/**
 * The jobs that start many processes (H47). A burst of process starts can stop the start of a browser with 0xC0000142.
 * The memory and the desktop heap can have room at that time. Thus a spawn-heavy job and a browser test do not run at
 * the same time.
 *
 * - Measure: the job object of `headroom run` counts the processes of its job. The client reports the count every 30
 *   seconds and at the release. The lease keeps its peak starts in one minute over a window of 30 seconds.
 * - Learn: a job name is spawn-heavy when the peak of its past runs is above the limit. The rule is the rule of
 *   `--mem auto`: the 90th percentile of the last 20 runs, the runs of the same holder first.
 * - Promote: a job that is not spawn-heavy becomes spawn-heavy when its own peak goes above the limit.
 * - Admit: a spawn-heavy lease and a lease with the slot `browser` do not run at the same time, in each order.
 * - The sum: several moderate jobs together can also make a burst. Beside a browser test, the sum of the rates of the
 *   other leases stays at or below the limit, in each order.
 */

import { quantile } from "@mark1russell7/rigor-statistics";
import type { Lease } from "./broker.ts";
import { countText, RECENT_STARTS_MS } from "./starts.ts";

/** The slot of the browser tests. `headroom run` adds it by itself to a command that runs browser tests. */
export const BROWSER_SLOT = "browser";

/** The default limit of a spawn-heavy job: its peak starts in one minute. `headroom config spawn-heavy <n>` changes it. */
export const SPAWN_HEAVY_DEFAULT = 600;

/** The shortest window of a rate of starts. A shorter window counts as this long, so a short burst at the start of a job gives no false peak. */
export const SPAWN_WINDOW_MS = 30_000;

/** The count of past runs that the learned peak uses, as `--mem auto` does. */
export const SPAWN_RUNS = 20;

/** The time with no window above the limit after which a measured spawn-heavy job stops being spawn-heavy (H58). */
export const SPAWN_QUIET_MS: number = 5 * 60_000;

const MINUTE_MS = 60_000;

/**
 * Where the spawn class of a lease comes from: `history` (the past runs of the job name), `declared` (`--spawn-heavy`),
 * `opted-out` (`--no-spawn-heavy`), `live` (the rate of the job itself went above the limit) or `settled` (the job was
 * spawn-heavy from its past runs or its own rate, and then stayed under the limit for 5 minutes).
 */
export type SpawnSource = "history" | "declared" | "opted-out" | "live" | "settled";

/** The spawn class of a lease (H47). */
export interface SpawnClass {
  /** True: the job starts many processes, so no browser test runs beside it. */
  readonly heavy: boolean;
  readonly source: SpawnSource;
  /**
   * The peak starts in one minute that decided the class. For `history`, it is the learned peak of the past runs. For
   * `live`, it is the peak of this run when it went above the limit. It is `null` without a measurement.
   */
  readonly perMinute: number | null;
  /**
   * The learned starts in one minute over the window of the start cap (`windowStartRate`), for the rule `window` of the
   * cap. The limit of a spawn-heavy job uses `perMinute`. A class from an option, a live class and an old class can have none.
   */
  readonly windowPerMinute?: number | undefined;
  /** The count of past runs that the learned peak uses. */
  readonly runs: number;
}

/**
 * This function gives the 90th percentile of a list, as `--mem auto` uses it. Up to 10 values, it is the highest value. It gives `null` for an empty list.
 * The quantile comes from the statistics home (`higher` method), which gives the same values as the local copy of before (H78).
 */
export function percentile90(values: readonly number[]): number | null {
  return values.length === 0 ? null : quantile(values, 0.9, "higher");
}

/**
 * This function gives the starts in one minute over the last window of the reports of a job: `[at, processes]`, the
 * oldest first. The window starts at the newest report that is 30 seconds or more older than the last report. A window
 * shorter than 30 seconds counts as 30 seconds. With fewer than two reports, the function gives `null`.
 */
export function windowRate(points: readonly (readonly [at: number, processes: number])[], windowMs: number = SPAWN_WINDOW_MS): number | null {
  const last = points.at(-1);
  if (last === undefined || points.length < 2) return null;
  const base = points.findLast((point) => point[0] <= last[0] - windowMs) ?? points[0];
  if (base === undefined || base === last) return null;
  return (Math.max(0, last[1] - base[1]) * MINUTE_MS) / Math.max(last[0] - base[0], windowMs);
}

/** This function gives the average starts in one minute of a run: its processes over its run time. A run shorter than 30 seconds counts as 30 seconds. */
export function averageRate(processes: number, ranMs: number): number {
  return (processes * MINUTE_MS) / Math.max(ranMs, SPAWN_WINDOW_MS);
}

/** The start rates of one past run, in starts a minute. */
export interface RunStarts {
  /** The highest rate of a 30-second window. A run with no peak, from before H47, has its average rate. */
  readonly peak: number;
  /** The highest rate that the run can give to the window of the start cap (`windowStartRate`). */
  readonly window: number;
}

/**
 * This function gives the highest rate that a run can give to a window of the start cap. It is the peak of the run, or
 * all its starts over the window when that is lower. A run with no count of its starts gives its peak.
 */
export function windowStartRate(peak: number, processes: number | null, windowMs: number = RECENT_STARTS_MS): number {
  return processes === null ? peak : Math.min(peak, (Math.max(0, processes) * MINUTE_MS) / windowMs);
}

/**
 * This function gives the spawn class of a new lease from the peaks of the past runs of its job. The job is spawn-heavy
 * when the learned peak is above the limit. `override` is the option of the run: true for `--spawn-heavy`, false for
 * `--no-spawn-heavy`. `windows` is the rates of the same runs over the window of the start cap.
 */
export function learnSpawn(peaks: readonly number[], limit: number, override?: boolean, windows: readonly number[] = []): SpawnClass {
  const learned = percentile90(peaks);
  const perMinute = learned === null ? null : Math.round(learned);
  const window = percentile90(windows);
  const measured = { perMinute, ...(window === null ? {} : { windowPerMinute: Math.round(window) }), runs: peaks.length };
  if (override === true) return { heavy: true, source: "declared", ...measured };
  if (override === false) return { heavy: false, source: "opted-out", ...measured };
  return { heavy: perMinute !== null && perMinute > limit, source: "history", ...measured };
}

/**
 * This function gives the new spawn class of a lease after a new rate, or the class that it has. A job that is not
 * spawn-heavy becomes spawn-heavy when its rate goes above the limit. A job with `--no-spawn-heavy` stays normal.
 */
export function promote(spawn: SpawnClass | undefined, rate: number, limit: number): SpawnClass | undefined {
  if (spawn?.heavy === true || spawn?.source === "opted-out" || !(rate > limit)) return spawn;
  // The rate of this run replaces the learned rates, also the rate of the window of the cap.
  return { heavy: true, source: "live", perMinute: Math.round(rate), runs: spawn?.runs ?? 0 };
}

/**
 * This function ends the spawn-heavy class of a job that went quiet (H58). The reports must cover the last 5 minutes, and
 * no 30-second window that ends in those minutes can be above the limit. Without this rule, one burst at the start of a
 * server holds each browser test for the whole run of the server. On 2026-11-04, a job with 645 starts in 4 hours did that.
 * A later burst makes the job spawn-heavy again. A job with `--spawn-heavy` keeps its class, because its owner says so.
 */
export function settle(
  spawn: SpawnClass | undefined,
  points: readonly (readonly [at: number, processes: number])[],
  limit: number,
  quietMs: number = SPAWN_QUIET_MS,
): SpawnClass | undefined {
  if (spawn?.heavy !== true || spawn.source === "declared") return spawn;
  const first = points[0];
  const last = points.at(-1);
  if (first === undefined || last === undefined || last[0] - first[0] < quietMs) return spawn;
  const from = last[0] - quietMs;
  const burst = points.some((point, index) => point[0] >= from && (windowRate(points.slice(0, index + 1)) ?? 0) > limit);
  return burst ? spawn : { ...spawn, heavy: false, source: "settled" };
}

/** This function tells if a lease holds the slot `browser`. */
export function isBrowserLease(lease: Lease): boolean {
  return (lease.amounts[BROWSER_SLOT] ?? 0) > 0;
}

/** This function tells if a lease is spawn-heavy. */
export function isSpawnHeavy(lease: Pick<Lease, "spawn">): boolean {
  return lease.spawn?.heavy === true;
}

/** The end of each waiting reason of the spawn rule. The prefix of each reason is not "waits for memory", so the plugin hook does not count it. */
export const SPAWN_WAIT_END = "and browsers can fail to start beside it";

/** This function tells if a waiting reason comes from the spawn rule. */
export function isSpawnWait(reason: string | null): boolean {
  return reason?.endsWith(SPAWN_WAIT_END) === true;
}

/** This function gives the rate of a spawn class as text: "about 1,870 a minute in past runs". `own` adds where the rate comes from. */
function rateText(spawn: SpawnClass | undefined, own: boolean): string {
  if (spawn === undefined || spawn.source === "declared" || spawn.perMinute === null) return "declared with --spawn-heavy";
  const from = !own ? "" : spawn.source === "live" ? " in this run" : " in past runs";
  return `about ${countText(spawn.perMinute)} a minute${from}`;
}

/**
 * This function tells why a lease cannot run beside another lease under the spawn rule, or gives `null`. The other lease
 * is granted, or it waits before the lease in the queue. Two spawn-heavy leases can run together.
 */
export function spawnConflict(lease: Lease, other: Lease): string | null {
  if (lease.id === other.id) return null;
  const first = other.state === "waiting" ? "run first and end" : "end";
  if (isSpawnHeavy(lease) && isBrowserLease(other)) {
    return `waits for the browser tests of ${other.holder} (${other.job}) to ${first}: this job starts many processes (${rateText(lease.spawn, true)}), ${SPAWN_WAIT_END}`;
  }
  if (isBrowserLease(lease) && isSpawnHeavy(other)) {
    // A job whose name starts with "memory" gives a prefix that is not "waits for memory".
    const job = /^memory\b/i.test(other.job) ? `the job ${other.job}` : other.job;
    return `waits for ${job} of ${other.holder} to ${first}: it starts many processes (${rateText(other.spawn, false)}), ${SPAWN_WAIT_END}`;
  }
  return null;
}

/**
 * This function gives the rate of a lease for the sum of the start rates. The rate is its own rate of the last 30 seconds,
 * else its learned rate. `measured` is its own rate, or `null` without two counts. A first run with no count gives 0.
 * A lease with `--no-spawn-heavy` gives only its own rate, because its owner says that its past runs are wrong.
 */
export function leaseRate(lease: Lease, measured: number | null): number {
  if (measured !== null) return Math.max(0, Math.round(measured));
  if (lease.spawn === undefined || lease.spawn.source === "opted-out") return 0;
  return Math.max(0, lease.spawn.perMinute ?? 0);
}

/** The start of the reason of a browser test that waits for the sum of the start rates. */
export const SUM_WAIT_START = "waits for the other jobs to start fewer processes";

/** One part of the sum of the start rates: the name of a lease and its rate. */
interface RatePart {
  readonly name: string;
  readonly perMinute: number;
}

/** This function writes the parts of a sum, for example "tsc (client) 700 and vitest (vex) 300 start 1,000 a minute together". */
function sumText(parts: readonly RatePart[], sum: number): string {
  const [only] = parts;
  if (parts.length === 1 && only !== undefined) return `${only.name} starts ${countText(sum)} a minute`;
  const names = parts.map((part) => `${part.name} ${countText(part.perMinute)}`);
  const last = names.pop() ?? "";
  return `${names.join(", ")} and ${last} start ${countText(sum)} a minute together`;
}

/**
 * This function tells why a lease waits for the sum of the start rates (H47), or gives `null`. The sum counts the granted
 * leases and the leases of `next`, but no browser test. `rate` gives the rate of a lease.
 *
 * - A browser test waits while the sum is above the limit.
 * - Another lease waits while a browser test runs or waits before it, and the sum with its own rate is above the limit.
 *
 * `next` has the leases of `before` that can start when the sum lets them. They count, so a later lease does not take the
 * part of an earlier lease. A lease that waits for memory, or for the end of a browser test, starts no process. So it
 * does not count. Thus a job with few starts goes before a browser test that waits for memory.
 */
export function startsSumConflict(lease: Lease, granted: readonly Lease[], before: readonly Lease[], rate: (lease: Lease) => number, limit: number, next: readonly Lease[] = before): string | null {
  const browserLease = isBrowserLease(lease);
  // Without a browser test, a lease that is not a browser test needs no sum.
  const browser = browserLease ? undefined : (granted.find(isBrowserLease) ?? before.find(isBrowserLease));
  if (!browserLease && browser === undefined) return null;
  const parts: RatePart[] = [];
  let sum = 0;
  for (const other of [...granted, ...next]) {
    if (other.id === lease.id || isBrowserLease(other)) continue;
    const perMinute = rate(other);
    sum += perMinute;
    if (perMinute > 0) parts.push({ name: `${other.job.slice(0, 40)} (${other.holder}${other.state === "waiting" ? ", queued" : ""})`, perMinute });
  }
  parts.sort((a, b) => b.perMinute - a.perMinute);
  const end = `above the limit of ${countText(limit)}, ${SPAWN_WAIT_END}`;
  if (browser === undefined) return sum > limit ? `${SUM_WAIT_START}: ${sumText(parts, sum)}, ${end}` : null;
  const own = rate(lease);
  if (sum + own <= limit) return null;
  const first = browser.state === "waiting" ? "run first and end" : "end";
  const all = own > 0 ? [{ name: "this job", perMinute: own }, ...parts] : parts;
  return `waits for the browser tests of ${browser.holder} (${browser.job}) to ${first}: ${sumText(all, sum + own)}, ${end}`;
}

/**
 * This function gives the class of a job as text for `headroom job`, for example "spawn-heavy (about 1,870 a minute in
 * past runs)" or "normal (no past runs)".
 */
export function spawnClassText(spawn: SpawnClass): string {
  const name = spawn.heavy ? "spawn-heavy" : "normal";
  if (spawn.source === "declared") return `${name} (--spawn-heavy)`;
  if (spawn.source === "opted-out") return `${name} (--no-spawn-heavy)`;
  if (spawn.perMinute === null) return `${name} (no past runs)`;
  return `${name} (${rateText(spawn, true)})`;
}

/**
 * This function gives the line of `headroom status` for the granted spawn-heavy leases, for example "Spawn-heavy now:
 * test-churn (server-stack), 1,870 a minute.". It gives `null` when no spawn-heavy lease runs.
 */
export function spawnLine(leases: readonly Lease[]): string | null {
  const heavy = leases.filter((lease) => lease.state === "granted" && isSpawnHeavy(lease));
  if (heavy.length === 0) return null;
  const each = heavy.map((lease) => {
    const rate = Math.max(lease.peakStartsPerMin ?? 0, lease.spawn?.perMinute ?? 0);
    return `${lease.job.slice(0, 40)} (${lease.holder})${rate > 0 ? `, ${countText(rate)} a minute` : ""}`;
  });
  return `Spawn-heavy now: ${each.join(" | ")}. Browser tests wait until ${heavy.length === 1 ? "it ends" : "they end"}.`;
}
