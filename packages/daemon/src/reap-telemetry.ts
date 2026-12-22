/**
 * The telemetry of the automatic reap. A tick of the engine has no span of the host, so each new result starts a trace of its
 * own. The metrics come from the global provider, so call `reapTelemetry` after the start of the telemetry.
 */
import type { AutoReapEvent, ReapGate } from "@headroom/core";
import { metrics, ROOT_CONTEXT, SpanKind, SpanStatusCode, trace, type BatchObservableResult, type Meter } from "@opentelemetry/api";
import { SERVICE_NAME } from "./spans.ts";

/** The name of the span of one result of the automatic reap. */
export const AUTO_REAP_SPAN = "automatic reap";
/** The results of the automatic reap, with the attribute `headroom.reap.outcome`. */
export const AUTO_REAP_METRIC = "headroom.reap.auto";
/** The cases of the shadow log, with the attribute `headroom.reap.verdict`: `right`, `wrong` or `none`. */
export const REAP_CASES_METRIC = "headroom.reap.cases";
/** The gate of the automatic reap: 1 when it is open, and 0 when it is closed. */
export const REAP_GATE_METRIC = "headroom.reap.gate";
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
