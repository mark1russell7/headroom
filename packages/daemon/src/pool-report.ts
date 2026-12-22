/**
 * `headroom report pool [--days 7] [--level 0.99] [--zone Europe/Zurich] [--json]` (h296): the walk-forward replay of the grant policy of the memory.
 *
 * The report opens the store read-only in the CLI process. Thus it does not need the daemon, and it does not write. It
 * replays the leases of each day of the window on the real broker, under the rule of the holds and under the pooled
 * policy. The tables of the peak ratios of a day come only from the leases that ended before that day.
 *
 * - The store keeps the peak of each lease, not its use at each minute. Thus the replay has two models of the use of a
 *   job. Ramp 0 is its peak from the grant. Ramp 1 is a straight line to its peak at its end.
 * - The gate of each model passes when the p90 of the waits goes down and the risk does not go up beyond its noise
 *   floor. The risk is the share of the minutes with a use over the budget. The intervals are cluster bootstraps over
 *   the hours of the window. The noise floor comes from an A/A run: the rule of the holds again, on a second grid of
 *   ticks. A rise under the margin of practical effect (`RISK_MARGIN`) is no result.
 * - The flip replays the pooled policy with each peak ratio of the tables at half its value: a margin that is too small.
 *   It shows that the gate can fail.
 */

import {
  HOLDS_POLICY,
  MEMORY_RESERVE_DEFAULT_MB,
  poolGate,
  POOLED_LEVEL,
  poolReplay,
  readPoolHistory,
  REPLAY_TICK_MS,
  type GrantPolicy,
  type PoolGate,
  type PoolHistory,
  type PoolReplayRun,
} from "@headroom/core";
import { addDays, dateOf, firstInstantOf } from "@mark1russell7/algebra/clock";
import { kindOf } from "./job-key.ts";

/** The usage of the report. */
export const POOL_REPORT_USAGE = "headroom report pool [--days 7] [--level 0.99] [--zone Europe/Zurich] [--json]";

/** The two models of the use of a job over its run. Ramp 0 is its peak from the grant. Ramp 1 is a straight line to its peak. */
export const POOL_RAMPS: readonly number[] = [0, 1];

/** The factor of the peak ratios of the flip: a margin that is too small. */
export const FLIP_SCALE = 0.5;

/** The tick of the A/A run, in ms: a second grid of ticks for the rule of the holds. */
export const AA_TICK_MS = 14_000;

/** The report of the replay of the grant policy (h296). */
export interface PoolReport {
  /** The start of each day of the window, and the end of the window as the last entry. */
  readonly folds: readonly number[];
  readonly reserveMb: number;
  readonly level: number;
  /** The count of the leases and of the memory samples in the window. */
  readonly leases: number;
  readonly samples: number;
  /** The gate of the pooled policy at each model of the use. */
  readonly gates: readonly PoolGate[];
  /** The gate of the flip at each model of the use: the ratios of the tables at `FLIP_SCALE` of their value. */
  readonly flips: readonly PoolGate[];
  /** True when the gate passes at each model. */
  readonly passed: boolean;
  /** True when the gate of the flip fails at one model or more. */
  readonly flipFailed: boolean;
}

/**
 * This function gives the folds of a window. Each entry is the start of a day in the time zone `zone`, and the last entry
 * is the end of the window. The last day ends at `until`. When `until` is the start of a day, the last day is the day before it.
 * It throws a `RangeError` for a name that is not a time zone.
 */
export function dayFolds(until: number, days: number, zone: string): number[] {
  // The day of the last millisecond before the end. Thus a window that ends at a midnight does not get an empty day.
  const last = dateOf(until - 1, zone);
  if (last === undefined) throw new RangeError(`${zone} is not a time zone: give an IANA name, for example Europe/Zurich`);
  const folds = Array.from({ length: days }, (_, index) => {
    const day = addDays(last, index + 1 - days);
    const start = day === undefined ? undefined : firstInstantOf(Date.parse(day), zone);
    if (start === undefined) throw new RangeError(`the window of ${days} days starts before the calendar`);
    return start;
  });
  return [...folds, until];
}

/** The options of the report. */
export interface PoolReportOptions {
  readonly folds: readonly number[];
  readonly reserveMb: number;
  readonly level?: number | undefined;
  /** The count of the bootstrap runs of each interval. The default is 2000. */
  readonly runs?: number | undefined;
}

/**
 * This function gives the report of a history. A lease with no key gets the kind of its job text, from the mapper of the
 * client (`kindOf`).
 */
