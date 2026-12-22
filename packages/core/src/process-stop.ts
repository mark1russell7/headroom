/**
 * The stop of a process through one handle, from the check of its start to the stop.
 *
 * A stop by process ID has a gap. The process can end after the check, and a new process can get its ID before the stop.
 * A handle names one process for its whole life. Thus the check and the stop on one handle act on the same process.
 *
 * - Windows: `OpenProcess`, `GetProcessTimes` and `TerminateProcess` (`windows.ts`). The process ID stays in use while a
 *   handle is open.
 * - Linux: `pidfd_open` and `pidfd_send_signal` (`linux-pidfd.ts`). A signal to the pidfd of an ended process fails.
 */

/** One process that a handle holds. */
export interface HeldProcess {
  /** This function gives the start of the process, or `undefined` when it ended or its start is not readable. */
  start(): number | undefined;
  /** This function stops the process. It gives `false` when the process ended before. It throws when the system refuses the stop. */
  stop(): boolean;
  /** This function closes the handle. */
  close(): void;
}

/** This function opens a handle to a process, or gives `undefined` when no process has the ID. It throws when the system refuses the handle. */
export type HoldProcess = (pid: number) => HeldProcess | undefined;

/**
 * The answer of `stopStarted()`:
 *
 * - `stopped`: the process got the stop.
 * - `ended`: the process ended before the stop, or its start is not readable.
 * - `other`: a new process has the ID.
 */
export type StopAnswer = "stopped" | "ended" | "other";

/**
 * This function stops the process `pid` when its start is `startedAt`. The handle opens before the read of the start
 * and closes after the stop. Thus the stop cannot reach a new process with the same ID.
 */
export function stopStarted(hold: HoldProcess, pid: number, startedAt: number): StopAnswer {
  const held = hold(pid);
  if (held === undefined) return "ended";
  try {
    const start = held.start();
    if (start === undefined) return "ended";
    if (Math.abs(start - startedAt) > 1) return "other";
    return held.stop() ? "stopped" : "ended";
  } finally {
    held.close();
  }
}
