/**
 * The stop of a job at its memory limit (`headroom run --limit`). Without a word of its own, such a stop looks like a crash
 * with no cause. Thus the client writes one line, exits with a fixed code, and gives the cause to the lease record.
 */

import { diskSize, type Lease } from "@headroom/core";

/** The exit code of a job that stopped at its memory limit: 128 and the number of SIGKILL, as containers give it. */
export const MEMORY_LIMIT_CODE = 137;

/** The start of the reason of a lease whose job stopped at its memory limit. */
export const MEMORY_STOP_START = "stopped at its memory limit";

/** The share of the limit at which a failed job counts as stopped by it. An allocation that fails does not add to the peak. */
const AT_LIMIT = 0.97;

/** The end of a job with a memory limit. */
export interface LimitedEnd {
  /** The memory limit of the job object in MB, or `null` for a job with no limit. */
  readonly limitMb: number | null;
  /** The peak of the job object in MB, with the part of the client. */
  readonly peakMb: number;
  /** True when the job ended with an exit code other than 0, or by a signal. */
  readonly failed: boolean;
  /** The count of processes that the kernel stopped at the limit, or `null` on a system with no such count (Windows). */
  readonly kills: number | null;
}

/**
 * This function tells if the memory limit stopped a job. A job that ends with code 0 is not stopped. On Linux, the kernel
 * counts the processes that it stopped at the limit. On Windows, an allocation over the limit fails, so a job that failed
 * with its peak at the limit counts as stopped.
 */
export function stoppedAtLimit(end: LimitedEnd): boolean {
  if (end.limitMb === null || !end.failed) return false;
  return end.kills === null ? end.peakMb >= end.limitMb * AT_LIMIT : end.kills > 0;
}

/** This function gives the reason of the lease, for example "stopped at its memory limit of 1000 MB (peak 990 MB)". */
export function memoryStopReason(leaseMb: number, peakMb: number): string {
  return `${MEMORY_STOP_START} of ${diskSize(leaseMb)} (peak ${diskSize(peakMb)})`;
}

/** This function gives the line of the client for the stderr and the log, with the next step. */
export function memoryStopLine(lease: string, reason: string, leaseMb: number): string {
  const more = Math.ceil((leaseMb * 1.5) / 1024);
  return `headroom: lease ${lease.slice(0, 8)} ${reason}. The run exits with code ${MEMORY_LIMIT_CODE}. Ask for a larger lease, for example --mem ${more}g.`;
}

/** This function gives the part of a lease reason that names the stop at the memory limit, or `null` for each other end. */
export function memoryStopOf(lease: Pick<Lease, "reason">): string | null {
  if (lease.reason?.startsWith(MEMORY_STOP_START) !== true) return null;
  const end = lease.reason.indexOf(")");
  return end < 0 ? lease.reason : lease.reason.slice(0, end + 1);
}
