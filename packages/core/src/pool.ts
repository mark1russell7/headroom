/**
 * The pooled margin of the memory (h296).
 *
 * The rule of the holds counts each granted lease at its amount until its job uses more. Each amount has its own margin
 * over the peak of its job, so the margins add. The peaks of independent jobs do not come at the same time. Thus one
 * margin for all the granted leases is much smaller than the sum of their margins.
 *
 * - The grant policy is data. The policy `holds` is the rule of before h296. The policy `pooled` counts each granted
 *   lease at its own peak so far. It adds one margin for the growth of all the granted leases and of the next lease.
 * - The growth of a lease is the memory that its job can still add above its peak so far. Its law comes from the past
 *   runs of the same kind. It uses the peak of each run over its amount, at or above the ratio of the lease.
 * - The margin is the sum of the mean growths, plus a t quantile times the square root of the sum of the variances.
 *   The t quantile is at the level of the policy. A lease that uses more than its amount counts at its real use.
 * - The margin is at most the room that the rule of the holds keeps for the same leases. Thus the pooled policy grants
 *   each lease that the rule of the holds grants. The law of the growth has a long tail. With few leases in the pool,
 *   the t bound alone is larger than the holds (the replay of 12-11).
 */

import { addToRunning, EMPTY_RUNNING, runningMean, runningSd, sorted, tQuantile, type RunningSummary } from "@mark1russell7/rigor-statistics";

/** The policy of before h296: each granted lease holds its amount until its job uses more. */
export interface HoldsPolicy {
  readonly mode: "holds";
}

/** The policy of h296: each granted lease counts at its peak so far, and one margin covers the growth of all of them. */
export interface PooledPolicy {
  readonly mode: "pooled";
  /** The share of the law of the sum of the growths that the margin covers, above 0.5 and below 1. */
  readonly level: number;
}

/** The grant policy of the memory (h296). */
export type GrantPolicy = HoldsPolicy | PooledPolicy;

/** The default policy until a replay gate passes: the rule of the holds. */
export const HOLDS_POLICY: HoldsPolicy = { mode: "holds" };

/** The level of the pooled margin that the replay of h296 measured. */
export const POOLED_LEVEL = 0.99;

/** The pooled policy at the measured level. */
export const POOLED_POLICY: PooledPolicy = { mode: "pooled", level: POOLED_LEVEL };

/** The fewest past runs of a kind that give a table. A kind with fewer runs uses the table of all the runs. */
export const POOL_MIN_RUNS = 30;

/** This function tells if a value is a grant policy. A pooled level is above 0.5 and below 1. */
export function isGrantPolicy(value: unknown): value is GrantPolicy {
  if (typeof value !== "object" || value === null) return false;
  const policy = value as { mode?: unknown; level?: unknown };
  if (policy.mode === "holds") return true;
  return policy.mode === "pooled" && typeof policy.level === "number" && policy.level > 0.5 && policy.level < 1;
}

/** This function gives the text of a policy, for example `pooled p99` or `holds`. */
export function policyText(policy: GrantPolicy): string {
  return policy.mode === "holds" ? "holds" : `pooled p${Math.round(policy.level * 1000) / 10}`;
}

/**
 * This function reads a policy from its text: `holds`, `pooled` (at `POOLED_LEVEL`), or `pooled` with a level, for
 * example `pooled:0.95` or `pooled p95`. It gives `null` for another text.
 */
export function parseGrantPolicy(text: string): GrantPolicy | null {
  const value = text.trim().toLowerCase();
  if (value === "holds") return HOLDS_POLICY;
  if (value === "pooled") return POOLED_POLICY;
  const match = /^pooled(?::|\s+p)(\d+(?:\.\d+)?)$/.exec(value);
  if (match === null) return null;
  const number = Number(match[1]);
  const policy: PooledPolicy = { mode: "pooled", level: value.includes(":") ? number : number / 100 };
  return isGrantPolicy(policy) ? policy : null;
}

/** This function reads the stored policy: its JSON text. No text, or a text that is not a policy, gives the rule of the holds. */
export function grantPolicyOf(value: string | undefined): GrantPolicy {
  if (value === undefined) return HOLDS_POLICY;
  try {
    const policy: unknown = JSON.parse(value);
    return isGrantPolicy(policy) ? (policy.mode === "holds" ? HOLDS_POLICY : { mode: "pooled", level: policy.level }) : HOLDS_POLICY;
  } catch {
    return HOLDS_POLICY;
  }
}

/**
 * The table of the peak ratios of one kind of job (h296). Each ratio is the peak of a past run over its amount. The
 * ratios go from the smallest to the largest. `tails[k]` is the running summary of the ratios from index `k` to the end. The last entry is empty.
 */
export interface RatioTable {
  readonly ratios: readonly number[];
  readonly tails: readonly RunningSummary[];
}

/**
 * This function gives the table of a list of peak ratios, or `null` with fewer than `minRuns` ratios. A ratio that is
 * not finite or not above 0 does not count.
 */
