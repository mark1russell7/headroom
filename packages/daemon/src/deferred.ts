/**
 * The queue of detached jobs (H64): a job that waits is a row of the daemon, with no process.
 *
 * Each waiting client of `headroom run` holds approximately 58 MB of private memory. On 2026-11-05, 13 waiting clients held
 * 822 MB while the computer had 1.8 GB available. Thus a queue that waits for memory also used memory.
 *
 * With this file, `headroom run --detach` gives its start to the daemon and exits. The daemon starts the client at the
 * grant. The environment of a job can hold tokens. Thus it is in the memory of this process and, while the job waits, in a
 * file that only this user can read (`deferred-files.ts`). After a crash, the next daemon reads that file.
 */

import { spawn } from "node:child_process";
import { appendFileSync, closeSync, openSync } from "node:fs";
import { CLIENT_NOT_STARTED_REASON, HOLDER_ENDED_REASON, NO_REJOIN_REASON, ownStartPath, type Lease } from "@headroom/core";
import { context, type Context } from "@opentelemetry/api";
import type { StartKeeper } from "./deferred-files.ts";
import { requeueText } from "./no-run-notices.ts";
import { contextOf, jobStartTrace, recordJobRestore, traceparentOf } from "./spans.ts";
import { waitLimit, type KeptLimit, type WaitLimit } from "./wait-limit.ts";

/** The title of a client that the daemon starts. */
export const CLIENT_TITLE = "headroom-client";

/** This interface holds the start of the client of a detached job. */
export interface DeferredStart {
  /** The arguments of `headroom run`, without `--detach` and without the lease. */
  readonly args: readonly string[];
  readonly cwd: string;
  readonly env: Readonly<Record<string, string>>;
  /** The absolute path of the log file of the job. */
  readonly log: string;
  /** The longest time in the queue, in milliseconds. Without it, the job waits while its holder runs (`wait-limit.ts`). */
  readonly waitMs?: number | undefined;
}

/** This interface is the part of the engine that the queue uses. */
export interface DeferredLeases {
  get(id: string): Lease | undefined;
  renew(id: string): Lease | undefined;
  release(id: string, reason?: string): Lease | undefined;
  /** This function tells if a holder runs. It gives `null` when no session has the name of the holder. */
  holderRuns(holder: string): boolean | null;
}

/** This interface holds the options of the queue. */
export interface DeferredOptions {
  readonly leases: DeferredLeases;
  /** This function starts the client of a lease. It calls `failed` when the client does not start. */
  readonly launch: (id: string, start: DeferredStart, failed: (reason: string) => void) => void;
  /** This function adds one line to the log of a job. */
  readonly write?: ((log: string, line: string) => void) | undefined;
  readonly now?: (() => number) | undefined;
  /** The place that keeps the starts through a crash. Without it, a crash loses the start of each job that waits. */
  readonly keeper?: StartKeeper | undefined;
  /** This function gets each failure of the keeper. The text names no environment. */
  readonly onKeepError?: ((reason: string) => void) | undefined;
}

/**
 * The result of one kept start at the start of a daemon:
 * - `restored`: the job waits again in this daemon.
 * - `ended`: the lease ended or it has a client, so the daemon deletes the start.
 * - `unreadable`: the file is damaged, or another user sealed it.
 */
export type RestoreOutcome = "restored" | "ended" | "unreadable";

interface Entry {
  readonly start: DeferredStart;
  /** The limit of the wait: the time of `--wait`, or the end of the holder. */
  readonly limit: WaitLimit;
  /** The context of the request of the job. The job start at the grant is a child span of its span. */
  readonly parent: Context;
  said: string;
}

/**
 * This function gives the environment of a client with the variable `TRACEPARENT`. On Windows, the names have no case, so
 * each other spelling of the name goes first.
 */
export function withTraceparent(env: Readonly<Record<string, string>>, traceparent: string | undefined): Readonly<Record<string, string>> {
  if (traceparent === undefined) return env;
  const kept = Object.entries(env).filter(([name]) => name.toUpperCase() !== "TRACEPARENT");
  return { ...Object.fromEntries(kept), TRACEPARENT: traceparent };
}

/** This function gives the log line of a job whose client did not come back after a restart of the daemon (h291). */
export function noRejoinLine(job: string): string {
  return `headroom: ${job} did not start: ${NO_REJOIN_REASON}. Its client ended, and this daemon has no start of the job. Nothing ran. Start the job again.`;
}

