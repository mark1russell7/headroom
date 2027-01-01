/**
 * The daily disk report of the daemon (H72).
 *
 * A report names the writer of a drive only against an earlier report. With no schedule, the growth of a day had a name
 * only when a person started the command two times. Thus the daemon starts a report 24 hours after the last one.
 *
 * - On Windows, it is the quick report, and the change journal names the other folders. Other systems have no such journal, so
 *   there it is the full report, which has a place for each folder.
 * - The report runs in a child process, so the tick of the daemon does not wait.
 * - The child has the guard of the worktree walks (`walk-guard.ts`). It waits for the end of a memory hold and takes the slot
 *   `files`, so it does not run beside another walk. A run that the guard stopped starts again after one hour.
 * - A report of a person counts too, so the next run starts 24 hours after it.
 * - When a drive lost 1 GB or more and its places name less than the target, the daemon gives the note `disk:unnamed:<drive>`.
 * - Each run has a span, a count by outcome and a line of the log.
 */

import { spawn } from "node:child_process";
import { COMMAND_FAILED, diskSize, faultOf, ownStartPath, SYSTEM_CALL, type Alert } from "@headroom/core";
import { errorMessage } from "@mark1russell7/text";
import { metrics, trace, type Counter, type Meter } from "@opentelemetry/api";
import { changeLines, NAMED_TARGET, namedRatio, type DriveChange, type ReportChange } from "./disk-change.ts";
import type { DiskReport } from "./disk-report.ts";
import { failOutcome, SERVICE_NAME } from "./spans.ts";
import { WALK_NOT_STARTED } from "./worktree-cli.ts";

/** The time between two reports. */
export const DISK_REPORT_EVERY_MS: number = 24 * 3_600_000;
/** The least time between two starts of the report, for a run that wrote no report. */
export const DISK_REPORT_RETRY_MS = 3_600_000;
/** The least loss of a drive that needs a name, in MB. */
export const UNNAMED_LOSS_MB = 1024;
/** The span of a run of the daily report. */
export const DISK_REPORT_SPAN = "disk report";
/** The runs of the daily report, with the attribute `headroom.disk.report.outcome`. */
export const DISK_REPORT_RUNS_METRIC = "headroom.disk.report.runs";
export const DISK_REPORT_OUTCOME_ATTRIBUTE = "headroom.disk.report.outcome";

/** The time that a note of a drive stays active: until a short time after the next daily report. */
const NOTE_MS = 25 * 3_600_000;

/** The outcome of a run: a new report, a wait for memory or for the slot that was too long, or no new report. */
export type DiskReportOutcome = "written" | "held" | "failed";

/** The options of the schedule. The tests replace each one. */
export interface DiskReportScheduleOptions {
  /** This function reads the saved report, or gives `null`. */
  readonly report: () => Pick<DiskReport, "at" | "summary"> | null;
  /** This function starts the report, and gives its exit code. */
  readonly launch: () => Promise<number | null>;
  readonly note: (alert: Omit<Alert, "since">, forMs: number) => void;
  readonly endNote: (id: string) => void;
  readonly log: (line: string) => void;
  readonly now?: (() => number) | undefined;
  readonly meter?: Meter | undefined;
}

/** This function gives the id of the note of a drive whose growth has no name. */
export const unnamedNoteId = (mount: string): string => `disk:unnamed:${mount}`;

/** This function gives the note of a drive that lost space with no name for the target part of it, or `null`. */
export function unnamedNote(drive: DriveChange, since: string): Omit<Alert, "since"> | null {
  const ratio = namedRatio(drive);
  if (drive.lostMb < UNNAMED_LOSS_MB || ratio === null || ratio >= NAMED_TARGET) return null;
  return {
    id: unnamedNoteId(drive.mount),
    kind: "disk",
    subject: drive.mount,
    pid: null,
    mb: Math.round(drive.unexplainedMb),
    message: `Drive ${drive.mount} lost ${diskSize(drive.lostMb)} since ${since.slice(0, 16).replace("T", " ")} UTC, and the disk report names only ${Math.floor(ratio * 100)} % of the growth. Run headroom disk report --deep to find the folder.`,
  };
}

