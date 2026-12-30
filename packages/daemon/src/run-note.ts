/**
 * The notes of one `headroom run` for its report (`--report <file>`). The run sets each fact at the step that knows it, and
 * the end of the run writes the file. The form of the report is `RunReport` of the core package.
 */

import { writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { RUN_REPORT_VERSION, type RunOutcome, type RunReport } from "@headroom/core";
import { isNetworkError, isRestartError } from "./client.ts";

/** The facts of a report that a step of the run sets. */
export type RunFacts = Omit<RunReport, "version" | "exitCode">;

/** The exit code of a run with a wrong option. */
const USAGE_CODE = 2;

/** This function gives the outcome of a run that an error ended. A daemon that is away or starts again is not a refusal. */
export function outcomeOfError(error: unknown): RunOutcome {
  return isNetworkError(error) || isRestartError(error) ? "unavailable" : "refused";
}

/** The notes of one run. */
export class RunNote {
  #file: string | null = null;
  #facts: Partial<RunFacts> = {};

  /** This method sets the file of the report. With no file, the end of the run writes nothing. */
  open(file: string | undefined): void {
    this.#file = file === undefined ? null : resolve(file);
  }

  /** This method adds facts. A later fact replaces an earlier one with the same name. */
  set(facts: Partial<RunFacts>): void {
    this.#facts = { ...this.#facts, ...facts };
  }

  /** This method adds the outcome of an error. An outcome that a step of the run set before stays. */
  fail(outcome: RunOutcome, reason: string): void {
    if (this.#facts.outcome === undefined) this.set({ outcome, reason });
  }

  /** This method gives the report for an exit code. A run that ended with no outcome did not start its command. */
  report(exitCode: number): RunReport {
    return {
      version: RUN_REPORT_VERSION,
      outcome: exitCode === USAGE_CODE ? "invalid" : "refused",
      exitCode,
      lease: null,
      reason: null,
      kind: null,
      rung: null,
      runs: null,
      predictedMb: null,
      predictedLowMb: null,
      predictedHighMb: null,
      leaseMb: null,
      peakMb: null,
      waitMs: null,
      stop: null,
      ...this.#facts,
    };
  }

  /**
   * This method writes the report of a run that something stops with no time for an answer, for example SIGKILL, or
   * `taskkill /F` on Windows. The run writes it before its command starts, and the end of the run replaces it.
   */
  begin(exitCode: number): void {
    // A file that this method cannot write gives its line at the end of the run.
    this.#save({ ...this.report(exitCode), stop: "signal" }, () => undefined);
  }

  /** This method writes the report. A file that it cannot write gives one line with `say`, and the run keeps its exit code. */
  write(exitCode: number, say: (line: string) => void): void {
    this.#save(this.report(exitCode), say);
  }

  #save(report: RunReport, say: (line: string) => void): void {
    if (this.#file === null) return;
    try {
      writeFileSync(this.#file, `${JSON.stringify(report)}\n`);
    } catch (error) {
      say(`headroom: the report of the run failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
}
