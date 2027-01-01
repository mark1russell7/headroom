/**
 * `headroom report git [--hours 24 | --from <time> --to <time>] [--json]`: who starts the git processes of the computer.
 *
 * Each git process counts against the start cap, and a push waits while the cap is full. The report has two lists:
 *
 * - The git commands that start other git processes. A command that reads the files of a partial clone one by one starts
 *   four or five processes for each file.
 * - The programs that start git, for example `node conventions`.
 *
 * The counts come from the start trace of Linux (`git-callers.ts`), in hours. The store keeps them 14 days, so a busy
 * evening has its record the next day. On Windows, `headroom starts --top` gives the callers from the start log.
 *
 * The procedure `report.git` gives the report, and the command is its CLI face. The labels hold no argument of a command.
 */

import { countText, MISSING_FETCH, readGitStarts, type GitCounts, type GitStarts } from "@headroom/core";
import { errorMessage } from "@mark1russell7/text";
import type { Printer } from "@mark1russell7/text/print";
import { metrics } from "@opentelemetry/api";
import { callerOf, createProcedure, defineModule, tracingInterceptor, zodAdapter, type AnyProcedure } from "@procedures/client";
import { parseArgs } from "node:util";
import { z } from "zod";
import { inChildSpan, SERVICE_NAME } from "./spans.ts";

/** The usage of the report. */
export const GIT_REPORT_USAGE = "headroom report git [--hours 24 | --from <time> --to <time>] [--json]";
/** The name of the span of one report. */
export const GIT_REPORT_SPAN = "git starts report";
/** The reads of the report, with the attribute `headroom.report.outcome`: `read`, `no_data` or `error`. */
export const GIT_REPORT_READS_METRIC = "headroom.report.git.reads";

const HOUR_MS = 3_600_000;
/** The most lines of each list in the text. The JSON has all the callers. */
const SHOWN = 10;

/** One caller of git with its counts. */
export interface GitCaller {
  /** The label of the caller, for example `git grep` or `node conventions`. */
  readonly caller: string;
  readonly starts: number;
  /** The fetches of missing objects in a partial clone. */
  readonly missingFetches: number;
  /** The commands that it started, the most first. */
  readonly commands: readonly { readonly command: string; readonly starts: number }[];
  /** The owners, the most starts first. */
  readonly owners: readonly { readonly owner: string; readonly starts: number }[];
}

/** The report of the callers of git. */
export interface GitReport {
  /** The start of the first hour of the window. The counts are in whole hours. */
  readonly from: number;
  readonly to: number;
  /** The minutes of the window in which the trace counted. The rate of each caller uses them. */
  readonly minutes: number;
  readonly starts: number;
  /** The git commands that start other git processes, the most starts first. */
  readonly byGit: readonly GitCaller[];
  /** The programs that start git, the most starts first. */
  readonly byProgram: readonly GitCaller[];
}

/** This function adds the starts of the rows by a name, the most starts first. */
function sums(rows: readonly GitStarts[], nameOf: (row: GitStarts) => string): [name: string, starts: number][] {
  const counts = new Map<string, number>();
  for (const row of rows) counts.set(nameOf(row), (counts.get(nameOf(row)) ?? 0) + row.starts);
  return [...counts].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1));
}

/** This function gives the callers of a list of rows. */
function callers(rows: readonly GitStarts[]): GitCaller[] {
  return sums(rows, (row) => row.caller).map(([caller, starts]) => {
    const own = rows.filter((row) => row.caller === caller);
    return {
      caller,
      starts,
      missingFetches: own.filter((row) => row.command === MISSING_FETCH).reduce((sum, row) => sum + row.starts, 0),
      commands: sums(own, (row) => row.command).map(([command, count]) => ({ command, starts: count })),
      owners: sums(own, (row) => row.owner).map(([owner, count]) => ({ owner, starts: count })),
    };
  });
}

/** This function gives the report of the counts of a window. */
export function gitReport({ minutes, rows }: GitCounts, from: number, to: number): GitReport {
  return {
    from: Math.floor(from / HOUR_MS) * HOUR_MS,
    to,
    minutes,
    starts: rows.reduce((sum, row) => sum + row.starts, 0),
    byGit: callers(rows.filter((row) => row.nested)),
    byProgram: callers(rows.filter((row) => !row.nested)),
  };
}

/** This function writes the line of one caller. */
function callerLine(each: GitCaller, minutes: number): string {
  const commands = each.commands.slice(0, 3).map(({ command, starts }) => `${command} ${countText(starts)}`).join(", ");
  const owner = each.owners[0];
  const most = owner === undefined ? "" : ` Most: ${owner.owner} ${countText(owner.starts)}.`;
  return `  ${each.caller}: ${countText(each.starts)} starts, ${(each.starts / minutes).toFixed(1)} a minute (${commands}).${most}`;
}

