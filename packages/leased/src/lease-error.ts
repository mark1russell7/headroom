/**
 * The typed error of a job that got no lease, or that headroom stopped. Without it, the result of the procedure looks like
 * a failure of the job. For example, a test run with a refused lease gives one failed test, but no test started.
 */

import type { RunReport } from "@headroom/core";
import { withErrorKind, type CommonErrorKind } from "@mark1russell7/otel-ts/error-kind";

/**
 * The codes of a lease error:
 * - `LEASE_REFUSED`: headroom or a person refused the job.
 * - `LEASE_WAIT_ENDED`: the wait ended before the grant.
 * - `LEASE_UNAVAILABLE`: no daemon answers, or this computer cannot start headroom or write its report.
 * - `LEASE_INVALID`: headroom refused an option of the middleware.
 * - `LEASE_STOPPED`: headroom stopped the job at its memory limit or at the end of its loan.
 * - `LEASE_CUT`: a signal stopped the job before its end, for example at the time limit of the input.
 * - `LEASE_NOT_TAKEN`: the procedure has a resource model, and no report tells that its command started under a lease.
 */
export const LEASE_ERROR_CODES = ["LEASE_REFUSED", "LEASE_WAIT_ENDED", "LEASE_UNAVAILABLE", "LEASE_INVALID", "LEASE_STOPPED", "LEASE_CUT", "LEASE_NOT_TAKEN"] as const;

/** One code of a lease error. */
export type LeaseErrorCode = (typeof LEASE_ERROR_CODES)[number];

/** The kind of each code, and if a later call can succeed. */
const CODES: Readonly<Record<LeaseErrorCode, { readonly kind: CommonErrorKind; readonly retryable: boolean }>> = {
  LEASE_REFUSED: { kind: "refused", retryable: false },
  LEASE_WAIT_ENDED: { kind: "timeout", retryable: true },
  LEASE_UNAVAILABLE: { kind: "unavailable", retryable: true },
  LEASE_INVALID: { kind: "invalid", retryable: false },
  LEASE_STOPPED: { kind: "exhausted", retryable: false },
  LEASE_CUT: { kind: "aborted", retryable: false },
  LEASE_NOT_TAKEN: { kind: "bug", retryable: false },
};

/** The error of a job with no lease. `code` and `retryable` cross HTTP. */
export class LeaseError extends Error {
  override readonly name = "LeaseError";
  readonly code: LeaseErrorCode;
  readonly retryable: boolean;
  /** The procedure of the job, for example `vitest.run`. */
  readonly procedure: string;
  /** The report of `headroom run`, or `null` for a run that wrote none. */
  readonly report: RunReport | null;

  constructor(code: LeaseErrorCode, procedure: string, why: string, report: RunReport | null = null, cause?: unknown) {
    super(`${procedure}: ${why}`, cause === undefined ? undefined : { cause });
    this.code = code;
    this.retryable = CODES[code].retryable;
    this.procedure = procedure;
    this.report = report;
    withErrorKind(this, CODES[code].kind);
  }
}

/** This function gives the error of a report, or `undefined` for a job that ran to its own end. */
export function leaseErrorOf(procedure: string, report: RunReport, cause?: unknown): LeaseError | undefined {
  const why = report.reason === null ? "" : `: ${report.reason}`;
  const error = (code: LeaseErrorCode, text: string): LeaseError => new LeaseError(code, procedure, text, report, cause);
  switch (report.outcome) {
    case "refused":
      return error("LEASE_REFUSED", `headroom refused the job, and its command did not start${why}`);
    case "wait-ended":
      return error("LEASE_WAIT_ENDED", `the wait for the lease ended, and the command did not start${why}`);
    case "unavailable":
      return error("LEASE_UNAVAILABLE", `no lease is available, and the command did not start${why}`);
    case "invalid":
      return error("LEASE_INVALID", `headroom refused an option of the lease, and the command did not start${why}`);
    case "ran":
    case "no-lease":
      if (report.stop === "memory-limit") return error("LEASE_STOPPED", `headroom stopped the job at its memory limit (the peak was ${report.peakMb ?? "unknown"} MB)`);
      if (report.stop === "loan") return error("LEASE_STOPPED", "headroom stopped the job at the end of its loan");
      return report.stop === "signal" ? error("LEASE_CUT", "a signal stopped the job before its end, for example at the time limit of the input") : undefined;
  }
}
