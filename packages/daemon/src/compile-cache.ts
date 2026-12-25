/**
 * The compile cache of Node for the CLI and the daemon. Node runs the TypeScript sources: it removes the types and compiles
 * each module at each start. The cache keeps the two results in a folder of the checkout. So each release
 * and each worktree has its own cache, and its removal also removes the cache.
 *
 * Node checks the content and its own version for each entry. A changed source gets a new entry, and a bad entry has no
 * effect. `NODE_DISABLE_COMPILE_CACHE=1` turns the cache off.
 */

import { constants, enableCompileCache, flushCompileCache } from "node:module";
import { join } from "node:path";

/** The folder of the cache in a checkout. Git ignores it, because it is in `node_modules`. */
export const COMPILE_CACHE_DIR: readonly string[] = ["node_modules", ".cache", "headroom", "compile"];

/** The time after the start at which a process that stays open writes its new entries. Each other process writes them at its end. */
export const COMPILE_CACHE_FLUSH_MS = 20_000;

let problem: string | null = null;

/** This function gives the reason that this process has no compile cache, or null when it has the cache or did not ask for it. */
export function compileCacheProblem(): string | null {
  return problem;
}

/**
 * This function turns on the compile cache of this process, for the modules that it loads after the call. A folder that
 * Node cannot write gives no cache and no error: `compileCacheProblem()` then has the reason. A run with coverage gets no
 * cache, because V8 counts a cached function less precisely.
 */
export function useCompileCache(checkout: string = join(import.meta.dirname, "..", "..", ".."), env: NodeJS.ProcessEnv = process.env): void {
  if (env["NODE_V8_COVERAGE"] !== undefined) return;
  const result = enableCompileCache(join(checkout, ...COMPILE_CACHE_DIR));
  if (result.status === constants.compileCacheStatus.FAILED) {
    problem = result.message ?? "Node gave no reason";
    return;
  }
  // A daemon that a kill stops has no clean end, so it writes its entries now. The timer does not hold the process.
  setTimeout(flushCompileCache, COMPILE_CACHE_FLUSH_MS).unref();
}

/** This function gives the line of the daemon log for a start with no compile cache, or no line. */
export function compileCacheLines(reason: string | null = compileCacheProblem()): string[] {
  return reason === null ? [] : [`headroom has no compile cache, so each start takes more time and memory: ${reason}.`];
}
