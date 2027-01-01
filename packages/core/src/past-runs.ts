/**
 * The past runs that count for the memory of the next run.
 *
 * A run that fails early does not show the memory of its job. For example, a type check that stops at a wrong option
 * ends in one second with a low peak. Before this module, such a run had the same weight as a full run. Thus the next
 * lease was too small.
 *
 * The module has two rules:
 *
 * - **Early failures.** A run that failed in less than a tenth of the usual time does not count. Two early failures stay:
 *   one with a peak as high as the amount of the other runs, and one that the lease limit stopped (H266). So the rule does
 *   not lower an amount.
 * - **The same command first.** The rungs `key` and `repo` read each command of a package. A small command then gets the
 *   amount of a large one. When the same command has a past run in the rung, only its runs count. A push is different: its
 *   rungs read each past push of the repository.
 *
 * The engine reads the runs from the store, and the replay reads them from its indexes. Both use `peakReads`, so the
 * replay shows the amounts of the engine.
 */

import { median, quantile } from "@mark1russell7/rigor-statistics";
import { FIT_RUNS, KIND_RUNS, PEAK_RULE, PEAK_RUNS, type JobKey, type PeakReads, type StopRung } from "./predict.ts";

/** One past run with a measured peak. */
export interface PastRun {
  readonly peakMb: number;
  /** The lease limit in MB that stopped the run (H266), or 0. */
  readonly stopMb: number;
  /** The time from the grant to the end in ms, or `null` when the store has no grant time. */
  readonly ranMs: number | null;
  /** This value is true for an exit code other than 0, or for a stop by a signal. */
  readonly failed: boolean;
  /** The count of packages of the key. The fit uses it. */
  readonly packages?: number | undefined;
}

/** A failure is early when its time is less than the usual time divided by this number. */
export const EARLY_DIVISOR = 10;

/** A rung reads this many times its count of runs, so a series of early failures does not fill it. */
const READ_FACTOR = 3;

/** The reads of the past runs of a job, the newest first. Each read gives at most `limit` runs. */
export interface RunReader {
  /** The runs of the same job text and repository, by the holder. */
  own(limit: number): readonly PastRun[];
  /** The runs of the same job text and repository. */
  job(limit: number): readonly PastRun[];
  /** The runs of a scope of the key. With `sameCommand`, only the runs of the same command. */
  keyed(scope: "key" | "repo", limit: number, sameCommand: boolean): readonly PastRun[];
  /** The runs of the same kind and warm state with a count of packages. */
  sized(limit: number): readonly PastRun[];
  /** The runs of the same kind. */
  kind(limit: number): readonly PastRun[];
}

/** This function gives the median time of the runs that did not fail, or `null` with no such run. */
export function usualRunMs(runs: readonly PastRun[]): number | null {
  const times = runs.flatMap((run) => (run.failed || run.ranMs === null ? [] : [run.ranMs]));
  return times.length === 0 ? null : median(times);
}

/**
 * This function gives the runs that count, in their order, and at most `limit` of them. `wider` gives the usual time of
 * the wider runs. The function calls it only when a run failed and no run of the list ended well. With no usual time at
 * all, the median of the failed runs takes its place.
 */
export function countedRuns<T extends PastRun>(runs: readonly T[], limit: number, wider: () => number | null = () => null): T[] {
  if (!runs.some((run) => run.failed)) return runs.slice(0, limit);
  const times = runs.flatMap((run) => (run.ranMs === null ? [] : [run.ranMs]));
  const usualMs = usualRunMs(runs) ?? wider() ?? (times.length === 0 ? 0 : median(times));
  const early = (run: PastRun): boolean => run.failed && run.stopMb === 0 && run.ranMs !== null && run.ranMs * EARLY_DIVISOR < usualMs;
  const full = runs.filter((run) => !early(run)).slice(0, limit);
  if (full.length === 0) return [];
  const base = quantile(full.map((run) => run.peakMb), PEAK_RULE.quantile, "higher");
  return runs.filter((run) => !early(run) || run.peakMb >= base).slice(0, limit);
}

/** This function keeps the answer of a read, so each read of the store occurs at most one time for a prediction. */
function once<T>(read: () => T): () => T {
  let answer: { readonly value: T } | null = null;
  return () => (answer ??= { value: read() }).value;
}

/** This function gives the reads of the memory ladder from the past runs of a job. */
export function peakReads(reader: RunReader, key: JobKey | null): PeakReads {
  const wider = once(() => (key === null || key.repo === null ? null : (usualRunMs(reader.keyed("key", PEAK_RUNS * READ_FACTOR, false)) ?? usualRunMs(reader.keyed("repo", PEAK_RUNS * READ_FACTOR, false)))));
  const counted = (read: (limit: number) => readonly PastRun[], limit: number, factor = READ_FACTOR): PastRun[] => countedRuns(read(limit * factor), limit, wider);
  const ofScope = (scope: "key" | "repo"): PastRun[] => {
    if (key === null) return [];
    const same = key.kind === "push" || key.command === "" ? [] : counted((limit) => reader.keyed(scope, limit, true), PEAK_RUNS);
    return same.length > 0 ? same : counted((limit) => reader.keyed(scope, limit, false), PEAK_RUNS);
  };
  const rungs: Readonly<Record<StopRung, () => PastRun[]>> = {
    own: once(() => counted((limit) => reader.own(limit), PEAK_RUNS)),
    job: once(() => counted((limit) => reader.job(limit), PEAK_RUNS)),
    key: once(() => ofScope("key")),
    repo: once(() => ofScope("repo")),
  };
  return readsOf(rungs, {
    // The fit reads 500 runs, so a series of early failures does not fill it.
    sized: () => (key === null ? [] : counted((limit) => reader.sized(limit), FIT_RUNS, 1)),
    kind: () => (key === null ? [] : counted((limit) => reader.kind(limit), KIND_RUNS)),
  });
}

/**
 * This function gives the reads of the ladder of before these rules: each past run counts. The replay uses it to compare
 * the two.
 */
export function plainPeakReads(reader: RunReader, key: JobKey | null): PeakReads {
  return readsOf(
    {
      own: once(() => reader.own(PEAK_RUNS)),
      job: once(() => reader.job(PEAK_RUNS)),
      key: once(() => (key === null ? [] : reader.keyed("key", PEAK_RUNS, false))),
      repo: once(() => (key === null ? [] : reader.keyed("repo", PEAK_RUNS, false))),
    },
    { sized: () => (key === null ? [] : reader.sized(FIT_RUNS)), kind: () => (key === null ? [] : reader.kind(KIND_RUNS)) },
  );
}

/** This function gives the numbers that the ladder reads from the runs of its rungs. The limit stops come from the runs that count. */
function readsOf(rungs: Readonly<Record<StopRung, () => readonly PastRun[]>>, wide: { readonly sized: () => readonly PastRun[]; readonly kind: () => readonly PastRun[] }): PeakReads {
  const peaks = (runs: readonly PastRun[]): number[] => runs.map((run) => run.peakMb);
  return {
    own: () => peaks(rungs.own()),
    job: () => peaks(rungs.job()),
    key: () => peaks(rungs.key()),
    repo: () => peaks(rungs.repo()),
    sized: () => wide.sized().map((run) => ({ packages: run.packages ?? 0, peakMb: run.peakMb })),
    kind: () => peaks(wide.kind()),
    stops: (rung) => rungs[rung]().flatMap((run) => (run.stopMb > 0 ? [run.stopMb] : [])),
  };
}
