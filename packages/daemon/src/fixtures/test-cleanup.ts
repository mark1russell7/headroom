/**
 * The cleanup of a test that starts real processes in a temporary folder.
 *
 * An error that a `finally` block throws replaces the error of the test body. On Windows, a process that has the folder as
 * its working folder, or a file of it open, makes the removal fail with EPERM. Then the report of the test shows only
 * EPERM, and the real failure is lost. These helpers give both errors, and they wait for the processes first.
 */

import type { ChildProcess } from "node:child_process";
import { rm } from "node:fs/promises";
import { killTree } from "../gateway.ts";
import { processExists } from "../shell-gone.ts";

/** One step of a cleanup. */
export type CleanupStep = () => unknown;

const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** This function gives the code and the message of an error for a person. */
function textOfError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * This function runs the body of a test, and then each step of the cleanup in its order. A step that fails does not stop
 * the next step. When only the body fails, its error goes to the test. When a step fails too, the function throws an
 * `AggregateError`. Its message has the result of the body first and each error of the cleanup after it.
 */
export async function withCleanup(body: () => Promise<void>, steps: readonly CleanupStep[]): Promise<void> {
  let failed: { readonly error: unknown } | null = null;
  try {
    await body();
  } catch (error) {
    failed = { error };
  }
  const missed: unknown[] = [];
  for (const step of steps) {
    try {
      await step();
    } catch (error) {
      missed.push(error);
    }
  }
  if (missed.length === 0) {
    if (failed !== null) throw failed.error;
    return;
  }
  const result = failed === null ? "The body of the test passed." : `The body of the test failed: ${textOfError(failed.error)}`;
  const errors = failed === null ? missed : [failed.error, ...missed];
  throw new AggregateError(errors, `${result}\nThe cleanup failed: ${missed.map(textOfError).join("; ")}`, { cause: errors[0] });
}

/**
 * This function tells if a child process runs. A child that a signal stopped has an `exitCode` of `null` too, so a check of
 * `exitCode` alone takes it for a live one. The system gives the pid of an ended child to a new process.
 */
export function childRuns(child: ChildProcess): child is ChildProcess & { readonly pid: number } {
  return child.exitCode === null && child.signalCode === null && child.pid !== undefined;
}

/**
 * This function stops a child process and each process below it. It does nothing for a child that ended, because its pid can
 * be the pid of a process of another test.
 */
export function endTree(child: ChildProcess, stop: (pid: number) => void = killTree): void {
  if (childRuns(child)) stop(child.pid);
}

/** This function stops a child process, and waits for its exit for 10 seconds at most. */
export async function endChild(child: ChildProcess, limitMs = 10_000): Promise<void> {
  if (!childRuns(child)) return;
  const ended = new Promise<void>((resolve) => child.once("exit", () => resolve()));
  child.kill();
  await Promise.race([ended, pause(limitMs)]);
}

/** This function waits until none of the processes exists. It throws after the limit, with the processes that still run. */
export async function processesEnded(pids: readonly number[], limitMs = 10_000): Promise<void> {
  const end = Date.now() + limitMs;
  for (;;) {
    const left = pids.filter((pid) => processExists(pid));
    if (left.length === 0) return;
    if (Date.now() > end) throw new Error(`These processes still run after ${limitMs} ms: ${left.join(", ")}`);
    await pause(50);
  }
}

/** This function removes the folder of a test. It tries again for some seconds, because Windows closes the files of an ended process late. */
export async function removeFolder(folder: string, retries = 5): Promise<void> {
  await rm(folder, { recursive: true, force: true, maxRetries: retries, retryDelay: 500 });
}
