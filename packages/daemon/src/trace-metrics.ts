/**
 * The metrics of the starts that the trace of the process starts missed. A high value tells that the ranking of the
 * starters or the job records have holes. The metrics come from the global meter provider, so call `missedStartMetrics`
 * and `jobStartMetrics` after the start of the telemetry.
 */
import type { RecordedStarts, StartMisses } from "@headroom/core";
import { metrics, type Meter, type ObservableResult } from "@opentelemetry/api";
import { SERVICE_NAME } from "./spans.ts";

/** The starts that the trace missed since its start, by the reason. */
export const MISSED_STARTS_METRIC = "headroom.trace.missed_starts";

/** This function starts the metric. `read` gives the counts of the trace, or `null` with no trace. A read that throws gives no observation. */
export function missedStartMetrics(read: () => StartMisses | null, meter: Meter = metrics.getMeter(SERVICE_NAME)): { stop(): void } {
  const counter = meter.createObservableCounter(MISSED_STARTS_METRIC, { description: "The process starts that the trace missed", unit: "{start}" });
  const observe = (result: ObservableResult): void => {
    let misses: StartMisses | null;
    try {
      misses = read();
    } catch {
      return;
    }
    if (misses === null) return;
    for (const [reason, count] of Object.entries(misses) as [keyof StartMisses, number][]) result.observe(count, { "headroom.trace.miss.reason": reason });
  };
  counter.addCallback(observe);
  return { stop: () => counter.removeCallback(observe) };
}

/** The starts of the ended jobs. The attribute `headroom.trace.named` tells if the job record gives them by program. */
export const JOB_STARTS_METRIC = "headroom.trace.job_starts";

/** This function starts the metric. `read` gives the counts of the ended jobs, or `null` with no trace. A read that throws gives no observation. */
export function jobStartMetrics(read: () => RecordedStarts | null, meter: Meter = metrics.getMeter(SERVICE_NAME)): { stop(): void } {
  const counter = meter.createObservableCounter(JOB_STARTS_METRIC, { description: "The process starts of the ended jobs, with and without a program in the job record", unit: "{start}" });
  const observe = (result: ObservableResult): void => {
    let starts: RecordedStarts | null;
    try {
      starts = read();
    } catch {
      return;
    }
    if (starts === null) return;
    result.observe(starts.named, { "headroom.trace.named": true });
    result.observe(starts.unnamed, { "headroom.trace.named": false });
  };
  counter.addCallback(observe);
  return { stop: () => counter.removeCallback(observe) };
}
