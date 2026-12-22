/**
 * The traces and the metrics of the safe stop. A tick of the engine has no span of the host, so each new decision on a listed
 * process starts a trace of its own. A decision that repeats gives no span. Each call that stops a process is a child span
 * of its decision. The metrics come from the global meter provider, so call `safeStopTelemetry` after the start of the
 * telemetry. With no provider, the API records nothing.
 */
import { metrics, ROOT_CONTEXT, SpanKind, SpanStatusCode, trace, type Attributes, type Meter } from "@opentelemetry/api";
import { freeCommitMb, type SafeStopEvent, type SafeStopListEvent } from "@headroom/core";
import { SERVICE_NAME } from "./spans.ts";

/** The name of the span of one new decision of the safe stop. */
export const SAFE_STOP_DECISION_SPAN = "safe stop decision";
/** The name of the span of the call that stops a process, under the span of its decision. */
export const SAFE_STOP_SPAN = "safe stop";
/** The new decisions of the safe stop, with the attributes `headroom.safe_stop.action` and `headroom.safe_stop.basis`. */
export const SAFE_STOP_DECISIONS_METRIC = "headroom.safe_stop.decisions";
/** The results of the stop decisions, with the attribute `headroom.safe_stop.outcome`. */
export const SAFE_STOP_OUTCOMES_METRIC = "headroom.safe_stop.outcomes";

/** This function makes the telemetry of the safe stop, and gives the function that records one event. */
export function safeStopTelemetry(meter: Meter = metrics.getMeter(SERVICE_NAME)): (event: SafeStopEvent) => void {
  const decisions = meter.createCounter(SAFE_STOP_DECISIONS_METRIC, { description: "The new decisions of the safe stop on a listed process", unit: "{decision}" });
  const outcomes = meter.createCounter(SAFE_STOP_OUTCOMES_METRIC, { description: "The results of the stop decisions of the safe stop", unit: "{stop}" });
  return ({ at, snapshot, decision, record, call }) => {
    const tracer = trace.getTracer(SERVICE_NAME);
    const rule: Attributes = { "headroom.safe_stop.action": decision.action, "headroom.safe_stop.basis": decision.basis };
    const target: Attributes = { "process.pid": snapshot.pid, "process.executable.name": snapshot.image };
    const span = tracer.startSpan(
      SAFE_STOP_DECISION_SPAN,
      {
        kind: SpanKind.INTERNAL,
        startTime: new Date(at),
        attributes: {
          ...target,
          ...rule,
          "headroom.safe_stop.reason": record?.reason ?? decision.reason,
          ...(snapshot.handles === null ? {} : { "headroom.safe_stop.handles": snapshot.handles }),
          "headroom.safe_stop.free_commit_mb": freeCommitMb(snapshot),
          ...(record === null ? {} : { "headroom.safe_stop.outcome": record.outcome }),
        },
      },
      ROOT_CONTEXT,
    );
    const failed = record?.outcome === "failed" ? { code: SpanStatusCode.ERROR, message: record.reason } : null;
    if (call !== null) {
      const stop = tracer.startSpan(SAFE_STOP_SPAN, { kind: SpanKind.INTERNAL, startTime: new Date(call.from), attributes: target }, trace.setSpan(ROOT_CONTEXT, span));
      if (failed !== null) stop.setStatus(failed);
      stop.end(new Date(call.to));
    }
    if (failed !== null) span.setStatus(failed);
    span.end(new Date(call?.to ?? at));
    decisions.add(1, rule);
    if (record !== null) outcomes.add(1, { "headroom.safe_stop.outcome": record.outcome });
  };
}

/** The name of the span of one change of the list of the safe stop, or of one refusal. It is a child of the span of the call. */
export const SAFE_STOP_LIST_SPAN = "safe stop list change";
/** The changes of the list, with the attribute `headroom.safe_stop.list.result`: `kept` or `refused`. */
export const SAFE_STOP_LIST_METRIC = "headroom.safe_stop.list.changes";

/** This function makes the telemetry of the lock on the list, and gives the function that records one change or one refusal. */
export function safeStopListTelemetry(meter: Meter = metrics.getMeter(SERVICE_NAME)): (event: SafeStopListEvent) => void {
  const changes = meter.createCounter(SAFE_STOP_LIST_METRIC, { description: "The changes of the list of the safe stop, and the refusals of a new program", unit: "{change}" });
  return ({ by, before, after, added, ask, answeredBy, refused }) => {
    const result: Attributes = { "headroom.safe_stop.list.result": refused === null ? "kept" : "refused" };
    const span = trace.getTracer(SERVICE_NAME).startSpan(SAFE_STOP_LIST_SPAN, {
      kind: SpanKind.INTERNAL,
      attributes: {
        ...result,
        "headroom.safe_stop.list.before": [...before],
        "headroom.safe_stop.list.after": [...after],
        "headroom.safe_stop.list.added": [...added],
        ...(by === null ? {} : { "headroom.safe_stop.list.by": by }),
        ...(ask === null ? {} : { "headroom.safe_stop.list.ask": ask }),
        ...(answeredBy === null ? {} : { "headroom.safe_stop.list.answered_by": answeredBy }),
      },
    });
    if (refused !== null) span.setStatus({ code: SpanStatusCode.ERROR, message: refused });
    span.end();
    changes.add(1, result);
  };
}
