/**
 * The traces and the metrics of the watch of the worktree removals. The start trace has no span of the host.
 * So each `git worktree remove` starts a trace of its own, with the time of the look for links. The metrics come from the global
 * meter provider, so call `removalTelemetry` after the start of the telemetry. With no provider, the API records nothing.
 */
import { metrics, ROOT_CONTEXT, SpanKind, SpanStatusCode, trace, type Meter } from "@opentelemetry/api";
import { removalText, type RemovalRecord } from "@headroom/core";
import { SERVICE_NAME } from "./spans.ts";

/** The name of the span of one `git worktree remove`. */
export const REMOVAL_SPAN = "worktree removal seen";
/** The removals that the trace saw, with the attribute `headroom.worktree_removal.outcome`. */
export const REMOVALS_METRIC = "headroom.worktree_removal.seen";
/** The time of the look for links, with the same attribute. */
export const REMOVAL_LOOK_METRIC = "headroom.worktree_removal.look.duration";

/** This function makes the telemetry of the watch, and gives the function that records one removal. */
export function removalTelemetry(meter: Meter = metrics.getMeter(SERVICE_NAME)): (record: RemovalRecord) => void {
  const seen = meter.createCounter(REMOVALS_METRIC, { description: "The git worktree remove commands that the start trace saw", unit: "{removal}" });
  const look = meter.createHistogram(REMOVAL_LOOK_METRIC, { description: "The time of the look for links in the tree of a removal", unit: "s" });
  return (record) => {
    const outcome = { "headroom.worktree_removal.outcome": record.outcome };
    const span = trace.getTracer(SERVICE_NAME).startSpan(
      REMOVAL_SPAN,
      {
        kind: SpanKind.INTERNAL,
        startTime: new Date(record.at),
        attributes: {
          ...outcome,
          "process.pid": record.pid,
          ...(record.chain[0] === undefined ? {} : { "process.parent_pid": record.chain[0].pid }),
          ...(record.tree === null ? {} : { "headroom.worktree_removal.tree": record.tree }),
          ...(record.owner === null ? {} : { "headroom.worktree_removal.owner": record.owner }),
          "headroom.worktree_removal.links": record.links,
          "headroom.worktree_removal.links_outside": record.outside,
          "headroom.worktree_removal.complete": record.complete,
        },
      },
      ROOT_CONTEXT,
    );
    if (record.outcome === "outside") span.setStatus({ code: SpanStatusCode.ERROR, message: removalText(record) });
    span.end(new Date(record.at + record.tookMs));
    seen.add(1, outcome);
    look.record(record.tookMs / 1000, outcome);
  };
}
