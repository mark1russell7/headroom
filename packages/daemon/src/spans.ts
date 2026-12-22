/**
 * The child spans of the daemon, under the span of the host of a call. A lease decision, a job start and a write of a lease
 * row are child spans. A tick of the engine has no span of the host, so it starts no trace of its own.
 * Only a new decision of the safe stop starts one (`safe-stop-telemetry.ts`). This module loads
 * only the API of OpenTelemetry, so a client can import it.
 */
import { grantNumberText, PERSON_PRIORITY, Store, type Lease, type StartBudget } from "@headroom/core";
import { callTrace } from "@mark1russell7/otel-ts/call-trace";
import { context, isSpanContextValid, SpanKind, SpanStatusCode, trace, type Attributes, type Context, type Span } from "@opentelemetry/api";

/** The name of the service in the resource of each span, and the name of the tracer of the daemon. */
export const SERVICE_NAME = "headroom";

/** The name of the span of a lease decision: the engine grants a request, or puts it in the queue. */
export const LEASE_DECISION_SPAN = "lease decision";

/** The name of the span of a message to the box: the gate applies a newer number, and refuses an older number. */
export const GRANT_ADMISSION_SPAN = "grant admission";

/** The attribute of the number of a message or of a lease, as text, for example `3.17`. */
export const GRANT_NUMBER_ATTRIBUTE = "headroom.grant.number";

/** The name of the span of a job start: the daemon admits the job of a granted lease. */
export const JOB_START_SPAN = "job start";

/** The name of the span of the rating of memory on the hook route: the free memory and the leases give the verdict. */
export const HOOK_RATING_SPAN = "hook rating";

/** The name of the span of one gate on the hook route. Its attribute `headroom.hook.gate` names the gate. */
export const HOOK_GATE_SPAN = "hook gate";

/** This function tells if `from` has a valid span. */
function hasSpan(from: Context): boolean {
  const span = trace.getSpanContext(from);
  return span !== undefined && isSpanContextValid(span);
}

/** This function gives the attributes of a lease for a span. They have no command text, because a command can hold a token. */
export function leaseAttributes(lease: Lease): Attributes {
  const attributes: Attributes = { "headroom.lease.id": lease.id, "headroom.lease.state": lease.state, "headroom.lease.priority": lease.priority };
  // h290: the decision span of an inner lease names its outer lease, so a trace shows the jobs inside a job.
  if (lease.parent !== undefined) attributes["headroom.lease.parent"] = lease.parent;
  // h305: the claim of the lease in MB, the room that it holds for itself and its inner jobs.
  if (lease.claim !== undefined) attributes["headroom.lease.claim"] = lease.claim;
  // The class of the lease in the queue, so a trace tells why the lease went before the other leases.
  if (lease.priority >= PERSON_PRIORITY) attributes["headroom.lease.person"] = true;
  if (lease.conditions?.force === true) attributes["headroom.lease.force"] = true;
  // The number of the last decision on the lease, for example 3.17: a box refuses a message with an older number.
  if (lease.number !== undefined) attributes[GRANT_NUMBER_ATTRIBUTE] = grantNumberText(lease.number);
  return attributes;
}

/**
 * This function gives the attributes of the start budget of a lease for the span of its heartbeat. They are the budget, its
 * rung and the count of the runs of the rung. So a trace tells why headroom paused a job. A lease with no budget has only the rung `none`.
 */
export function startBudgetAttributes(budget: StartBudget): Attributes {
  return {
    "headroom.start_budget.rung": budget.rung,
    ...(budget.budget === null ? {} : { "headroom.start_budget.limit": budget.budget, "headroom.start_budget.runs": budget.runs }),
  };
}

/**
 * This function runs the synchronous `work` in a child span of the active span, and gives its value. With no active span,
 * it runs `work` with no span. `work` can add attributes to its span. An error of `work` gives the span the status `error`.
 */
export function inChildSpan<T>(name: string, attributes: Attributes, work: (span: Span | undefined) => T): T {
  if (!hasSpan(context.active())) return work(undefined);
  return trace.getTracer(SERVICE_NAME).startActiveSpan(name, { kind: SpanKind.INTERNAL, attributes }, (span) => {
    try {
      return work(span);
    } catch (error) {
      span.recordException(error instanceof Error ? error : String(error));
      span.setStatus({ code: SpanStatusCode.ERROR, message: error instanceof Error ? error.message : String(error) });
      throw error;
    } finally {
      span.end();
    }
  });
}

/**
 * This function runs the asynchronous `work` in a child span of the active span, and gives its value. With no active span,
 * it runs `work` with no span. The span ends when the promise of `work` settles. A rejection gives the span the status `error`.
 */
export async function inChildSpanAsync<T>(name: string, attributes: Attributes, work: (span: Span | undefined) => Promise<T>): Promise<T> {
  if (!hasSpan(context.active())) return work(undefined);
  return trace.getTracer(SERVICE_NAME).startActiveSpan(name, { kind: SpanKind.INTERNAL, attributes }, async (span) => {
    try {
      return await work(span);
    } catch (error) {
      span.recordException(error instanceof Error ? error : String(error));
      span.setStatus({ code: SpanStatusCode.ERROR, message: error instanceof Error ? error.message : String(error) });
      throw error;
    } finally {
      span.end();
    }
  });
}

/**
 * This function records the job start of a granted lease as a child span of `parent`, and gives the `traceparent` of that
 * span. The job gets it as `TRACEPARENT`, so its work joins the trace of the lease. With no span in `parent`, the function
 * records nothing and gives `undefined`.
 */
export function jobStartTrace(lease: Lease, parent: Context = context.active()): string | undefined {
  if (!hasSpan(parent)) return undefined;
  const span = trace.getTracer(SERVICE_NAME).startSpan(JOB_START_SPAN, { kind: SpanKind.INTERNAL, attributes: leaseAttributes(lease) }, parent);
  span.end();
  return callTrace({ from: trace.setSpan(parent, span) }).traceparent;
}

/** The attributes of each span of a write to the database of the daemon. */
const DATABASE_ATTRIBUTES: Attributes = { "db.system.name": "sqlite" };

/**
 * The store of the daemon. In a span of the host, each write of a lease row and of a lease key is a child span. A write of
 * a tick of the engine has no span of the host, so it has no span.
 */
export class TracedStore extends Store {
  override saveLease(lease: Lease): void {
    inChildSpan("upsert leases", { ...DATABASE_ATTRIBUTES, "db.operation.name": "upsert", "db.collection.name": "leases", ...leaseAttributes(lease) }, () => {
      super.saveLease(lease);
    });
  }

  override saveLeaseKey(...args: Parameters<Store["saveLeaseKey"]>): void {
    inChildSpan("insert lease_keys", { ...DATABASE_ATTRIBUTES, "db.operation.name": "insert", "db.collection.name": "lease_keys", "headroom.lease.id": args[0] }, () => {
      super.saveLeaseKey(...args);
    });
  }
}
