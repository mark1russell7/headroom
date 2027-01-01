/**
 * `headroom report pool [--days 7] [--level 0.99] [--zone Europe/Zurich] [--json]` (h296): the walk-forward replay of the grant policy of the memory.
 *
 * The report opens the store read-only and does not write. The procedure `report.pool` of the daemon makes it in a worker
 * thread. With no daemon, the CLI process makes it. It replays the leases of each day of the window on the real broker,
 * under the rule of the holds and under the pooled policy. The tables of the peak ratios of a day come only from the leases that ended before that day.
 *
 * - The store keeps the use of each lease at each minute. When these measures cover most of the run time of the leases
 *   (`MEASURED_SHARE`), the gate of the measured use decides. A lease with no measure then uses its peak from the grant.
 * - An older history has only the peak of each lease. For it, the replay has two models of the use of a job. Ramp 0 is
 *   its peak from the grant. Ramp 1 is a straight line to its peak at its end. The gate must pass at each model.
 * - The gate of each model passes when the p90 of the waits goes down and the risk does not go up beyond its noise
 *   floor. The risk is the share of the minutes with a use over the budget. The intervals are cluster bootstraps over
 *   the hours of the window. The noise floor comes from an A/A run: the rule of the holds again, on a second grid of
 *   ticks. A rise under the margin of practical effect (`RISK_MARGIN`) is no result.
 * - The flip replays the pooled policy with each peak ratio of the tables at half its value: a margin that is too small.
 *   It shows that the gate can fail.
 * - A wait of 0 cannot go down. So a gate that fails only for this reason gives no verdict on the policy (`poolVerdict`).
 *   A policy that makes the wait longer still fails.
 *   The flip has the same rule.
 */

import { withErrorKind } from "@mark1russell7/otel-ts/error-kind";
import {
  HOLDS_POLICY,
  MEMORY_RESERVE_DEFAULT_MB,
  poolGate,
  POOLED_LEVEL,
  poolReplay,
  readPoolHistory,
  REPLAY_TICK_MS,
  measuredShare,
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

/** The part of the run time of the leases of the window with a measured use, from which the measured gate decides. */
export const MEASURED_SHARE = 0.9;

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
  /** The part of the run time of the leases of the window with a measured use, from 0 to 1. */
  readonly measuredShare: number;
  /** True when the gate of the measured use decides. False: the gates of the two models decide. */
  readonly measured: boolean;
  /** The gate of the pooled policy at each model of the use, and the gate of the measured use when a lease has a measure. */
  readonly gates: readonly PoolGate[];
  /** The gate of the flip at each model of the use: the ratios of the tables at `FLIP_SCALE` of their value. */
  readonly flips: readonly PoolGate[];
  /** True when each gate that decides passes, or `null` with no verdict (`poolVerdict`). */
  readonly passed: boolean | null;
  /** True when one gate of the flip that decides fails, or more. With no verdict of the flip, it is `null`. */
  readonly flipFailed: boolean | null;
}

/**
 * This function gives the verdict of the gates that decide: true when each one passes. It is `null` when each gate that
 * fails has nothing to gain. Such a gate has a p90 of 0 for the waits in both runs. It also holds the risk, and it has no
 * sign of longer waits (`waitsLonger`).
 */
export function poolVerdict(gates: readonly PoolGate[]): boolean | null {
  const failed = gates.filter((gate) => !gate.passed);
  if (failed.length === 0) return true;
  return failed.every((gate) => gate.holds.waitP90Min === 0 && gate.riskHeld && !waitsLonger(gate)) ? null : false;
}

/** This function tells if the policy of a gate can make the waits longer. It reads the p90, its interval and the jobs that do not start. */
function waitsLonger({ holds, policy, waitChange }: PoolGate): boolean {
  return policy.waitP90Min > holds.waitP90Min || waitChange.high > 0 || policy.notStarted > holds.notStarted;
}

/** This function gives the verdict of the gates and of their flips. Each one has its own verdict: the flip can see a risk in a window with no wait. */
export function poolVerdicts(gates: readonly PoolGate[], flips: readonly PoolGate[]): Pick<PoolReport, "passed" | "flipFailed"> {
  const flip = poolVerdict(flips);
  return { passed: poolVerdict(gates), flipFailed: flip === null ? null : !flip };
}

/**
 * This function gives the folds of a window. Each entry is the start of a day in the time zone `zone`, and the last entry
 * is the end of the window. The last day ends at `until`. When `until` is the start of a day, the last day is the day before it.
 * It throws a `RangeError` for a name that is not a time zone.
 */
export function dayFolds(until: number, days: number, zone: string): number[] {
  // The day of the last millisecond before the end. Thus a window that ends at a midnight does not get an empty day.
  const last = dateOf(until - 1, zone);
  if (last === undefined) throw withErrorKind(new RangeError(`${zone} is not a time zone: give an IANA name, for example Europe/Zurich`), "invalid");
  const folds = Array.from({ length: days }, (_, index) => {
    const day = addDays(last, index + 1 - days);
    const start = day === undefined ? undefined : firstInstantOf(Date.parse(day), zone);
    if (start === undefined) throw withErrorKind(new RangeError(`the window of ${days} days starts before the calendar`), "invalid");
    return start;
  });
  return [...folds, until];
}

