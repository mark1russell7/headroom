/**
 * The traces and the metrics of the cycles of waits. In a cycle, each job holds a resource and waits for a resource of
 * another job of the cycle. The broker ends each cycle at a tick, and a tick has no span of the host. Thus each end of a
 * cycle is a trace of its own. The metrics come from the global meter provider, so call `cycleTelemetry` after the
 * start of the telemetry. With no provider, the API records nothing.
 */
import { metrics, ROOT_CONTEXT, SpanKind, trace, type Meter } from "@opentelemetry/api";
import type { CycleBreak } from "@headroom/core";
import { SERVICE_NAME } from "./spans.ts";

/** The name of the span of the end of one cycle of waits. */
export const CYCLE_BREAK_SPAN = "wait cycle break";
/** The cycles of waits that the broker ended, with the attribute `headroom.wait_cycle.action`. */
export const CYCLES_METRIC = "headroom.wait_cycles";

/** This function makes the telemetry of the cycles of waits, and gives the function that records one cycle. */
export function cycleTelemetry(meter: Meter = metrics.getMeter(SERVICE_NAME)): (cycle: CycleBreak) => void {
  const cycles = meter.createCounter(CYCLES_METRIC, { description: "The cycles of waits between leases that the broker ended", unit: "{cycle}" });
  return (cycle) => {
    const action = { "headroom.wait_cycle.action": cycle.action };
    // The attributes have the ids of the leases, and no command text, because a command can hold a token.
    const span = trace.getTracer(SERVICE_NAME).startSpan(
      CYCLE_BREAK_SPAN,
      {
        kind: SpanKind.INTERNAL,
        startTime: new Date(cycle.at),
        attributes: {
          ...action,
          "headroom.wait_cycle.leases": cycle.leases.map((lease) => lease.id),
          "headroom.wait_cycle.short": [...cycle.short],
          "headroom.lease.id": cycle.victim,
        },
      },
      ROOT_CONTEXT,
    );
    span.end(new Date(cycle.at));
    cycles.add(1, action);
  };
}
