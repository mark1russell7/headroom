/**
 * The telemetry of the calls under a lease. Each call of a procedure with a resource model gives one span and one point of
 * a histogram. A call that got no lease also gives a log record. They hold no command, no folder and no repository, because
 * a command can hold a secret. The lease and the amounts are on the span only, because a metric needs a small set.
 */

import type { RunOutcome, RunReport } from "@headroom/core";
import { errorType, failSpan } from "@mark1russell7/otel-ts/error-kind";
import { diagnostics } from "@mark1russell7/otel-ts/log";
import { context, metrics, SpanKind, trace, type Attributes, type Context, type Counter, type Histogram, type MeterProvider } from "@opentelemetry/api";
import type { JobCall } from "@procedures/client";

/** The name of the tracer, the meter and the logger of this package. */
export const LEASED_SCOPE = "@headroom/leased";

/** The names of the attributes of a call. The names that the daemon also uses have the same meaning there. */
export const LEASE_ATTRIBUTES = {
  /** The procedure, for example `vitest.run`. */
  procedure: "rpc.method",
  kind: "headroom.job.kind",
  outcome: "headroom.lease.outcome",
  lease: "headroom.lease.id",
  rung: "headroom.memory.rung",
  runs: "headroom.memory.runs",
  predictedMb: "headroom.memory.suggested_mb",
  predictedLowMb: "headroom.memory.interval_low_mb",
  predictedHighMb: "headroom.memory.interval_high_mb",
  leaseMb: "headroom.lease.memory_mb",
  peakMb: "headroom.lease.peak_mb",
  waitMs: "headroom.lease.wait_ms",
  errorType: "error.type",
  /** The answer of `command.map`: `mapped`, or the reason why a command has no procedure. */
  command: "headroom.command.outcome",
} as const;

/**
 * The outcome of a call. The outcomes of a run come from its report. The others are:
 * - `stopped`: the caller stopped the call.
 * - `failed`: the procedure failed, and it started no command.
 * - `not-taken`: the procedure ended with no error, and it ran no command under its lease.
 */
export type LeasedOutcome = RunOutcome | "stopped" | "failed" | "not-taken";

/** The outcomes that need the attention of a person. */
const WARNED: ReadonlySet<LeasedOutcome> = new Set<LeasedOutcome>(["no-lease", "refused", "wait-ended", "unavailable", "invalid", "not-taken"]);

/** The bounds of the histogram. A type check takes seconds, and an install or a wait can take many minutes. */
const BUCKETS: readonly number[] = [0.1, 0.5, 1, 2.5, 5, 10, 30, 60, 120, 300, 600, 1800, 3600];

const log = diagnostics(LEASED_SCOPE);

/** The histogram of each meter provider. A host can register its provider after the first call. */
const histograms = new WeakMap<MeterProvider, Histogram>();

function durations(): Histogram {
  const provider = metrics.getMeterProvider();
  let histogram = histograms.get(provider);
  if (histogram === undefined) {
    histogram = provider.getMeter(LEASED_SCOPE).createHistogram("headroom.leased.duration", {
      unit: "s",
      description: "The time of each call of a procedure with a resource model, with the wait for its lease",
      advice: { explicitBucketBoundaries: [...BUCKETS] },
    });
    histograms.set(provider, histogram);
  }
  return histogram;
}

/** The counter of each meter provider. */
const counters = new WeakMap<MeterProvider, Counter>();

/**
 * This function counts a command that a caller asked to map. The point has no word of the command, because a command can
 * hold a secret.
 */
export function countCommand(procedure: string | null, outcome: string): void {
  const provider = metrics.getMeterProvider();
  let counter = counters.get(provider);
  if (counter === undefined) {
    counter = provider.getMeter(LEASED_SCOPE).createCounter("headroom.leased.commands", { unit: "{command}", description: "The typed commands that a caller asked to map to a procedure" });
    counters.set(provider, counter);
  }
  const attributes: Attributes = { [LEASE_ATTRIBUTES.command]: outcome, ...(procedure === null ? {} : { [LEASE_ATTRIBUTES.procedure]: procedure }) };
  counter.add(1, attributes);
  trace.getActiveSpan()?.setAttributes(attributes);
}

/** The end of a call. */
export interface LeasedEnd {
  readonly outcome: LeasedOutcome;
  readonly report: RunReport | null;
  /** The error that the caller gets, or `undefined`. */
  readonly error?: unknown;
}

/** The telemetry of one call. */
export interface LeasedCall {
  /** The context of the span. The procedure runs in it, so its commands join the trace. */
  readonly context: Context;
  readonly end: (end: LeasedEnd) => void;
}

/** This function starts the span of a call. */
export function startLeasedCall(call: JobCall): LeasedCall {
  const parent = context.active();
  const common: Attributes = { [LEASE_ATTRIBUTES.procedure]: call.procedure, [LEASE_ATTRIBUTES.kind]: call.kind };
  const span = trace.getTracer(LEASED_SCOPE).startSpan(`lease ${call.procedure}`, { kind: SpanKind.INTERNAL, attributes: common }, parent);
  const active = trace.setSpan(parent, span);
  const start = performance.now();
  return {
    context: active,
    end({ outcome, report, error }) {
      const point: Attributes = { ...common, [LEASE_ATTRIBUTES.outcome]: outcome, ...(error === undefined ? {} : { [LEASE_ATTRIBUTES.errorType]: errorType(error) }) };
      const facts = report === null ? [] : (["lease", "rung", "runs", "predictedMb", "predictedLowMb", "predictedHighMb", "leaseMb", "peakMb", "waitMs"] as const).flatMap((name) => (report[name] === null ? [] : [[LEASE_ATTRIBUTES[name], report[name]] as const]));
      span.setAttributes({ ...point, ...Object.fromEntries(facts) });
      if (error !== undefined) failSpan(span, error);
      // The point and the record are in the context of the span, so an exemplar and the record have its trace.
      context.with(active, () => {
        durations().record((performance.now() - start) / 1000, point);
        if (WARNED.has(outcome)) log.warn(`the call of ${call.procedure} has no complete lease: ${outcome}`, point as Record<string, string>);
      });
      span.end();
    },
  };
}
