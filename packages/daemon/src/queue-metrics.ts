/**
 * The metrics of the queue: the wait of each lease, and the jobs that end with no run.
 *
 * The end of the wait of each lease adds its wait to a histogram, with its state after the wait. A lease that ended and
 * whose job did not run adds one to a counter, with the cause as an attribute. The set of causes is small (`NoRunCause`).
 *
 * The metrics come from the global meter provider, so call `queueMetrics` after the start of the telemetry. With no
 * meter provider, the API gives a meter that records nothing.
 */
import { metrics, type Meter } from "@opentelemetry/api";
import { noRunCause, type Lease } from "@headroom/core";
import { FirstTime } from "./no-run-notices.ts";
import { SERVICE_NAME } from "./spans.ts";

/** The wait of each lease from its request to its grant or its end, in seconds. */
export const QUEUE_WAIT_METRIC = "headroom.lease.queue.wait.duration";
/** The count of the leases that ended with no run of their job, by cause. */
export const NO_RUN_METRIC = "headroom.lease.no_run.ends";
/** The attribute with the cause of an end with no run. */
export const NO_RUN_CAUSE_ATTRIBUTE = "headroom.lease.no_run.cause";
/** The attribute that tells if the job is detached. */
export const DETACHED_ATTRIBUTE = "headroom.lease.detached";

/** The metrics of the queue. */
export interface QueueMetrics {
  /** This function records each changed lease at the end of its wait and at its end with no run, one time for each. */
  changed(leases: readonly Lease[]): void;
}

/**
 * This function starts the metrics of the queue. `since` is the start of the daemon. A wait or an end before it belongs to
 * an earlier process, which recorded it.
 */
export function queueMetrics(since: number, meter: Meter = metrics.getMeter(SERVICE_NAME)): QueueMetrics {
  const waits = meter.createHistogram(QUEUE_WAIT_METRIC, { description: "The wait of each lease from its request to its grant or its end", unit: "s" });
  const ends = meter.createCounter(NO_RUN_METRIC, { description: "The leases that ended with no run of their job", unit: "{lease}" });
  const waited = new FirstTime();
  const ended = new FirstTime();
  return {
    changed: (leases) => {
      for (const lease of leases) {
        const detached = lease.detached === true;
        const end = lease.grantedAt ?? lease.endedAt;
        if (lease.state !== "waiting" && end !== null && end >= since && waited.first(lease.id)) {
          const state = lease.grantedAt === null ? lease.state : "granted";
          waits.record(Math.max(0, end - lease.requestedAt) / 1000, { "headroom.lease.state": state, [DETACHED_ATTRIBUTE]: detached });
        }
        const cause = noRunCause(lease);
        if (cause !== null && (lease.endedAt ?? 0) >= since && ended.first(lease.id)) ends.add(1, { [NO_RUN_CAUSE_ATTRIBUTE]: cause, [DETACHED_ATTRIBUTE]: detached });
      }
    },
  };
}