/** This function gives the log line of a job whose wait ended. `ended` is the reason from `waitLimit`. */
export function waitEndedLine(lease: Pick<Lease, "job" | "reason">, ended: string): string {
  const why = lease.reason ?? "no room";
  if (ended === HOLDER_ENDED_REASON) return `headroom: ${lease.job} did not start before the wait after the end of its holder passed (${why}). Nothing ran.`;
  return `headroom: ${lease.job} waited too long (${why}). Nothing ran.`;
}

/** This function adds one line to a log. A log that cannot be written does not stop the queue. */
function appendLine(log: string, line: string): void {
  try {
    appendFileSync(log, `${line}\n`);
  } catch {
    // The state of the job stays readable with `headroom job`.
  }
}

/** This class holds the jobs that wait in the queue with no process. */
export class DeferredStarts {
  readonly #leases: DeferredLeases;
  readonly #launch: DeferredOptions["launch"];
  readonly #write: (log: string, line: string) => void;
  readonly #now: () => number;
  readonly #entries = new Map<string, Entry>();
  readonly #keeper: StartKeeper | undefined;
  readonly #keepError: (reason: string) => void;

  constructor(options: DeferredOptions) {
    this.#leases = options.leases;
    this.#launch = options.launch;
    this.#write = options.write ?? appendLine;
    this.#now = options.now ?? Date.now;
    this.#keeper = options.keeper;
    this.#keepError = options.onKeepError ?? (() => undefined);
  }

  /** This property gives the count of the jobs that wait with no process. */
  get size(): number {
    return this.#entries.size;
  }

  /**
   * This function adds a job of a lease. Then it examines the queue, because the lease can have its grant already. A job
   * that waits after that gets its file before the caller gets its answer. A failed write does not stop the job.
   */
  add(id: string, start: DeferredStart): void {
    const parent = context.active();
    const limit = this.#limitOf(id, start);
    this.#entries.set(id, { start, limit, parent, said: "" });
    this.tick();
    if (this.#entries.has(id)) this.#keep("save", () => this.#keeper?.save({ id, start, ...limit.kept(), traceparent: traceparentOf(parent) }));
  }

  /**
   * This function takes the starts that the daemon before this one kept, because it stopped with no hand-off. Call it one
   * time, before the first tick of the engine. Each lease that waits gets a heartbeat, so it goes back to its place in the
   * queue. A lease that ended, or that has its client, loses its file. Thus no job starts two times.
   */
  restore(): RestoreOutcome[] {
    const outcomes: RestoreOutcome[] = [];
    this.#keep("read", () => {
      for (const { id, kept } of this.#keeper?.read() ?? []) {
        // A call can add a job of this daemon before the restore.
        if (this.#entries.has(id)) continue;
        const lease = kept === null ? undefined : this.#leases.get(id);
        if (kept !== null && lease !== undefined && (lease.state === "waiting" || lease.state === "granted") && lease.pid === null) {
          const parent = contextOf(kept.traceparent);
          this.#entries.set(id, { start: kept.start, limit: this.#limitOf(id, kept.start, kept), parent, said: "" });
          this.#leases.renew(id);
          recordJobRestore(lease, parent);
          this.#write(kept.start.log, `headroom: the daemon stopped with no clean stop. A new daemon has the start of ${lease.job}, and the job waits again.`);
          outcomes.push("restored");
          continue;
        }
        this.#drop(id);
        outcomes.push(kept === null ? "unreadable" : "ended");
      }
    });
    return outcomes;
  }

