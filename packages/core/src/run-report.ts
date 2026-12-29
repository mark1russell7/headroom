/**
 * The report of one `headroom run`: the outcome of its lease as data. `headroom run --report <file>` writes it at the end.
 *
 * The exit code of a run cannot tell the outcome. The code 75 of a wait that ended can also be the code of the job. A
 * program that starts jobs, for example a layer of typed procedures, reads the report and no text of the output.
 */

import { isRecord, numberOf, textOf } from "@mark1russell7/optional/read";

/** The version of the form of a report. */
export const RUN_REPORT_VERSION = 1;

/**
 * The outcomes of a run:
 * - `ran`: the command ran under a lease.
 * - `no-lease`: the command ran with no lease, because no daemon answered.
 * - `refused`: the command did not start, because headroom or a person refused it.
 * - `wait-ended`: the command did not start, because its wait ended before the grant.
 * - `unavailable`: the command did not start, because no daemon answered and the run needs a lease.
 * - `invalid`: the command did not start, because an option of the run is wrong.
 */
export const RUN_OUTCOMES = ["ran", "no-lease", "refused", "wait-ended", "unavailable", "invalid"] as const;

/** One outcome of a run. */
export type RunOutcome = (typeof RUN_OUTCOMES)[number];

/** The causes for which headroom stopped a command before its end. */
export const RUN_STOPS = ["memory-limit", "loan", "signal"] as const;

/** One cause of a stop. */
export type RunStop = (typeof RUN_STOPS)[number];

/** The report of one run. A field with `null` has no value: for example, a run that did not start has no peak. */
export interface RunReport {
  readonly version: typeof RUN_REPORT_VERSION;
  readonly outcome: RunOutcome;
  /** The exit code of `headroom run`. */
  readonly exitCode: number;
  /** The ID of the lease. */
  readonly lease: string | null;
  /** Why the command did not start. */
  readonly reason: string | null;
  /** The kind in the key of the job. */
  readonly kind: string | null;
  /** The rung of the ladder that gave the amount of `--mem auto`. */
  readonly rung: string | null;
  /** The count of the runs that gave the amount. */
  readonly runs: number | null;
  /** The amount in MB that the past runs gave, or `null` when no past run gave one. */
  readonly predictedMb: number | null;
  /** The low end of the interval of the next peak in MB, or `null` with no prediction. */
  readonly predictedLowMb: number | null;
  /** The high end of that interval in MB, or `null` with no prediction. */
  readonly predictedHighMb: number | null;
  /** The memory of the lease in MB. */
  readonly leaseMb: number | null;
  /** The highest memory of the job in MB. */
  readonly peakMb: number | null;
  /** The time from the request to the grant, in milliseconds. */
  readonly waitMs: number | null;
  readonly stop: RunStop | null;
}

/** This function reads the text of a report. It gives `null` for a text that is no report of this version. Each text has no space at its ends, and a blank text is `null`. */
export function parseRunReport(text: string): RunReport | null {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return null;
  }
  if (!isRecord(value) || value["version"] !== RUN_REPORT_VERSION) return null;
  const outcome = RUN_OUTCOMES.find((each) => each === value["outcome"]);
  const exitCode = numberOf(value, "exitCode");
  if (outcome === undefined || exitCode === undefined) return null;
  return {
    version: RUN_REPORT_VERSION,
    outcome,
    exitCode,
    lease: textOf(value, "lease") ?? null,
    reason: textOf(value, "reason") ?? null,
    kind: textOf(value, "kind") ?? null,
    rung: textOf(value, "rung") ?? null,
    runs: numberOf(value, "runs") ?? null,
    predictedMb: numberOf(value, "predictedMb") ?? null,
    predictedLowMb: numberOf(value, "predictedLowMb") ?? null,
    predictedHighMb: numberOf(value, "predictedHighMb") ?? null,
    leaseMb: numberOf(value, "leaseMb") ?? null,
    peakMb: numberOf(value, "peakMb") ?? null,
    waitMs: numberOf(value, "waitMs") ?? null,
    stop: RUN_STOPS.find((each) => each === value["stop"]) ?? null,
  };
}
