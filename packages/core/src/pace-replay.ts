/**
 * The walk-forward replay of the pace rule of the starts. A job with no stated `--starts` gets a budget from its past runs,
 * and the client pauses the job past `START_SLOW_FACTOR` times that budget. The replay gives, for each past lease, the budget
 * that the runs before it gave, and if the rule pauses the lease. `headroom report pace` shows the measures.
 *
 * - A lease with a high start rate is a storm. The level is the level of the alert `churn`. A pause of a storm is correct.
 * - A pause of each other lease is a false pause: the rule holds a job that did no harm.
 * - The added time of a pause is a model. The starts of the lease have an equal rate over its run. The job then waits for the
 *   allowance of `START_PACE_PER_MINUTE`.
 *
 * The replay is pure. The client gives the key of each lease, as for `replayLeases`.
 */

import type { DatabaseSync } from "node:sqlite";
import { quantile, wilson } from "@mark1russell7/rigor-statistics";
import { openDatabase } from "@mark1russell7/sqlite";
import { KIND_RUNS, PEAK_RUNS, type JobKey, type JobKind } from "./predict.ts";
import { START_PACE_PER_MINUTE, START_SLOW_FACTOR, startBudget, type StartBudget, type StartRung } from "./start-budget.ts";
import { averageRate } from "./spawn.ts";
import { keyedLeases, type KeyedLease } from "./store.ts";

/** The factors of the budget that the replay compares. `START_SLOW_FACTOR` is the factor of the rule. */
export const PACE_FACTORS: readonly number[] = [1, 1.5, START_SLOW_FACTOR, 3, 5];

/** The gate of the false pauses: the upper end of the 95% Wilson interval of their share of the leases. */
export const FALSE_PAUSE_GATE = 0.01;

/** One past lease with its starts. */
export interface StartRun extends KeyedLease {
  /** The processes that the job started. */
  readonly starts: number;
  /** The peak starts in one minute, or the average rate of a lease with no peak. */
  readonly peakPerMinute: number;
  /** True when the lease stated its budget with `--starts N`. The pace rule does not apply to it. */
  readonly stated: boolean;
}

/** This function reads the leases that ended with a count of their starts, in the order of their requests. It only reads. */
export function startRuns(db: DatabaseSync): StartRun[] {
  const counts = new Map(
    db
      .prepare(
        // A run that failed before its first child process does not count, as in the reads of the budget.
        `SELECT id, processes, peak_starts_per_min, start_budget FROM leases WHERE processes IS NOT NULL AND ended_at IS NOT NULL AND granted_at IS NOT NULL
           AND NOT (processes <= 1 AND (COALESCE(exit_code, 0) <> 0 OR signal IS NOT NULL))`,
      )
      .all()
      .map((row) => [String(row["id"]), row] as const),
  );
  return keyedLeases(db, 0).flatMap((lease): StartRun[] => {
    const row = counts.get(lease.id);
    if (row === undefined) return [];
    const starts = Number(row["processes"]);
    const peak = row["peak_starts_per_min"];
    const peakPerMinute = peak === null || peak === undefined ? averageRate(starts, (lease.endedAt ?? 0) - (lease.grantedAt ?? 0)) : Number(peak);
    return [{ ...lease, starts, peakPerMinute, stated: row["start_budget"] !== null && row["start_budget"] !== undefined }];
  });
}

/** This function reads the runs of `startRuns` from a store file. It opens the file read-only, so the report needs no daemon. */
export function readStartRuns(path: string): StartRun[] {
  const db = openDatabase(path, { readOnly: true, busyTimeoutMs: 2000 });
  try {
    return startRuns(db);
  } finally {
    db.close();
  }
}

/** One lease of the replay, with the budget at its request. */
export interface PaceRow {
  readonly id: string;
  readonly job: string;
  readonly holder: string;
  readonly kind: JobKind | null;
  readonly starts: number;
  readonly minutes: number;
  readonly storm: boolean;
  readonly budget: StartBudget;
}

/** The options of `replayPace`. */
export interface PaceReplayOptions {
  /** The start of the window. The runs before it only give the budgets. */
  readonly since: number;
  /** A lease with a peak rate above this number of starts a minute is a storm. */
  readonly stormPerMinute: number;
  readonly keyOf: (lease: StartRun) => JobKey | null;
}

/** The past runs of one name of the ladder, the oldest first. */
interface PastRun {
  readonly starts: number;
  readonly repo: string | null;
}

/** The text of the fields of a key that a rung matches. The store matches the same fields. */
function scopeText(key: JobKey, lock: boolean): string {
  return JSON.stringify([key.kind, key.repo, key.filter, key.warm, ...(lock ? [key.lock] : [])]);
}

