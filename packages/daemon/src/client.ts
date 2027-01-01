/**
 * The client of the daemon: it finds the daemon through its discovery file and calls its procedures.
 */

import { withErrorKind } from "@mark1russell7/otel-ts/error-kind";
import { FORCE_REFUSED_CODE, PEAK_FLOOR_CODE, processIsAlive, type JobKey, type Lease, type NearAmount } from "@headroom/core";
import { callTrace } from "@mark1russell7/otel-ts/call-trace";
import { defaultTextMapGetter, isSpanContextValid, ROOT_CONTEXT, trace } from "@opentelemetry/api";
import { W3CTraceContextPropagator } from "@opentelemetry/core";
import { Client, HttpTransport } from "@procedures/client";
import { readDiscovery, type Discovery } from "./paths.ts";
import { printer } from "./print.ts";
import { READINGS_PATH } from "./readings.ts";
import { SHELL_WATCH_MS } from "./shell-gone.ts";
import type { SizeGap } from "./size-gap.ts";

/** A connection to the running daemon. */
export interface Connection {
  readonly endpoint: string;
  /** This function calls a procedure of the daemon and gives its last value. */
  call<T>(path: readonly string[], input: unknown): Promise<T>;
}

/**
 * A lease in an answer of the daemon. A granted lease of `resources.lease` or `resources.wait` has the `traceparent` of the
 * span of its job start. A daemon of an older version, or a daemon with no context of OpenTelemetry, gives none.
 */
export interface AdmittedLease extends Lease {
  readonly traceparent?: string | undefined;
  /** The line for the owner of a waiting lease whose size fitted in few of the recent samples. A daemon of an older version gives none. */
  readonly lately?: string | undefined;
  /** The memory from the nearest key, for a request with no memory amount or no key (H217). */
  readonly near?: NearAmount | undefined;
  /** The difference between the typed size and the prediction, when it is more than a factor of two. A daemon of an older version gives none. */
  readonly sizeGap?: SizeGap | undefined;
}

/** The time between two lines about the size of a waiting job. The first line comes at once. */
const LATELY_EVERY_MS = 30 * 60_000;

/** The propagator of the W3C trace context. It reads a `traceparent` with no propagator of the process. */
const W3C = new W3CTraceContextPropagator();

/** This function gives a valid W3C `traceparent` in the form of version `00`, or `undefined`. */
function validTraceparent(value: unknown): string | undefined {
  if (typeof value !== "string" || value === "") return undefined;
  const from = W3C.extract(ROOT_CONTEXT, { traceparent: value }, defaultTextMapGetter);
  const span = trace.getSpanContext(from);
  return span !== undefined && isSpanContextValid(span) ? callTrace({ from }).traceparent : undefined;
}

/** The root of the trace of the calls of this process, when the environment gives no trace. */
let processRoot: string | undefined;

/**
 * This function gives the `traceparent` of each call of this process to the daemon. A session or a job sets the variable
 * `TRACEPARENT`, and each call then joins its trace. Without a valid variable, the calls of this process share one new
 * root. The function starts no process, and it sends no baggage.
 */
export function callerTraceparent(env: NodeJS.ProcessEnv = process.env): string {
  const given = validTraceparent(env["TRACEPARENT"]);
  if (given !== undefined) return given;
  processRoot ??= callTrace({ from: ROOT_CONTEXT }).traceparent;
  return processRoot;
}

/**
 * This function gives the variable `TRACEPARENT` of the job of a granted lease: the span of its job start in the daemon.
 * Thus the work of the job joins the trace of the lease that admitted it. A lease with no valid `traceparent` gives none.
 */
export function jobTraceEnv(lease: AdmittedLease): Record<string, string> {
  const traceparent = validTraceparent(lease.traceparent);
  return traceparent === undefined ? {} : { TRACEPARENT: traceparent };
}

/**
 * This function connects to the daemon that a discovery file names. Each call sends the `traceparent` of
 * `callerTraceparent(env)`. With an active span of OpenTelemetry in this process, the client sends that span instead.
 */
export function connectTo(discovery: Discovery, env: NodeJS.ProcessEnv = process.env): Connection {
  return connectionAt(discovery.endpoint, { Authorization: `Bearer ${discovery.token}` }, env);
}

/** This function connects to a host of procedures that takes no token. The calls carry the trace, as those of `connectTo`. */
export function connectOpen(endpoint: string, env: NodeJS.ProcessEnv = process.env): Connection {
  return connectionAt(endpoint, {}, env);
}

/** This function makes the connection to an endpoint with the headers of each call. */
function connectionAt(endpoint: string, defaultHeaders: Readonly<Record<string, string>>, env: NodeJS.ProcessEnv): Connection {
  const client = new Client({ transport: new HttpTransport({ baseUrl: endpoint, defaultHeaders: { ...defaultHeaders } }) });
  return {
    endpoint,
    async call<T>(path: readonly string[], input: unknown): Promise<T> {
      const method = { service: path.slice(0, -1).join("."), operation: path[path.length - 1] ?? "" };
      let last: { value: unknown } | undefined;
      for await (const item of client.stream(method, input, { metadata: { traceparent: callerTraceparent(env) } })) last = { value: item };
      if (!last) throw withErrorKind(new Error(`headroom gave no answer to ${path.join(".")}`), "unavailable");
      return last.value as T;
    },
  };
}

