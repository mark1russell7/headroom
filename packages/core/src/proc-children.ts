/** The children of a process on Linux, from `/proc`. */

import { readdirSync, readFileSync } from "node:fs";

/**
 * This function gives the children of a process from `/proc/<pid>/task/<tid>/children`. Each thread has its own list,
 * because each thread can start a process. A thread that ends during the read has no list. The function gives `null` when
 * the process is gone.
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
