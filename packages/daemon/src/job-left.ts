/**
 * The processes that a job leaves at its end. A command can end while a process that it started continues, for example a
 * browser of a test run that failed. Such a process holds memory with no lease.
 *
 * - The client of `headroom run` stops these processes after the end of its command: `endLeftProcesses()`.
 * - When another process stopped the client, the client stops nothing. On Windows, the job object of the client stops the
 *   processes. On Linux, the daemon does so when it sees the end of the client: `EndedClients`.
 * - A cancel of a running job stops the tree of its client. A process that lost its parent is not in that tree, so the
 *   daemon looks for the processes of the job after the cancel too.
 *
 * The client has no exporter, so the release of the lease carries the counts, and the daemon records them. The metrics come
 * from the global meter provider. With no provider, the API records nothing.
 */

import { EXITED_REASON, faultOf, MEMORY, SYSTEM_CALL, type ClientStop, type EndedClient, type Lease } from "@headroom/core";
import { context, logs, metrics, SeverityNumber, SpanKind, trace, type Attributes, type Context } from "@opentelemetry/api";
import { processesText } from "./loan.ts";
import { failOutcome, SERVICE_NAME } from "./spans.ts";

/** The time from the first signal of a process to its SIGKILL, in ms. */
export const LEFT_GRACE_MS = 3000;
/** The longest time of the stop of the processes that a command left, in ms. */
export const LEFT_LIMIT_MS = 6000;
/** The time between two reads of the processes, in ms. */
const LEFT_STEP_MS = 100;

/** The processes that jobs left at their end, with the attribute `headroom.left.end`. */
export const LEFT_PROCESSES_METRIC = "headroom.lease.left.processes";
/** The end of such a process: `term` for the first signal, `kill` for SIGKILL, or `alive`. */
export const LEFT_END_ATTRIBUTE = "headroom.left.end";
/** The attribute of the part that stopped the process: `client` or `daemon`. */
export const LEFT_BY_ATTRIBUTE = "headroom.left.by";
/** The event name of the log record of a process that stays alive, and of a stop by the daemon. */
export const LEFT_EVENT = "headroom.lease.left";
/** The name of the span of a stop by the daemon. */
export const LEFT_SPAN = "ended client stop";

/** The clients that ended with no release, with the attribute `headroom.client.end`. */
export const CLIENT_ENDS_METRIC = "headroom.lease.client.ends";
/** The end of such a client: `gone`, `uncollected` for a zombie, or `reused` for a process ID that another process has. */
export const CLIENT_END_ATTRIBUTE = "headroom.client.end";
/** The event name of the log record of a client that a check with `kill` takes for a live process. */
export const CLIENT_END_EVENT = "headroom.lease.client_end";

/** The counts of the processes that a command left. */
export interface LeftEnd {
  /** The processes that got a signal. */
  readonly stopped: number;
  /** The processes of them that ignored the first signal, so that they got SIGKILL. */
  readonly forced: number;
  /** The processes of them that were alive at the time limit. */
  readonly alive: number;
}

/** The operations of the computer that the stop uses. */
export interface LeftIo {
  /** This function sends a signal. It throws when the process ended, or when the system refuses the signal. */
  readonly kill: (pid: number, signal: "SIGTERM" | "SIGKILL") => void;
  readonly sleep: (ms: number) => Promise<void>;
  readonly now: () => number;
}

const systemIo: LeftIo = {
  kill: (pid, signal) => void process.kill(pid, signal),
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  now: () => performance.now(),
};

/**
 * This function stops each process of a job except `self`, the client, and waits for the end of the processes. `pids`
 * gives the processes of the job at each read, so a process that starts during the stop gets the stop too. After
 * `LEFT_GRACE_MS`, each process that is still alive gets SIGKILL. The function ends at `LEFT_LIMIT_MS`.
 *
 * With no process to stop, the function ends at once. A process that refuses a signal already ended, or it is a process of
 * another user. The function does not count it, and does not wait for it.
 */
export async function endLeftProcesses(pids: () => readonly number[], self: number, io: LeftIo = systemIo): Promise<LeftEnd> {
  const start = io.now();
  const stopped = new Set<number>();
  const forced = new Set<number>();
  const refused = new Set<number>();
  const signal = (pid: number, name: "SIGTERM" | "SIGKILL", done: Set<number>): void => {
    try {
      io.kill(pid, name);
      done.add(pid);
    } catch {
      refused.add(pid);
    }
  };
  const left = (): number[] => pids().filter((pid) => pid !== self && !refused.has(pid));
  // no-raw-loop: one job end waits for its processes (ends at LEFT_LIMIT_MS)
  for (;;) {
    const force = io.now() - start >= LEFT_GRACE_MS;
    for (const pid of left()) {
      if (!stopped.has(pid)) signal(pid, "SIGTERM", stopped);
      if (force && stopped.has(pid) && !forced.has(pid)) signal(pid, "SIGKILL", forced);
    }
    const alive = left();
    if (alive.length === 0 || io.now() - start >= LEFT_LIMIT_MS) return { stopped: stopped.size, forced: forced.size, alive: alive.length };
    await io.sleep(LEFT_STEP_MS);
  }
}

/** This function adds the processes that a job left to the metric. A count of 0 adds no point. */
function addLeft(by: "client" | "daemon", ends: Readonly<Record<"term" | "kill" | "alive", number>>): void {
  const counter = metrics.getMeter(SERVICE_NAME).createCounter(LEFT_PROCESSES_METRIC, { description: "The processes that jobs left at their end, by their end", unit: "{process}" });
  for (const [end, count] of Object.entries(ends)) if (count > 0) counter.add(count, { [LEFT_BY_ATTRIBUTE]: by, [LEFT_END_ATTRIBUTE]: end });
}

