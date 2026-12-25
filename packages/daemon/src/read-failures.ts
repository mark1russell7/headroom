/**
 * The failed reads of the gauges. A batch callback reads a view of the engine. When the read throws, the gauges have no
 * value, and the cause goes to an error record. The callback has no active span, so each record gets a root span of
 * its own as its trace link. A broken read fails at each collection. Thus only the first failure of each kind gives a
 * record, and a counter counts each failure.
 */
import { context, ROOT_CONTEXT, SpanKind, trace, type Meter } from "@opentelemetry/api";
import { errorRecord, reportError, type ErrorRecord } from "@mark1russell7/otel-ts/error";
import { errorType, SERVICE_NAME } from "./spans.ts";

/** The failed reads of the gauges, with the attributes `headroom.metrics.source` and `error.type`. */
export const READ_FAILURES_METRIC = "headroom.metrics.read_failures";
/** The attribute of the view that the read gives, for example `grant pool`. */
export const READ_SOURCE_ATTRIBUTE = "headroom.metrics.source";
/** The name of the span of the first failed read of each kind. */
export const METRIC_READ_SPAN = "metric read";

/** A function that gets the error record of the first failed read of each kind. The span of the record is active. */
export type ReadFailureReport = (record: ErrorRecord) => void;

/**
 * This function makes the recorder of the failed reads of `source`, and gives the function that records one error. The name,
 * the code and the kind of an error tell the failures apart. The message does not, because it can change at each read.
 */
export function readFailures(source: string, meter: Meter, report?: ReadFailureReport): (error: unknown) => void {
  const failures = meter.createCounter(READ_FAILURES_METRIC, { description: "The failed reads of the gauges", unit: "{read}" });
  const kinds = new Set<string>();
  return (error) => {
    const { name, code } = errorRecord(error);
    const type = errorType(error);
    failures.add(1, { [READ_SOURCE_ATTRIBUTE]: source, "error.type": type });
    const kind = JSON.stringify([name, code, type]);
    if (kinds.has(kind)) return;
    kinds.add(kind);
    const attributes = { [READ_SOURCE_ATTRIBUTE]: source };
    const span = trace.getTracer(SERVICE_NAME).startSpan(METRIC_READ_SPAN, { kind: SpanKind.INTERNAL, attributes }, ROOT_CONTEXT);
    const from = trace.setSpan(ROOT_CONTEXT, span);
    try {
      const record = reportError(error, { from, attributes, logger: SERVICE_NAME });
      if (report !== undefined) context.with(from, () => report(record));
    } finally {
      span.end();
    }
  };
}
