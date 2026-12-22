/**
 * The record of the holds of the first request (h318).
 *
 * The first request of the queue keeps its place after the head wait. The broker then reserves its start: the time at
 * which the expected ends of the granted leases give it its room. This module follows each hold over the ticks. It gives
 * the length of the hold at its end, and the count of the overruns past a reservation.
 *
 * An overrun is a reserved start that passed while the request still waits. A lease then ran past its expected end, or
 * another process took the room. The next reservation starts a new count.
 */

/** How a hold ended: the request started, it left the queue with no start, or another request took the first place. */
export type HeadHoldEnd = "granted" | "gone" | "displaced";

/** One ended hold of the first request. */
export interface HeadHold {
  readonly leaseId: string;
  /** The time in which the request kept its place, in ms. */
  readonly ms: number;
  readonly end: HeadHoldEnd;
  /** The reserved starts that passed while the request waited. */
  readonly overruns: number;
}

/** The hold of a tick: the request, and its reserved start or `null` when no end of a lease gives a start. */
export interface HeadReservation {
  readonly leaseId: string;
  readonly startAt: number | null;
}

/** The hold that is open, with its reserved start. */
interface OpenHold {
  readonly leaseId: string;
  readonly since: number;
  reservedAt: number | null;
  overruns: number;
}

/** The holds of the first request of one broker. */
export class HeadHolds {
  #open: OpenHold | null = null;
  #ended: HeadHold[] = [];

  /**
   * This method records the hold at the end of a tick. `stateOf` gives the state of a lease: `waiting`, `granted`, or
   * another text for a lease that left the queue. The grants come at ticks, so a start at the next tick is no overrun.
   */
  tick(hold: HeadReservation | null, now: number, stateOf: (leaseId: string) => string | undefined): void {
    const last = this.#open;
    if (last !== null && last.leaseId !== hold?.leaseId) {
      const state = stateOf(last.leaseId);
      this.#ended.push({ leaseId: last.leaseId, ms: Math.max(0, now - last.since), end: state === "granted" ? "granted" : state === "waiting" ? "displaced" : "gone", overruns: last.overruns });
      this.#open = null;
    }
    if (hold === null) return;
    const open = (this.#open ??= { leaseId: hold.leaseId, since: now, reservedAt: null, overruns: 0 });
    if (open.reservedAt !== null && now > open.reservedAt) {
      open.overruns += 1;
      open.reservedAt = null;
    }
    // A lease with no known run can end at each time, so its reserved start is the time of the tick. That is no promise.
    if (open.reservedAt === null && hold.startAt !== null && hold.startAt > now) open.reservedAt = hold.startAt;
  }

  /** This method gives the holds that ended since the last call, and forgets them. */
  take(): HeadHold[] {
    return this.#ended.splice(0);
  }
}
