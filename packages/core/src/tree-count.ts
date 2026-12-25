/**
 * The count of the processes of a job with no job object. On Linux, a scope of the user manager of systemd gives the
 * processes of a job. A user with no such manager gets no scope, for example a service account or a small VM. A job with
 * `--keep` has no scope either.
 *
 * With no count, each run of a job stays a run with no past. Then the start cap expects the rate of a spawn-heavy job of
 * each small job, and the small jobs wait in line. Thus the client counts the tree of its command.
 *
 * The count is the count of a scope: the different processes that a read finds, with a read each 250 ms. A process that
 * starts and ends between two reads does not count. A process that loses its parent stays in the count and in the tree.
 */

import { readdirSync, readFileSync } from "node:fs";
import { startLoop } from "./loops.ts";

/** The time between two reads of the processes of a job. A scope and a tree use the same time. */
export const COUNT_STEP_MS = 250;

/** The reads of the operating system for `countTree`. */
export interface TreeCountIo {
  /** This function gives the process IDs of the children of a process. It gives `null` when the process is gone. */
  readonly children: (pid: number) => readonly number[] | null;
  /** This function calls `step` again and again. It gives a function that stops the calls. */
  readonly every: (ms: number, step: () => void) => () => void;
}

/** The count of the processes of one command. */
export interface TreeCount {
  /** This function reads the tree again and gives the count of the processes that it found, with the command. */
  readonly processes: () => number;
  /** This function stops the reads. The count stays. */
  readonly stop: () => void;
}

/**
 * This function gives the children of a process from `/proc/<pid>/task/<tid>/children`. Each thread has its own list,
 * because each thread can start a process. A thread that ends during the read has no list.
 */
export function linuxChildren(pid: number, root = "/proc"): readonly number[] | null {
  let threads: string[];
  try {
    threads = readdirSync(`${root}/${pid}/task`);
  } catch {
    return null;
  }
  return threads.flatMap((thread) => {
    try {
      return readFileSync(`${root}/${pid}/task/${thread}/children`, "utf8").split(" ").filter(Boolean).map(Number);
    } catch {
      return [];
    }
  });
}

/** This function gives the reads of this computer. It gives `null` when the system has no lists of children (`CONFIG_PROC_CHILDREN`). */
export function treeCountIo(platform: NodeJS.Platform = process.platform): TreeCountIo | null {
  if (platform !== "linux") return null;
  try {
    readFileSync(`/proc/self/task/${process.pid}/children`, "utf8");
  } catch {
    return null;
  }
  return {
    children: (pid) => linuxChildren(pid),
    every: (ms, step) => {
      const loop = startLoop({ name: "tree-processes", everyMs: ms }, () => step());
      return () => void loop.stop();
    },
  };
}

/** This function counts the processes of the command `root`: the command and each process below it. */
export function countTree(root: number, io: TreeCountIo): TreeCount {
  const seen = new Set<number>([root]);
  // The processes of the last read that were alive. A process whose parent ended is not below the command, but it is here.
  let live: ReadonlySet<number> = new Set([root]);
  const read = (): void => {
    const next = new Set<number>();
    const visited = new Set<number>();
    const open = [...live];
    for (let pid = open.pop(); pid !== undefined; pid = open.pop()) {
      if (visited.has(pid)) continue;
      visited.add(pid);
      const children = io.children(pid);
      if (children === null) continue;
      next.add(pid);
      for (const child of children) seen.add(child);
      open.push(...children);
    }
    live = next;
  };
  const stop = io.every(COUNT_STEP_MS, read);
  read();
  return {
    processes: () => {
      read();
      return seen.size;
    },
    stop,
  };
}
