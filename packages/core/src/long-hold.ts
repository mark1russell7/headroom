/**
 * The hold of a long lease (h308). The grant check counts the hold of each granted lease. After a full `longRunMs` of
 * measures, the hold of a measured id follows the measured use of the job, not its stated amount (H187).
 *
 * - The hold is the peak of the recent window times the margin, or the use at this time plus a step. The larger value counts.
 * - The hold is not above the stated amount. It is not below the floor of the command (H215) or the claim (h305).
 * - The margin comes from data: the upper bound of the interval of the 95th percentile of the growths of the past long leases.
 * - A use above the lowered hold gives the lease its stated amount again at once. The broker does that step.
 *
 * The functions are pure, so a test and a replay call them with no broker.
 */

import { quantileInterval } from "@mark1russell7/rigor-statistics";

/** The margin on the recent peak of a long lease when too few growths are known (H187). */
export const LONG_HOLD_MARGIN = 1.25;

/**
 * The step of the hold of a long lease above its use at this time, in MB (h308). It covers the growth of a small job
 * between two reads. For such a job, the peak times the margin is less than the use plus the step. Thus a small change of
 * the use does not give the stated hold back. The step is at most 69 MB, so the queue of 2026-11-13 still moves (H187).
 * On that day a server used 32 MB, and a request of 3500 MB had 3569 MB of room above that use.
 */
export const HOLD_STEP_MB = 64;

/** The quantile of the growths that the margin covers (h308). */
export const HOLD_GROWTH_QUANTILE = 0.95;

/** The level of the interval of that quantile (h308). The margin is the upper bound of the interval. */
export const HOLD_GROWTH_LEVEL = 0.95;

/** The count of the last growths that give the margin (h308). */
export const HOLD_GROWTHS_KEPT = 500;

/** The part of the longest past run of a job that the window of its peak covers. */
export const RUN_WINDOW_PART: number = 1 / 4;

/** The count of past runs of a job that gives a window of its peak below the full window. */
export const RUN_WINDOW_RUNS = 5;

/**
 * This function gives the window of the peak of a lease, in ms, from the longest past run of its job. The full window keeps
 * the room of a job that peaks each day. A job that always ends in a few hours has no daily peak, so its window is a
 * quarter of its longest run. Thus the burst of its start stops to hold room before the job ends.
 *
 * - The window is not below `leastMs`, the time that the broker measures before it lowers a hold.
 * - A job with no known longest run, or with one of a full window or more, has the full window.
 * - A lease that ran longer than each past run also has the full window, because the past runs do not tell about it.
 */
export function peakWindow(longestRunMs: number | null, ranMs: number, fullMs: number, leastMs: number): number {
  if (longestRunMs === null || !(longestRunMs > 0) || longestRunMs >= fullMs || ranMs > longestRunMs) return fullMs;
  return Math.min(fullMs, Math.max(leastMs, longestRunMs * RUN_WINDOW_PART));
}

/** The inputs of the hold of one measured id of a long lease (h308). Each amount is in the unit of the id, for the memory MB. */
export interface LongHoldInput {
  /** The stated amount of the id, with the claim of the lease (h305). */
  readonly amount: number;
  /** The peak of the recent window (h232). `peakWindow` gives the window. */
  readonly recentPeak: number;
  /** The use at this time. */
  readonly used: number;
  /** The margin on the recent peak. */
  readonly margin: number;
  /** The step above the use at this time. */
  readonly step: number;
  /** The floor of the command (H215), or `null` for a command with no floor. */
  readonly floor: number | null;
  /** The claim of the lease (h305), or 0. */
  readonly claim: number;
}

/** A rule that gives the hold of one measured id of a long lease. */
export type LongHoldRule = (input: LongHoldInput) => number;

/**
 * This function gives the hold of a measured id of a long lease (h308). It is the recent peak times the margin, or the use
 * plus the step, or the floor, or the claim: the largest of them. The hold is not above the stated amount.
 */
export function longHold(input: LongHoldInput): number {
  const measured = Math.max(input.recentPeak * input.margin, input.used + input.step, input.floor ?? 0, input.claim);
  return Math.max(0, Math.min(input.amount, measured));
}

/**
 * This function gives the hold of a long lease by the rule of H187 before h308. It is the recent peak times 1.25, or the
 * use, or the claim. It has no cap at the stated amount, no floor and no step. The replay of h308 compares the two rules.
 */
export function uncappedHold(input: LongHoldInput): number {
  return Math.max(input.recentPeak * LONG_HOLD_MARGIN, input.used, input.claim);
}

/**
 * This function gives the growth of one measure of a long lease (h308): the use over the peak of the recent window before
 * the measure. The value is rounded up to 0.01, so a slow climb changes the kept record a bounded count of times. It gives
 * `null` with no recent peak.
 */
export function growthRatio(used: number, recentPeak: number): number | null {
  if (!(recentPeak > 0) || !Number.isFinite(used) || used < 0) return null;
  return Math.ceil((used / recentPeak) * 100 - 1e-9) / 100;
}

/**
 * This function gives the margin of the long holds from the growths of the past long leases (h308). Each growth is the
 * largest growth of one lease after its long mark. The margin is the upper bound of the interval of the 95th percentile,
 * at the level 0.95, with no model of the distribution. Thus at most 5 % of the long leases go above their lowered hold, at that level.
 *
 * - The interval needs 72 growths for an upper bound. With fewer growths, the margin is `fallback`.
 * - The margin is at least 1, so a hold is not below the recent peak.
 */
export function holdMargin(growths: readonly number[], fallback: number = LONG_HOLD_MARGIN): number {
  const values = growths.filter((value) => Number.isFinite(value) && value > 0);
  if (values.length === 0) return fallback;
  const { high } = quantileInterval(values, HOLD_GROWTH_QUANTILE, HOLD_GROWTH_LEVEL);
  return Number.isFinite(high) ? Math.max(1, high) : fallback;
}