/** This function connects to the running daemon, or gives `null` when none runs. */
export function connect(): Connection | null {
  const discovery = readDiscovery();
  if (!discovery || !processIsAlive(discovery.pid)) return null;
  return connectTo(discovery);
}

/**
 * This function tells if the daemon of a discovery file answers. After a restart of the computer, a new
 * process can have the process ID of the old daemon. Thus a live process ID is not sufficient.
 *
 * The read-only daemon has no `resources.status`, and an old daemon has no `readings.status`. Thus the second call is for
 * the read-only daemon.
 */
export async function answers(discovery: Discovery, timeoutMs: number = 3000): Promise<boolean> {
  if (!processIsAlive(discovery.pid)) return false;
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<boolean>((resolve) => {
    timer = setTimeout(() => resolve(false), timeoutMs);
  });
  const connection = connectTo(discovery);
  const call = connection
    .call(["resources", "status"], {})
    .catch(() => connection.call([...READINGS_PATH], {}))
    .then(() => true, () => false);
  try {
    return await Promise.race([call, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

/** This function tells if an error comes from a daemon that does not answer, not from the procedure. */
export function isNetworkError(error: unknown): boolean {
  return typeof error === "object" && error !== null && (error as { code?: unknown }).code === "NETWORK_ERROR";
}

/** This function tells if an error is a refusal of the floor of a command (H215). The floor is the peak of its last run times 1.1. */
export function isPeakFloorRefusal(error: unknown): error is Error {
  return error instanceof Error && (error as { code?: unknown }).code === PEAK_FLOOR_CODE;
}

/** The kinds of a key that a daemon of an older version does not know. */
const NEW_KINDS: ReadonlySet<string> = new Set(["push", "git", "read"]);

/**
 * This function calls a procedure with the key of a job. A daemon of an older version does not know the light kinds or
 * the kind `push`, and refuses the key with `VALIDATION_ERROR`. Then the function sends the kind `other`, the kind of these jobs before.
 * Thus a git command does not fail between an update of the client and the restart of the daemon.
 */
export async function callWithKey<T>(connection: Connection, path: readonly string[], input: Readonly<Record<string, unknown>> & { readonly key?: JobKey }): Promise<T> {
  try {
    return await connection.call<T>(path, input);
  } catch (error) {
    if (input.key === undefined || !NEW_KINDS.has(input.key.kind) || (error as { code?: unknown } | null)?.code !== "VALIDATION_ERROR") throw error;
    return connection.call<T>(path, { ...input, key: { ...input.key, kind: "other" } });
  }
}

/**
 * This function tells if an error is a refusal of the request itself. The two refusals are the floor of a command, and
 * `--force` of a holder that is not a person. A second try gives the same answer, so the job does not start.
 */
export function isRequestRefusal(error: unknown): error is Error {
  return isPeakFloorRefusal(error) || (error instanceof Error && (error as { code?: unknown }).code === FORCE_REFUSED_CODE);
}

const RESTART_CODES = new Set(["NETWORK_ERROR", "UNAUTHORIZED", "UNAVAILABLE", "SERVICE_UNAVAILABLE"]);

/** This function tells if an error comes from a restart of the daemon. The causes: no answer, an old token, or a daemon that stops. */
export function isRestartError(error: unknown): boolean {
  return typeof error === "object" && error !== null && RESTART_CODES.has(String((error as { code?: unknown }).code));
}

/**
 * This function waits until a lease is no longer waiting, until the deadline, or until `stop` gives true. It writes each
 * new reason of the wait with `say`. When the size of the job fitted in few of the recent samples, it also writes that
 * line at once, and again each 30 minutes. When the daemon restarts, it connects again and continues to wait. `headroom run`
 * and the walk guard of `headroom worktree` (h245) use it.
 */
export async function waitForGrant(
  start: Connection,
  lease: AdmittedLease,
  deadline: number,
  stop: () => boolean,
  say: (line: string) => void = (line) => printer.error(line),
  reconnect: () => Connection | null = connect,
): Promise<{ lease: Lease; connection: Connection }> {
  let connection = start;
  let current = lease;
  let said = "";
  let latelyAt = Number.NEGATIVE_INFINITY;
  // no-raw-loop: one job waits for its lease, and the timer is only for a restart of the daemon (ends at the grant or at the deadline)
  while (current.state === "waiting" && Date.now() < deadline && !stop()) {
    if (current.reason && current.reason !== said) {
      say(`headroom: ${current.job} ${current.reason}`);
      said = current.reason;
    }
    if (current.lately !== undefined && Date.now() - latelyAt >= LATELY_EVERY_MS) {
      say(`headroom: ${current.job}: ${current.lately}`);
      latelyAt = Date.now();
    }
    try {
      current = await connection.call<AdmittedLease>(["resources", "wait"], { id: current.id, timeoutMs: Math.max(1000, Math.min(SHELL_WATCH_MS, deadline - Date.now())) });
    } catch (error) {
      if (!isRestartError(error)) throw error;
      // The new process of the daemon has a new token, and it keeps the lease.
      await new Promise((resolve) => setTimeout(resolve, 2000));
      connection = reconnect() ?? connection;
    }
  }
  return { lease: current, connection };
}
