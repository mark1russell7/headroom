/**
 * The metrics of the waits of the leases by cause. At the grant or the end of each lease that waited, each part of the
 * wait goes to a counter with its cause. Thus the rate of the counter shows the cause that costs the most time. The
 * metrics come from the global meter provider, so call `waitCauseMetrics` after the start of the telemetry.
 */
import { metrics, type Meter } from "@opentelemetry/api";
import type { EndedWait } from "@headroom/core";
import { SERVICE_NAME } from "./spans.ts";

/** The time that the leases waited, in seconds, with the attributes `headroom.wait.cause` and `headroom.wait.granted`. */
export const WAIT_CAUSE_METRIC = "headroom.lease.wait.time";
/** The attribute with the cause of a part of a wait. */
export const WAIT_CAUSE_ATTRIBUTE = "headroom.wait.cause";
/** The attribute that tells if the wait ended with a grant. */
export const WAIT_GRANTED_ATTRIBUTE = "headroom.wait.granted";

/** This function makes the counter of the waits, and gives the function that records one ended wait. */
export function waitCauseMetrics(meter: Meter = metrics.getMeter(SERVICE_NAME)): (wait: EndedWait) => void {
  const time = meter.createCounter(WAIT_CAUSE_METRIC, { description: "The time that the leases waited, by cause", unit: "s" });
  return (wait) => {
    for (const [cause, ms] of Object.entries(wait.ms)) time.add(ms / 1000, { [WAIT_CAUSE_ATTRIBUTE]: cause, [WAIT_GRANTED_ATTRIBUTE]: wait.granted });
  };
}
