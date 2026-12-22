/**
 * The metrics of the search programs with a notice: the parent of the program ended, or the program reads above the limit.
 * The metrics come from the global meter provider, so call `readerMetrics` after the start of the telemetry.
 */
import type { FlaggedReaderCount, ReaderRule } from "@headroom/core";
import { metrics, type BatchObservableResult, type Meter } from "@opentelemetry/api";
import { SERVICE_NAME } from "./spans.ts";

/** The current search programs with a notice, by rule. */
export const FLAGGED_READERS_METRIC = "headroom.readers.flagged";
/** The search programs that got a notice since the start of the daemon, by rule. */
export const READER_NOTICES_METRIC = "headroom.readers.notices";
/** The attribute with the rule: `orphan` or `rate`. */
export const READER_RULE_ATTRIBUTE = "headroom.reader.rule";

const RULES: readonly ReaderRule[] = ["orphan", "rate"];

/** This function starts the metrics. `read` gives the counts of the engine. A read that throws gives no observation. */
export function readerMetrics(read: () => FlaggedReaderCount, meter: Meter = metrics.getMeter(SERVICE_NAME)): { stop(): void } {
  const flagged = meter.createObservableGauge(FLAGGED_READERS_METRIC, { description: "The search programs with a notice now", unit: "{process}" });
  const notices = meter.createObservableCounter(READER_NOTICES_METRIC, { description: "The search programs that got a notice", unit: "{process}" });
  const observables = [flagged, notices];
  const observe = (result: BatchObservableResult): void => {
    let count: FlaggedReaderCount;
    try {
      count = read();
    } catch {
      return;
    }
    for (const rule of RULES) {
      result.observe(flagged, count.now[rule], { [READER_RULE_ATTRIBUTE]: rule });
      result.observe(notices, count.total[rule], { [READER_RULE_ATTRIBUTE]: rule });
    }
  };
  meter.addBatchObservableCallback(observe, observables);
  return { stop: () => meter.removeBatchObservableCallback(observe, observables) };
}
