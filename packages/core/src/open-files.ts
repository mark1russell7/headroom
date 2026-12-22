/**
 * The processes with the most open files, for the history.
 *
 * Each open file holds kernel memory. `Status.handles` names the processes of this time, but a growth of the kernel
 * pools needs the processes of the hours before. Thus the engine keeps the 20 processes with the most open files in
 * the store each 5 minutes, with the holder of each one.
 *
 * On Windows, the count is the open handles of the process, because Windows gives no cheap count of the files only. On
 * Linux, it is the open file descriptors. The daemon cannot read those of another user, so such a process has no row.
 */

import type { ProcessInfo } from "./types.ts";

/** The time between two samples of the open files. */
export const OPEN_FILES_EVERY_MS: number = 5 * 60_000;
/** The count of processes in each sample. */
export const OPEN_FILES_TOP = 20;

/** One process of one sample of the open files. */
export interface OpenFilesRow {
  readonly at: number;
  readonly pid: number;
  readonly name: string;
  /** The start of the process in whole milliseconds since the epoch, or 0 with no start. */
  readonly created: number;
  /** The open handles on Windows, or the open file descriptors on Linux. */
  readonly files: number;
  readonly owner: string;
  /** The holder of the lease of the process, or `null` for a process outside each lease. */
  readonly holder: string | null;
}

/** This function gives the rows of one sample: the processes with the most open files, the most first. A process with no count is absent. */
export function topOpenFiles(
  at: number,
  processes: readonly ProcessInfo[],
  countOf: (info: ProcessInfo) => number | undefined,
  ownerOf: ReadonlyMap<number, string>,
  holderOf: (pid: number) => string | undefined,
  limit: number = OPEN_FILES_TOP,
): OpenFilesRow[] {
  return processes
    .flatMap((info) => {
      const files = countOf(info);
      return files === undefined || files <= 0 ? [] : [{ info, files }];
    })
    .sort((a, b) => b.files - a.files || a.info.pid - b.info.pid)
    .slice(0, limit)
    .map(({ info, files }) => ({
      at,
      pid: info.pid,
      name: info.name,
      created: Math.round(info.startedAt ?? 0),
      files,
      owner: ownerOf.get(info.pid) ?? "other",
      holder: holderOf(info.pid) ?? null,
    }));
}
