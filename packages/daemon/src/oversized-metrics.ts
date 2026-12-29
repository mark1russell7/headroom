/**
 * The metrics and the log records of the oversized leases: the leases whose jobs use far less than they state for a long
 * time. They come from the global providers, so call `oversizedMetrics` after the start of the telemetry. The metrics have
 * no lease and no job name, because these are not small sets. The log record names the lease.
 */
import { diskSize, elapsedText, type LeaseUse, type OversizedEvent } from "@headroom/core";
import { metrics, type BatchObservableResult, type Meter } from "@opentelemetry/api";
import { logs, SeverityNumber, type Logger } from "@opentelemetry/api";
import { readFailures, type ReadFailureReport } from "./read-failures.ts";
import { SERVICE_NAME } from "./spans.ts";

/** The count of the oversized leases. */
export const OVERSIZED_LEASES_METRIC = "headroom.lease.oversized";
/** The stated memory of the oversized leases with no use. */
export const OVERSIZED_UNUSED_METRIC = "headroom.lease.oversized.unused";
/** The age of the oldest oversized lease. */
export const OVERSIZED_AGE_METRIC = "headroom.lease.oversized.age";
/** The event name of the log record of a lease that starts or stops to be oversized. */
export const OVERSIZED_EVENT = "headroom.lease.oversized.changed";
/** The change of the state: `started` or `ended`. */
export const OVERSIZED_CHANGE_ATTRIBUTE = "headroom.lease.oversized.change";

/** This function starts the gauges. `read` gives the use of each granted lease. A failed read gives no value, but a count and an error record. */
export function oversizedMetrics(read: () => readonly LeaseUse[], meter: Meter = metrics.getMeter(SERVICE_NAME), report?: ReadFailureReport): { stop(): void } {
  const failed = readFailures("oversized leases", meter, report);
  const count = meter.createObservableGauge(OVERSIZED_LEASES_METRIC, { description: "The leases whose jobs use far less than they state for a long time", unit: "{lease}" });
  const unused = meter.createObservableGauge(OVERSIZED_UNUSED_METRIC, { description: "The stated memory of the oversized leases with no use", unit: "MiBy" });
  const age = meter.createObservableGauge(OVERSIZED_AGE_METRIC, { description: "The age of the oldest oversized lease", unit: "s" });
  const observables = [count, unused, age];
  const observe = (result: BatchObservableResult): void => {
    let uses: readonly LeaseUse[];
    try {
      uses = read();
    } catch (error) {
      failed(error);
      return;
    }
    const states = uses.flatMap((use) => (use.oversized === undefined ? [] : [use.oversized]));
    result.observe(count, states.length);
    result.observe(unused, states.reduce((sum, state) => sum + state.unusedMb, 0));
    result.observe(age, Math.max(0, ...states.map((state) => state.ageMs)) / 1000);
  };
  meter.addBatchObservableCallback(observe, observables);
  return { stop: () => meter.removeBatchObservableCallback(observe, observables) };
}

/** This function gives the sentence of a lease that starts or stops to be oversized. */
export function oversizedLine(event: OversizedEvent): string {
  const name = `The lease ${event.lease.slice(0, 8)}${event.job === null ? "" : ` (${event.job} of ${event.holder ?? "nobody"})`}`;
  return event.change === "started"
    ? `${name} is oversized: it states ${diskSize(event.statedMb)} and used at most half of that for ${elapsedText(event.ageMs)}, ${diskSize(event.usedMb)} now. headroom does not stop it.`
    : `${name} is not oversized now. The state had an age of ${elapsedText(event.ageMs)}, and the last use was ${diskSize(event.usedMb)} of ${diskSize(event.statedMb)}.`;
}

/** This function writes the log record of a change. A start is a warning, because the memory stays with a job that does not use it. */
export function recordOversized(event: OversizedEvent, logger: Logger = logs.getLogger(SERVICE_NAME)): void {
  const started = event.change === "started";
  logger.emit({
    eventName: OVERSIZED_EVENT,
    severityNumber: started ? SeverityNumber.WARN : SeverityNumber.INFO,
    severityText: started ? "WARN" : "INFO",
    body: oversizedLine(event),
    attributes: {
      [OVERSIZED_CHANGE_ATTRIBUTE]: event.change,
      "headroom.lease.id": event.lease,
      "headroom.lease.stated_mb": event.statedMb,
      "headroom.lease.used_mb": event.usedMb,
      "headroom.lease.oversized.age_s": Math.round(event.ageMs / 1000),
    },
  });
}
