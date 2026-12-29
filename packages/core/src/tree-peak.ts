/**
 * The most memory of a process and of each process below it, from the counters of the kernel. A sample of the memory misses
 * a short high moment, and the kernel does not. This read starts no number again, so any caller can ask for it.
 *
 * - Windows gives `PeakWorkingSetSize` with each read of the processes.
 * - Linux gives `VmHWM` in `/proc/<pid>/status`. It is the most memory since the start of the process, or since the last
 *   call of `processPeak` for it.
 */

import { treeOf } from "./owners.ts";
import type { ProcessInfo } from "./types.ts";

/** The most memory of one process. */
export interface ProcessPeak {
  readonly pid: number;
  readonly name: string;
  /** The most memory in RAM since the start of the process, in MB, or `null` when the kernel does not give it. */
  readonly peakMb: number | null;
  /** The memory in RAM at the last read, in MB. */
  readonly workingMb: number;
}

/** The most memory of a process and of its children. */
export interface TreePeak {
  /** The process that the caller asked for. */
  readonly root: ProcessPeak;
  /** The live processes of the tree, with the root. The largest peak comes first. */
  readonly processes: readonly ProcessPeak[];
  /**
   * The sum of the known peaks, in MB. The processes do not have their peaks at one time, and they share pages. Thus this
   * amount is an upper limit of the use of the tree, when each peak is known.
   */
  readonly sumMb: number;
  /** The count of the processes with no known peak, for example of another user. */
  readonly unknown: number;
}

/**
 * This function gives the most memory of a process and of each live process below it. The answer is `null`
 * when the process is not in the read. `peakOf` gives the peak of one process in MB, or `undefined`.
 */
export function treePeak(pid: number, processes: readonly ProcessInfo[], peakOf: (info: ProcessInfo) => number | undefined): TreePeak | null {
  const found = processes.find((info) => info.pid === pid);
  if (found === undefined) return null;
  const read = (info: ProcessInfo): ProcessPeak => {
    const peak = peakOf(info);
    return { pid: info.pid, name: info.name, peakMb: peak === undefined ? null : Math.round(peak), workingMb: Math.round(info.workingMb) };
  };
  const tree = treeOf(found, processes).map(read);
  const [root] = tree;
  if (root === undefined) return null;
  return {
    root,
    processes: tree.toSorted((a, b) => (b.peakMb ?? -1) - (a.peakMb ?? -1) || a.pid - b.pid),
    sumMb: tree.reduce((sum, each) => sum + (each.peakMb ?? 0), 0),
    unknown: tree.filter((each) => each.peakMb === null).length,
  };
}
