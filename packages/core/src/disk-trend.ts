/**
 * The trend of the free space of a drive over the last 6 hours, and the bursts of temporary files in it.
 *
 * A build writes some GiB and removes them again. The difference of two readings then looks like a loss, and the drive
 * loses nothing. This module gives the slope of a least-squares fit of the readings out of the bursts. The interval of the
 * slope comes from a moving-block bootstrap with blocks of 30 minutes, because the readings near each other are not independent.
 *
 * - A drive has a time to full only when the whole interval of the slope is below 0.
 * - A burst is a drop of 1 GiB or more that comes back in 2 hours or less. The trend gives the bursts apart.
 * - One step, for example a page file that grew, is no rate. The trend names it, and the slope is the slope of the rest.
 * - With less than 2 hours of readings there is no trend, because the bootstrap has less than 4 blocks.
 *
 * The functions are pure. They have no clock, and the draws of the bootstrap have a fixed seed.
 */

import { bootstrapMovingBlockLeastSquares } from "@mark1russell7/rigor-statistics";
import { FORECAST_MAX_MS, spanText, type Trend } from "./forecast.ts";
import { findStep, stepText, withoutStep, type Step } from "./step.ts";
import { driveSize } from "./units.ts";

/** One reading of a drive: the time in milliseconds since the epoch, and the free space in MiB. */
export type FreeReading = readonly [at: number, freeMb: number];

const HOUR_MS = 3_600_000;
const MINUTE_MS = 60_000;
/** The window of the trend. */
export const DISK_TREND_WINDOW_MS: number = 6 * HOUR_MS;
/** With a shorter span of readings, a drive has no trend. */
export const DISK_TREND_MIN_SPAN_MS: number = 2 * HOUR_MS;
/** The length of a block of the bootstrap. */
export const DISK_TREND_BLOCK_MS: number = 30 * MINUTE_MS;
/** The level of the interval of the slope. */
export const DISK_TREND_LEVEL = 0.95;
/** The draws of the bootstrap. */
const RUNS = 1000;
/** With fewer readings in the span, a drive has no trend. */
const MIN_READINGS = 24;
/** The smallest drop that is a burst, and the longest time until the space comes back. */
export const BURST_MIN_MB = 1024;
export const BURST_MAX_MS: number = 2 * HOUR_MS;
/** A burst starts from the largest free space of the last 10 minutes. */
const BURST_LEVEL_MS = 10 * MINUTE_MS;
/** A burst ended when this part of its drop is free again. */
const BURST_BACK = 0.75;
/** The text of a drive names a rate from this number of MiB in one hour. */
const TEXT_MIN_MB = 100;

/** The bursts of a window. */
export interface DiskBursts {
  readonly count: number;
  /** The drop of the largest burst, in MiB. */
  readonly largestMb: number;
  /** The minutes until the space of the largest burst was free again. */
  readonly backMinutes: number;
}

/** The trend of the free space of a drive. A loss of free space is negative. */
export interface DiskTrend {
  /** The slope of the least-squares fit, in MiB in one hour. */
  readonly mbPerHour: number;
  /** The ends of the 95% interval of the slope. */
  readonly lowPerHour: number;
  readonly highPerHour: number;
  /** The minutes until the drive is full, or `null`. It has a value only when the whole interval is below 0. */
  readonly minutesToFull: number | null;
  /** The time between the first reading and the last reading, in minutes. */
  readonly spanMinutes: number;
  /** The time and the free space of the last reading. */
  readonly at: number;
  readonly freeMb: number;
  /** The count of readings. */
  readonly readings: number;
  /** The bursts, or `null` with none. */
  readonly bursts: DiskBursts | null;
  /** The step in the window. The slope and its interval do not hold it. */
  readonly step?: Step | undefined;
}

/** One burst: its drop and its time. `start` is the index of the first reading below the level, and `end` has the space back. */
interface Burst {
  readonly start: number;
  readonly end: number;
  readonly mb: number;
  readonly minutes: number;
}

