/**
 * The child spans of the daemon, under the span of the host of a call. A lease decision, a job start and a write of a lease
 * row are child spans. A tick of the engine has no span of the host, so it starts no trace of its own.
 * Only a new decision of the safe stop starts one (`safe-stop-telemetry.ts`). This module loads
 * only the API and the W3C propagator of OpenTelemetry, so a client can import it.
 */
import { faultOf, grantNumberText, itemClassText, PeakFloorError, PERSON_PRIORITY, Store, type Lease, type StartBudget } from "@headroom/core";
import { callTrace } from "@mark1russell7/otel-ts/call-trace";
import { failSpan as markFailed, type CommonErrorKind, type ErrorFault } from "@mark1russell7/otel-ts/error-kind";
import { context, defaultTextMapGetter, isSpanContextValid, ROOT_CONTEXT, SpanKind, SpanStatusCode, trace, type Attributes, type Context, type Span } from "@opentelemetry/api";
import { W3CTraceContextPropagator } from "@opentelemetry/core";
import { memoryStopOf } from "./memory-stop.ts";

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

/** The name of the span of a job restore: a new daemon takes the start of a detached job that waited at a crash. */
export const JOB_RESTORE_SPAN = "job restore";

/** The name of the span of the rating of memory on the hook route: the free memory and the leases give the verdict. */
export const HOOK_RATING_SPAN = "hook rating";

/** The name of the span of one gate on the hook route. Its attribute `headroom.hook.gate` names the gate. */
export const HOOK_GATE_SPAN = "hook gate";

/** The propagator of the W3C trace context. It reads a `traceparent` with no propagator of the process. */
const W3C = new W3CTraceContextPropagator();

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
  // A job that its memory limit stopped. A trace query finds these leases by this attribute.
  if (memoryStopOf(lease) !== null) attributes["headroom.lease.memory_limit_stop"] = true;
  // The class of the lease in the queue, so a trace tells why the lease went before the other leases.
  if (lease.priority >= PERSON_PRIORITY) attributes["headroom.lease.person"] = true;
  if (lease.conditions?.force === true) attributes["headroom.lease.force"] = true;
  // The number of the last decision on the lease, for example 3.17: a box refuses a message with an older number.
  if (lease.number !== undefined) attributes[GRANT_NUMBER_ATTRIBUTE] = grantNumberText(lease.number);
  // The lease has a kind, so its young hold can come from the peaks of its kind. The kind text is not an attribute.
  attributes["headroom.lease.kind_known"] = lease.kind !== undefined;
  // The age of the place that the lease took from an earlier request with no run.
  if (lease.placeAt !== undefined) attributes["headroom.lease.place.age"] = (lease.requestedAt - lease.placeAt) / 1000;
  return attributes;
}

/** The attribute of the refusal of a request: the code of the rule that refused it, for example `PEAK_FLOOR`. */
export const LEASE_REFUSAL_ATTRIBUTE = "headroom.lease.refusal";

/** A code of an error that is a fixed token, so it can be an attribute. */
const ERROR_TOKEN = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;

/** The attribute of the code of a failed call, for example `BAD_CONDITION`. A client reads the same code. */
export const ERROR_CODE_ATTRIBUTE = "headroom.error.code";

/** This function gives the code of an error, or null for a code that is not a fixed token. */
function errorCode(error: unknown): string | null {
  const code = typeof error === "object" && error !== null ? (error as { code?: unknown }).code : undefined;
  return typeof code === "string" && ERROR_TOKEN.test(code) ? code : null;
}

/** The value of `error.type` for an error that no rule knows. The semantic conventions of OpenTelemetry give this word. */
const OTHER_KIND = "_OTHER";

/** This function gives the value of `error.type` for a thrown value: its kind from `faultOf`, or `_OTHER`. It does not hold data of a call at any time. */
export function errorType(error: unknown): string {
  return faultOf(error)?.kind ?? OTHER_KIND;
}

/** This function gives the kind of an error as `error.type`, and its code as `headroom.error.code` when it has one. */
export function errorAttributes(error: unknown): Attributes {
  const code = errorCode(error);
  return { "error.type": errorType(error), ...(code === null ? {} : { [ERROR_CODE_ATTRIBUTE]: code }) };
}

