/**
 * The `headroom raise <id> [--priority 100] [--json]` command: it gives a waiting lease a higher priority. The lease keeps the
 * time of its request, so it does not lose its wait. A person who waits for a queued job uses it.
 */

import { parseArgs } from "node:util";
import { MIN_ID_PREFIX, PERSON_PRIORITY, type RaiseResult } from "@headroom/core";
import type { CancelOutput } from "./cancel-cli.ts";
import type { Connection } from "./client.ts";
import { NO_JOB } from "./job-cli.ts";

export const RAISE_USAGE = "headroom raise <id> [--priority 100] [--json]";

const CONSOLE: CancelOutput = { out: (text) => console.log(text), err: (text) => console.error(text) };

/**
 * This function runs `headroom raise`. `by` is who raises: the holder of the caller, or "cli". It gives 0 when the lease has
 * at least the priority after the call. It gives 3 when no lease matches, and 1 when the match does not wait or when
 * the daemon does not run. It gives 2 for a wrong use.
 */
export async function raiseCommand(argv: readonly string[], connection: Connection | null, by: string, io: CancelOutput = CONSOLE): Promise<number> {
  const { values, positionals } = parseArgs({ args: [...argv], allowPositionals: true, options: { priority: { type: "string" }, json: { type: "boolean" } } });
  const [id] = positionals;
  const priority = values.priority === undefined ? PERSON_PRIORITY : Number(values.priority);
  if (id === undefined || positionals.length > 1 || id.length < MIN_ID_PREFIX || !Number.isInteger(priority) || Math.abs(priority) > 100) {
    io.err(`Usage: ${RAISE_USAGE}. The id has ${MIN_ID_PREFIX} characters or more, and the priority is from -100 to 100.`);
    return 2;
  }
  if (!connection) {
    io.err("headroom does not run. Start it with: headroom service install");
    return 1;
  }
  const result = await connection.call<RaiseResult>(["resources", "raise"], { id, priority, by });
  const { lease } = result;
  if (values.json === true) io.out(JSON.stringify(result, null, 2));
  else if (lease === null) io.err(`headroom: no lease matches "${id}".`);
  else if (lease.state !== "waiting") io.err(`headroom: ${lease.job} (${lease.id.slice(0, 8)}) does not wait: it is ${lease.state}.`);
  else if (result.before >= lease.priority) io.out(`${lease.job} (${lease.id.slice(0, 8)}) has the priority ${lease.priority} already.`);
  else io.out(`${lease.job} (${lease.id.slice(0, 8)}) went from the priority ${result.before} to ${lease.priority}. It keeps its wait.`);
  if (lease === null) return NO_JOB;
  // A lease that started in the tick of the raise is granted, and the raise did its work.
  return lease.state === "waiting" || (lease.state === "granted" && result.raised) ? 0 : 1;
}
