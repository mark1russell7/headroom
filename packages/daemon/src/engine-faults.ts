/**
 * The telemetry of the faults of the engine. A fault is an error that the engine catches, for example a read of the store
 * that fails. No caller sees the error. Each fault adds 1 to a count with its
 * operation. The first fault of an operation in a row also gives a log record with the error.
 */
import { logs, metrics, SeverityNumber, type BatchObservableResult, type Logger, type Meter, type ObservableResult } from "@opentelemetry/api";
import type { EngineFault } from "@headroom/core";
import { SERVICE_NAME } from "./spans.ts";

/** The faults of the engine, with the attribute `headroom.engine.operation`. */
export const ENGINE_FAULTS_METRIC = "headroom.engine.faults";
/** The processes that run and whose details the last read could not give, for example a process of another user with `hidepid`. */
export const UNREAD_METRIC = "headroom.processes.unread";
/** The times that the system dropped messages of the start trace. After a loss, the count of the starts is too low. */
export const TRACE_LOSSES_METRIC = "headroom.trace.losses";
/** The processor time of the reader thread of the start trace: the cost of the trace. */
export const TRACE_CPU_METRIC = "headroom.trace.cpu.time";
/** The attribute of the operation that failed, for example `reap.replay`. */
export const ENGINE_OPERATION_ATTRIBUTE = "headroom.engine.operation";
/** The event name of the log record of a fault. */
export const ENGINE_FAULT_EVENT = "headroom.engine.fault";

/** This function makes the telemetry of the faults, and gives the function that records one fault. Call it after the start of the telemetry. */
export function engineFaults(meter: Meter = metrics.getMeter(SERVICE_NAME), logger: Logger = logs.getLogger(SERVICE_NAME)): (fault: EngineFault) => void {
  const faults = meter.createCounter(ENGINE_FAULTS_METRIC, { description: "The errors that the engine caught, by operation", unit: "{fault}" });
  return ({ operation, error, repeat }) => {
    const attributes = { [ENGINE_OPERATION_ATTRIBUTE]: operation };
    faults.add(1, attributes);
    if (repeat) return;
    const type = error instanceof Error ? error.name : typeof error;
    const message = error instanceof Error ? error.message : String(error);
    logger.emit({
      eventName: ENGINE_FAULT_EVENT,
      severityNumber: SeverityNumber.ERROR,
      severityText: "ERROR",
      body: `The operation ${operation} of the engine failed, and ${operation === "starts.trace" ? "it stays off until a change of its setting" : "the engine tries it again"}: ${message}`,
      attributes: { ...attributes, "exception.type": type, "exception.message": message },
    });
  };
}

/** This function starts the gauge of the processes with no details. `read` gives the count. It gives the stop of the observations. */
export function unreadMetric(read: () => number, meter: Meter = metrics.getMeter(SERVICE_NAME)): { stop(): void } {
  const gauge = meter.createObservableGauge(UNREAD_METRIC, { description: "The processes that run and whose details headroom cannot read", unit: "{process}" });
  const observe = (result: ObservableResult): void => result.observe(read());
  gauge.addCallback(observe);
  return { stop: () => gauge.removeCallback(observe) };
}

/** This function starts the counters of the cost and the losses of the start trace. `read` gives them, or `null` with no trace. */
export function traceMetrics(read: () => { readonly cpuMs: number; readonly losses: number } | null, meter: Meter = metrics.getMeter(SERVICE_NAME)): { stop(): void } {
  const losses = meter.createObservableCounter(TRACE_LOSSES_METRIC, { description: "The times that the system dropped messages of the start trace", unit: "{loss}" });
  const cpu = meter.createObservableCounter(TRACE_CPU_METRIC, { description: "The processor time of the reader of the start trace", unit: "s" });
  const observe = (result: BatchObservableResult): void => {
    const cost = read();
    if (cost === null) return;
    result.observe(losses, cost.losses);
    result.observe(cpu, cost.cpuMs / 1000);
  };
  meter.addBatchObservableCallback(observe, [losses, cpu]);
  return { stop: () => meter.removeBatchObservableCallback(observe, [losses, cpu]) };
}
