/**
 * The telemetry of `headroom reap <pid>`. Each request adds 1 to a count with its outcome and the class of its refusal. The
 * span of the call gets the same words. Each stop that failed also gives a log record in the trace of the call. The process
 * ID is an attribute of the span and of the record only, because a count for each process ID grows with no limit.
 */
import { logs, metrics, SeverityNumber, trace, type Attributes, type Counter, type Logger, type Meter } from "@opentelemetry/api";
import type { ReapResult } from "@headroom/core";
import { SERVICE_NAME } from "./spans.ts";

/** The requests of `headroom reap <pid>`, with the attributes `headroom.reap.outcome` and `headroom.reap.kept`. */
export const REAP_REQUESTS_METRIC = "headroom.reap.requests";
/** The attribute of the outcome, for example `stopped` or `kept`. */
export const REAP_OUTCOME_ATTRIBUTE = "headroom.reap.outcome";
/** The attribute of the class of a kept program: `service`, `system`, `user-app` or `unreadable`. */
export const REAP_KEPT_ATTRIBUTE = "headroom.reap.kept";
/** The event name of the log record of a stop that failed. */
export const REAP_FAILED_EVENT = "headroom.reap.failed";

/** The counter of the requests of each meter. The global meter changes at the start of the telemetry. */
const counters = new WeakMap<Meter, Counter>();

/** This function records one result of `headroom reap <pid>` in the count, in the active span and, for a failed stop, in the log. */
export function recordReap(result: ReapResult, meter: Meter = metrics.getMeter(SERVICE_NAME), logger: Logger = logs.getLogger(SERVICE_NAME)): void {
  let counter = counters.get(meter);
  if (counter === undefined) {
    counter = meter.createCounter(REAP_REQUESTS_METRIC, { description: "The requests of headroom reap, by outcome", unit: "{request}" });
    counters.set(meter, counter);
  }
  const words: Attributes = { [REAP_OUTCOME_ATTRIBUTE]: result.outcome, ...(result.kept === undefined ? {} : { [REAP_KEPT_ATTRIBUTE]: result.kept.class }) };
  counter.add(1, words);
  trace.getActiveSpan()?.setAttributes({ ...words, "process.pid": result.pid });
  if (result.outcome !== "failed") return;
  logger.emit({ eventName: REAP_FAILED_EVENT, severityNumber: SeverityNumber.ERROR, severityText: "ERROR", body: result.message, attributes: { ...words, "process.pid": result.pid } });
}
