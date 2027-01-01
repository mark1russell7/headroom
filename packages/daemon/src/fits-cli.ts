/**
 * The `headroom fits` command (H220).
 *
 * It tells if a lease of these amounts starts at the next tick of the broker. The answer is a dry tick, so no lease is made.
 * It counts the free room, the rank in the queue, the conflicts and the hold of a long first request (H178).
 * A merge gate uses the exit code: 0 when the lease fits, 1 when it waits, 3 when the read failed.
 *
 * The amounts take the flags of `headroom run`. Thus `--mem auto` and `--cpu auto` give the amounts of the last runs of
 * the job. With no `--mem` and no `--cpu`, the command uses `--mem auto`. The command after `--` gives the key of the job (H78), as for a run. So the gate asks what the run asks.
 */

import { withErrorKind } from "@mark1russell7/otel-ts/error-kind";
import { parseArgs } from "node:util";
import { autoDefaultMb, CPU_AUTO_DEFAULT, FITS_DEFAULT, type Fits, type Suggestion } from "@headroom/core";
import { callWithKey, type Connection } from "./client.ts";
import { keyOfRun } from "./job-key.ts";
import { loanOption } from "./loan.ts";
import { AUTO_DEFAULT_MB } from "./lease-report.ts";
import { printerOutput } from "./print.ts";
import { claimOption, ITEM_ENV, itemOption, memOption } from "./run-options.ts";

export const FITS_USAGE = "headroom fits [--mem <amount|auto>] [--cpu <n|auto>] [--priority <n>] [--job <name>] [--holder <h>] [--loan 60s] [--claim 3g] [--item <group>/<id>] [--force] [--json] [-- <command>]";

/** The exit code of `headroom fits` when the lease waits at the next tick, or cannot start at any time. */
export const DOES_NOT_FIT = 1;

/** The exit code of `headroom fits` when it has no answer: the daemon does not answer, or it has no dry tick. A gate does not pass on it. */
export const NO_READ = 3;

/** The outputs of the command, and the folder of its command. The tests replace them. */
export interface FitsOutput {
  readonly out: (text: string) => void;
  readonly err: (text: string) => void;
  readonly cwd?: string;
  /** The lease of the outer job (h290), from `HEADROOM_LEASE`. The dry tick counts the unused room of that lease. */
  readonly parent?: string | undefined;
  /** The work item of the caller, from `HEADROOM_ITEM`. The option `--item` wins over it. */
  readonly item?: string | undefined;
}

const CONSOLE: FitsOutput = { ...printerOutput, parent: process.env["HEADROOM_LEASE"] || undefined, item: process.env[ITEM_ENV] };

/** This function writes the amounts in one line: "memory 750 MB, cpu 1". */
export function amountsText(amounts: Readonly<Record<string, number>>): string {
  return Object.entries(amounts)
    .map(([id, amount]) => (id === "memory" ? `memory ${amount} MB` : `${id} ${amount}`))
    .join(", ");
}

/**
 * This function gives the line of an answer of `resources.fits`. With no priority, the daemon gives the priority of the
 * holder, so the line names none.
 */
export function fitsLine(answer: Fits, amounts: Readonly<Record<string, number>>, priority: number | null): string {
  const what = `A lease of ${amountsText(amounts)}${priority === null ? "" : ` at priority ${priority}`}`;
  if (answer.fits) return `${what} starts at the next tick${answer.loan ? ", on a loan of the unused hold of a long lease (H219)" : ""}.`;
  if (answer.state === "cancelled") return `${what} cannot start at any time: ${answer.reason ?? "no reason"}.`;
  return `${what} waits: ${answer.reason ?? "no reason"}.`;
}

/**
 * This function operates `headroom fits`. It gives 0 when the lease starts at the next tick, and `DOES_NOT_FIT` when it
 * waits. It gives `NO_READ` when the daemon does not answer, and 2 for a wrong use.
 */
