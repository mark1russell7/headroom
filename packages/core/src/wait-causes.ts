/**
 * The causes of the wait of each lease. The clock of a lease starts at its request and ends at its grant or its end. Each
 * tick of the broker tells why the lease waits, and the clock gives each part of the wait to one cause. Thus the parts of
 * a lease add up to its wait. The report of the leases gives the share of each cause, so the next change of the grant
 * rules goes to the largest cause.
 */

import { START_CAP_WAIT_START } from "./start-cap.ts";

/** The time from the request to the first tick that examined the lease. */
export const TICK_WAIT = "tick";

/**
 * The causes of a wait:
 *
 * - `memory`, `cpu`: the amount does not fit.
 * - `slot`: an amount of another resource does not fit, for example a slot of Docker.
 * - `start-cap`: the cap on the process starts of the computer.
 * - `condition`: another condition of the lease, a drain, or the presence of a person.
 * - `conflict`: a lease before it has a resource or a group that cannot go together with it.
 * - `head`: the first request of the queue keeps its place.
 * - `inner`: an inner job or a job that comes back from a wait keeps the free room.
 * - `restart`: the client of the lease did not call yet after a restart of the daemon.
 * - `tick`: the time from the request to the first tick.
 */
export const WAIT_CAUSES = ["memory", "cpu", "slot", "start-cap", "condition", "conflict", "head", "inner", "restart", "tick"] as const;

/** One cause of a wait. */
export type WaitCause = (typeof WAIT_CAUSES)[number];

/** The time that a lease waited for one cause. `since` is the start of the open part, and `null` for a closed cause. */
export interface LeaseWait {
  readonly leaseId: string;
  readonly cause: WaitCause;
  readonly ms: number;
  readonly since: number | null;
}

/** The wait of one lease at its end, by cause. The parts add up to the time from the request to the grant or to the end. */
export interface EndedWait {
  readonly leaseId: string;
  readonly granted: boolean;
  readonly ms: Readonly<Partial<Record<WaitCause, number>>>;
}

/** The changes of the clocks since the last call: the rows for the store, and the waits that ended. */
export interface WaitChanges {
  readonly saved: readonly LeaseWait[];
  readonly ended: readonly EndedWait[];
}

interface Clock {
  readonly ms: Map<WaitCause, number>;
  cause: WaitCause;
  since: number;
  /** The open part has a row, so its end must close that row. A clock that starts has no row for its `tick` part. */
  hasRow: boolean;
}

/** This function gives the cause of a resource with no sufficient room. */
export function shortCause(resource: string): WaitCause {
  return resource === "memory" || resource === "cpu" ? resource : "slot";
}

/** This function gives the cause of an unmet condition from its text. The start cap is a condition of the engine. */
export function conditionCause(reason: string): WaitCause {
  return reason.startsWith(START_CAP_WAIT_START) ? "start-cap" : "condition";
}

/** This function tells if a text of a store is a cause that this version knows. */
export function isWaitCause(value: string): value is WaitCause {
  return (WAIT_CAUSES as readonly string[]).includes(value);
}

/** The clocks of the leases that wait. */
export class WaitClocks {
  readonly #clocks = new Map<string, Clock>();
  readonly #changed = new Map<string, LeaseWait>();
  readonly #ended: EndedWait[] = [];

  /**
   * This function tells the cause of the wait of a lease at a tick. The time since the last tick goes to the cause of the
   * last tick. The time before the first tick goes to `tick`.
   */
  mark(leaseId: string, requestedAt: number, cause: WaitCause, now: number): void {
    const clock = this.#clocks.get(leaseId) ?? this.#open(leaseId, requestedAt);
    if (clock.cause === cause) return;
    this.#close(leaseId, clock, now);
    clock.cause = cause;
    clock.since = Math.max(clock.since, now);
    clock.hasRow = true;
    this.#save(leaseId, cause, clock.ms.get(cause) ?? 0, clock.since);
  }

  /** This function ends the clock of a lease at its grant, or at its end with no grant. */
  end(leaseId: string, requestedAt: number, at: number, granted: boolean): void {
    const clock = this.#clocks.get(leaseId) ?? this.#open(leaseId, requestedAt);
    this.#close(leaseId, clock, at);
    this.#clocks.delete(leaseId);
    this.#ended.push({ leaseId, granted, ms: Object.fromEntries([...clock.ms].filter(([, ms]) => ms > 0)) });
  }

  /**
   * This function sets the clocks from the rows of a store, after a restart of the daemon. The open part of a lease goes
   * on, so the time of the restart goes to the last known cause. A lease with no open row gets a new clock at its next mark.
   */
  restore(rows: Iterable<LeaseWait>): void {
    const all = [...rows];
    for (const row of all) if (row.since !== null) this.#clocks.set(row.leaseId, { ms: new Map(), cause: row.cause, since: row.since, hasRow: true });
    for (const row of all) this.#clocks.get(row.leaseId)?.ms.set(row.cause, row.ms);
  }

  /** This function gives the changes since its last call, and clears them. */
  take(): WaitChanges {
    const saved = [...this.#changed.values()];
    this.#changed.clear();
    return { saved, ended: this.#ended.splice(0) };
  }

  #open(leaseId: string, requestedAt: number): Clock {
    const clock: Clock = { ms: new Map(), cause: TICK_WAIT, since: requestedAt, hasRow: false };
    this.#clocks.set(leaseId, clock);
    return clock;
  }

  /** A clock of the computer that goes back adds no time, so no part is below 0. */
  #close(leaseId: string, clock: Clock, now: number): void {
    const ms = (clock.ms.get(clock.cause) ?? 0) + Math.max(0, now - clock.since);
    clock.ms.set(clock.cause, ms);
    // Most leases start at their first tick with no wait, and they get no row.
    if (ms > 0 || clock.hasRow) this.#save(leaseId, clock.cause, ms, null);
  }

  #save(leaseId: string, cause: WaitCause, ms: number, since: number | null): void {
    this.#changed.set(`${leaseId} ${cause}`, { leaseId, cause, ms, since });
  }
}