/** One model of the use of a job in the replay: the measured use, or a ramp. */
interface UseModel {
  readonly ramp: number;
  readonly measured: boolean;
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
  const start = options.folds[0] ?? 0;
  const end = options.folds[options.folds.length - 1] ?? 0;
  const inWindow = leases.filter((lease) => lease.requestedAt >= start && lease.requestedAt < end);
  const share = measuredShare(inWindow);
  const run = (model: UseModel, policy: GrantPolicy, ratioScale = 1, tickMs = REPLAY_TICK_MS): PoolReplayRun =>
    poolReplay(leases, history.memory, { policy, ...model, reserveMb: options.reserveMb, folds: options.folds, ratioScale, tickMs });
  const gates: PoolGate[] = [];
  const flips: PoolGate[] = [];
  const models: UseModel[] = POOL_RAMPS.map((ramp) => ({ ramp, measured: false }));
  if (share > 0) models.push({ ramp: 0, measured: true });
  for (const model of models) {
    const holds = run(model, HOLDS_POLICY);
    const aa = run(model, HOLDS_POLICY, 1, AA_TICK_MS);
    const policy = run(model, pooled);
    // A gate compares the days that have a table of the peaks. With no lease on such a day, there is nothing to compare.
    if (!policy.waits.some((wait) => policy.trained[wait.fold] === true)) {
      throw withErrorKind(new RangeError(`The replay has no lease on a day with a table of peaks: ${inWindow.length} leases in the ${options.folds.length - 1} days of the window. Try a longer window, or wait for more ended leases.`), "invalid");
    }
    gates.push(poolGate(holds, policy, { runs: options.runs, aa }));
    flips.push(poolGate(holds, run(model, pooled, FLIP_SCALE), { runs: options.runs, aa }));
  }
  const measured = share >= MEASURED_SHARE;
  const decides = (gate: PoolGate): boolean => gate.measured === measured;
  return {
    folds: options.folds,
    reserveMb: options.reserveMb,
    level,
    leases: inWindow.length,
    samples: history.memory.filter((sample) => sample.at >= start && sample.at < end).length,
    measuredShare: share,
    measured,
    gates,
    flips,
    ...poolVerdicts(gates.filter(decides), flips.filter(decides)),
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
  const verdict = poolVerdict([gate]);
  return [
    `${name}, ${gate.measured ? "the measured use" : `ramp ${gate.ramp} (${gate.ramp === 0 ? "the peak from the grant" : "a straight line to the peak at the end"})`}: ${verdict === null ? "no verdict" : verdict ? "pass" : "fail"}`,
    `  wait p90: holds ${gate.holds.waitP90Min.toFixed(2)} min, policy ${gate.policy.waitP90Min.toFixed(2)} min, change ${signed(wait.estimate, 2)} min (${Math.round(wait.level * 100)}%: ${signed(wait.low, 2)} to ${signed(wait.high, 2)})${gate.waitDown ? "" : ": not down"}`,
    `  risk: holds ${points(gate.holds.risk)}%, policy ${points(gate.policy.risk)}%, change ${signed(risk.estimate * 100, 2)} points (${signed(risk.low * 100, 2)} to ${signed(risk.high * 100, 2)}), noise floor ${points(gate.riskFloor)} points (A/A)${gate.riskHeld ? "" : ": over the floor"}`,
    `  no reserve left: holds ${points(gate.holds.riskNoReserve)}%, policy ${points(gate.policy.riskNoReserve)}%. Not started in the drain: holds ${points(gate.holds.notStarted)}%, policy ${points(gate.policy.notStarted)}%.`,
  ];
}

/** The text of a gate that fails only because the waits are 0. */
const NO_VERDICT = "no verdict, because the p90 of the waits is 0 in both runs of each gate that does not pass, and cannot go down";

/** This function gives the lines of the report. */
export function poolReportLines(report: PoolReport): string[] {
  const scored = report.gates[0]?.scoredFolds.length ?? 0;
  const days = report.folds.length - 1;
  return [
    `The replay of the grant policy (h296): ${report.leases} leases and ${report.samples} memory samples in ${days} days, ${scored} days with tables, reserve ${report.reserveMb} MB, pooled p${Math.round(report.level * 1000) / 10}.`,
    ...report.gates.flatMap((gate) => gateLines(gate, "Pooled")),
    ...report.flips.flatMap((gate) => gateLines(gate, `Flip (ratios x ${FLIP_SCALE})`)),
    `The measured use covers ${Math.round(report.measuredShare * 100)}% of the run time of the leases, so ${report.measured ? "its gate decides" : "the gates of the two models decide"}.`,
    `Gate: ${report.passed === null ? NO_VERDICT : report.passed ? (report.measured ? "pass" : "pass at each model") : "fail"}. Flip: ${report.flipFailed === null ? NO_VERDICT : report.flipFailed ? "the gate fails, as it must" : "the gate passes: it cannot see a margin that is too small"}.`,
  ];
}
