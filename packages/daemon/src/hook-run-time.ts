/**
 * The expected run time of a `headroom run` for the guard of foreground runs in the hook (H209). The time comes from the
 * run estimate of the engine (H78), with the key that the client of `headroom run` gives to the same command.
 */

import type { Engine } from "@headroom/core";
import type { RunPart, RunTime } from "./hook-rating.ts";
import { keyOfRun, leadingFolder } from "./job-key.ts";

/**
 * This function gives a reader of the expected run time of a run. The reader gives `null` when the job and its key have no
 * past run. The sources `size` and `all` of the estimate hold the runs of other jobs, so they say nothing about this job.
 */
export function hookRunTime(engine: Pick<Engine, "runEstimate">): (run: RunPart, command: string, cwd: string) => RunTime | null {
  return (run, command, cwd) => {
    const key = keyOfRun(run.words, leadingFolder(command, cwd));
    // The hook does not know the holder, so the source `own` gives no run.
    const { ms, from, runs } = engine.runEstimate(run.job ?? run.words.join(" ").slice(0, 500), "", {}, key);
    return ms === null || from === "size" || from === "all" ? null : { ms, runs };
  };
}