/** This function finds the bursts of the readings, the oldest first. */
function findBursts(readings: readonly FreeReading[]): Burst[] {
  const bursts: Burst[] = [];
  // The first reading that can be the level before the drop. A burst that ended moves it.
  let first = 0;
  for (let index = 1; index < readings.length; index += 1) {
    const [at, freeMb] = readings[index] ?? [0, 0];
    while (first < index && at - (readings[first]?.[0] ?? at) > BURST_LEVEL_MS) first += 1;
    let level = Number.NEGATIVE_INFINITY;
    let from = at;
    for (const [time, value] of readings.slice(first, index)) {
      if (value >= level) [from, level] = [time, value];
    }
    if (level - freeMb < BURST_MIN_MB) continue;
    let low = freeMb;
    for (let next = index + 1; next < readings.length; next += 1) {
      const [time, value] = readings[next] ?? [0, 0];
      if (time - from > BURST_MAX_MS) break;
      low = Math.min(low, value);
      if (value < low + (level - low) * BURST_BACK || value <= low) continue;
      bursts.push({ start: index, end: next, mb: level - low, minutes: (time - from) / MINUTE_MS });
      index = next;
      first = next;
      break;
    }
  }
  return bursts;
}

/** This function gives the count of the bursts and the largest burst, or `null` with none. */
function burstsOf(bursts: readonly Burst[]): DiskBursts | null {
  if (bursts.length === 0) return null;
  const largest = bursts.reduce((best, each) => (each.mb > best.mb ? each : best));
  return { count: bursts.length, largestMb: Math.round(largest.mb), backMinutes: Math.round(largest.minutes) };
}

/** This function gives the bursts of the readings, or `null` with none. The readings are in the order of their times. */
export function diskBursts(readings: readonly FreeReading[]): DiskBursts | null {
  return burstsOf(findBursts(readings));
}

/**
 * This function gives the trend of the readings of the last 6 hours, or `null` with too few readings. The readings are in
 * the order of their times, and the window ends at the last reading.
 */
export function diskTrend(all: readonly FreeReading[]): DiskTrend | null {
  const last = all.at(-1);
  if (last === undefined) return null;
  const readings = all.filter(([at, freeMb]) => last[0] - at <= DISK_TREND_WINDOW_MS && Number.isFinite(freeMb));
  const first = readings[0];
  if (first === undefined) return null;
  const spanMs = last[0] - first[0];
  if (readings.length < MIN_READINGS || spanMs < DISK_TREND_MIN_SPAN_MS) return null;
  // The space of a burst came back, so its readings tell nothing about the trend.
  const bursts = findBursts(readings);
  const kept = readings.flatMap(([t, v], index) => (bursts.some((burst) => index >= burst.start && index < burst.end) ? [] : [{ t, v }]));
  const step = findStep(kept);
  const quiet = withoutStep(kept, step);
  if (quiet.length < MIN_READINGS) return null;
  const block = Math.max(1, Math.round((readings.length * DISK_TREND_BLOCK_MS) / spanMs));
  const slope = bootstrapMovingBlockLeastSquares(
    quiet.map(({ t }) => [(t - last[0]) / HOUR_MS]),
    quiet.map(({ v }) => v - last[1]),
    { block: Math.min(block, quiet.length), runs: RUNS, level: DISK_TREND_LEVEL, seed: "disk-trend" },
  )[1];
  if (slope === undefined || !Number.isFinite(slope.estimate)) return null;
  // A perfect line gives the same slope at each draw, with a small error of the last digits.
  const round = (value: number): number => Math.round(value * 10) / 10 + 0;
  const [mbPerHour, lowPerHour, highPerHour] = [round(slope.estimate), round(slope.low), round(slope.high)];
  const falls = highPerHour < 0 && mbPerHour < 0;
  const minutes = falls ? Math.round((last[1] / -mbPerHour) * 60) : null;
  return {
    mbPerHour, lowPerHour, highPerHour, spanMinutes: Math.round(spanMs / MINUTE_MS), at: last[0], freeMb: last[1],
    minutesToFull: minutes === null || minutes * MINUTE_MS > FORECAST_MAX_MS ? null : minutes,
    readings: readings.length, bursts: burstsOf(bursts), ...(step === null ? {} : { step }),
  };
}

/** This function gives the trend for the forecast of a limit, or `null` when the interval of the slope is not below 0. */
export function lossTrend(trend: DiskTrend): Trend | null {
  if (!(trend.highPerHour < 0 && trend.mbPerHour < 0)) return null;
  return {
    on: "free", rate: trend.mbPerHour, confidence: DISK_TREND_LEVEL, at: trend.at, value: trend.freeMb,
    points: trend.readings, spanMs: trend.spanMinutes * MINUTE_MS, ...(trend.step === undefined ? {} : { step: trend.step }),
  };
}

/** This function tells if the text of a drive names a step. A small step stays in the data only. */
const isShown = (step: Step | null | undefined): step is Step => step !== null && step !== undefined && Math.abs(step.amount) >= BURST_MIN_MB;

