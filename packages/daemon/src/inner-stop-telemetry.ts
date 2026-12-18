/**
 * The traces and the metrics of the stop of inner jobs. The end of an outer lease ends its inner leases and stops their
 * jobs. Each stop gives a span. A stop from a call, for example `resources.release`, is in the trace of that call. A stop
 * from a tick of the engine starts a trace of its own, because the tick has no span of the host.
 *
 * Two gauges give the job processes that run with no lease at the last read of the processes. Their memory is in no lease.
 *
 * The metrics come from the global meter provider, so call `innerStopTelemetry` after the start of the telemetry. With no
 * provider, the API records nothing.
 */
import { metrics, SpanKind, SpanStatusCode, trace, type BatchObservableResult, type Meter } from "@opentelemetry/api";
import type { InnerStop, Leaseless } from "@headroom/core";
import { SERVICE_NAME } from "./spans.ts";

/** The name of the span of the stop of one inner job. */
export const INNER_STOP_SPAN = "inner job stop";
/** The stops of inner jobs, with the attribute `headroom.lease.inner.stop.outcome`. */
export const INNER_STOPS_METRIC = "headroom.lease.inner.stops";
/** The processes that the stops of inner jobs stopped. */
export const INNER_STOPPED_PROCESSES_METRIC = "headroom.lease.inner.stopped_processes";
/** The job processes that run with no lease, at the last read of the processes. */
export const LEASELESS_PROCESSES_METRIC = "headroom.lease.leaseless.processes";
/** The private memory of the job processes that run with no lease, in MB. */
export const LEASELESS_MEMORY_METRIC = "headroom.lease.leaseless.memory";
/** The outcome of a stop: `stopped`, `partial`, `kept`, `gone` or `failed`. */
export const INNER_STOP_OUTCOME_ATTRIBUTE = "headroom.lease.inner.stop.outcome";

/** The telemetry of the inner stops: the record of one stop, and the end of the observations. */
export interface InnerStopTelemetry {
  record(event: InnerStop): void;
  stop(): void;
}

/**
 * This function makes the telemetry of the inner stops. `leaseless` gives the job processes with no lease. A read that
 * throws gives no observation in that collection.
 */
export function innerStopTelemetry(leaseless: () => Leaseless, meter: Meter = metrics.getMeter(SERVICE_NAME)): InnerStopTelemetry {
  const stops = meter.createCounter(INNER_STOPS_METRIC, { description: "The stops of the jobs of inner leases that ended with their outer lease", unit: "{stop}" });
  const stopped = meter.createCounter(INNER_STOPPED_PROCESSES_METRIC, { description: "The processes that the stops of inner jobs stopped", unit: "{process}" });
  const processes = meter.createObservableGauge(LEASELESS_PROCESSES_METRIC, { description: "The job processes that run with no lease", unit: "{process}" });
  const memory = meter.createObservableGauge(LEASELESS_MEMORY_METRIC, { description: "The private memory of the job processes that run with no lease", unit: "MB" });
  const observe = (result: BatchObservableResult): void => {
    let now: Leaseless;
    try {
      now = leaseless();
    } catch {
      return;
    }
    result.observe(processes, now.processes);
    result.observe(memory, now.mb);
  };
  meter.addBatchObservableCallback(observe, [processes, memory]);
  return {
    record: ({ at, until, lease, outcome, pids, missed, error }) => {
      const span = trace.getTracer(SERVICE_NAME).startSpan(INNER_STOP_SPAN, {
        kind: SpanKind.INTERNAL,
        startTime: new Date(at),
        attributes: {
          "headroom.lease.id": lease.id,
          ...(lease.parent === undefined ? {} : { "headroom.lease.parent": lease.parent }),
          [INNER_STOP_OUTCOME_ATTRIBUTE]: outcome,
          "headroom.lease.inner.stop.processes": pids.length,
          "headroom.lease.inner.stop.missed": missed.length,
        },
      });
      if (outcome === "failed") span.setStatus({ code: SpanStatusCode.ERROR, message: error ?? "the stop failed" });
      span.end(new Date(until));
      stops.add(1, { [INNER_STOP_OUTCOME_ATTRIBUTE]: outcome });
      if (pids.length > 0) stopped.add(pids.length);
    },
    stop: () => meter.removeBatchObservableCallback(observe, [processes, memory]),
  };
}

/** This function gives the line of the log for the stop of one inner job. It gives `null` for a job with no process to stop. */
export function innerStopText({ lease, outcome, pids, missed, error }: InnerStop): string | null {
  if (outcome === "gone") return null;
  const job = `the inner job ${lease.job.slice(0, 120)} of ${lease.holder} (lease ${lease.id})`;
  if (outcome === "failed") return `The outer lease ended, and the stop of ${job} failed: ${error ?? "no cause"}.`;
  if (outcome === "kept") return `The outer lease ended. Nothing of ${job} was stopped, because its client is a session, the daemon or the client of another lease.`;
  const count = pids.length === 1 ? "1 process" : `${pids.length} processes`;
  const left = missed.length === 0 ? "" : ` Not stopped: ${missed.map((miss) => `${miss.name} (${miss.pid}, ${miss.reason})`).join(", ")}.`;
  return `The outer lease ended, so headroom stopped ${count} of ${job}.${left}`;
}
