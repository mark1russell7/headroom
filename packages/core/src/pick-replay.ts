/**
 * The comparison of the picks of two queues.
 *
 * A pick is the grant of one lease: the queue chose it, at one time. Before a new engine takes the picks of the broker,
 * the two queues get the same history, and this module tells where their picks differ.
 *
 * - The picks come from the store (`recordedPicks`) or from a replay (`replayPicks`). A replay with the option
 *   `makeBroker` gives the picks of another queue.
 * - A lease with a wait that changes less than the tolerance has the same pick. The default tolerance is one tick of the
 *   replay, because a replay sees the end of a wait only at a tick.
 * - The gate has one rule: each lease that started before must start after. A lease with no start is the sign of a
 *   deadlock or of starvation. The changes of the waits are measures, and the reader judges them.
 * - A history in which no lease waited has no choice of the queue, so each queue passes. The gate then gives no read.
 */

import { withErrorKind } from "@mark1russell7/otel-ts/error-kind";
import { quantile } from "@mark1russell7/rigor-statistics";
import { REPLAY_TICK_MS, type PoolLease, type PoolReplayRun } from "./pool-replay.ts";

/** One lease of a queue with the time of its pick. */
export interface LeasePick {
  readonly id: string;
  readonly requestedAt: number;
  /** The time of the grant, or `null` for a lease that did not start. */
  readonly pickedAt: number | null;
}

/** One lease with different picks. */
export interface PickDifference {
  readonly id: string;
  readonly beforeAt: number | null;
  readonly afterAt: number | null;
}

/** The waits of the leases that started in the two queues. */
export interface PickWaits {
  readonly totalMs: number;
  readonly p50Ms: number;
  readonly p90Ms: number;
}

/** The comparison of the picks of two queues over one history. */
export interface PickComparison {
  /** The count of the leases. Each lease is in one of the next six counts. */
  readonly leases: number;
  /** The leases with a change of the wait at or below the tolerance. */
  readonly same: number;
  readonly earlier: number;
  readonly later: number;
  /** The leases that started before and do not start after. */
  readonly lost: number;
  /** The leases that did not start before and start after. */
  readonly gained: number;
  /** The leases that start in neither queue. */
  readonly neither: number;
  /** The leases that waited more than the tolerance, or did not start, in one queue or more. With 0, the history tests no pick. */
  readonly waited: number;
  readonly toleranceMs: number;
  /** The waits of the leases that start in the two queues, or `null` with no such lease. */
  readonly before: PickWaits | null;
  readonly after: PickWaits | null;
  /** The largest change to a later and to an earlier pick, in ms. Each is at least 0. */
  readonly mostLaterMs: number;
  readonly mostEarlierMs: number;
  /** The first different pick in time. The later differences can come from it. `null` with no difference. */
  readonly first: PickDifference | null;
  /** True when each lease that started before starts after. `null` when no lease is lost and no lease waited. */
  readonly passed: boolean | null;
}

/** This function gives the picks of a history: the real grant of each lease with a request from `from` to `to`. */
export function recordedPicks(leases: readonly PoolLease[], from: number, to: number): LeasePick[] {
  return leases.filter((lease) => lease.requestedAt >= from && lease.requestedAt < to).map((lease) => ({ id: lease.id, requestedAt: lease.requestedAt, pickedAt: lease.grantedAt }));
}

/** This function gives the picks of a replay of these leases. */
export function replayPicks(leases: readonly PoolLease[], run: PoolReplayRun): LeasePick[] {
  const requests = new Map(leases.map((lease) => [lease.id, lease.requestedAt]));
  return run.waits.flatMap((wait) => {
    const requestedAt = requests.get(wait.id);
    return requestedAt === undefined ? [] : [{ id: wait.id, requestedAt, pickedAt: wait.granted ? requestedAt + wait.waitMs : null }];
  });
}

/** This function gives the measures of a list of waits, or `null` for an empty list. */
function waitsOf(waits: readonly number[]): PickWaits | null {
  if (waits.length === 0) return null;
  return { totalMs: waits.reduce((sum, wait) => sum + wait, 0), p50Ms: quantile(waits, 0.5), p90Ms: quantile(waits, 0.9) };
}

/** This function tells if a lease waited more than the tolerance, or did not start. */
function hasWait(pick: LeasePick | undefined, toleranceMs: number): boolean {
  return pick === undefined || pick.pickedAt === null || pick.pickedAt - pick.requestedAt > toleranceMs;
}

/** This function compares the picks of two queues. A lease that one queue does not have did not start in that queue. */
export function comparePicks(before: readonly LeasePick[], after: readonly LeasePick[], options: { readonly toleranceMs?: number | undefined } = {}): PickComparison {
  const toleranceMs = options.toleranceMs ?? REPLAY_TICK_MS;
  if (!(toleranceMs >= 0)) throw withErrorKind(new RangeError("The tolerance must be 0 or more"), "invalid");
  const old = new Map(before.map((pick) => [pick.id, pick]));
  const fresh = new Map(after.map((pick) => [pick.id, pick]));
  const counts = { same: 0, earlier: 0, later: 0, lost: 0, gained: 0, neither: 0 };
  const waits: { readonly before: number[]; readonly after: number[] } = { before: [], after: [] };
  let waited = 0;
  let mostLaterMs = 0;
  let mostEarlierMs = 0;
  let first: PickDifference | null = null;
  let firstAt = Number.POSITIVE_INFINITY;
  const ids = new Set([...old.keys(), ...fresh.keys()]);
  for (const id of ids) {
    const one = old.get(id);
    const two = fresh.get(id);
    const beforeAt = one?.pickedAt ?? null;
    const afterAt = two?.pickedAt ?? null;
    let kind: keyof typeof counts;
    if (beforeAt === null || afterAt === null) kind = beforeAt !== null ? "lost" : afterAt !== null ? "gained" : "neither";
    else {
      const change = afterAt - beforeAt;
      kind = Math.abs(change) <= toleranceMs ? "same" : change > 0 ? "later" : "earlier";
      mostLaterMs = Math.max(mostLaterMs, change);
      mostEarlierMs = Math.max(mostEarlierMs, -change);
      waits.before.push(beforeAt - (one?.requestedAt ?? beforeAt));
      waits.after.push(afterAt - (two?.requestedAt ?? afterAt));
    }
    counts[kind] += 1;
    if (hasWait(one, toleranceMs) || hasWait(two, toleranceMs)) waited += 1;
    if (kind === "same" || kind === "neither") continue;
    const at = Math.min(beforeAt ?? Number.POSITIVE_INFINITY, afterAt ?? Number.POSITIVE_INFINITY);
    if (at < firstAt) {
      firstAt = at;
      first = { id, beforeAt, afterAt };
    }
  }
  return {
    leases: ids.size,
    ...counts,
    waited,
    toleranceMs,
    before: waitsOf(waits.before),
    after: waitsOf(waits.after),
    mostLaterMs,
    mostEarlierMs,
    first,
    passed: counts.lost > 0 ? false : waited === 0 ? null : true,
  };
}
