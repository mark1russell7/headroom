/**
 * The most memory that a process used between two reads, on Linux. A service with a memory limit stops at its highest moment,
 * and a sample of the memory misses that moment. The kernel keeps the highest number. This file imports no other module of
 * headroom, so a caller that needs only this number does not load the sampler.
 */

import { readFileSync, writeFileSync } from "node:fs";

/** The text that makes the kernel start the highest number again, in `/proc/<pid>/clear_refs`. */
const RESET_PEAK = "5";

/** The two calls of the file system that the reader uses. A test gives false files. */
export interface PeakFiles {
  /** This function gives the text of a file. */
  readonly read: (path: string) => string;
  /** This function writes the text of a file. */
  readonly write: (path: string, text: string) => void;
}

const NODE_FILES: PeakFiles = {
  read: (path) => readFileSync(path, "utf8"),
  write: (path, text) => writeFileSync(path, text),
};

/** This function gives the highest resident memory in MB from the text of `/proc/<pid>/status`, or `undefined` with no such line. */
export function peakMbOf(status: string): number | undefined {
  const kilobytes = /^VmHWM:\s+(\d+) kB$/m.exec(status)?.[1];
  return kilobytes === undefined ? undefined : Math.round(Number(kilobytes) / 1024);
}

/**
 * This function gives a reader of the most memory of a process in MB since the last call of the reader. The process must be of
 * the same user, because each call writes the file `clear_refs` of the process.
 *
 * The reader gives `undefined` for a process that ended, for a process of another user and on a computer with no `/proc`. It
 * also gives `undefined` when the kernel does not start the number again, because the next number is then not of its interval.
 */
export function processPeak(pid: number, files: PeakFiles = NODE_FILES): () => number | undefined {
  return () => {
    try {
      const status = files.read(`/proc/${pid}/status`);
      files.write(`/proc/${pid}/clear_refs`, RESET_PEAK);
      return peakMbOf(status);
    } catch {
      return undefined;
    }
  };
}