  /** This function starts the clients of the granted leases, and ends the jobs that waited too long. */
  tick(): void {
    for (const [id, entry] of this.#entries) this.#examine(id, entry);
  }

  /**
   * This function gives each waiting job a client, because this process stops. The client gives the heartbeat, and it
   * waits for the next daemon. A crash does not come here: the next daemon then reads the kept starts (`restore`).
   *
   * A client with no `--wait` waits while the holder runs. When the holder ended before this stop, the client cannot see
   * that it ran. Thus the client then gets the rest of the wait as its `--wait`.
   */
  handOff(): void {
    for (const [id, entry] of this.#entries) {
      const left = entry.start.waitMs === undefined ? entry.limit.leftMs() : null;
      const start = left === null ? entry.start : { ...entry.start, args: ["--wait", `${Math.max(1, left)}ms`, ...entry.start.args] };
      this.#drop(id);
      this.#launch(id, start, (reason) => this.#write(entry.start.log, `headroom: the client of the job did not start: ${reason}`));
    }
    this.#entries.clear();
  }

  /**
   * This function writes a line in the log of each lease of `changed` that ended after a restart (h291). Its client did
   * not come back, and no kept start came from the daemon before this one. Without this line, the log of such a job stops
   * with no reason.
   */
  noteEnded(changed: readonly Lease[]): void {
    for (const lease of changed) {
      if (lease.state !== "expired" || lease.reason !== NO_REJOIN_REASON || lease.log === undefined) continue;
      this.#write(lease.log, `${noRejoinLine(lease.job)}${requeueText(lease)}`);
    }
  }

  /** This function gives the limit of the wait of a job. `kept` has the facts of a limit from before a crash. */
  #limitOf(id: string, start: DeferredStart, kept: KeptLimit = {}): WaitLimit {
    const holder = this.#leases.get(id)?.holder;
    return waitLimit({ waitMs: start.waitMs, kept, holderRuns: () => (holder === undefined ? null : this.#leases.holderRuns(holder)), now: this.#now });
  }

  #keep(work: "save" | "drop" | "read", call: () => void): void {
    try {
      call();
    } catch (error) {
      // The code of a file error, for example ENOSPC. A message can hold a path of the user, so it stays out.
      const code = (error as NodeJS.ErrnoException | null)?.code;
      this.#keepError(`The ${work} of the start of a detached job failed: ${code ?? "the system refused the call"}. A crash of the daemon can lose the job.`);
    }
  }

  #drop(id: string): void {
    this.#entries.delete(id);
    this.#keep("drop", () => this.#keeper?.drop(id));
  }

  #examine(id: string, entry: Entry): void {
    const { log } = entry.start;
    const lease = this.#leases.get(id);
    if (lease === undefined || (lease.state !== "waiting" && lease.state !== "granted")) {
      this.#drop(id);
      this.#write(log, `headroom: the job did not start: ${lease?.reason ?? "its lease ended"}.${lease === undefined ? "" : requeueText(lease)}`);
      return;
    }
    if (lease.state === "granted") {
      // The file goes before the start of the client. Thus a crash between the two does not start the job two times.
      this.#drop(id);
      this.#leases.renew(id);
      // The client and its job join the trace of the request through the span of the job start.
      const start = { ...entry.start, env: withTraceparent(entry.start.env, jobStartTrace(lease, entry.parent)) };
      this.#launch(id, start, (reason) => {
        this.#write(log, `headroom: the client of the job did not start: ${reason}${requeueText(lease)}`);
        this.#leases.release(id, `${CLIENT_NOT_STARTED_REASON}: ${reason}`);
      });
      return;
    }
    const ended = entry.limit.ended();
    if (ended !== null) {
      this.#drop(id);
      this.#write(log, `${waitEndedLine(lease, ended)}${requeueText(lease)}`);
      this.#leases.release(id, ended);
      return;
    }
    if (lease.reason && lease.reason !== entry.said) {
      entry.said = lease.reason;
      this.#write(log, `headroom: ${lease.job} ${lease.reason}`);
    }
    // No client gives the heartbeat of this lease. A renew writes to the store, so it comes only three times in each limit.
    if (this.#now() - lease.heartbeatAt >= lease.ttlMs / 3) this.#leases.renew(id);
  }
}

/**
 * This function gives the start of a client. The daemon starts `headroom run --detach --adopt <id>`, and that process starts
 * the client and exits. That process has the jobs of the daemon. On Windows, it starts the client through the relay, so the
 * client leaves the process tree and the jobs of the daemon (H202). Thus a restart of the daemon does not stop the client.
 */
export function launchClient(node: string, cli: string, title: string): DeferredOptions["launch"] {
  return (id, start, failedOnce) => {
    let told = false;
    const failed = (reason: string): void => {
      if (told) return;
      told = true;
      failedOnce(reason);
    };
    try {
      const out = openSync(start.log, "a");
      const child = ownStartPath("detached job", () =>
        spawn(node, [`--title=${title}`, cli, "run", "--detach", "--adopt", id, ...start.args], {
          cwd: start.cwd,
          env: start.env,
          detached: true,
          windowsHide: true,
          stdio: ["ignore", out, out],
        }),
      );
      closeSync(out);
      child.on("error", (error) => failed(error.message));
      child.on("exit", (code) => {
        if (code !== 0) failed(`the start ended with code ${code ?? "unknown"}`);
      });
      child.unref();
    } catch (error) {
      failed(error instanceof Error ? error.message : String(error));
    }
  };
}
