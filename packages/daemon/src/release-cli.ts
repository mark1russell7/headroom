/**
 * The `headroom release <name|id> [--holder <h>] [--json]` command: it ends a lease by hand.
 *
 * The end of a lease alone does not stop its job. A job that stays alive with no lease uses memory that the broker counts as
 * free. Thus the command refuses a lease whose client runs, and it names `headroom cancel`, which stops the job first.
 */

import { parseArgs } from "node:util";
import type { HandReleaseResult, Lease } from "@headroom/core";
import { NOT_CANCELLED, type CancelOutput } from "./cancel-cli.ts";
import type { Connection } from "./client.ts";
import { NO_JOB } from "./job-cli.ts";

export const RELEASE_USAGE = "headroom release <name|id> [--holder <h>] [--json]";

const CONSOLE: CancelOutput = { out: (text) => console.log(text), err: (text) => console.error(text) };

/** This function writes a lease in one line: "pnpm test (3f2a9c1e) of shop". */
function leaseText(lease: Lease): string {
  return `${lease.job} (${lease.id.slice(0, 8)}) of ${lease.holder}`;
}

/**
 * This function runs `headroom release`. `by` is who releases: the holder of the caller, or "cli". It gives 0 when the lease
 * ended, in this call or before it. It gives 3 when no lease matches. It gives 1 for a job that runs, for more than one match, or when
 * the daemon does not run. It gives 2 for a wrong use.
 */
export async function releaseCommand(argv: readonly string[], connection: Connection | null, by: string, io: CancelOutput = CONSOLE): Promise<number> {
  const { values, positionals } = parseArgs({ args: [...argv], allowPositionals: true, options: { holder: { type: "string" }, json: { type: "boolean" } } });
  const [query] = positionals;
  if (query === undefined || positionals.length > 1) {
    io.err(`Usage: ${RELEASE_USAGE}`);
    return 2;
  }
  if (!connection) {
    io.err("headroom does not run. Start it with: headroom service install");
    return 1;
  }
  const holder = values.holder === undefined ? {} : { holder: values.holder };
  const result = await connection.call<HandReleaseResult>(["resources", "releaseByHand"], { query, ...holder, by });
  const code = result.released !== null ? 0 : result.matches.length === 0 ? NO_JOB : result.matches.some((lease) => lease.state === "waiting" || lease.state === "granted") ? NOT_CANCELLED : 0;
  if (values.json === true) io.out(JSON.stringify(result, null, 2));
  else for (const line of releaseLines(result, query)) (code === 0 ? io.out : io.err)(line);
  return code;
}

/** This function gives the lines of a result of `resources.releaseByHand`. `query` is the job reference of the caller. */
export function releaseLines(result: HandReleaseResult, query: string): string[] {
  if (result.released !== null) return [`Released ${leaseText(result.released)}. Its client did not run, so no process was stopped.`];
  const [first] = result.matches;
  if (first === undefined) return [`headroom: no lease matches "${query}".`];
  if (result.matches.length > 1) {
    return [`headroom: ${result.matches.length} leases match "${query}", so none is released. Give the id of one:`, ...result.matches.map((lease) => `  ${lease.id}  ${leaseText(lease)}, ${lease.state}`)];
  }
  const [runs] = result.running;
  if (runs !== undefined) {
    return [
      `headroom: ${leaseText(runs)} runs (pid ${runs.pid}), so its lease stays. The end of the lease does not stop the job. Stop the job and end its lease with: headroom cancel ${runs.id.slice(0, 8)} --holder ${JSON.stringify(runs.holder)}`,
    ];
  }
  return [`${leaseText(first)} ended already: ${first.state}${first.reason === null ? "" : ` (${first.reason})`}.`];
}
