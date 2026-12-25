/**
 * The mark of a job in the environment of its processes: the variable `HEADROOM_JOB`.
 *
 * On Linux, a scope of systemd names the processes of a job. A computer with no user manager of systemd gives no scope. A
 * process that lost its parent is then in no list of its job. But each process gets the environment of its parent, and
 * `/proc/<pid>/environ` keeps it. Thus the mark finds the processes of a job also after the end of its client.
 *
 * The values:
 *
 * - `<lease>:stop`: the process ends with its lease.
 * - `<lease>:keep`: the job runs with `--keep`, so its processes can stay on purpose.
 * - `outside`: the process is not a part of the job that started it, for example a detached client.
 *
 * A client of an older version writes no mark. Its processes stay, as before.
 */

import { readdirSync, readFileSync } from "node:fs";
import type { ClientStop } from "./cgroup.ts";
import { linuxChildren } from "./proc-children.ts";

/** The variable of the mark. */
export const JOB_MARK_ENV = "HEADROOM_JOB";
/** The mark of a process that is not a part of the job that started it. */
export const OUTSIDE_MARK = "outside";
/** The name of the part that found the processes, in a `ClientStop` with no cgroup. */
export const MARK_UNIT = "the job mark";

/** The most reads in one stop, because a process can start a child between the read and the signal. */
const STOP_READS = 5;

/** This function gives the mark of the command of a lease. With `keep`, its processes can stay after the end of the lease. */
export function jobMark(lease: string, keep: boolean): string {
  return `${lease}:${keep ? "keep" : "stop"}`;
}

/** This function gives an environment for a process that is not a part of the job of this process. */
export function outsideEnv<Value extends string | undefined>(env: Readonly<Record<string, Value>>): Record<string, Value | string> {
  return { ...env, [JOB_MARK_ENV]: OUTSIDE_MARK };
}

/** This function gives the mark in the text of `/proc/<pid>/environ`, or `null`. A 0 byte separates the variables. */
export function markOf(environ: string): string | null {
  const start = `${JOB_MARK_ENV}=`;
  const found = environ.split("\0").find((each) => each.startsWith(start));
  return found === undefined ? null : found.slice(start.length);
}

/** This function reads the mark of a process. It gives `null` for a process with no mark, for an ended process, and for a process of another user. */
export function linuxMark(pid: number, root = "/proc"): string | null {
  try {
    return markOf(readFileSync(`${root}/${pid}/environ`, "utf8"));
  } catch {
    return null;
  }
}

/** This function gives the lease in a mark, or `null` for no mark and for a process outside. */
export function leaseOfMark(mark: string | null): string | null {
  return /^(.+):(?:stop|keep)$/.exec(mark ?? "")?.[1] ?? null;
}

/** This function gives each process of this user with the mark `mark`. */
export function linuxMarked(mark: string, root = "/proc"): number[] {
  return readdirSync(root)
    .filter((name) => /^\d+$/.test(name))
    .map(Number)
    .filter((pid) => linuxMark(pid, root) === mark);
}

/** The operations of the computer for `stopMarked`. */
export interface MarkIo {
  /** This function gives the processes with a mark. */
  readonly marked: (mark: string) => readonly number[];
  /** This function gives the mark of a process, or `null`. */
  readonly mark: (pid: number) => string | null;
  /** This function gives the children of a process, or `null` when the process is gone. */
  readonly children: (pid: number) => readonly number[] | null;
  /** This function sends SIGKILL. It gives false when the process ended or when the system refused the signal. */
  readonly kill: (pid: number) => boolean;
}

/** This function gives the operations of this computer. */
export function linuxMarkIo(): MarkIo {
  return {
    marked: linuxMarked,
    mark: linuxMark,
    children: linuxChildren,
    kill: (pid) => {
      try {
        process.kill(pid, "SIGKILL");
        return true;
      } catch {
        return false;
      }
    },
  };
}

/**
 * This function stops the processes that an ended lease left, by their mark. Another process stopped the client, so the
 * client did not stop them. A child with an empty environment has no mark, and it goes with its parent.
 *
 * These processes stay: a process of `keep`, for example the daemon or the client of an active lease, and a process with
 * another mark.
 */
export function stopMarked(lease: string, keep: ReadonlySet<number>, io: MarkIo): ClientStop[] {
  const mark = jobMark(lease, false);
  const handled = new Set<number>(keep);
  const stopped: number[] = [];
  for (let read = 0; read < STOP_READS; read += 1) {
    const open = io.marked(mark).filter((pid) => !handled.has(pid));
    if (open.length === 0) break;
    const found: number[] = [];
    for (let pid = open.pop(); pid !== undefined; pid = open.pop()) {
      if (handled.has(pid)) continue;
      handled.add(pid);
      found.push(pid);
      open.push(...(io.children(pid) ?? []).filter((child) => [null, mark].includes(io.mark(child))));
    }
    for (const pid of found) if (io.kill(pid)) stopped.push(pid);
  }
  return stopped.length === 0 ? [] : [{ unit: MARK_UNIT, pids: stopped }];
}