/** This function writes the log record of the processes that a job left. */
function leftRecord(body: string, attributes: Attributes, at: Context = context.active()): void {
  logs.getLogger(SERVICE_NAME).emit({ eventName: LEFT_EVENT, severityNumber: SeverityNumber.WARN, severityText: "WARN", body, attributes, context: at });
}

/** This function records the counts of a release in the metric and on the span. A process that did not end also gives a log record. */
export function countLeft(leaseId: string, left: LeftEnd): void {
  const { stopped, forced, alive } = left;
  const words: Attributes = { "headroom.left.stopped": stopped, "headroom.left.forced": forced, "headroom.left.alive": alive };
  trace.getActiveSpan()?.setAttributes(words);
  const kill = Math.max(0, forced - alive);
  addLeft("client", { term: Math.max(0, stopped - kill - alive), kill, alive });
  if (alive > 0) leftRecord(`${processesText(alive)} of a job did not end after the stop`, { "headroom.lease.id": leaseId, ...words });
}

/** This function tells if the client of a job ended with no release. A job on a loan is one of these jobs too. */
export function clientEnded(lease: Lease): lease is Lease & { readonly pid: number } {
  return lease.state === "expired" && lease.reason === EXITED_REASON && lease.grantedAt !== null && lease.pid !== null;
}

/** This function tells if a cancel ended a job that ran. Its processes got the stop of the cancel, except those that lost their parent. */
export function jobCancelled(lease: Lease): lease is Lease & { readonly pid: number } {
  return lease.state === "cancelled" && lease.grantedAt !== null && lease.pid !== null;
}

/**
 * This function counts the end of a client with no release. A zombie, and a process ID that another process has, also give
 * a log record. The function gives the text of that record, or `null` for the usual end.
 */
export function countClientEnd(lease: Lease): string | null {
  const end = lease.clientEnd ?? "gone";
  metrics.getMeter(SERVICE_NAME).createCounter(CLIENT_ENDS_METRIC, { description: "The clients that ended with no release, by their end", unit: "{client}" }).add(1, { [CLIENT_END_ATTRIBUTE]: end });
  if (end === "gone") return null;
  const memoryMb = lease.amounts[MEMORY] ?? 0;
  const why = end === "uncollected" ? "is a zombie, because its parent did not read its exit" : "ended, and another process has its process ID";
  const body = `The client ${lease.pid} of the job ${lease.job.slice(0, 120)} of ${lease.holder} ${why}. headroom ended the lease ${lease.id} and its hold of ${memoryMb} MB.`;
  logs.getLogger(SERVICE_NAME).emit({
    eventName: CLIENT_END_EVENT,
    severityNumber: SeverityNumber.WARN,
    severityText: "WARN",
    body,
    attributes: { "headroom.lease.id": lease.id, "process.pid": lease.pid ?? 0, [CLIENT_END_ATTRIBUTE]: end, "headroom.lease.memory_mb": memoryMb },
  });
  return body;
}

/** This function names the job of a lease in a line of the log. */
function jobText(lease: Lease): string {
  return `the job ${lease.job.slice(0, 120)} of ${lease.holder} (lease ${lease.id})`;
}

/** The parts of the daemon that `EndedClients` uses. */
export interface EndedClientsOptions {
  /** This function stops the processes that a client left, and gives the stops. */
  readonly stop: (client: Omit<EndedClient, "keep">) => Promise<readonly ClientStop[]>;
  readonly log: (line: string) => void;
}

/** This class stops the processes of each job whose client another process stopped. */
export class EndedClients {
  readonly #options: EndedClientsOptions;

  constructor(options: EndedClientsOptions) {
    this.#options = options;
  }

  /** This function reads the changed leases. A failure of a stop goes to the log and to the span. */
  async changed(leases: readonly Lease[]): Promise<void> {
    for (const lease of leases) {
      if (jobCancelled(lease)) await this.#stop(lease, lease.pid, `A cancel ended ${jobText(lease)}`);
      if (!clientEnded(lease)) continue;
      const line = countClientEnd(lease);
      if (line !== null) this.#options.log(line);
      await this.#stop(lease, lease.pid, `The client of ${jobText(lease)} ended with no release`);
    }
  }

  async #stop(lease: Lease, client: number, why: string): Promise<void> {
    const at = Date.now();
    let stops: readonly ClientStop[] = [];
    let failure: string | null = null;
    let fault = SYSTEM_CALL;
    try {
      // The process that has the process ID now can be the client of another job. Then only the lease names the processes.
      stops = await this.#options.stop({ pid: lease.clientEnd === "reused" ? null : client, lease: lease.id });
    } catch (error) {
      failure = error instanceof Error ? error.message : String(error);
      fault = faultOf(error) ?? SYSTEM_CALL;
    }
    const count = stops.reduce((sum, each) => sum + each.pids.length, 0);
    // A client that left nothing gives no span: that is the usual end.
    if (count === 0 && failure === null) return;
    const attributes: Attributes = { "headroom.lease.id": lease.id, "process.pid": client, "headroom.scope.unit": stops.map((each) => each.unit).join(" "), "headroom.left.forced": count };
    const span = trace.getTracer(SERVICE_NAME).startSpan(LEFT_SPAN, { kind: SpanKind.INTERNAL, startTime: at, attributes });
    if (failure !== null) failOutcome(span, fault, failure);
    addLeft("daemon", { term: 0, kill: count, alive: 0 });
    const body = failure === null ? `${why}, so headroom stopped ${processesText(count)} that it left.` : `${why}, and the stop of its processes failed: ${failure}.`;
    // The tick of the engine has no span, so the record gets the span of the stop.
    leftRecord(body, attributes, trace.setSpan(context.active(), span));
    span.end();
    this.#options.log(body);
  }
}
