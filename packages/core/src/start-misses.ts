/**
 * The starts that the trace missed. Windows does not promise a message for each new process of a job. Thus a start
 * can be in the count of the job and not in the messages. This file counts these dropped starts. It has no platform:
 * `trace-windows.ts` gives it the messages and the count that Windows keeps for each job (`TotalProcesses`).
 *
 * A start with a message can also miss its program or its command line. `missReason` tells why.
 */

/**
 * The reason of a start with no program or no command line:
 *
 * - `gone`: the process ended before the read.
 * - `refused`: Windows refused to open the process, for example a protected process.
 * - `failed`: the process was there and open, and a read of it failed.
 */
export type MissReason = "gone" | "refused" | "failed";

/** The error of `OpenProcess` for a pid with no process: `ERROR_INVALID_PARAMETER`. */
const NO_PROCESS = 87;
/** The exit code of a live process: `STILL_ACTIVE`. */
const STILL_ACTIVE = 259;

/** The reads of a new process. */
export type StartRead =
  /** Windows did not open the process, with this error of `GetLastError`. */
  | { readonly error: number }
  /** `command` is absent when the reader does not read command lines. `exitCode` runs only for a missing text. */
  | { readonly image: string | null; readonly command?: string | null; readonly exitCode: () => number | null };

/** This function gives the reason of a missing program or command line, or `null` when the reader has each of them. */
export function missReason(read: StartRead): MissReason | null {
  if ("error" in read) return read.error === NO_PROCESS ? "gone" : "refused";
  if (read.image !== null && read.command !== null) return null;
  return read.exitCode() === STILL_ACTIVE ? "failed" : "gone";
}

/** One message of a job, as the reader gives it (`TraceEvent`). */
export type JobMessage = { readonly type: "start" | "exit"; readonly key: number; readonly pid: number; readonly miss?: MissReason | null | undefined } | { readonly type: "empty"; readonly key: number };

/** The counts of the starts that the trace missed since its start. */
export interface StartMisses {
  /** The starts with no message: Windows counted the process in its job, and the reader got no start message. */
  readonly dropped: number;
  /** The starts with a message and no program or no command line, by the reason (`MissReason`). */
  readonly gone: number;
  readonly refused: number;
  readonly failed: number;
}

/** The starts of the jobs that ended since the start of the daemon. */
export interface RecordedStarts {
  /** The starts that a job record gives by program. */
  readonly named: number;
  /** The starts that the client of a job counted and that no row of its record has. */
  readonly unnamed: number;
}

/** The messages of one open job. */
interface JobCount {
  /** The start messages. */
  starts: number;
  /** The processes with a start message and no exit message. */
  readonly live: Set<number>;
  /** The exit messages of a process with no start message. */
  strangers: number;
}

/**
 * The count of the dropped starts. While a job is open, an exit message with no start message shows a dropped start. When
 * the last process of a job ends, its total of Windows gives the exact count: also a process that lost its two messages.
 */
export class MissCounter {
  readonly #jobs = new Map<number, JobCount>();
  /** The dropped starts of the ended jobs. */
  #ended = 0;
  readonly #reasons: Record<MissReason, number> = { gone: 0, refused: 0, failed: 0 };

  /** This function adds one message. `total` gives the processes that Windows counted in the job, or `null` when no read has it. */
  add(message: JobMessage, total: (key: number) => number | null): void {
    if (message.type === "empty") {
      this.#ended += Math.max(this.#jobs.get(message.key)?.strangers ?? 0, this.unread(message.key, total(message.key)));
      this.#jobs.delete(message.key);
      return;
    }
    let job = this.#jobs.get(message.key);
    if (job === undefined) {
      job = { starts: 0, live: new Set(), strangers: 0 };
      this.#jobs.set(message.key, job);
    }
    if (message.type === "start") {
      job.starts++;
      // A nested job sends a second message for a start. Its read can miss a process that the first read had.
      if (message.miss != null && ![...this.#jobs.values()].some((each) => each.live.has(message.pid))) this.#reasons[message.miss]++;
      job.live.add(message.pid);
    } else if (!job.live.delete(message.pid)) job.strangers++;
  }

  /**
   * This function gives the processes of a job that Windows counted and that have no start message yet. `total` is the count
   * of Windows. A message that is on its way also counts here, so the value is exact only when the reader has each message.
   */
  unread(key: number, total: number | null): number {
    return total === null ? 0 : Math.max(0, total - (this.#jobs.get(key)?.starts ?? 0));
  }

  /** This function gives the counts since the start of the trace. */
  misses(): StartMisses {
    let dropped = this.#ended;
    for (const job of this.#jobs.values()) dropped += job.strangers;
    return { dropped, ...this.#reasons };
  }
}
