/**
 * The metrics of the inner leases (h305). An inner lease is the lease of a job inside a job, with the outer lease as its
 * parent (h290). A reader sees the inner leases that wait and the longest wait of one of them. The end of the wait of
 * each inner lease adds its wait to a histogram, with its state after the wait as an attribute. With claims of the outer
 * jobs, the inner leases do not wait for memory. Then the count stays at 0.
 *
 * h243: an inner lease takes from the unused holds of its chain of outer leases first, then from the free room. Then it
 * takes from the idle holds of the waiting outer jobs of other trees. A reader sees the lent memory and the count of the
 * lends. A reader also sees the inner leases that no end of a lease can fit, and the count of the cancels.
 *
 * A loan can use the free room that a waiting inner lease keeps. A reader sees the count of the loans, and the count of the
 * loans that used such a kept room.
 *
 * h321: the end of an outer lease ends its inner leases. A reader sees the count of these ends.
 *
 * The metrics come from the global meter provider, so call `innerMetrics` after the start of the telemetry. With no
 * meter provider, the API gives a meter that records nothing.
 */
import { metrics, type BatchObservableResult, type Meter } from "@opentelemetry/api";
import type { InnerWaits, Lease, LeaseDraw, LeaseTreeView } from "@headroom/core";
import { SERVICE_NAME } from "./spans.ts";

/** The inner leases that wait at this time. */
export const INNER_WAITING_METRIC = "headroom.lease.inner.waiting";
/** The longest wait of a waiting inner lease, in seconds. 0 when no inner lease waits. */
export const INNER_OLDEST_WAIT_METRIC = "headroom.lease.inner.oldest_wait";
/** The wait of each inner lease from its request to its grant or its end, in seconds, with the attribute `headroom.lease.state`. */
export const INNER_WAIT_METRIC = "headroom.lease.inner.wait.duration";
/** The memory that the idle holds of other trees lend to the granted inner leases at this time, in MB (h243). */
export const INNER_LENT_METRIC = "headroom.lease.inner.lent";
/** The count of the grants that took a lent part, since the start of the daemon (h243). */
export const INNER_LENDS_METRIC = "headroom.lease.inner.lends";
/** The inner leases that no end of a lease can fit at this time: the leases of a cycle of waits (h243). */
export const INNER_STUCK_METRIC = "headroom.lease.inner.stuck";
/** The count of the inner leases that the broker cancelled to end a cycle of waits, since the start of the daemon (h243). */
export const INNER_DEADLOCKS_METRIC = "headroom.lease.inner.deadlocks";
/** The count of the inner leases that ended with their outer lease, since the start of the daemon (h321). */
export const INNER_PARENT_ENDS_METRIC = "headroom.lease.inner.parent_ends";
/** The count of the grants on a loan, since the start of the daemon. */
export const LOANS_METRIC = "headroom.lease.loan.grants";
/** The count of the grants on a loan that used the room that a waiting inner lease keeps, since the start of the daemon. */
export const KEPT_LOANS_METRIC = "headroom.lease.loan.kept_room_grants";

/** The part of the memory of an inner lease from the unused holds of its chain of outer leases, in MB (h243). */
export const DRAW_CHAIN_ATTRIBUTE = "headroom.lease.draw.chain";
/** The part of the memory of an inner lease from the free room, in MB (h243). */
export const DRAW_FREE_ATTRIBUTE = "headroom.lease.draw.free";
/** The part of the memory of an inner lease from the idle holds of other trees, in MB (h243). */
export const DRAW_LENT_ATTRIBUTE = "headroom.lease.draw.lent";

/** This function gives the span attributes of the parts of the grant of an inner lease (h243). A lease with no parts gives none. */
export function drawAttributes(draw: LeaseDraw | null): Record<string, number> {
  if (draw === null) return {};
  return { [DRAW_CHAIN_ATTRIBUTE]: draw.chainMb, [DRAW_FREE_ATTRIBUTE]: draw.freeMb, [DRAW_LENT_ATTRIBUTE]: draw.lentMb };
}

/** The metrics of the inner leases: the record of the changed leases, and the stop of the observations. */
export interface InnerMetrics {
  /** This function records the wait of each changed inner lease at the end of its wait, one time for each lease. */
  changed(leases: readonly Lease[]): void;
  stop(): void;
}

