/**
 * The telemetry of the limits of a lease on Linux (H287): the start of its cgroup scope, and each run of `busctl` and
 * `systemctl`. The client gives the steps with their times (`scope-steps.ts`), and the daemon records them in the trace of
 * the call.
 *
 * - A span for each start and for each run. A run in a start is a child of its span. The spans of the runs have the names of
 *   the semantic conventions for a command-line client: the span has the name of the program.
 * - A count of the starts, with the reason of a refusal, and the duration of the runs.
 * - A log record for each refusal, and for each later run that failed.
 *
 * The unit and the process ID are attributes of the spans and the records only, because each of them gives a new series.
 */
import { logs, metrics, SeverityNumber, SpanKind, trace, context, type Attributes, type Counter, type Histogram, type Logger, type Meter, type Span } from "@opentelemetry/api";
import { COMMAND_FAILED, type ScopeStep } from "@headroom/core";
import type { ErrorFault } from "@mark1russell7/otel-ts/error-kind";
import { failOutcome, SERVICE_NAME } from "./spans.ts";

/** The name of the span of the start of the limits of a lease. */
export const SCOPE_START_SPAN = "lease scope start";
/** The starts of the limits of a lease, with the attributes `headroom.scope.kind` and `headroom.scope.refusal`. */
export const SCOPE_STARTS_METRIC = "headroom.scope.starts";
/** The duration of each run of `busctl` and `systemctl`. */
export const SCOPE_COMMAND_METRIC = "headroom.scope.command.duration";
/** The attribute of the form of the limits: `scope`, or `inner` for a lease in a lease. */
export const SCOPE_KIND_ATTRIBUTE = "headroom.scope.kind";
/** The attribute of the reason of a refusal, for example `no-user-manager`. */
export const SCOPE_REFUSAL_ATTRIBUTE = "headroom.scope.refusal";
/** The attribute of the cap of the disk rate (H37): `applied` or `refused`. A lease with no such cap has none. */
export const SCOPE_DISK_ATTRIBUTE = "headroom.scope.disk_cap";
/** The attribute of the operation of systemd, for example `set-property`. */
export const SCOPE_OPERATION_ATTRIBUTE = "headroom.scope.operation";
/** The event name of the log record of a refusal, or of a run that failed. */
export const SCOPE_FAILED_EVENT = "headroom.scope.failed";

type Start = Extract<ScopeStep, { step: "start" }>;
type Command = Extract<ScopeStep, { step: "command" }>;

interface Instruments {
  readonly starts: Counter;
  readonly commands: Histogram;
}

/** The instruments of each meter. The global meter changes at the start of the telemetry. */
const instruments = new WeakMap<Meter, Instruments>();

function instrumentsOf(meter: Meter): Instruments {
  let found = instruments.get(meter);
  if (found === undefined) {
    found = {
      starts: meter.createCounter(SCOPE_STARTS_METRIC, { description: "The starts of the limits of a lease, by form and by refusal", unit: "{start}" }),
      commands: meter.createHistogram(SCOPE_COMMAND_METRIC, {
        description: "The duration of the runs of busctl and systemctl",
        unit: "s",
        advice: { explicitBucketBoundaries: [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10] },
      }),
    };
    instruments.set(meter, found);
  }
  return found;
}

/** This function tells if a run was in the time of a start. */
const within = (command: Command, start: Start): boolean => command.at >= start.at && command.at + command.ms <= start.at + start.ms;

/** This function records the steps of the lease `leaseId`. With no active span, it records the metrics and the log records only. */
export function recordScope(leaseId: string, steps: readonly ScopeStep[], meter: Meter = metrics.getMeter(SERVICE_NAME), logger: Logger = logs.getLogger(SERVICE_NAME)): void {
  const { starts, commands } = instrumentsOf(meter);
  const traced = trace.getActiveSpan() !== undefined;
  const spanOf = (name: string, kind: SpanKind, attributes: Attributes, step: ScopeStep, fault: ErrorFault | null, error: string, parent = context.active()): Span | undefined => {
    if (!traced) return undefined;
    const span = trace.getTracer(SERVICE_NAME).startSpan(name, { kind, attributes: { "headroom.lease.id": leaseId, ...attributes }, startTime: step.at }, parent);
    if (fault !== null) failOutcome(span, fault, error);
    span.end(step.at + step.ms);
    return span;
  };
  const failed = (body: string, attributes: Attributes): void => {
    logger.emit({ eventName: SCOPE_FAILED_EVENT, severityNumber: SeverityNumber.WARN, severityText: "WARN", body, attributes: { "headroom.lease.id": leaseId, ...attributes } });
  };
  const spans = new Map<Start, Span | undefined>();
  for (const step of steps) {
    if (step.step !== "start") continue;
    const words: Attributes = { [SCOPE_KIND_ATTRIBUTE]: step.kind, ...(step.refusal === undefined ? {} : { [SCOPE_REFUSAL_ATTRIBUTE]: step.refusal, "error.type": step.refusal }), ...(step.disk === undefined ? {} : { [SCOPE_DISK_ATTRIBUTE]: step.disk }) };
    starts.add(1, words);
    const attributes = { ...words, "headroom.scope.unit": step.unit };
    spans.set(step, spanOf(SCOPE_START_SPAN, SpanKind.INTERNAL, attributes, step, step.refusal === undefined ? null : { kind: step.refusal, action: "stop" }, step.error ?? step.refusal ?? ""));
    if (step.refusal !== undefined) failed(`The lease runs without limits of its own: ${step.error ?? step.refusal}`, attributes);
    else if (step.disk === "refused") failed(`The lease runs without its disk cap: ${step.diskError ?? "no reason"}`, attributes);
  }
  for (const step of steps) {
    if (step.step !== "command") continue;
    // The type of the error is its kind, as on each other span. The exit code has its own attribute.
    const words: Attributes = { "process.executable.name": step.program, [SCOPE_OPERATION_ATTRIBUTE]: step.operation, ...(step.exitCode === 0 ? {} : { "error.type": COMMAND_FAILED.kind, "process.exit.code": step.exitCode }) };
    commands.record(step.ms / 1000, words);
    const attributes: Attributes = { ...words, "process.exit.code": step.exitCode, ...(step.pid === undefined ? {} : { "process.pid": step.pid }) };
    const error = step.exitCode === 0 ? null : (step.error ?? `exit code ${step.exitCode}`);
    const start = [...spans].find(([each]) => within(step, each));
    spanOf(step.program, SpanKind.CLIENT, attributes, step, error === null ? null : COMMAND_FAILED, error ?? "", start?.[1] === undefined ? undefined : trace.setSpan(context.active(), start[1]));
    // The record of a refused start has the error of its runs.
    if (error !== null && start === undefined) failed(`${step.program} ${step.operation} failed: ${error}`, attributes);
  }
}