/** This function gives the lines of the report. `null` is a store with no counts. */
export function gitReportLines(report: GitReport | null): string[] {
  if (report === null || report.minutes === 0) return ["The store has no count of the git starts in this window. The counts come from the start trace of Linux. On Windows, use: headroom starts --top"];
  const list = (title: string, each: readonly GitCaller[]): string[] => (each.length === 0 ? [] : [title, ...each.slice(0, SHOWN).map((caller) => callerLine(caller, report.minutes))]);
  const missing = report.byGit.reduce((sum, each) => sum + each.missingFetches, 0);
  return [
    `The git processes from ${new Date(report.from).toISOString()} to ${new Date(report.to).toISOString()}: ${countText(report.starts)} starts in ${countText(Math.round(report.minutes))} minutes with a count.`,
    ...list("The git commands that start git processes:", report.byGit),
    ...list("The programs that start git:", report.byProgram),
    ...(missing === 0 ? [] : [`${countText(missing)} fetches got the missing objects of a partial clone. One fetch gets them all: headroom git fill <folder>`]),
  ];
}

/** The input of the procedure `report.git`: a window in ms since the epoch. */
export interface GitReportInput {
  readonly from: number;
  readonly to: number;
}

const GitReportSchema: z.ZodType<GitReportInput> = z
  .object({
    from: z.number().int().min(0).describe("The start of the window in ms since the epoch. The counts are in whole hours, so the hour that holds this time is in the report."),
    to: z.number().int().min(1).describe("The end of the window in ms since the epoch, not in the window"),
  })
  .refine((input) => input.from < input.to, "The start of the window is not before its end.");

/** This function gives the procedure `report.git`. `read` reads the counts of a window from the store. */
export function gitReportProcedures(read: (from: number, to: number) => GitCounts | null): AnyProcedure[] {
  const report = createProcedure()
    .path(["report", "git"])
    .input(zodAdapter<GitReportInput>(GitReportSchema))
    .output(zodAdapter<GitReport | null>(z.custom<GitReport | null>(() => true)))
    .meta({
      description: "Give the git processes of a window by their caller: the git commands that start other git processes, and the programs that start git.",
      args: [],
      output: "json",
      effects: { reads: ["headroom"], writes: [], destructive: false },
    })
    .handler(async (input: GitReportInput): Promise<GitReport | null> => {
      const reads = metrics.getMeter(SERVICE_NAME).createCounter(GIT_REPORT_READS_METRIC, { description: "The reads of the report of the git starts", unit: "{read}" });
      let outcome = "error";
      try {
        return inChildSpan(GIT_REPORT_SPAN, { "headroom.report.window": (input.to - input.from) / 1000 }, (span) => {
          const counts = read(input.from, input.to);
          const result = counts === null ? null : gitReport(counts, input.from, input.to);
          outcome = result === null || result.minutes === 0 ? "no_data" : "read";
          const nested = (result?.byGit ?? []).reduce((sum, each) => sum + each.starts, 0);
          span?.setAttributes({ "headroom.report.outcome": outcome, "headroom.report.git.starts": result?.starts ?? 0, "headroom.report.git.nested": nested });
          return result;
        });
      } finally {
        reads.add(1, { "headroom.report.outcome": outcome });
      }
    })
    .build() as AnyProcedure;
  return [report];
}

/** This function reads the window of the command. For a wrong option, it gives the text of the error. */
export function gitReportInput(values: { readonly hours?: string | undefined; readonly from?: string | undefined; readonly to?: string | undefined }, now: number): GitReportInput | string {
  if (values.hours !== undefined && values.from !== undefined) return "--hours and --from give the same window. Give only one of them.";
  if (values.to !== undefined && values.from === undefined) return "--to needs --from.";
  const hours = Number(values.hours ?? 24);
  if (!(hours > 0) || !Number.isFinite(hours)) return `--hours takes a number above 0, not "${values.hours ?? ""}".`;
  const to = values.to === undefined ? now : Date.parse(values.to);
  const from = values.from === undefined ? to - hours * HOUR_MS : Date.parse(values.from);
  if (Number.isNaN(to) || Number.isNaN(from)) return "--from and --to take a time such as 2026-12-01T08:00Z.";
  return from < to ? { from: Math.round(from), to } : "The start of the window is not before its end.";
}

/** The `headroom report git` command: the CLI face of `report.git`. Its exit code is 0 with a report, and 2 for a wrong option. */
export async function gitReportCommand(argv: readonly string[], printer: Pick<Printer, "line" | "json" | "error">, path: string, now: () => number = Date.now): Promise<number> {
  let input: GitReportInput | string;
  let json = false;
  try {
    const { values } = parseArgs({ args: [...argv], options: { hours: { type: "string" }, from: { type: "string" }, to: { type: "string" }, json: { type: "boolean" } } });
    json = values.json === true;
    input = gitReportInput(values, now());
  } catch (error) {
    input = errorMessage(error);
  }
  if (typeof input === "string") {
    printer.error(`${input}\nUsage: ${GIT_REPORT_USAGE}`);
    return 2;
  }
  const call = callerOf(defineModule("@headroom/report", gitReportProcedures((from, to) => readGitStarts(path, from, to))));
  const report = await call<GitReport | null>(["report", "git"], input, { interceptors: [tracingInterceptor({ onSpan: () => undefined })] });
  if (json) printer.json(report);
  else for (const line of gitReportLines(report)) printer.line(line);
  return 0;
}