/**
 * This function starts the metrics of the inner leases. `read` gives the waits of the inner leases of the engine, and the
 * counts of the lease trees (h243). A read that throws gives no observation in that collection. A count of the trees that
 * the read does not give has no observation.
 */
export function innerMetrics(read: () => InnerWaits & Partial<LeaseTreeView>, meter: Meter = metrics.getMeter(SERVICE_NAME)): InnerMetrics {
  const waiting = meter.createObservableGauge(INNER_WAITING_METRIC, { description: "The inner leases that wait", unit: "{lease}" });
  const oldest = meter.createObservableGauge(INNER_OLDEST_WAIT_METRIC, { description: "The longest wait of a waiting inner lease", unit: "s" });
  const waits = meter.createHistogram(INNER_WAIT_METRIC, { description: "The wait of each inner lease from its request to its grant or its end", unit: "s" });
  const lent = meter.createObservableGauge(INNER_LENT_METRIC, { description: "The memory that idle holds of other trees lend to the granted inner leases", unit: "MB" });
  const lends = meter.createObservableCounter(INNER_LENDS_METRIC, { description: "The grants that took a lent part", unit: "{lease}" });
  const stuck = meter.createObservableGauge(INNER_STUCK_METRIC, { description: "The inner leases that no end of a lease can fit", unit: "{lease}" });
  const deadlocks = meter.createObservableCounter(INNER_DEADLOCKS_METRIC, { description: "The inner leases that the broker cancelled to end a cycle of waits", unit: "{lease}" });
  const parentEnds = meter.createObservableCounter(INNER_PARENT_ENDS_METRIC, { description: "The inner leases that ended with their outer lease", unit: "{lease}" });
  const loans = meter.createObservableCounter(LOANS_METRIC, { description: "The grants on a loan", unit: "{lease}" });
  const keptLoans = meter.createObservableCounter(KEPT_LOANS_METRIC, { description: "The grants on a loan that used the room that a waiting inner lease keeps", unit: "{lease}" });
  const observables = [waiting, oldest, lent, lends, stuck, deadlocks, parentEnds, loans, keptLoans];
  const observe = (result: BatchObservableResult): void => {
    let now: InnerWaits & Partial<LeaseTreeView>;
    try {
      now = read();
    } catch {
      return;
    }
    result.observe(waiting, now.waiting);
    result.observe(oldest, (now.oldestMs ?? 0) / 1000);
    if (now.lentMb !== undefined) result.observe(lent, now.lentMb);
    if (now.lends !== undefined) result.observe(lends, now.lends);
    if (now.stuck !== undefined) result.observe(stuck, now.stuck);
    if (now.deadlocks !== undefined) result.observe(deadlocks, now.deadlocks);
    if (now.parentEnds !== undefined) result.observe(parentEnds, now.parentEnds);
    if (now.loans !== undefined) result.observe(loans, now.loans);
    if (now.keptLoans !== undefined) result.observe(keptLoans, now.keptLoans);
  };
  meter.addBatchObservableCallback(observe, observables);
  // The granted inner leases whose wait is in the histogram. A lease leaves the set at its end, so the set holds only
  // the granted inner leases. After a restart of the daemon, a granted inner lease can add its wait a second time.
  const recorded = new Set<string>();
  const record = (lease: Lease, end: number, state: string): void => {
    waits.record(Math.max(0, end - lease.requestedAt) / 1000, { "headroom.lease.state": state });
  };
  return {
    changed: (leases) => {
      for (const lease of leases) {
        if (lease.parent === undefined || lease.state === "waiting") continue;
        if (lease.state === "granted") {
          if (recorded.has(lease.id) || lease.grantedAt === null) continue;
          recorded.add(lease.id);
          record(lease, lease.grantedAt, "granted");
          continue;
        }
        // The lease ended. A lease with no grant ends its wait at its end. A grant and an end in one change add the grant.
        if (recorded.delete(lease.id)) continue;
        if (lease.grantedAt !== null) record(lease, lease.grantedAt, "granted");
        else if (lease.endedAt !== null) record(lease, lease.endedAt, lease.state);
      }
    },
    stop: () => meter.removeBatchObservableCallback(observe, observables),
  };
}
