/**
 * The ends of a lease whose job did not run, and the place of such a job in the queue.
 *
 * On 2026-12-12, a detached push waited 30 minutes for memory, and its wait ended. No person saw the end. The next
 * request of the same push went to the back of the queue. This file gives the cause of each such end, so a notice and a
 * metric can name it. It also gives the place of the old request to a new request of the same job and holder.
 */

import { DEADLOCK_REASON, EXITED_REASON, INNER_END_START, NEVER_FITS_MARK, NO_HEARTBEAT_REASON, NO_REJOIN_REASON, placeOf, type Lease } from "./broker.ts";
import type { SessionInfo } from "./types.ts";

/** The reason of a lease whose wait passed the limit of `--wait`. */
export const WAIT_ENDED_REASON = "the wait ended";
/** The reason of a lease of a detached job whose holder ended some time before. */
export const HOLDER_ENDED_REASON = "the holder of the job ended";
/** The reason of a lease whose shell ended while the client waited. */
export const SHELL_ENDED_REASON = "the shell of the job ended";
/** The start of the reason of a granted lease whose client did not start. */
export const CLIENT_NOT_STARTED_REASON = "the client did not start";

/** The time after an end with no run in which a new request of the same job and holder takes the old place. */
export const PLACE_KEPT_MS: number = 10 * 60_000;

/** The cause of an end with no run. The metrics use it as an attribute, so the set is small. */
export type NoRunCause =
  | "wait-ended"
  | "holder-ended"
  | "shell-ended"
  | "cancelled"
  | "never-fits"
  | "outer-ended"
  | "deadlock"
  | "no-rejoin"
  | "client-not-started"
  | "client-ended"
  | "no-heartbeat"
  | "other";

/** The fields of a lease that tell if its job ran. */
export type EndFacts = Pick<Lease, "state" | "grantedAt" | "pid" | "detached" | "reason" | "cancelledBy">;

/**
 * This function tells if a lease ended and its job did not run. A lease with no grant did not run. The client of a detached
 * job gives its process ID after the grant. So a granted detached lease with no process ID did not run either.
 */
export function endedWithNoRun(lease: EndFacts): boolean {
  if (lease.state === "waiting" || lease.state === "granted") return false;
  return lease.grantedAt === null || (lease.detached === true && lease.pid === null);
}

/** This function gives the cause of an end with no run, or `null` for an active lease and for a job that ran. */
export function noRunCause(lease: EndFacts): NoRunCause | null {
  if (!endedWithNoRun(lease)) return null;
  if (lease.cancelledBy !== undefined) return "cancelled";
  const reason = lease.reason ?? "";
  if (reason === WAIT_ENDED_REASON) return "wait-ended";
  if (reason === HOLDER_ENDED_REASON) return "holder-ended";
  if (reason === SHELL_ENDED_REASON) return "shell-ended";
  if (reason === NO_REJOIN_REASON) return "no-rejoin";
  if (reason === DEADLOCK_REASON) return "deadlock";
  if (reason === EXITED_REASON) return "client-ended";
  if (reason.startsWith(INNER_END_START)) return "outer-ended";
  if (reason.includes(NEVER_FITS_MARK)) return "never-fits";
  // A granted detached lease with no process ID: its client did not start, or it stopped before its first call.
  if (reason.startsWith(CLIENT_NOT_STARTED_REASON) || lease.grantedAt !== null) return "client-not-started";
  return reason === NO_HEARTBEAT_REASON ? "no-heartbeat" : "other";
}

/**
 * This function gives the place that a new request takes at the time `now`, or `null`. `leases` are the leases of the same
 * job and holder. A lease that ended with no run in the last `PLACE_KEPT_MS` keeps its place. Each request after that end
 * uses the place, so one end gives its place one time. With more than one free place, the request takes the oldest one.
 */
export function keptPlace(leases: readonly Lease[], now: number): number | null {
  let place: number | null = null;
  for (const lease of leases) {
    const { endedAt } = lease;
    if (endedAt === null || now < endedAt || now - endedAt > PLACE_KEPT_MS || !endedWithNoRun(lease)) continue;
    if (leases.some((other) => other.id !== lease.id && other.requestedAt >= endedAt)) continue;
    place = Math.min(place ?? Number.POSITIVE_INFINITY, placeOf(lease));
  }
  return place;
}

/**
 * This function tells if the holder of a job runs: a process of a session with its name runs. It gives `null` when no
 * session has the name, for example for the label of `--holder`.
 */
export function holderRuns(holder: string, sessions: readonly SessionInfo[], runs: (pid: number) => boolean): boolean | null {
  const named = sessions.filter((session) => session.name === holder);
  return named.length === 0 ? null : named.some((session) => runs(session.pid));
}
