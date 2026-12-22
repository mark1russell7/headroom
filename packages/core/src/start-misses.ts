/**
 * The starts that the trace missed. Windows does not promise a message for each new process of a job. Thus a start
 * can be in the count of the job and not in the messages. This file counts these dropped starts. It has no platform:
 * `trace-windows.ts` gives it the messages and the count that Windows keeps for each job (`TotalProcesses`).
 */

/** One message of a job, as the reader gives it (`TraceEvent`). */
export type JobMessage = { readonly type: "start" | "exit"; readonly key: number; readonly pid: number } | { readonly type: "empty"; readonly key: number };

/** The counts of the starts that the trace missed since its start. */
export interface StartMisses {
  /** The starts with no message: Windows counted the process in its job, and the reader got no start message. */
  readonly dropped: number;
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
    return { dropped };
  }
}
