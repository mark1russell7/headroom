/**
 * The derivation of the start cap from a history (H200). It is the rule of the default cap, on more data than the 5 hours
 * of the first derivation:
 *
 * - After the first hour, the cap is the lowest value that passes the wait test, in steps of 500. The light and the middle
 *   jobs wait less than 2 minutes for the cap at the 99th percentile. Such a job is a job that is not spawn-heavy.
 * - In the first hour after a boot, the cap is the median start rate of the computer at the grants of the window. It does not
 *   go above the later cap. It does not go below the first step, because a quiet computer has a very low median.
 *
 * A replay of some days is slow, so the derivation halves the range of the values at each replay. A higher cap gives shorter
 * waits. Thus the value one step below the result does not pass, and the replay of that value shows it.
 *
 * A window of less than 7 days gives the values too, but `enough` is false. Then the values are an estimate, not a new
 * default.
 */
import { quantile } from "@mark1russell7/rigor-statistics";
import type { StartSample } from "./cap-replay.ts";
import type { StartCap } from "./start-cap.ts";

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;

/** The step between two tried caps, in starts a minute. */
export const CAP_DERIVE_STEP = 500;
/** The highest tried cap, in starts a minute. */
export const CAP_DERIVE_MAX = 10_000;
/** The wait for the cap at the 99th percentile must be less than this time. */
export const CAP_DERIVE_WAIT_MS = 120_000;
/** The days of samples that a new default needs. */
export const CAP_DERIVE_DAYS = 7;
/** The part of the days that can have no samples, for example during a reboot. */
const DAYS_SLACK = 0.05;

/** The waits of the light and middle jobs with one tried cap. */
export interface CapTry {
  readonly perMinute: number;
  readonly leases: number;
  /** The part of the leases that waited for the cap. */
  readonly heldShare: number;
  readonly p99WaitMs: number;
  /** True: the replay stopped early, because this cap cannot pass. Then `leases` has only the jobs before the stop. */
  readonly stopped: boolean;
}

/** The waits for the cap in one replay, in ms, for each light and middle job. */
export interface CapTryWaits {
  readonly waitsMs: readonly number[];
  readonly stopped: boolean;
}

/** This function gives the most jobs that can wait longer than the limit while the 99th percentile stays under it. */
export function capDeriveMostLate(jobs: number): number {
  return Math.floor(0.01 * Math.max(0, jobs - 1)) + 1;
}

/** The result of the derivation. */
export interface CapDerivation {
  /** The days between the first and the last sample with a start rate, less each gap of an hour or more. */
  readonly days: number;
  /** True: the window has the days that a new default needs. */
  readonly enough: boolean;
  /** Each tried cap, the lowest first. */
  readonly tries: readonly CapTry[];
  /** The median start rate of the computer at the grants, or `null` with no read. */
  readonly medianPerMinute: number | null;
  /** The expected rate of a job with no runs at the end of the window, or `null` with no first runs. */
  readonly priorPerMinute: number | null;
  /** The derived cap, or `null` when the window has no light or middle job, no start rate, or no value that passed. */
  readonly cap: StartCap | null;
}

/** This function gives the days that the samples cover. */
function coveredDays(samples: readonly StartSample[]): number {
  let covered = 0;
  for (const [index, sample] of samples.entries()) {
    const gap = sample.at - (samples[index - 1]?.at ?? sample.at);
    if (gap < HOUR_MS) covered += gap;
  }
  return covered / DAY_MS;
}

/** This function gives the measured start rate at each time, from the last sample before it. A time with no read gives none. */
function ratesAt(samples: readonly StartSample[], times: readonly number[]): number[] {
  let index = -1;
  return [...times]
    .sort((a, b) => a - b)
    .flatMap((time) => {
      while ((samples[index + 1]?.at ?? Number.POSITIVE_INFINITY) <= time) index += 1;
      const sample = samples[index];
      return sample === undefined || sample.perMinute === null || time - sample.at >= HOUR_MS ? [] : [sample.perMinute];
    });
}

/**
 * This function derives the start cap from the samples and the times of the grants of a window. `waitsWith` replays the
 * window with a cap, and gives the waits for the cap. It can stop a replay when more than `capDeriveMostLate` jobs wait too long.
 */
export function deriveStartCap(samples: readonly StartSample[], grants: readonly number[], waitsWith: (cap: StartCap) => CapTryWaits): CapDerivation {
  const days = coveredDays(samples.filter((sample) => sample.perMinute !== null));
  const rates = ratesAt(samples, grants);
  const median = rates.length === 0 ? null : Math.round(quantile(rates, 0.5));
  const tries: CapTry[] = [];
  let cap: StartCap | null = null;
  // The values at or below `low` steps do not pass, and the values from `high` steps pass.
  let low = 0;
  let high = CAP_DERIVE_MAX / CAP_DERIVE_STEP + 1;
  while (median !== null && high - low > 1) {
    const middle = (low + high) >> 1;
    const perMinute = middle * CAP_DERIVE_STEP;
    // The test has one value for all the time, so the first hours after the boots do not decide the later value.
    const { waitsMs: waits, stopped } = waitsWith([{ afterMs: 0, perMinute }]);
    if (waits.length === 0) break;
    const p99WaitMs = quantile([...waits], 0.99);
    tries.push({ perMinute, leases: waits.length, heldShare: waits.filter((wait) => wait > 0).length / waits.length, p99WaitMs, stopped });
    if (!stopped && p99WaitMs < CAP_DERIVE_WAIT_MS) {
      cap = [
        { afterMs: 0, perMinute: Math.min(Math.max(median, CAP_DERIVE_STEP), perMinute) },
        { afterMs: HOUR_MS, perMinute },
      ];
      high = middle;
    } else low = middle;
  }
  tries.sort((a, b) => a.perMinute - b.perMinute);
  return { days, enough: days >= CAP_DERIVE_DAYS * (1 - DAYS_SLACK), tries, medianPerMinute: median, priorPerMinute: samples.at(-1)?.prior?.peak ?? null, cap };
}