export function poolReport(history: PoolHistory, options: PoolReportOptions): PoolReport {
  const leases = history.leases.map((lease) => (lease.kind === null ? { ...lease, kind: kindOf(lease.job) } : lease));
  const level = options.level ?? POOLED_LEVEL;
  const pooled: GrantPolicy = { mode: "pooled", level };
  const run = (ramp: number, policy: GrantPolicy, ratioScale = 1, tickMs = REPLAY_TICK_MS): PoolReplayRun =>
    poolReplay(leases, history.memory, { policy, ramp, reserveMb: options.reserveMb, folds: options.folds, ratioScale, tickMs });
  const gates: PoolGate[] = [];
  const flips: PoolGate[] = [];
  for (const ramp of POOL_RAMPS) {
    const holds = run(ramp, HOLDS_POLICY);
    const aa = run(ramp, HOLDS_POLICY, 1, AA_TICK_MS);
    gates.push(poolGate(holds, run(ramp, pooled), { runs: options.runs, aa }));
    flips.push(poolGate(holds, run(ramp, pooled, FLIP_SCALE), { runs: options.runs, aa }));
  }
  const start = options.folds[0] ?? 0;
  const end = options.folds[options.folds.length - 1] ?? 0;
  return {
    folds: options.folds,
    reserveMb: options.reserveMb,
    level,
    leases: leases.filter((lease) => lease.requestedAt >= start && lease.requestedAt < end).length,
    samples: history.memory.filter((sample) => sample.at >= start && sample.at < end).length,
    gates,
    flips,
    passed: gates.every((gate) => gate.passed),
    flipFailed: flips.some((gate) => !gate.passed),
  };
}

/** This function reads the report from a store file. It opens the file read-only. The days are the days of the time zone `zone`. */
export function readPoolReport(path: string, days: number, until: number, zone: string, level: number = POOLED_LEVEL): PoolReport {
  const { history, reserveMb } = readPoolHistory(path, until);
  return poolReport(history, { folds: dayFolds(until, days, zone), reserveMb: reserveMb ?? MEMORY_RESERVE_DEFAULT_MB, level });
}

/** This function gives a number with a fixed count of decimals and its sign. */
function signed(value: number, digits: number): string {
  return `${value >= 0 ? "+" : ""}${value.toFixed(digits)}`;
}

/** This function gives a share as percent points with two decimals. */
function points(value: number): string {
  return (value * 100).toFixed(2);
}

/** This function gives the lines of one gate. */
function gateLines(gate: PoolGate, name: string): string[] {
  const wait = gate.waitChange;
  const risk = gate.riskChange;
  return [
    `${name}, ramp ${gate.ramp} (${gate.ramp === 0 ? "the peak from the grant" : "a straight line to the peak at the end"}): ${gate.passed ? "pass" : "fail"}`,
    `  wait p90: holds ${gate.holds.waitP90Min.toFixed(2)} min, policy ${gate.policy.waitP90Min.toFixed(2)} min, change ${signed(wait.estimate, 2)} min (${Math.round(wait.level * 100)}%: ${signed(wait.low, 2)} to ${signed(wait.high, 2)})${gate.waitDown ? "" : ": not down"}`,
    `  risk: holds ${points(gate.holds.risk)}%, policy ${points(gate.policy.risk)}%, change ${signed(risk.estimate * 100, 2)} points (${signed(risk.low * 100, 2)} to ${signed(risk.high * 100, 2)}), noise floor ${points(gate.riskFloor)} points (A/A)${gate.riskHeld ? "" : ": over the floor"}`,
    `  no reserve left: holds ${points(gate.holds.riskNoReserve)}%, policy ${points(gate.policy.riskNoReserve)}%. Not started in the drain: holds ${points(gate.holds.notStarted)}%, policy ${points(gate.policy.notStarted)}%.`,
  ];
}

/** This function gives the lines of the report. */
export function poolReportLines(report: PoolReport): string[] {
  const scored = report.gates[0]?.scoredFolds.length ?? 0;
  const days = report.folds.length - 1;
  return [
    `The replay of the grant policy (h296): ${report.leases} leases and ${report.samples} memory samples in ${days} days, ${scored} days with tables, reserve ${report.reserveMb} MB, pooled p${Math.round(report.level * 1000) / 10}.`,
    ...report.gates.flatMap((gate) => gateLines(gate, "Pooled")),
    ...report.flips.flatMap((gate) => gateLines(gate, `Flip (ratios x ${FLIP_SCALE})`)),
    `Gate: ${report.passed ? "pass at each model" : "fail"}. Flip: ${report.flipFailed ? "the gate fails, as it must" : "the gate passes: it cannot see a margin that is too small"}.`,
  ];
}
