/**
 * The metrics of the inner leases (h305). An inner lease is the lease of a job inside a job, with the outer lease as its
 * parent (h290). A reader sees the inner leases that wait and the longest wait of one of them. The end of the wait of
 * each inner lease adds its wait to a histogram, with its state after the wait as an attribute. With claims of the outer
 * jobs, the inner leases do not wait for memory. Then the count stays at 0.
 *
 * The metrics come from the global meter provider, so call `innerMetrics` after the start of the telemetry. With no
 * meter provider, the API gives a meter that records nothing.
 */
import { metrics, type BatchObservableResult, type Meter } from "@opentelemetry/api";
import type { InnerWaits, Lease } from "@headroom/core";
import { SERVICE_NAME } from "./spans.ts";

/** The inner leases that wait at this time. */
export const INNER_WAITING_METRIC = "headroom.lease.inner.waiting";
/** The longest wait of a waiting inner lease, in seconds. 0 when no inner lease waits. */
export const INNER_OLDEST_WAIT_METRIC = "headroom.lease.inner.oldest_wait";
/** The wait of each inner lease from its request to its grant or its end, in seconds, with the attribute `headroom.lease.state`. */
export const INNER_WAIT_METRIC = "headroom.lease.inner.wait.duration";

/** The metrics of the inner leases: the record of the changed leases, and the stop of the observations. */
export interface InnerMetrics {
  /** This function records the wait of each changed inner lease at the end of its wait, one time for each lease. */
  changed(leases: readonly Lease[]): void;
  stop(): void;
}

/**
 * This function starts the metrics of the inner leases. `read` gives the waits of the inner leases of the engine. A read
 * that throws gives no observation in that collection.
 */
export function innerMetrics(read: () => InnerWaits, meter: Meter = metrics.getMeter(SERVICE_NAME)): InnerMetrics {
  const waiting = meter.createObservableGauge(INNER_WAITING_METRIC, { description: "The inner leases that wait", unit: "{lease}" });
  const oldest = meter.createObservableGauge(INNER_OLDEST_WAIT_METRIC, { description: "The longest wait of a waiting inner lease", unit: "s" });
  const waits = meter.createHistogram(INNER_WAIT_METRIC, { description: "The wait of each inner lease from its request to its grant or its end", unit: "s" });
  const observables = [waiting, oldest];
  const observe = (result: BatchObservableResult): void => {
    let now: InnerWaits;
    try {
      now = read();
    } catch {
      return;
    }
    result.observe(waiting, now.waiting);
    result.observe(oldest, (now.oldestMs ?? 0) / 1000);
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
