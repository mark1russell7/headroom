/**
 * The `headroom wait` command. A job of `headroom run` uses it around a command that waits for an outside result. An
 * example is the end of a CI run, or a release. While the command runs, the lease of the job gives
 * back its memory and its cores, so another job can use them. The lease keeps its slots, because a slot is a lock.
 *
 * At the end of the command, the lease takes its amounts back when they fit, and `headroom wait` returns only then. The
 * part of the job after the wait thus has its memory again. With no lease or no daemon, the command runs alone.
 */
import { withErrorKind } from "@mark1russell7/otel-ts/error-kind";
import { parseArgs } from "node:util";
import type { Lease } from "@headroom/core";
import { createPrinter } from "@mark1russell7/text/print";
import { isRestartError, connect, type Connection } from "./client.ts";
import { parseTime } from "./parse.ts";
import { RUN_WAIT_DEFAULT } from "./run-options.ts";
import { SHELL_WATCH_MS } from "./shell-gone.ts";

export const WAIT_USAGE = "headroom wait [--for <text>] [--wait 30m] -- <command> [args...]";

/** The exit code of `headroom wait` when the lease did not get its amounts back in time. The command itself ran. */
export const NO_AMOUNTS_CODE = 75;

/** The parts of the command that the tests replace. */
export interface WaitCommandOptions {
  /** This function runs the command and gives its exit code. */
  readonly run: (command: readonly string[]) => Promise<number>;
  /** The lease of the job, from `HEADROOM_LEASE`. */
  readonly lease?: string | undefined;
  readonly say?: ((line: string) => void) | undefined;
  readonly reconnect?: (() => Connection | null) | undefined;
  /** The pause before a new try after a restart of the daemon, in ms. */
  readonly pauseMs?: number | undefined;
}

/**
 * This function operates `headroom wait`. It gives the exit code of the command. It gives `NO_AMOUNTS_CODE` when the lease
 * did not get its amounts back in the time of `--wait`, and 2 for a wrong use.
 */
export async function waitCommand(argv: readonly string[], connection: Connection | null, options: WaitCommandOptions): Promise<number> {
  const printer = createPrinter({ out: process.stdout, err: process.stderr });
  const say = options.say ?? ((line: string): void => void printer.error(line));
  const lease = options.lease ?? (process.env["HEADROOM_LEASE"] || undefined);
  let reason: string;
  let waitMs: number;
  let command: string[];
  try {
    const { values, positionals } = parseArgs({ args: [...argv], allowPositionals: true, options: { for: { type: "string" }, wait: { type: "string" } } });
    if (positionals.length === 0) throw withErrorKind(new Error("headroom wait needs a command after --."), "invalid");
    reason = (values.for ?? "an outside result").slice(0, 200) || "an outside result";
    waitMs = parseTime(values.wait ?? RUN_WAIT_DEFAULT);
    command = positionals;
  } catch (error) {
    say(`headroom: ${error instanceof Error ? error.message : String(error)}`);
    say(`Usage: ${WAIT_USAGE}`);
    return 2;
  }
  if (lease === undefined || connection === null) {
    say(lease === undefined ? "headroom: this process is not in a job of headroom run, so no lease changes." : "headroom: the daemon does not run, so no lease changes.");
    return options.run(command);
  }
  // A refused call does not stop the command: the lease then keeps its amounts, as before.
  const gave = await connection.call<Lease>(["resources", "giveBack"], { id: lease, reason }).then(
    (answer) => answer.gaveBack !== undefined,
    (error: unknown) => (say(`headroom: the lease keeps its amounts in the wait: ${error instanceof Error ? error.message : String(error)}`), false),
  );
  if (gave) say(`headroom: the lease gave back its memory while the job waits for ${reason}.`);
  const code = await options.run(command);
  if (!gave) return code;
  const back = await takeBack(connection, lease, Date.now() + waitMs, options);
  if (back) return code;
  say(`headroom: the command ended with code ${code}, but the lease did not get its memory back in time.`);
  return NO_AMOUNTS_CODE;
}

/** This function waits until the lease holds its amounts again. A restart of the daemon does not end the wait. It gives false at the deadline. */
async function takeBack(start: Connection, id: string, deadline: number, options: WaitCommandOptions): Promise<boolean> {
  let connection = start;
  // no-raw-loop: one command waits for its amounts, and the timer is only for a restart of the daemon (ends at the deadline)
  for (;;) {
    try {
      const lease = await connection.call<Lease>(["resources", "takeBack"], { id, timeoutMs: Math.max(1000, Math.min(SHELL_WATCH_MS, deadline - Date.now())) });
      // A lease that ended has no amounts to take back. Its client stops the job.
      if (lease.gaveBack === undefined || lease.state !== "granted") return true;
    } catch (error) {
      if (!isRestartError(error)) throw error;
      await new Promise((resolve) => setTimeout(resolve, options.pauseMs ?? 2000));
      connection = (options.reconnect ?? connect)() ?? connection;
    }
    if (Date.now() >= deadline) return false;
  }
}
