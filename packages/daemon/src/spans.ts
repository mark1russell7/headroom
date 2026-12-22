/**
 * The child spans of the daemon, under the span of the host of a call. A lease decision, a job start and a write of a lease
 * row are child spans. A tick of the engine has no span of the host, so it starts no trace of its own.
 * Only a new decision of the safe stop starts one (`safe-stop-telemetry.ts`). This module loads
 * only the API of OpenTelemetry, so a client can import it.
 */
import { grantNumberText, PeakFloorError, Store, type Lease } from "@headroom/core";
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
  // The number of the last decision on the lease, for example 3.17: a box refuses a message with an older number.
  if (lease.number !== undefined) attributes[GRANT_NUMBER_ATTRIBUTE] = grantNumberText(lease.number);
  return attributes;
}

/** The attribute of the refusal of a request: the code of the rule that refused it, for example `PEAK_FLOOR`. */
export const LEASE_REFUSAL_ATTRIBUTE = "headroom.lease.refusal";

/** A code or a name of an error that is a fixed token, so it can be the value of `error.type`. */
const ERROR_TOKEN = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;

/** This function gives the kind of a thrown value: the code of the error, else its name. Neither can hold data of a call. */
function errorType(error: unknown): string {
  if (!(error instanceof Error)) return "_OTHER";
  const { code } = error as { code?: unknown };
  if (typeof code === "string" && ERROR_TOKEN.test(code)) return code;
  return ERROR_TOKEN.test(error.name) ? error.name : "_OTHER";
}

/**
 * This function gives a span the status `error` with the kind and the message of the error as attributes. A store that keeps
 * only the attributes of a span can then tell one failure from another.
 */
export function failSpan(span: Span, error: unknown): void {
  const message = error instanceof Error ? error.message : String(error);
  span.recordException(error instanceof Error ? error : message);
  span.setAttributes({ "error.type": errorType(error), "exception.message": message });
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