/** This function gives the bursts for a person: "3 bursts, the largest 3 GiB, back in 12 min". */
function burstsText(bursts: DiskBursts): string {
  const size = `${driveSize(bursts.largestMb)}, back in ${spanText(bursts.backMinutes)}`;
  return bursts.count === 1 ? `1 burst of ${size}` : `${bursts.count} bursts, the largest ${size}`;
}

/** This function gives the trend and the bursts for a person, for example "2 GiB less each hour (95%: 1.8 GiB to 2.2 GiB), full in 4 h". */
export function diskTrendText(trend: DiskTrend): string {
  const window = `${Math.round(trend.spanMinutes / 60)} h`;
  const falls = trend.highPerHour < 0 && trend.mbPerHour <= -TEXT_MIN_MB;
  const rate = falls
    ? `${driveSize(-trend.mbPerHour)} less each hour over ${window} (95%: ${driveSize(-trend.highPerHour)} to ${driveSize(-trend.lowPerHour)})`
    : `no clear loss over ${window}`;
  const full = falls && trend.minutesToFull !== null ? `, full in ${spanText(trend.minutesToFull)}` : "";
  const step = isShown(trend.step) ? `${stepText(trend.step, driveSize)}, then ` : "";
  return `${step}${rate}${full}${trend.bursts === null ? "" : `, ${burstsText(trend.bursts)}`}`;
}

/** The fields of a drive that its text reads. */
export interface DriveFacts {
  readonly mount: string;
  readonly freeMb: number;
  readonly totalMb: number;
  /** The loss in one hour from two readings of the last hour. The text uses it only with no trend. */
  readonly dropMbPerHour: number;
  readonly trend?: DiskTrend | null | undefined;
  /** The step in the last hour. `dropMbPerHour` does not hold it. */
  readonly step?: Step | null | undefined;
}

/** The loss of a drive over the last hour. */
export interface DriveLoss {
  /** The free space that the drive lost from the first reading to the last reading, in MiB. It is 0 when the free space grew. */
  readonly droppedMb: number;
  readonly windowMinutes: number;
  /** The loss in one hour, without the step. */
  readonly dropMbPerHour: number;
  readonly step: Step | null;
}

/** A shorter window counts as 10 minutes, so two readings with some seconds between them give no large rate. */
const LOSS_MIN_SPAN_MS = 10 * MINUTE_MS;

/** This function gives the loss of a drive from the readings of the last hour, the oldest first. */
export function driveLoss(readings: readonly FreeReading[]): DriveLoss {
  const oldest = readings[0];
  const newest = readings.at(-1);
  if (oldest === undefined || newest === undefined || newest[0] <= oldest[0]) return { droppedMb: 0, windowMinutes: 0, dropMbPerHour: 0, step: null };
  const spanMs = newest[0] - oldest[0];
  const step = findStep(readings.map(([t, v]) => ({ t, v })));
  const lost = oldest[1] - newest[1];
  const rest = Math.max(0, lost + (step?.amount ?? 0));
  return { droppedMb: Math.max(0, lost), windowMinutes: spanMs / MINUTE_MS, dropMbPerHour: Math.round((rest * HOUR_MS) / Math.max(spanMs, LOSS_MIN_SPAN_MS)), step };
}

/** This function gives one drive of the disk line of `headroom status`. Each amount has its unit, and 1 GiB is 1024 MiB. */
export function driveText(disk: DriveFacts): string {
  const space = `${disk.mount} ${driveSize(disk.freeMb)} free of ${driveSize(disk.totalMb)}`;
  if (disk.trend !== undefined && disk.trend !== null) {
    // A quiet drive has no loss and no bursts, so its text stays short.
    const quiet = disk.trend.bursts === null && !isShown(disk.trend.step) && !(disk.trend.highPerHour < 0 && disk.trend.mbPerHour <= -TEXT_MIN_MB);
    return quiet ? space : `${space} (${diskTrendText(disk.trend)})`;
  }
  if (isShown(disk.step)) {
    const rest = disk.dropMbPerHour >= TEXT_MIN_MB ? `${driveSize(disk.dropMbPerHour)} less each hour` : "no loss";
    return `${space} (${stepText(disk.step, driveSize)}, then ${rest})`;
  }
  return disk.dropMbPerHour >= 1024 ? `${space} (${driveSize(disk.dropMbPerHour)} less each hour, from 2 readings)` : space;
}
