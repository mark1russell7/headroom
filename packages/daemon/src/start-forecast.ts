/**
 * The fast end of a foreground run that cannot start within its wait. While the computer is over its start cap, the
 * leases start one at a time (H294). A run at the end of the line then waits longer than its `--wait`, and it ends with
 * exit 75 after minutes of no work. Thus the client asks the forecast of its lease at once. When the forecast is longer
 * than the wait, the run gives up its place, tells the forecast and gives the same command with `--detach`.
 *
 * A run with no forecast waits as before. The causes are a wait for memory, a daemon of an older version, or a
 * computer with no read of its starts.
 */

import { elapsedText, START_CAP_SHORT_WAIT_REASON, START_CAP_WAIT_START, type Lease, type StartCapForecast } from "@headroom/core";
import { escapeShell } from "@mark1russell7/text/shell";
import type { Connection } from "./client.ts";
import { parseTime } from "./parse.ts";
import { RUN_WAIT_DEFAULT } from "./run-options.ts";

/** One option of the command line of `headroom run`, as `parseArgs` gives it with `tokens: true`. */
export interface RunToken {
  readonly kind: string;
  readonly index: number;
  readonly name?: string | undefined;
  readonly inlineValue?: boolean | undefined;
}

/**
 * This function gives the command line of the same run with `--detach`. It removes the short `--wait`. A forecast past the
 * default wait gets a `--wait` of two times the forecast. A run with no name gets `--job <name>`, because a detached run
 * needs a name.
 */
export function detachedForm(argv: readonly string[], tokens: readonly RunToken[], forecastMs: number, named: boolean): string {
  const removed = new Set(
    tokens.flatMap((token) => (token.kind === "option" && token.name === "wait" ? (token.inlineValue === true ? [token.index] : [token.index, token.index + 1]) : [])),
  );
  const rest = argv.filter((_, index) => !removed.has(index)).map(escapeShell);
  const wait = forecastMs >= parseTime(RUN_WAIT_DEFAULT) ? [`--wait ${Math.ceil((2 * forecastMs) / 60_000)}m`] : [];
  return ["headroom run --detach", ...(named ? [] : ["--job <name>"]), ...wait, ...rest].join(" ");
}

/** This function gives the line of a run that ends at once, because its forecast wait is longer than its `--wait`. */
export function shortWaitLine(job: string, waitMs: number, forecast: StartCapForecast, form: string): string {
  return (
    `headroom: ${job} cannot start within its --wait of ${elapsedText(waitMs)}. The forecast wait for the start cap is ${elapsedText(forecast.waitMs)}, ` +
    `and the job has place ${forecast.place} of ${forecast.waiting} in the line. Nothing ran. Send it as a detached job: ${form}`
  );
}

/**
 * This function asks the forecast of a lease that waits for the start cap. It gives the forecast when it is longer than
 * the wait of the run, and `null` when the run waits. An error of the call gives `null`: a daemon of an older version has no
 * such procedure.
 */
export async function pastWait(connection: Connection, lease: Lease, waitMs: number): Promise<StartCapForecast | null> {
  if (lease.state !== "waiting" || lease.reason?.startsWith(START_CAP_WAIT_START) !== true) return null;
  const forecast = await connection.call<StartCapForecast | null>(["resources", "startForecast"], { id: lease.id }).catch(() => null);
  return forecast !== null && typeof forecast.waitMs === "number" && forecast.waitMs > waitMs ? forecast : null;
}

/** This function gives up the place of a run whose forecast is longer than its wait. The store keeps the reason. */
export async function leaveLine(connection: Connection, lease: Lease): Promise<void> {
  await connection.call(["resources", "release"], { id: lease.id, reason: START_CAP_SHORT_WAIT_REASON });
}
