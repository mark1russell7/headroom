/**
 * The rank test of the crashes of the computer against its start rate (H197). The rank of a crash is the share of the awake
 * time with a start rate at or under the rate at the crash. Under a constant risk, each rank is uniform. Thus `count`
 * crashes with ranks of at least `r` have the chance `(1 - r) ^ count`. A small chance shows a link, not a cause.
 *
 * The time of a crash comes from its dump. The event log gives the time of the last heartbeat or of the next boot, and it
 * can name the wrong sample.
 */

/** One sample of the start rate: its time, and the starts of the computer in one minute over the last 10 minutes. */
export interface RateSample {
  readonly at: number;
  readonly perMinute: number;
}

/** The rank of one crash. */
export interface CrashRank {
  /** The time of the crash. */
  readonly at: number;
  /** The last sample at or before the crash, or `null` with no sample in the time of `CRASH_SAMPLE_MAX_AGE_MS`. */
  readonly sample: RateSample | null;
  /** The share of the samples with a rate at or under the rate of the crash, from 0 to 1. `null` with no sample. */
  readonly rank: number | null;
}

/** The result of the rank test. */
export interface CrashRanks {
  /** The samples of the window. */
  readonly samples: number;
  readonly crashes: readonly CrashRank[];
  /** The lowest rank of the crashes with a sample, or `null` with none. */
  readonly lowest: number | null;
  /** The chance of ranks this high under a constant risk, or `null` with no rank. */
  readonly chance: number | null;
}

/** The daemon writes one sample each minute. A crash with no sample in the 2 minutes before it has no rank. */
export const CRASH_SAMPLE_MAX_AGE_MS = 120_000;

/**
 * This function gives the rank of each crash in the samples, and the chance of ranks this high under a constant risk. The
 * samples can be in any order. A crash counts one time, also when the list has it two times.
 */
export function crashRanks(samples: readonly RateSample[], crashes: readonly number[], maxAgeMs: number = CRASH_SAMPLE_MAX_AGE_MS): CrashRanks {
  const ranks = [...new Set(crashes)]
    .sort((a, b) => a - b)
    .map((at): CrashRank => {
      let sample: RateSample | null = null;
      for (const each of samples) if (each.at <= at && at - each.at <= maxAgeMs && (sample === null || each.at > sample.at)) sample = each;
      if (sample === null) return { at, sample, rank: null };
      const rate = sample.perMinute;
      return { at, sample, rank: samples.filter((each) => each.perMinute <= rate).length / samples.length };
    });
  const known = ranks.flatMap((each) => (each.rank === null ? [] : [each.rank]));
  const lowest = known.length === 0 ? null : Math.min(...known);
  // The rate at a crash is one of the samples. Thus the chance of a rank at or above `lowest` counts the sample itself.
  const above = lowest === null ? 0 : 1 - lowest + 1 / samples.length;
  return { samples: samples.length, crashes: ranks, lowest, chance: lowest === null ? null : Math.min(1, above) ** known.length };
}
