/**
 * The trend of a series that swings: the free space of a drive, or a kernel pool.
 *
 * A build writes some GB and removes them again, so two readings can differ by GB with no net change. This module does
 * not compare two readings. It takes the lowest value of each hour, which no temporary use moves. Thus the points of a
 * trend are one hour apart.
 *
 * - The slope is the Theil-Sen slope: the median of the slopes of all the pairs of points.
 * - The interval is the interval of Sen: two ranks of the same slopes. The ranks come from the exact distribution of S of
 *   Kendall. With few points, the interval is the full range of the slopes, and the result tells the lower coverage.
 * - A trend is clear when its interval does not hold 0. One step, for example one download, does not give a clear trend.
 *
 * The functions are pure. They have no clock.
 */

import { kendallTau, quantile } from "@mark1russell7/rigor-statistics";

/** One reading: the time in milliseconds since the epoch, and the value. */
export type Reading = readonly [at: number, value: number];

const HOUR_MS = 3_600_000;
/** An hour counts only when its readings cover this time or more. A short part of an hour has a lowest value that is too high. */
const HOUR_COVER_MS = 50 * 60_000;
/** The hours of a trend: at least 4 points, which are 3 hours apart from end to end, and at most the last 6 hours. */
export const TREND_MIN_HOURS = 4;
export const TREND_HOURS = 6;
/** The time that the readings of a trend stay in memory. */
export const TREND_WINDOW_MS: number = TREND_HOURS * HOUR_MS;
/** The aim of the coverage of the interval. */
const COVERAGE = 0.95;
/** A slope below this many units an hour is no trend. */
const MIN_PER_HOUR = 1;

/** The trend of a series, in units an hour. */
export interface RobustTrend {
  readonly perHour: number;
  /** The ends of the interval of the slope. */
  readonly low: number;
  readonly high: number;
  /** The coverage of the interval, from 0 to 1. */
  readonly coverage: number;
  /** The count of hours that gave a point. */
  readonly hours: number;
  /** Kendall's tau of the points, from -1 to 1. */
  readonly tau: number;
  /** The lowest value of the last hour, and its last time. */
  readonly value: number;
  readonly at: number;
  /** `true` when the interval does not hold 0. */
  readonly clear: boolean;
}

/**
 * This function gives the reading with the lowest value of each of the last hours, the last hour first. An hour gives `null`
 * when its readings cover less than 50 minutes. The readings are in the order of their times.
 */
export function hourLows(readings: readonly Reading[], now: number, hours: number = TREND_HOURS): (Reading | null)[] {
  const bins = Array.from({ length: hours }, () => ({ first: Number.POSITIVE_INFINITY, last: Number.NEGATIVE_INFINITY, low: Number.POSITIVE_INFINITY, lowAt: 0 }));
  for (const [at, value] of readings) {
    const bin = at > now || !Number.isFinite(value) ? undefined : bins[Math.floor((now - at) / HOUR_MS)];
    if (bin === undefined) continue;
    bin.first = Math.min(bin.first, at);
    bin.last = Math.max(bin.last, at);
    if (value > bin.low) continue;
    bin.low = value;
    bin.lowAt = at;
  }
  return bins.map((bin): Reading | null => (bin.last - bin.first >= HOUR_COVER_MS ? [bin.lowAt, bin.low] : null));
}

/** This function gives the count of the orders of `n` values with each count of inversions, from 0. */
function inversionCounts(n: number): number[] {
  let counts = [1];
  for (let size = 2; size <= n; size += 1) {
    const next = Array.from({ length: counts.length + size - 1 }, () => 0);
    for (const [at, count] of counts.entries()) for (let move = 0; move < size; move += 1) next[at + move] = (next[at + move] ?? 0) + count;
    counts = next;
  }
  return counts;
}

/** This function gives the count of slopes to drop at each end of the sorted slopes, and the coverage of the rest. */
function senRank(n: number): { readonly drop: number; readonly coverage: number } {
  const counts = inversionCounts(n);
  const all = counts.reduce((sum, count) => sum + count, 0);
  const coverageOf = (drop: number): number => 1 - (2 * counts.slice(0, drop + 1).reduce((sum, count) => sum + count, 0)) / all;
  let drop = 0;
  while (coverageOf(drop + 1) >= COVERAGE) drop += 1;
  return { drop, coverage: coverageOf(drop) };
}

/** This function gives the trend of the hourly lowest values, or `null` with fewer than 4 hours or with no last hour. */
export function robustTrend(readings: readonly Reading[], now: number): RobustTrend | null {
  const lows = hourLows(readings, now);
  const last = lows[0];
  if (last === null || last === undefined) return null;
  const points = lows.flatMap((low, back) => (low === null ? [] : [{ hour: -back, value: low[1] }]));
  if (points.length < TREND_MIN_HOURS) return null;
  const slopes = points.flatMap((a, index) => points.slice(index + 1).map((b) => (a.value - b.value) / (a.hour - b.hour))).sort((a, b) => a - b);
  const { drop, coverage } = senRank(points.length);
  const perHour = quantile(slopes, 0.5);
  const low = slopes[drop] ?? perHour;
  const high = slopes[slopes.length - 1 - drop] ?? perHour;
  const flat = points.every((each) => each.value === last[1]);
  return {
    perHour, low, high, coverage, at: last[0], value: last[1],
    hours: points.length,
    tau: flat ? 0 : kendallTau(points.map((each) => each.hour), points.map((each) => each.value)),
    clear: (low > 0 || high < 0) && Math.abs(perHour) >= MIN_PER_HOUR,
  };
}

/** The lowest value of the last hour, and its growth against the lowest value of the hour before. */
export interface HourLow {
  readonly lowMb: number;
  /** `null` when the hour before has too few readings. A negative growth is a decrease. */
  readonly growthMb: number | null;
}

/** This function gives the lowest value of the last hour and its growth, or `null` with less than 50 minutes of readings. */
export function hourLow(readings: readonly Reading[], now: number): HourLow | null {
  const [last, before] = hourLows(readings, now, 2);
  if (last === null || last === undefined) return null;
  return { lowMb: last[1], growthMb: before === null || before === undefined ? null : last[1] - before[1] };
}

/** The range of the free space of a drive over a window. */
export interface Swing {
  readonly minMb: number;
  readonly maxMb: number;
  readonly minutes: number;
}

/** This function gives the range of the readings up to a time, or `null` with no reading. */
export function swingOf(readings: readonly Reading[], now: number): Swing | null {
  if (readings.length === 0) return null;
  let minMb = Number.POSITIVE_INFINITY;
  let maxMb = Number.NEGATIVE_INFINITY;
  let first = now;
  for (const [at, value] of readings) {
    minMb = Math.min(minMb, value);
    maxMb = Math.max(maxMb, value);
    first = Math.min(first, at);
  }
  return { minMb, maxMb, minutes: (now - first) / 60_000 };
}
