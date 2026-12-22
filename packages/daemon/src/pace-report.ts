/**
 * `headroom report pace [--days 7] [--json]`: the measure of the pace rule of the starts. A job with no `--starts` pauses past
 * 2 times its budget from its past runs. The report replays the past leases, and gives the false pauses of the rule.
 *
 * The procedure `report.pace` of the daemon makes the report in a worker thread. With no daemon, the CLI process makes it.
 * The report opens the store read-only and does not write.
 */

import { DatabaseSync } from "node:sqlite";
import {
  DEFAULT_ALERT_RULES,
  FALSE_PAUSE_GATE,
  holdsPaceGate,
  PACE_FACTORS,
  paceMeasures,
  replayPace,
  START_PACE_PER_MINUTE,
  START_SLOW_FACTOR,
  startRuns,
  type PaceMeasures,
  type StartRun,
} from "@headroom/core";
import { replayKey } from "./lease-report.ts";

/** The usage of the report. */
export const PACE_REPORT_USAGE = "headroom report pace [--days 7] [--json]";

/** The largest false pauses that the report names. */
const PACE_REPORT_ROWS = 10;

/** One false pause of the rule at its factor. */
export interface FalsePause {
  readonly job: string;
  readonly holder: string;
  readonly starts: number;
  readonly budget: number;
  readonly rung: string;
}

/** The report of the pace rule. */
export interface PaceReport {
  readonly since: number;
  readonly until: number;
  /** The level of a storm, in starts a minute: the level of the alert `churn`. */
  readonly stormPerMinute: number;
  /** The measures at the factor of the rule. */
  readonly current: PaceMeasures;
  /** The measures at each factor, the rule included. */
  readonly factors: readonly PaceMeasures[];
  /** The false pauses of the rule with the most starts over the budget. */
  readonly largest: readonly FalsePause[];
  /** True when the rule holds the gate of the false pauses. `null`: no lease has a budget, so there is no read. */
  readonly passed: boolean | null;
}

/** This function makes the report from the leases of the store. */
export function paceReport(runs: readonly StartRun[], days: number, until: number, stormPerMinute: number = DEFAULT_ALERT_RULES.churnPerMinute): PaceReport {
  const since = until - days * 86_400_000;
  const rows = replayPace(runs.filter((run) => run.requestedAt <= until), { since, stormPerMinute, keyOf: replayKey });
  const factors = PACE_FACTORS.map((factor) => paceMeasures(rows, factor));
  const current = paceMeasures(rows, START_SLOW_FACTOR);
  const largest = rows
    .flatMap((row) => (row.storm || row.budget.budget === null || row.starts <= START_SLOW_FACTOR * row.budget.budget ? [] : [{ job: row.job, holder: row.holder, starts: row.starts, budget: row.budget.budget, rung: row.budget.rung }]))
    .toSorted((a, b) => b.starts / b.budget - a.starts / a.budget)
    .slice(0, PACE_REPORT_ROWS);
  return { since, until, stormPerMinute, current, factors, largest, passed: holdsPaceGate(current) };
}

/** This function reads the report from a store file. It opens the file read-only. */
export function readPaceReport(path: string, days: number, until: number): PaceReport {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    return paceReport(startRuns(db), days, until);
  } finally {
    db.close();
  }
}

/** This function gives a share as a percent with two decimals, or `no read`. */
function percent(value: number | null): string {
  return value === null ? "no read" : `${(value * 100).toFixed(2)}%`;
}

/** This function gives the text of the report. */
export function paceReportLines(report: PaceReport): string[] {
  const { current } = report;
  const day = (ms: number): string => new Date(ms).toISOString().slice(0, 16).replace("T", " ");
  const minutes = (value: number | null): string => (value === null ? "no read" : `${value.toFixed(1)} min`);
  const verdict = report.passed === null ? "no read: no lease has a budget from past runs" : report.passed ? "pass" : "FAIL";
  return [
    `headroom report pace: ${day(report.since)} to ${day(report.until)} UTC, ${current.leases} leases with no --starts, ${current.budgeted} with a budget from past runs.`,
    `A job with no --starts pauses past ${START_SLOW_FACTOR} times its budget, and then starts ${START_PACE_PER_MINUTE} processes a minute.`,
    `A lease above ${report.stormPerMinute} starts a minute is a storm. A pause of each other lease is a false pause.`,
    ...report.factors.map(
      (each) =>
        `  ${each.factor}x${each.factor === START_SLOW_FACTOR ? " (the rule)" : ""}: ${each.falsePauses} false ${each.falsePauses === 1 ? "pause" : "pauses"} (${percent(each.falseShare)}, at most ${percent(each.falseHigh)}), ` +
        `${each.stormsPaused} of ${each.storms} storms paused, a false pause adds ${minutes(each.addedMinutesMedian)} (median), ${minutes(each.addedMinutesMost)} (most)`,
    ),
    ...(report.largest.length === 0 ? [] : ["The largest false pauses of the rule:"]),
    ...report.largest.map((each) => `  ${each.job.slice(0, 60)} (${each.holder.slice(0, 20)}): ${each.starts} starts, budget ${each.budget} (${each.rung})`),
    `Gate: ${verdict}. The upper end of the 95% interval of the false pauses must be ${percent(FALSE_PAUSE_GATE)} or less.`,
  ];
}