/** This function gives the budget of each lease of the window that states none. A budget sees only the runs that ended before the request. */
export function replayPace(runs: readonly StartRun[], options: PaceReplayOptions): PaceRow[] {
  const past = new Map<string, PastRun[]>();
  const add = (name: string, run: PastRun): void => {
    const list = past.get(name);
    if (list === undefined) past.set(name, [run]);
    else list.push(run);
  };
  const last = (name: string, limit: number, repo: string | null = null): number[] => {
    const found: number[] = [];
    const list = past.get(name) ?? [];
    for (let at = list.length - 1; at >= 0 && found.length < limit; at -= 1) {
      const run = list[at] as PastRun;
      if (repo === null || run.repo === null || run.repo === repo) found.push(run.starts);
    }
    return found;
  };
  const names = (run: StartRun, key: JobKey | null) => ({
    own: `own ${JSON.stringify([run.job, run.holder])}`,
    job: `job ${run.job}`,
    ...(key === null ? {} : { key: `key ${scopeText(key, true)}`, repo: `repo ${scopeText(key, false)}`, kind: `kind ${key.kind}` }),
  });
  const ended = runs.map((run) => ({ run, key: options.keyOf(run) })).toSorted((a, b) => (a.run.endedAt ?? 0) - (b.run.endedAt ?? 0));
  const rows: PaceRow[] = [];
  let next = 0;
  for (const run of runs.toSorted((a, b) => a.requestedAt - b.requestedAt)) {
    while (next < ended.length && (ended[next]?.run.endedAt ?? 0) < run.requestedAt) {
      const { run: before, key } = ended[next++] as { run: StartRun; key: JobKey | null };
      for (const name of Object.values(names(before, key))) add(name, { starts: before.starts, repo: key?.repo ?? null });
    }
    if (run.requestedAt < options.since || run.stated) continue;
    const key = options.keyOf(run);
    const name = names(run, key);
    const repo = key?.repo ?? null;
    rows.push({
      id: run.id,
      job: run.job,
      holder: run.holder,
      kind: key?.kind ?? null,
      starts: run.starts,
      minutes: Math.max(0, (run.endedAt ?? 0) - (run.grantedAt ?? 0)) / 60_000,
      storm: run.peakPerMinute > options.stormPerMinute,
      budget: startBudget({
        own: () => last(name.own, PEAK_RUNS, repo),
        job: () => last(name.job, PEAK_RUNS, repo),
        key: () => (name.key === undefined ? [] : last(name.key, PEAK_RUNS)),
        repo: () => (name.repo === undefined ? [] : last(name.repo, PEAK_RUNS)),
        kind: () => (name.kind === undefined ? [] : last(name.kind, KIND_RUNS)),
      }),
    });
  }
  return rows;
}

/** This function gives the minutes that a pause at a limit adds to a lease. It gives 0 for a lease that stays in its limit. */
export function pauseMinutes(row: Pick<PaceRow, "starts" | "minutes">, limit: number, perMinute: number = START_PACE_PER_MINUTE): number {
  const over = row.starts - limit;
  return over <= 0 ? 0 : Math.max(0, over / perMinute - (row.minutes * over) / row.starts);
}

/** The measures of the pace rule at one factor. */
export interface PaceMeasures {
  /** The limit of a lease is this factor times its budget. */
  readonly factor: number;
  /** The leases with no stated budget. */
  readonly leases: number;
  /** The leases of them with a budget from past runs. The rule applies only to them. */
  readonly budgeted: number;
  readonly paused: number;
  readonly storms: number;
  /** The storms that the rule pauses. */
  readonly stormsPaused: number;
  readonly falsePauses: number;
  /** The part of the leases with a budget that get a false pause, or `null` with no such lease. */
  readonly falseShare: number | null;
  /** The upper end of the 95% Wilson interval of that part, or `null` with no such lease. */
  readonly falseHigh: number | null;
  /** The median of the minutes that a false pause adds, or `null` with no false pause. */
  readonly addedMinutesMedian: number | null;
  readonly addedMinutesMost: number | null;
  /** The false pauses by the rung that gave the budget. */
  readonly byRung: Readonly<Partial<Record<StartRung, number>>>;
}

/** This function gives the measures of the pace rule at a factor of the budget. */
export function paceMeasures(rows: readonly PaceRow[], factor: number): PaceMeasures {
  const budgeted = rows.filter((row) => row.budget.budget !== null);
  const limitOf = (row: PaceRow): number => factor * (row.budget.budget ?? 0);
  const paused = budgeted.filter((row) => row.starts > limitOf(row));
  const wrong = paused.filter((row) => !row.storm);
  const added = wrong.map((row) => pauseMinutes(row, limitOf(row)));
  const byRung: Partial<Record<StartRung, number>> = {};
  for (const row of wrong) byRung[row.budget.rung] = (byRung[row.budget.rung] ?? 0) + 1;
  return {
    factor,
    leases: rows.length,
    budgeted: budgeted.length,
    paused: paused.length,
    storms: rows.filter((row) => row.storm).length,
    stormsPaused: paused.length - wrong.length,
    falsePauses: wrong.length,
    falseShare: budgeted.length === 0 ? null : wrong.length / budgeted.length,
    falseHigh: budgeted.length === 0 ? null : wilson(wrong.length, budgeted.length).high,
    addedMinutesMedian: added.length === 0 ? null : quantile(added, 0.5),
    addedMinutesMost: added.length === 0 ? null : Math.max(...added),
    byRung,
  };
}

/** This function tells if a factor holds the gate of the false pauses. With no lease that has a budget, there is no read: `null`. */
export function holdsPaceGate(measures: PaceMeasures): boolean | null {
  return measures.falseHigh === null ? null : measures.falseHigh <= FALSE_PAUSE_GATE;
}