export async function fitsCommand(argv: readonly string[], connection: Connection | null, io: FitsOutput = CONSOLE): Promise<number> {
  let parsed: Parsed;
  try {
    parsed = parse(argv, io.item);
  } catch (error) {
    io.err(`headroom: ${(error as Error).message}`);
    io.err(`Usage: ${FITS_USAGE}`);
    return 2;
  }
  if (!connection) {
    io.err("headroom does not run, so no read tells if the lease fits. Start it with: headroom service install");
    return NO_READ;
  }
  const { priority, job, holder, json, command, loanMs, claim, item, force } = parsed;
  const amounts: Record<string, number> = { ...parsed.amounts };
  try {
    if (parsed.memAuto || parsed.cpuAuto) {
      const key = command.length === 0 ? null : keyOfRun(command, io.cwd ?? process.cwd());
      const suggestion = await callWithKey<Suggestion>(connection, ["resources", "suggest"], { job: job ?? FITS_DEFAULT, holder: holder ?? FITS_DEFAULT, ...(key === null ? {} : { key }) });
      if (parsed.memAuto) amounts["memory"] = suggestion.memoryMb ?? autoDefaultMb(key?.kind, AUTO_DEFAULT_MB);
      if (parsed.cpuAuto) amounts["cpu"] = typeof suggestion.cores === "number" ? suggestion.cores : CPU_AUTO_DEFAULT;
    }
    const answer = await connection.call<Fits>(["resources", "fits"], { amounts, ...(priority === null ? {} : { priority }), ...(force ? { force } : {}), ...(job === undefined ? {} : { job }), ...(holder === undefined ? {} : { holder }), ...(loanMs === null ? {} : { loanMs }), ...(claim === null ? {} : { claim }), ...(item === null ? {} : { item }), ...(io.parent === undefined ? {} : { parent: io.parent }) });
    if (json) io.out(JSON.stringify({ ...answer, amounts }, null, 2));
    else (answer.fits ? io.out : io.err)(fitsLine(answer, amounts, priority));
    return answer.fits ? 0 : DOES_NOT_FIT;
  } catch (error) {
    // A daemon of before H220 has no procedure resources.fits.
    io.err(`headroom: the daemon gave no dry tick: ${(error as Error).message}`);
    return NO_READ;
  }
}

interface Parsed {
  readonly amounts: Record<string, number>;
  readonly memAuto: boolean;
  readonly cpuAuto: boolean;
  /** The stated priority. `null`: the daemon gives the priority of the holder. */
  readonly priority: number | null;
  readonly force: boolean;
  readonly job?: string;
  readonly holder?: string;
  readonly json: boolean;
  readonly command: readonly string[];
  readonly loanMs: number | null;
  readonly claim: number | null;
  readonly item: string | null;
}

/** This function reads the arguments of `headroom fits`. It throws an `Error` for a wrong use. */
function parse(argv: readonly string[], envItem: string | undefined): Parsed {
  const end = argv.indexOf("--");
  const flags = end === -1 ? argv : argv.slice(0, end);
  const command = end === -1 ? [] : argv.slice(end + 1);
  const { values, positionals } = parseArgs({
    args: [...flags],
    allowPositionals: true,
    options: { mem: { type: "string" }, cpu: { type: "string" }, priority: { type: "string" }, job: { type: "string" }, holder: { type: "string" }, loan: { type: "string" }, claim: { type: "string" }, item: { type: "string" }, force: { type: "boolean" }, json: { type: "boolean" } },
  });
  if (positionals.length > 0) throw withErrorKind(new Error(`put the command after --: ${positionals.join(" ")}`), "invalid");
  const amounts: Record<string, number> = {};
  // With no amount, the question is the one of a run with `--mem auto`.
  const memAuto = values.mem === "auto" || (values.mem === undefined && values.cpu === undefined);
  const cpuAuto = values.cpu === "auto";
  if (values.mem !== undefined && !memAuto) amounts["memory"] = memOption(values.mem);
  if (values.cpu !== undefined && !cpuAuto) {
    const cores = Number(values.cpu);
    if (!Number.isFinite(cores) || cores <= 0) throw withErrorKind(new Error(`Not a count of cores: ${values.cpu}`), "invalid");
    amounts["cpu"] = cores;
  }
  // H219: a job that asks for a loan can borrow the unused hold of a long lease. The dry tick counts the loan too.
  const loan = loanOption(values.loan, { mem: memAuto ? "auto" : values.mem, keep: false });
  if (loan !== null && typeof loan === "object") throw withErrorKind(new Error(loan.error), "invalid");
  // h305: the dry tick tests the claim of the lease, as the grant does.
  const claim = claimOption(values.claim);
  if (claim !== null && typeof claim === "object") throw withErrorKind(new Error(claim.error), "invalid");
  // The dry tick ranks the lease by its work item, as the queue does.
  const item = itemOption(values.item, envItem);
  if (item !== null && typeof item === "object") throw withErrorKind(new Error(item.error), "invalid");
  // The priority of a holder can come from its person class. Without a holder, the lease to test has the priority 0.
  const priority = values.priority !== undefined ? Number(values.priority) : values.holder === undefined ? 0 : null;
  if (priority !== null && (!Number.isInteger(priority) || priority < -100 || priority > 100)) throw withErrorKind(new Error(`Not a priority from -100 to 100: ${values.priority ?? ""}`), "invalid");
  return {
    amounts,
    memAuto,
    cpuAuto,
    priority,
    force: values.force === true,
    json: values.json === true,
    command,
    loanMs: loan,
    claim,
    item,
    ...(values.job === undefined ? {} : { job: values.job }),
    ...(values.holder === undefined ? {} : { holder: values.holder }),
  };
}