export function ratioTable(ratios: readonly number[], minRuns: number = POOL_MIN_RUNS): RatioTable | null {
  const values = sorted(ratios.filter((ratio) => Number.isFinite(ratio) && ratio > 0));
  if (values.length < Math.max(2, minRuns)) return null;
  const tails: RunningSummary[] = new Array<RunningSummary>(values.length + 1);
  tails[values.length] = EMPTY_RUNNING;
  for (let index = values.length - 1; index >= 0; index -= 1) tails[index] = addToRunning(tails[index + 1] ?? EMPTY_RUNNING, values[index] ?? 0);
  return { ratios: values, tails };
}

/** The growth of one lease: the mean and the standard deviation of the memory, in MB, that its job can still add. */
export interface Growth {
  readonly meanMb: number;
  readonly sdMb: number;
  /** The count of the past runs that give the law. 0 when no past run has a peak at or above the peak so far. */
  readonly runs: number;
}

/** The growth of a lease whose peak so far is at or above each past run: none. */
const NO_GROWTH: Growth = { meanMb: 0, sdMb: 0, runs: 0 };

/** This function gives the first index of a sorted list with a value at or above a limit, or the length of the list. */
function firstAtOrAbove(values: readonly number[], limit: number): number {
  let low = 0;
  let high = values.length;
  while (low < high) {
    const middle = (low + high) >>> 1;
    if ((values[middle] ?? 0) < limit) low = middle + 1;
    else high = middle;
  }
  return low;
}

/**
 * This function gives the growth of a lease from the table of its kind. `holdMb` is its amount, and `peakSoFarMb` is the
 * largest measured use of its job since the grant (0 before the first measure). The law is the law of the past ratios at
 * or above the ratio of the peak so far. A tail with one run has no spread.
 */
export function growthOf(holdMb: number, peakSoFarMb: number, table: RatioTable): Growth {
  if (!(holdMb > 0)) return NO_GROWTH;
  const index = firstAtOrAbove(table.ratios, Math.max(0, peakSoFarMb) / holdMb);
  const tail = table.tails[index] ?? EMPTY_RUNNING;
  if (tail.n === 0) return NO_GROWTH;
  const meanMb = Math.max(0, holdMb * runningMean(tail) - Math.max(0, peakSoFarMb));
  const sdMb = tail.n < 2 ? 0 : holdMb * runningSd(tail);
  return { meanMb, sdMb, runs: tail.n };
}

/** The sums of a pool of growths. The margin of a pool comes from them, so a new lease adds to a pool in constant time. */
export interface PoolSums {
  readonly meanMb: number;
  readonly varianceMb2: number;
  /** The fewest runs of the law of a member. It gives the degrees of freedom of the t law. `Infinity` for an empty pool. */
  readonly runs: number;
  readonly members: number;
  /** The largest margin: the sum of the caps of the members. `Infinity` when a member has no cap. */
  readonly capMb: number;
}

/** The sums of an empty pool. */
export const EMPTY_POOL: PoolSums = { meanMb: 0, varianceMb2: 0, runs: Number.POSITIVE_INFINITY, members: 0, capMb: 0 };

/**
 * This function adds a growth to the sums of a pool. A growth with no run adds a member with no growth. `capMb` is the
 * most margin that the member can need. It is the room that the rule of the holds keeps for the member, above the part
 * that the pool counts. With no cap, the margin of the pool has no cap.
 */
export function addGrowth(pool: PoolSums, growth: Growth, capMb: number = Number.POSITIVE_INFINITY): PoolSums {
  return {
    meanMb: pool.meanMb + growth.meanMb,
    varianceMb2: pool.varianceMb2 + growth.sdMb * growth.sdMb,
    runs: growth.runs > 0 ? Math.min(pool.runs, growth.runs) : pool.runs,
    members: pool.members + 1,
    capMb: pool.capMb + Math.max(0, capMb),
  };
}

/**
 * This function gives the pooled margin of a pool, in MB. It is the sum of the mean growths, plus a t quantile at the
 * level times the square root of the sum of the variances. It is at most the cap of the pool. The degrees of freedom
 * are the fewest runs of a member, less 1. A pool with no spread gives the sum of the means.
 */
export function poolMargin(pool: PoolSums, level: number): number {
  const bound = pool.varianceMb2 <= 0 || !Number.isFinite(pool.runs) || pool.runs < 2 ? pool.meanMb : pool.meanMb + quantileOf(level, pool.runs - 1) * Math.sqrt(pool.varianceMb2);
  return Math.min(bound, pool.capMb);
}

/** The quantiles of the t law that the margins used, by level and degrees of freedom. A tick asks for few pairs, many times. */
const QUANTILES = new Map<string, number>();

/** The most pairs that the store of the quantiles keeps. */
const QUANTILES_KEPT = 256;

/** This function gives the quantile of the t law at a level, from the store of the quantiles when it has the pair. */
function quantileOf(level: number, df: number): number {
  const key = `${level}:${df}`;
  const kept = QUANTILES.get(key);
  if (kept !== undefined) return kept;
  const value = tQuantile(level, df);
  if (QUANTILES.size >= QUANTILES_KEPT) QUANTILES.clear();
  QUANTILES.set(key, value);
  return value;
}
