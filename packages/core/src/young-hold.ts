/**
 * The hold of a young lease of a known kind (h309). Before a full `longRunMs` of measures, a lease held its stated amount
 * (H187). A lease of a known kind holds less from its grant. Its hold is the 95th percentile of the own peaks of the past
 * runs of its kind, times the margin of the long holds (h308).
 *
 * - The kind is the command of the key with no variable arguments, or the kind that the request states (`--kind`).
 * - The own peak of a run is the peak of the measured use of its lease, with no inner lease. The broker measures the same
 *   use for the hold. An inner lease takes its room from the hold of its outer lease first, then from the free room (h290).
 * - A kind with too few runs gives no hold, so its leases hold their stated amount.
 * - The hold is not above the stated amount. It is not below the floor of the command (H215) or the claim (h305).
 * - A use above the hold gives the lease its stated amount again at once. The broker does that step, as for a long lease.
 *
 * The functions are pure, so a test and a replay call them with no broker.
 */

import { quantile } from "@mark1russell7/rigor-statistics";
import type { JobKey } from "./predict.ts";

/** The fewest own peaks of a kind that give a hold to its young leases (h309). With fewer runs, a young lease holds its stated amount. */
export const KIND_RUNS_MIN = 5;

/** The count of the last own peaks of a kind that give the hold (h309). The store keeps this count for each kind. */
export const KIND_PEAKS_KEPT = 50;

/** The quantile of the own peaks of a kind that the hold covers (h309). The method is `higher`, so it is a peak of the list. */
export const KIND_PEAK_QUANTILE = 0.95;

/**
 * The shortest run that gives an own peak, in ms (h309). The broker measures a lease at each tick. A shorter run can end
 * before its peak, so its measured peak is too low.
 */
export const KIND_RUN_MIN_MS = 60_000;

/** The longest kind in characters (h309). A longer stated kind gets a refusal, and a longer derived kind is cut. */
export const KIND_MAX_LENGTH = 500;

/** The mark of a number in the command of a kind (h309), for example the number of a worker or of a port. */
const NUMBER_MARK = "<n>";

/**
 * This function gives the command of a kind from the command of a key (h309). It removes the variable arguments:
 *
 * - each argument after the end mark ` -- ` of the options, for example the free text of a prompt or a list of test files.
 * - each number, for example the number of a worker, a port or a date.
 *
 * The key already has a mark in place of each absolute path, temporary name and hex id (H78).
 */
export function commandKind(command: string): string {
  const options = command.split(/\s--(?:\s|$)/u)[0] ?? "";
  return options.replace(/\d+/gu, NUMBER_MARK).replace(/\s+/gu, " ").trim();
}

/**
 * This function gives the kind of a lease (h309). A stated kind comes first. Else the key gives the kind: its kind, its
 * repository, its filter, its warm store and the command of the kind. A lease with no key and no stated kind has none.
 */
export function runKind(key: JobKey | null | undefined, stated?: string | null): string | null {
  const text = stated?.trim() ?? "";
  if (text.length > 0) return text.slice(0, KIND_MAX_LENGTH);
  if (key === undefined || key === null) return null;
  return JSON.stringify([key.kind, key.repo, key.filter, key.warm, commandKind(key.command)]).slice(0, KIND_MAX_LENGTH);
}

/**
 * This function gives the peak of a kind (h309): the 95th percentile of the last `KIND_PEAKS_KEPT` own peaks, the oldest
 * first. With fewer than `minRuns` peaks above 0, it gives `null`. The quantile comes from its home, rigor-statistics,
 * with the method `higher`. Thus with 20 peaks or fewer, the percentile is the largest peak.
 */
export function kindPeak(peaks: readonly number[], minRuns: number = KIND_RUNS_MIN): number | null {
  const values = peaks.filter((value) => Number.isFinite(value) && value > 0).slice(-KIND_PEAKS_KEPT);
  if (values.length === 0 || values.length < minRuns) return null;
  return quantile(values, KIND_PEAK_QUANTILE, "higher");
}

/** The inputs of the hold of the memory of a young lease of a known kind (h309), in MB. */
export interface YoungHoldInput {
  /** The stated memory of the lease, with its claim (h305). */
  readonly amount: number;
  /** The peak of the kind: the 95th percentile of the own peaks of its past runs. */
  readonly kindPeak: number;
  /** The margin of the long holds (h308). */
  readonly margin: number;
  /** The floor of the command (H215), or `null`. */
  readonly floor: number | null;
  /** The claim of the lease (h305), or 0. */
  readonly claim: number;
}

/**
 * This function gives the hold of the memory of a young lease of a known kind (h309). The hold is the peak of the kind times
 * the margin, and not below the floor or the claim. The hold is not above the stated amount.
 */
export function youngHold(input: YoungHoldInput): number {
  return Math.max(0, Math.min(input.amount, Math.max(input.kindPeak * input.margin, input.floor ?? 0, input.claim)));
}
