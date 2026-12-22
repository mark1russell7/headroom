/**
 * The record of the floor of a command over a week (H218). The factor of the floor, `PEAK_FLOOR_FACTOR`, is a number set
 * by hand. This file gives the counts that tell if the factor is right, and a factor from the data with an interval.
 *
 * - `starts`: the leases that started below their floor with a reason (`--below-peak`), with their peak over their amount
 * - `refusals`: the refused requests, each with the next run of the same command
 * - `margin`: the factor that covers the next run of a command in 90 % of the cases
 *
 * The margin comes from the pairs of a run and the next run of the same signature. The growth of a pair is the peak of
 * the next run over the peak of the run before it. The proposed factor is the 90th percentile of the growths, the
 * quantile of `--mem auto`. Its interval has no model of the distribution (`quantileInterval`).
 *
 * The functions are pure. The refusals come from the store, because a refused request has no lease.
 */

import { quantile, quantileInterval } from "@mark1russell7/rigor-statistics";
import { PEAK_FLOOR_FACTOR, signatureText, type CommandSignature } from "./peak-floor.ts";
import type { KeyedLease } from "./store.ts";

/** The share of the next runs that the proposed factor covers. */
export const FLOOR_MARGIN_QUANTILE = 0.9;
/** The level of the interval of the proposed factor. */
export const FLOOR_MARGIN_LEVEL = 0.95;

/** One refusal of the floor of a command. */
export interface FloorRefusal {
  readonly at: number;
  readonly holder: string;
  readonly job: string;
  readonly signature: CommandSignature;
  /** The stated amount in MB. */
  readonly statedMb: number;
  /** The floor at the request in MB. */
  readonly floorMb: number;
  /** The peak of the run that gave the floor in MB. */
  readonly peakMb: number;
}

/** A lease that started below its floor with a reason. */
export interface BelowPeakStart {
  readonly job: string;
  readonly holder: string;
  readonly at: number;
  readonly memoryMb: number;
  readonly floorMb: number | null;
  readonly peakMb: number | null;
  readonly reason: string;
}

/** A refusal and the next run of the same command. */
export interface RefusalOutcome extends FloorRefusal {
  /** The first lease of the same command with a grant after the refusal, or `null` with none. */
  readonly next: { readonly job: string; readonly at: number; readonly memoryMb: number | null; readonly peakMb: number | null } | null;
}

/** The factor of the floor from the data. */
export interface FloorMargin {
  /** The factor in use. */
  readonly current: number;
  /** The count of the pairs of a run and the next run of the same command. */
  readonly pairs: number;
  /** The count of the commands of the pairs. */
  readonly commands: number;
  /** The proposed factor: the 90th percentile of the growths, or `null` with no pair. */
  readonly proposed: number | null;
  /** The ends of the 95 % interval. An end is `null` when the pairs are too few for it. */
  readonly low: number | null;
  readonly high: number | null;
  /** The share of the pairs whose next run used at most the current factor times the peak before it. */
  readonly coveredNow: number | null;
}

/** The record of the floor over a window. */
export interface FloorWeek {
  readonly starts: readonly BelowPeakStart[];
  readonly refusals: readonly RefusalOutcome[];
  readonly margin: FloorMargin;
}

/** This function gives the growth of each pair of a run and the next run of the same command. The end times give the order. */
export function floorGrowths(leases: readonly KeyedLease[]): { readonly signature: string; readonly growth: number }[] {
  const last = new Map<string, number>();
  const ended = leases
    .filter((lease) => lease.keyed !== null && lease.endedAt !== null && lease.peakMb !== null && lease.peakMb > 0)
    .sort((a, b) => (a.endedAt ?? 0) - (b.endedAt ?? 0));
  return ended.flatMap((lease) => {
    if (lease.keyed === null || lease.peakMb === null) return [];
    const signature = signatureText(lease.keyed.key);
    const before = last.get(signature);
    last.set(signature, lease.peakMb);
    return before === undefined ? [] : [{ signature, growth: lease.peakMb / before }];
  });
}

/** This function gives the proposed factor of the floor with its interval, from the runs of the leases (H218). */
export function floorMargin(leases: readonly KeyedLease[], current: number = PEAK_FLOOR_FACTOR): FloorMargin {
  const pairs = floorGrowths(leases);
  const growths = pairs.map((pair) => pair.growth);
  const commands = new Set(pairs.map((pair) => pair.signature)).size;
  if (growths.length === 0) return { current, pairs: 0, commands, proposed: null, low: null, high: null, coveredNow: null };
  const { low, high } = quantileInterval(growths, FLOOR_MARGIN_QUANTILE, FLOOR_MARGIN_LEVEL);
  const end = (value: number): number | null => (Number.isFinite(value) ? value : null);
  return { current, pairs: growths.length, commands, proposed: quantile(growths, FLOOR_MARGIN_QUANTILE), low: end(low), high: end(high), coveredNow: growths.filter((growth) => growth <= current).length / growths.length };
}

/** This function gives the record of the floor over a window (H218). The leases are in the order of their requests. */
export function floorWeek(leases: readonly KeyedLease[], refusals: readonly FloorRefusal[], since: number, until: number): FloorWeek {
  const inWindow = (at: number): boolean => at >= since && at <= until;
  const starts = leases.flatMap((lease): BelowPeakStart[] =>
    lease.keyed === null || lease.keyed.belowPeak === null || lease.memoryMb === null || !inWindow(lease.requestedAt)
      ? []
      : [{ job: lease.job, holder: lease.holder, at: lease.requestedAt, memoryMb: lease.memoryMb, floorMb: lease.keyed.floorMb, peakMb: lease.peakMb, reason: lease.keyed.belowPeak }],
  );
  const granted = new Map<string, KeyedLease[]>();
  for (const lease of leases) {
    if (lease.keyed === null || lease.grantedAt === null) continue;
    const signature = signatureText(lease.keyed.key);
    granted.set(signature, [...(granted.get(signature) ?? []), lease]);
  }
  const outcomes = refusals
    .filter((refusal) => inWindow(refusal.at))
    .map((refusal): RefusalOutcome => {
      const next = granted.get(signatureText(refusal.signature))?.find((lease) => lease.requestedAt >= refusal.at);
      return { ...refusal, next: next === undefined ? null : { job: next.job, at: next.requestedAt, memoryMb: next.memoryMb, peakMb: next.peakMb } };
    });
  return { starts, refusals: outcomes, margin: floorMargin(leases.filter((lease) => lease.endedAt !== null && inWindow(lease.endedAt))) };
}