/**
 * This function gives a span the status `error` with the kind, the code and the message of the error as attributes. A store that keeps
 * only the attributes of a span can then tell one failure from another.
 */
export function failSpan(span: Span, error: unknown): void {
  const message = error instanceof Error ? error.message : String(error);
  span.setAttributes({ ...errorAttributes(error), "exception.message": message });
  // The function of otel-ts keeps the `error.type` that the span has. It gives no message for a value that is not an error.
  markFailed(span, error instanceof Error ? error : new Error(message));
}

/**
 * This function gives a span the status `error` for work that ended badly, with the kind of the fault as `error.type`. Use it when
 * a result tells the fault, and `failSpan` for a thrown error. Only this module sets the status, so each failed span has a kind.
 */
export function failOutcome(span: Span, fault: CommonErrorKind | ErrorFault, message: string): void {
  span.setAttribute("error.type", typeof fault === "string" ? fault : fault.kind);
  span.setStatus({ code: SpanStatusCode.ERROR, message });
}

/**
 * This function records what `work` threw. A refusal of the peak floor is a decision of the engine and not a
 * fault. Its span gets the code of the refusal, and no error status. Each other error fails the span.
 */
function markThrown(span: Span, error: unknown): void {
  if (error instanceof PeakFloorError) span.setAttribute(LEASE_REFUSAL_ATTRIBUTE, error.code);
  else failSpan(span, error);
}

/**
 * This function gives the attributes of the work item of a lease: its id, and its class in the queue. A lease with no item
 * has no id. With no rank file, there is no class.
 */
export function itemAttributes(lease: Lease, itemClass: number | null): Attributes {
  return {
    ...(lease.item === undefined ? {} : { "headroom.lease.item": lease.item }),
    ...(itemClass === null ? {} : { "headroom.lease.item_class": itemClassText(itemClass) }),
  };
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
 * it runs `work` with no span. `work` can add attributes to its span. An error of `work` gives the span the status `error`,
 * with its kind and its message. A refusal of the peak floor gives it only the code of the refusal.
 */
export function inChildSpan<T>(name: string, attributes: Attributes, work: (span: Span | undefined) => T): T {
  if (!hasSpan(context.active())) return work(undefined);
  return trace.getTracer(SERVICE_NAME).startActiveSpan(name, { kind: SpanKind.INTERNAL, attributes }, (span) => {
    try {
      return work(span);
    } catch (error) {
      markThrown(span, error);
      throw error;
    } finally {
      span.end();
    }
  });
}

/**
 * This function runs the asynchronous `work` in a child span of the active span, and gives its value. With no active span,
 * it runs `work` with no span. The span ends when the promise of `work` settles. A rejection marks the span
 * as an error of `inChildSpan` does.
 */
export async function inChildSpanAsync<T>(name: string, attributes: Attributes, work: (span: Span | undefined) => Promise<T>): Promise<T> {
  if (!hasSpan(context.active())) return work(undefined);
  return trace.getTracer(SERVICE_NAME).startActiveSpan(name, { kind: SpanKind.INTERNAL, attributes }, async (span) => {
    try {
      return await work(span);
    } catch (error) {
      markThrown(span, error);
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

/** This function gives the `traceparent` of the span of a context, or `undefined` for a context with no span. */
export function traceparentOf(from: Context): string | undefined {
  return hasSpan(from) ? callTrace({ from }).traceparent : undefined;
}

/** This function gives the context of a kept `traceparent`. A text that is not valid gives a context with no span. */
export function contextOf(traceparent: string | undefined): Context {
  return traceparent === undefined ? ROOT_CONTEXT : W3C.extract(ROOT_CONTEXT, { traceparent }, defaultTextMapGetter);
}

/** This function records the restore of a detached job as a child span of its request. */
export function recordJobRestore(lease: Lease, parent: Context): void {
  if (hasSpan(parent)) trace.getTracer(SERVICE_NAME).startSpan(JOB_RESTORE_SPAN, { kind: SpanKind.INTERNAL, attributes: leaseAttributes(lease) }, parent).end();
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
