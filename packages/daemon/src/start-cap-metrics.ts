/**
 * The metrics of the start cap (H294). A reader sees the leases that wait for the cap, the longest wait, the passes and
 * the notices to the sources of the starts. Each end of a hold of the cap adds its wait to a histogram, with its
 * outcome as an attribute. The metrics come from the global meter provider, so call `startCapMetrics` after the start of
 * the telemetry. With no meter provider, the API gives a meter that records nothing.
 */
import { metrics, type BatchObservableResult, type Meter } from "@opentelemetry/api";
import type { StartCapHold, StartCapStatus } from "@headroom/core";
import { SERVICE_NAME } from "./spans.ts";

/** The leases that wait for the start cap at this time. */
export const START_CAP_WAITING_METRIC = "headroom.start_cap.waiting";
/** The longest wait for the start cap of a waiting lease, in seconds. 0 when no lease waits. */
export const START_CAP_OLDEST_WAIT_METRIC = "headroom.start_cap.oldest_wait";
/** The grants with a pass of the start cap since the start of the daemon. */
export const START_CAP_PASSES_METRIC = "headroom.start_cap.passes";
/** The notices of the start cap to the sources of the starts since the start of the daemon. */
export const START_CAP_NOTICES_METRIC = "headroom.start_cap.notices";
/** The wait of each hold of the start cap, in seconds, with the attribute `headroom.start_cap.outcome`. */
export const START_CAP_HOLD_METRIC = "headroom.start_cap.hold.duration";

/** The metrics of the start cap: the record of the end of a hold, and the stop of the observations. */
export interface StartCapMetrics {
  hold(hold: StartCapHold): void;
  stop(): void;
}

/**
 * This function starts the metrics of the start cap. `read` gives the start cap of the engine, or `null`. A read that
 * throws gives no observation in that collection.
 */
export function startCapMetrics(read: () => StartCapStatus | null, meter: Meter = metrics.getMeter(SERVICE_NAME)): StartCapMetrics {
  const waiting = meter.createObservableGauge(START_CAP_WAITING_METRIC, { description: "The leases that wait for the start cap", unit: "{lease}" });
  const oldest = meter.createObservableGauge(START_CAP_OLDEST_WAIT_METRIC, { description: "The longest wait for the start cap of a waiting lease", unit: "s" });
  const passes = meter.createObservableCounter(START_CAP_PASSES_METRIC, { description: "The grants with a pass of the start cap", unit: "{pass}" });
  const notices = meter.createObservableCounter(START_CAP_NOTICES_METRIC, { description: "The notices of the start cap to the sources of the starts", unit: "{notice}" });
  const holds = meter.createHistogram(START_CAP_HOLD_METRIC, { description: "The wait of each hold of the start cap", unit: "s" });
  const observables = [waiting, oldest, passes, notices];
  const observe = (result: BatchObservableResult): void => {
    let status: StartCapStatus | null;
    try {
      status = read();
    } catch {
      return;
    }
    if (status === null) return;
    result.observe(waiting, status.waiting);
    if (status.pass === undefined) return;
    result.observe(oldest, (status.pass.oldestMs ?? 0) / 1000);
    result.observe(passes, status.pass.passes);
    result.observe(notices, status.pass.notices);
  };
  meter.addBatchObservableCallback(observe, observables);
  return {
    hold: (hold) => {
      if (hold.until === null || hold.outcome === null) return;
      holds.record(Math.max(0, hold.until - hold.since) / 1000, { "headroom.start_cap.outcome": hold.outcome });
    },
    stop: () => meter.removeBatchObservableCallback(observe, observables),
  };
}