/** The schedule of the daily report. `tick()` starts a run when one is due. */
export class DiskReportSchedule {
  readonly #options: DiskReportScheduleOptions;
  readonly #now: () => number;
  readonly #runs: Counter;
  /** The start of the last run of this daemon, or `null`. */
  #startedAt: number | null = null;
  #running: Promise<DiskReportOutcome> | null = null;

  constructor(options: DiskReportScheduleOptions) {
    this.#options = options;
    this.#now = options.now ?? Date.now;
    this.#runs = (options.meter ?? metrics.getMeter(SERVICE_NAME)).createCounter(DISK_REPORT_RUNS_METRIC, { description: "The runs of the daily disk report by outcome", unit: "{run}" });
  }

  /** This function tells if a report is due: no report, or a report of 24 hours or more. */
  due(now: number): boolean {
    if (this.#startedAt !== null && now - this.#startedAt < DISK_REPORT_RETRY_MS) return false;
    return now - this.#reportAt() >= DISK_REPORT_EVERY_MS;
  }

  /** This function starts a run when one is due and none runs. It gives the outcome of the run, or `null` with no run. It does not reject. */
  tick(): Promise<DiskReportOutcome> | null {
    if (this.#running !== null || !this.due(this.#now())) return null;
    this.#startedAt = this.#now();
    this.#options.log("The daily disk report starts.");
    this.#running = this.#run().finally(() => {
      this.#running = null;
    });
    return this.#running;
  }

  /** This function gives the time of the saved report, or 0 with no report. */
  #reportAt(): number {
    const at = Date.parse(this.#options.report()?.at ?? "");
    return Number.isFinite(at) ? at : 0;
  }

  #run(): Promise<DiskReportOutcome> {
    const before = this.#reportAt();
    return trace.getTracer(SERVICE_NAME).startActiveSpan(DISK_REPORT_SPAN, { root: true }, async (span) => {
      let outcome: DiskReportOutcome = "failed";
      let problem = "";
      let fault = COMMAND_FAILED;
      try {
        const code = await this.#options.launch();
        if (code === WALK_NOT_STARTED) outcome = "held";
        else if (this.#reportAt() > before) outcome = "written";
        else problem = `it ended with code ${code ?? "unknown"} and wrote no report`;
      } catch (error) {
        problem = errorMessage(error);
        fault = faultOf(error) ?? SYSTEM_CALL;
      }
      if (outcome === "failed") failOutcome(span, fault, problem);
      span.setAttribute(DISK_REPORT_OUTCOME_ATTRIBUTE, outcome);
      this.#runs.add(1, { [DISK_REPORT_OUTCOME_ATTRIBUTE]: outcome });
      if (outcome === "written") this.#tell(this.#options.report()?.summary.change);
      else this.#options.log(outcome === "held" ? "The daily disk report waited too long for memory or for the slot files. The next try is in 1 hour." : `The daily disk report failed: ${problem}. The next try is in 1 hour.`);
      span.end();
      return outcome;
    });
  }

  /** This function writes the growth of each drive to the log, and starts or ends the note of each drive. */
  #tell(change: ReportChange | undefined): void {
    if (change === undefined) {
      this.#options.log("The daily disk report is the first one, so it has no growth.");
      return;
    }
    for (const line of changeLines(change)) this.#options.log(line);
    for (const drive of change.drives) {
      const note = unnamedNote(drive, change.since);
      if (note === null) this.#options.endNote(unnamedNoteId(drive.mount));
      else this.#options.note(note, NOTE_MS);
    }
  }
}

/** This function tells if the daily report of a platform is the full one. Only Windows has a change journal. */
export const dailyReportIsFull = (platform: NodeJS.Platform = process.platform): boolean => platform !== "win32";

/** This function gives the arguments of the child process of the daily report. */
export function reportArgs(cli: string, platform: NodeJS.Platform = process.platform): string[] {
  return [cli, "disk", "report", ...(dailyReportIsFull(platform) ? ["--full"] : []), "--guard", "--holder", "headroom"];
}

/** This function gives the launch of the daily report: `headroom disk report --guard` in a child process with no window. */
export function launchReport(node: string, cli: string): DiskReportScheduleOptions["launch"] {
  return () =>
    new Promise((done, fail) => {
      const child = ownStartPath("disk report", () => spawn(node, reportArgs(cli), { stdio: "ignore", windowsHide: true }));
      child.on("error", fail);
      child.on("exit", (code) => done(code));
    });
}
