/**
 * The telemetry of the reap: the automatic reap (`reapTelemetry`) and `headroom reap <pid>` (`recordReap`).
 *
 * A tick of the engine has no span of the host, so each new result of the automatic reap starts a trace of its own. The
 * metrics come from the global provider, so call `reapTelemetry` after the start of the telemetry.
 *
 * Each request of `headroom reap <pid>` adds 1 to a count with its outcome and the class of its refusal. The span of the
 * call gets the same words. Each stop that failed also gives a log record in the trace of the call. The process ID is an
 * attribute of the span and of the record only, because a count for each process ID grows with no limit.
 */
import type { AutoReapEvent, ReapGate, ReapResult } from "@headroom/core";
import { logs, metrics, ROOT_CONTEXT, SeverityNumber, SpanKind, SpanStatusCode, trace, type Attributes, type BatchObservableResult, type Counter, type Logger, type Meter } from "@opentelemetry/api";
import { SERVICE_NAME } from "./spans.ts";

/** The name of the span of one result of the automatic reap. */
export const AUTO_REAP_SPAN = "automatic reap";
/** The results of the automatic reap, with the attribute `headroom.reap.outcome`. */
export const AUTO_REAP_METRIC = "headroom.reap.auto";
/** The cases of the shadow log, with the attribute `headroom.reap.verdict`: `right`, `wrong` or `none`. */
export const REAP_CASES_METRIC = "headroom.reap.cases";
/** The gate of the automatic reap: 1 when it is open, and 0 when it is closed. */
export const REAP_GATE_METRIC = "headroom.reap.gate";
/** The attribute of the outcome, for example `stopped` or `kept`. */
export const REAP_OUTCOME_ATTRIBUTE = "headroom.reap.outcome";
export const REAP_VERDICT_ATTRIBUTE = "headroom.reap.verdict";

/** This function starts the telemetry of the automatic reap. A read of the gate that throws gives no observation. */
export function reapTelemetry(reads: { reapGate(): ReapGate }, meter: Meter = metrics.getMeter(SERVICE_NAME)): { record(event: AutoReapEvent): void; stop(): void } {
  const results = meter.createCounter(AUTO_REAP_METRIC, { description: "The results of the automatic reap", unit: "{process}" });
  const cases = meter.createObservableGauge(REAP_CASES_METRIC, { description: "The cases of the shadow log by their verdict", unit: "{case}" });
  const open = meter.createObservableGauge(REAP_GATE_METRIC, { description: "The gate of the automatic reap: 1 is open", unit: "1" });
  const observe = (result: BatchObservableResult): void => {
    try {
      const gate = reads.reapGate();
      for (const [verdict, count] of [["right", gate.right], ["wrong", gate.wrong], ["none", gate.unread]] as const) result.observe(cases, count, { [REAP_VERDICT_ATTRIBUTE]: verdict });
      result.observe(open, gate.open ? 1 : 0);
    } catch {
      // The engine closes: this read gives no more observations.
    }
  };
  meter.addBatchObservableCallback(observe, [cases, open]);
  return {
    record: ({ at, match, outcome, reason, call }) => {
      const span = trace.getTracer(SERVICE_NAME).startSpan(
        AUTO_REAP_SPAN,
        {
          kind: SpanKind.INTERNAL,
          startTime: new Date(call?.from ?? at),
          attributes: {
            "process.pid": match.pid,
            "process.executable.name": match.name,
            [REAP_OUTCOME_ATTRIBUTE]: outcome,
            "headroom.reap.reason": reason,
            "headroom.reap.private_mb": match.privateMb,
          },
        },
        ROOT_CONTEXT,
      );
      if (outcome === "failed") span.setStatus({ code: SpanStatusCode.ERROR, message: reason });
      span.end(new Date(call?.to ?? at));
      results.add(1, { [REAP_OUTCOME_ATTRIBUTE]: outcome });
    },
    stop: () => meter.removeBatchObservableCallback(observe, [cases, open]),
  };
}

/** The requests of `headroom reap <pid>`, with the attributes `headroom.reap.outcome` and `headroom.reap.kept`. */
export const REAP_REQUESTS_METRIC = "headroom.reap.requests";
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
