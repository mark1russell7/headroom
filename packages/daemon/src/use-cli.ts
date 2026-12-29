/**
 * The command `headroom use`: the measured use of the leases at this time and at each minute, from the procedure
 * `resources.leaseUse`. `headroom use io` gives the bytes with no owner, from the procedure `resources.ioShare`.
 */
import { parseArgs } from "node:util";
import { diskSize, utcClock, type IoWindow } from "@headroom/core";
import type { Connection } from "./client.ts";
import { leaseUseText } from "./status-lines.ts";
import type { LeaseUseAnswer } from "./use-procedures.ts";

/** The usage text of the command. */
export const USE_USAGE = "headroom use [--minutes <n>] [--lease <id>] [--holder <name>] [--limit <n>] [--json] | headroom use io [--hours <n>] [--json]";

/** The writers of the output and of the errors. */
export interface UseOutput {
  out(text: string): void;
  err(text: string): void;
}

/** This function gives the lines of `headroom use`. */
export function leaseUseLines(answer: LeaseUseAnswer, minutes: number, limit: number): string[] {
  const { rows, bytes } = answer.table;
  return [
    `The use of the ${answer.now.length} granted ${answer.now.length === 1 ? "lease" : "leases"} with memory:`,
    ...answer.now.map((use) => `  ${use.id.slice(0, 8)}  ${use.job} of ${use.holder}: states ${diskSize(use.statedMb)}, ${leaseUseText(use) ?? "no measure"}`),
    answer.rows.length < limit
      ? `The rows of the last ${minutes} minutes, the newest first.`
      : `The newest ${limit} rows of the last ${minutes} minutes. There can be more: --limit <n> gives them.`,
    `  TIME       ${"USED".padStart(8)}  ${"GRANTED".padStart(8)}  LEASE     JOB`,
    ...answer.rows.map((row) => `  ${utcClock(row.at)}  ${diskSize(row.usedMb).padStart(8)}  ${diskSize(row.grantedMb).padStart(8)}  ${row.lease.slice(0, 8)}  ${row.job}`),
    `The table has ${rows} rows${bytes === null ? "" : ` in ${diskSize(bytes / 1_048_576)}`}. The store keeps each row for 7 days.`,
  ];
}

/** This function gives a part as a percentage with 2 decimals, or "no bytes". */
function partText(part: number | null): string {
  return part === null ? "no bytes" : `${(part * 100).toFixed(2)} %`;
}

/** This function gives the lines of `headroom use io`. */
export function ioWindowLines(window: IoWindow, hours: number): string[] {
  const most = window.mostFiles;
  return [
    `The bytes with no owner in the last ${hours} hours: ${partText(window.unowned)} of all, ${partText(window.write)} of ${diskSize(window.writeMb)} written, ${partText(window.read)} of ${diskSize(window.readMb)} read.`,
    `The store has ${window.minutes} of the ${hours * 60} minutes.`,
    ...window.owners.map((each) => `  ${diskSize(each.writeMb).padStart(8)} written  ${diskSize(each.readMb).padStart(8)} read  ${each.owner}`),
    most === null ? "No sample of the open files." : `The most open files at one time: ${most.holder}, with ${most.files} files in ${most.processes} ${most.processes === 1 ? "process" : "processes"} at ${utcClock(most.at)}.`,
  ];
}

/** This function gives the count of an option, or `null` for text that is not a whole number of 1 or more. */
function countOf(text: string | undefined, preset: number): number | null {
  const value = text === undefined ? preset : Number(text);
  return Number.isInteger(value) && value >= 1 ? value : null;
}

/** This function gives the output of `headroom use io`, and its exit code. */
async function ioCommand(args: readonly string[], connection: Connection | null, output: UseOutput): Promise<number> {
  const { values } = parseArgs({ args: [...args], options: { hours: { type: "string" }, json: { type: "boolean" } } });
  const hours = countOf(values.hours, 24);
  if (hours === null) {
    output.err(`Usage: ${USE_USAGE}`);
    return 2;
  }
  if (connection === null) {
    output.err("headroom does not run.");
    return 1;
  }
  const window = await connection.call<IoWindow>(["resources", "ioShare"], { hours });
  if (values.json) output.out(JSON.stringify(window, null, 2));
  else for (const line of ioWindowLines(window, hours)) output.out(line);
  return 0;
}

/** This function gives the output of `headroom use`, and its exit code. */
export async function useCommand(args: readonly string[], connection: Connection | null, output: UseOutput): Promise<number> {
  if (args[0] === "io") return ioCommand(args.slice(1), connection, output);
  const { values } = parseArgs({
    args: [...args],
    options: { minutes: { type: "string" }, lease: { type: "string" }, holder: { type: "string" }, limit: { type: "string" }, json: { type: "boolean" } },
  });
  const minutes = countOf(values.minutes, 60);
  const limit = countOf(values.limit, 100);
  if (minutes === null || limit === null) {
    output.err(`Usage: ${USE_USAGE}`);
    return 2;
  }
  if (connection === null) {
    output.err("headroom does not run.");
    return 1;
  }
  const answer = await connection.call<LeaseUseAnswer>(["resources", "leaseUse"], { minutes, limit, lease: values.lease, holder: values.holder });
  if (values.json) output.out(JSON.stringify(answer, null, 2));
  else for (const line of leaseUseLines(answer, minutes, limit)) output.out(line);
  return 0;
}
