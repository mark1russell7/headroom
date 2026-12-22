/**
 * The stop of a job at the memory limit of its lease (H266). A job that its limit stopped has no true peak: it wanted more
 * than the limit. Thus its record keeps the limit as the peak, with a mark, and the next amount is larger than the limit.
 *
 * On Linux, the kernel counts the processes that it stopped at the limit of the scope, and the count decides. The peak
 * of a scope also has the cache of files, so it does not tell. On Windows, an allocation over the limit fails, and the job
 * stops with its own error. There a failed job with a peak at its limit is a limit stop.
 */

/** The factor on the lease limit that stopped a job. It gives the next amount. */
export const LIMIT_STOP_FACTOR = 1.5;

/** The step of the next amount in MB. */
const STEP_MB = 64;

/** The end of a job with a memory limit. */
export interface LimitedEnd {
  /** The memory limit of the job in MB, with the part of the holder, or `null` without a limit. */
  readonly limitMb: number | null;
  /** The memory of the lease in MB. */
  readonly leaseMb: number | null;
  /** The peak of the job in MB, with the part of the holder. */
  readonly peakMb: number;
  /** The exit code of the job, or `null` when a signal stopped it. */
  readonly code: number | null;
  /** The count of processes that the kernel stopped at the limit, or `null` when the system does not tell. */
  readonly oomKills: number | null;
}

/**
 * This function gives the lease limit in MB that stopped a job, or `null` when no limit stopped it. Without a count of the
 * kernel, the job must fail with a peak near its limit. Near is at most 64 MB, or 5% of the lease, below it. One
 * allocation that does not fit, for example a new part of a heap, can be this large.
 */
export function limitStopOf(end: LimitedEnd): number | null {
  if (end.limitMb === null || end.leaseMb === null || end.leaseMb <= 0) return null;
  const stopped = end.oomKills === null ? end.code !== 0 && end.peakMb >= end.limitMb - Math.max(64, end.leaseMb * 0.05) : end.oomKills > 0;
  return stopped ? Math.round(end.leaseMb) : null;
}

/** This function gives the amount in MB for the run after a limit stop: the limit times 1.5, rounded up to 64 MB. */
export function afterLimitStop(limitMb: number): number {
  return Math.ceil((limitMb * LIMIT_STOP_FACTOR) / STEP_MB) * STEP_MB;
}
