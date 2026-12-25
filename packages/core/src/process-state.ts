/**
 * The state of the process of a client. A client that got SIGKILL stays in the table of the processes until its parent
 * reads its exit. On Linux, such a process is a zombie: it has no memory and no program, but `kill(pid, 0)` finds it. Its
 * parent can live for days, for example a shell that gave its place to another program. Thus a check with `kill` alone
 * keeps the lease of the client, and the memory of the lease, until that parent ends.
 */

import { readFileSync } from "node:fs";
import { isEnded } from "./linux-stat.ts";

/** The state of a process: it runs, it ended and no process read its exit, or it is gone. */
export type ProcessState = "runs" | "uncollected" | "gone";

/**
 * The end of the client of a lease with no release. `gone` is the usual end, and `uncollected` is a zombie. With `reused`,
 * another process has the process ID of the client.
 */
export type ClientEnd = "gone" | "uncollected" | "reused";

/** The reads of the operating system for `processState`. */
export interface ProcessStateIo {
  /** This function sends a signal. It throws when the process is gone, or when it belongs to another user. */
  readonly kill: (pid: number, signal: 0) => unknown;
  /** This function gives the text of `/proc/<pid>/stat`. It is `null` on a system with no such file. */
  readonly stat: ((pid: number) => string) | null;
}

/** The reads of this computer. The function runs at the first check, because a page of the site loads this module with no `process`. */
const systemIo = (): ProcessStateIo => ({
  kill: (pid, signal) => process.kill(pid, signal),
  stat: process.platform === "linux" ? (pid) => readFileSync(`/proc/${pid}/stat`, "utf8") : null,
});

/** This function asks the operating system for the state of a process. A state that is not readable counts as `runs`. */
export function processState(pid: number, io: ProcessStateIo = systemIo()): ProcessState {
  try {
    io.kill(pid, 0);
  } catch (error) {
    // EPERM: the process exists, but it belongs to another user.
    if ((error as NodeJS.ErrnoException).code !== "EPERM") return "gone";
  }
  if (io.stat === null) return "runs";
  try {
    return isEnded(io.stat(pid)) ? "uncollected" : "runs";
  } catch {
    // The process can end between the two reads. The next look tells.
    return "runs";
  }
}

/** This function tells if a process runs. A zombie does not run. */
export function processIsAlive(pid: number): boolean {
  return processState(pid) === "runs";
}

/**
 * The time in ms that a process can start after the last heartbeat of a client and still be that client. The start of a
 * process on Linux comes from a clock with steps of one second.
 */
export const REUSED_PID_SLACK_MS = 5000;
