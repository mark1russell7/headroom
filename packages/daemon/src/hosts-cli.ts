/**
 * The command `headroom hosts`: the newest readings of each computer in the sink, from the procedure `readings.hosts`.
 * With `--kept`, it tells which readings are older than the default time of the sink, from the procedure `readings.kept`.
 */
import { parseArgs } from "node:util";
import { diskSize, utcClock } from "@headroom/core";
import type { Connection } from "./client.ts";
import type { KeptReadingsAnswer } from "./sink-kept.ts";
import type { HostReadings, HostReadingsAnswer } from "./sink-readings.ts";

/** The default window of the query in minutes. Each daemon sends its readings one time in a minute. */
export const HOST_WINDOW_MINUTES = 10;
/** The longest window of the query in minutes: one day. */
export const HOST_WINDOW_MAX_MINUTES = 1440;

/** The usage text of the command. */
export const HOSTS_USAGE = "headroom hosts [--minutes <n> | --kept] [--json]";

/** The writers of the output and of the errors. */
export interface HostsOutput {
  out(text: string): void;
  err(text: string): void;
}

/** This function gives the lines of one computer. */
function hostLines(each: HostReadings): string[] {
  const { memory, pressure, starts, leases, waits } = each;
  return [
    `${each.host} at ${utcClock(each.at)}`,
    ...(memory === null ? [] : [`  Memory: ${diskSize(memory.availableMb)} free of ${diskSize(memory.totalMb)}, commit ${diskSize(memory.commitMb)} of ${diskSize(memory.commitLimitMb)}`]),
    ...(pressure === null ? [] : [`  Memory stalls: some ${pressure.someAvg60} %, full ${pressure.fullAvg60} % of the last 60 s`]),
    ...(starts === null ? [] : [`  Process starts: ${starts.exact ? "" : "at least "}${Math.round(starts.perMinute)} in a minute`]),
    ...each.disks.map((disk) => `  Drive ${disk.mount}: ${diskSize(disk.freeMb)} free of ${diskSize(disk.totalMb)}`),
    ...(leases === null ? [] : [`  Leases: ${leases.granted} granted, ${leases.waiting} wait for room, ${leases.waitingForCondition} wait for a condition`]),
    ...(waits === null ? [] : [`  Longest wait: ${Math.round(waits.oldestMs / 1000)} s`]),
    ...(each.missing.length === 0 ? [] : [`  Not in the sink: ${each.missing.join(", ")}`]),
  ];
}

/** This function gives the lines of `headroom hosts`. */
export function hostReadingsLines(answer: HostReadingsAnswer, minutes: number): string[] {
  return [
    ...(answer.hosts.length > 0 ? answer.hosts.flatMap(hostLines) : answer.unnamed > 0 || answer.failed.length > 0 ? [] : [`The sink has no readings of the last ${minutes} minutes.`]),
    ...(answer.unnamed === 0 ? [] : [`${answer.unnamed} points have no name of a computer. An old sink does not send the name.`]),
    ...(answer.failed.length === 0 ? [] : [`The sink gave no answer for ${answer.failed.join(", ")}.`]),
    ...(answer.cut.length === 0 ? [] : [`The sink has more points of ${answer.cut.join(", ")} than one answer holds. Use a shorter window.`]),
  ];
}

/** This function gives the lines of `headroom hosts --kept`. */
export function keptReadingsLines(answer: KeptReadingsAnswer): string[] {
  const days = (at: number): number => Math.floor((answer.now - at) / 86_400_000);
  return [
    ...answer.metrics.map(({ metric, hosts }) => `${metric}: ${hosts.map(({ host, at }) => (at === null ? `${host} has no point older than ${days(answer.until)} days` : `${host} has a point that is ${days(at)} days old`)).join(", ")}`),
    ...(answer.metrics.length > 0 ? [] : ["The sink has no readings."]),
    ...(answer.unsent.length === 0 ? [] : [`No computer sends ${answer.unsent.join(", ")}.`]),
    ...(answer.failed.length === 0 ? [] : [`The sink gave no answer for ${answer.failed.join(", ")}.`]),
  ];
}

/** This function gives the output of `headroom hosts`, and its exit code. */
export async function hostsCommand(args: readonly string[], connection: Connection | null, output: HostsOutput): Promise<number> {
  const { values } = parseArgs({ args: [...args], options: { minutes: { type: "string" }, kept: { type: "boolean" }, json: { type: "boolean" } } });
  const minutes = values.minutes === undefined ? HOST_WINDOW_MINUTES : Number(values.minutes);
  if ((values.kept && values.minutes !== undefined) || !Number.isInteger(minutes) || minutes < 1 || minutes > HOST_WINDOW_MAX_MINUTES) {
    output.err(`Usage: ${HOSTS_USAGE}\n--minutes is a whole number from 1 to ${HOST_WINDOW_MAX_MINUTES}. It has no effect on --kept, so give one of the two.`);
    return 2;
  }
  if (connection === null) {
    output.err("headroom does not run.");
    return 1;
  }
  if (values.kept) {
    const kept = await connection.call<KeptReadingsAnswer>(["readings", "kept"], {});
    if (values.json) output.out(JSON.stringify(kept, null, 2));
    else for (const line of keptReadingsLines(kept)) output.out(line);
    return kept.result === "kept" ? 0 : 1;
  }
  const answer = await connection.call<HostReadingsAnswer>(["readings", "hosts"], { minutes });
  if (values.json) output.out(JSON.stringify(answer, null, 2));
  else for (const line of hostReadingsLines(answer, minutes)) output.out(line);
  return 0;
}
