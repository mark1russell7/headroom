/**
 * The walk of the source files of an orphan. The scan uses it to find out if a folder holds files that a person wrote, and
 * when they changed. One orphan can hold a million files, and each read of a folder and of the data of a file goes into the
 * file cache. Thus the walk has a limit of files and a limit of time, and it tells when it stopped at one of them.
 */

import { join } from "node:path";
import type { WorktreeRunner } from "./worktrees.ts";

/** The limit of one walk. The walk stops at the first of the two. */
export interface WalkLimit {
  /** The most files that the walk reads. */
  readonly files: number;
  /** The most time of the walk, in ms. */
  readonly ms: number;
}

/** The limit of the walk of the source files of one orphan: 20,000 files or 2 seconds. */
export const SOURCE_WALK_LIMIT: WalkLimit = { files: 20_000, ms: 2_000 };
/** The limit of the measure of one orphan, with its `node_modules`: 200,000 files or 20 seconds. */
export const MEASURE_LIMIT: WalkLimit = { files: 200_000, ms: 20_000 };

/** The result of a walk of the source files. */
export interface SourceFiles {
  readonly files: number;
  /** The newest time of change of the files that the walk read, or `null`. */
  readonly newestMs: number | null;
  /** True when the walk stopped at its limit. Then the count and the time are lower limits. */
  readonly partial: boolean;
}

/** This function counts the files of a folder outside `node_modules` and `.git`, and gives their newest time of change, to the limit. */
export function sourceFiles(path: string, runner: Pick<WorktreeRunner, "entries" | "stat">, limit: WalkLimit = SOURCE_WALK_LIMIT, now: () => number = Date.now): SourceFiles {
  const end = now() + limit.ms;
  let files = 0;
  let newestMs: number | null = null;
  const stack = [path];
  while (stack.length > 0) {
    // A tree of empty folders has no file, so the time is also read at each folder.
    if (now() >= end) return { files, newestMs, partial: true };
    const folder = stack.pop() as string;
    for (const entry of runner.entries(folder) ?? []) {
      if (entry.name === "node_modules" || entry.name === ".git" || entry.kind === "link") continue;
      const child = join(folder, entry.name);
      if (entry.kind === "dir") {
        stack.push(child);
        continue;
      }
      if (files >= limit.files || now() >= end) return { files, newestMs, partial: true };
      files += 1;
      const stat = runner.stat(child);
      if (stat !== null && (newestMs === null || stat.mtimeMs > newestMs)) newestMs = stat.mtimeMs;
    }
  }
  return { files, newestMs, partial: false };
}
