/**
 * The door of `headroom run`: a run that states no memory takes the lease that its command needs. The mapper of
 * `command-call.ts` reads the command and names its procedure. The run then takes the predicted amount of that procedure, as
 * with `--mem auto`. A push has no procedure in the mapper, so its kind opens the door. A typed size stays.
 *
 * A command that the mapper does not read keeps the rule of the nearest key (`near-request.ts`).
 */

import { callOfCommand } from "./command-call.ts";
import type { JobCall } from "./job-call.ts";
import { jobFolder, kindOfWords } from "./job-key.ts";

/** The name of a push at the door. */
export const PUSH_DOOR = "git.push";

/** The options of a run that decide if the door opens. */
export interface DoorOptions {
  readonly mem?: string | undefined;
  /** True with `--limit`. The door gives no memory there, because the limit is then a limit that nobody asked for. */
  readonly limit?: boolean | undefined;
  /** The time of `--loan`. A loan sets a memory limit too, so the door stays closed and the run must state its memory. */
  readonly loan?: string | undefined;
}

/**
 * This function gives the name of the procedure whose predicted amount a run takes, or `null` when the door stays closed.
 * The typed call of `--key` comes first. The door is a help for the amount: a folder that it cannot read stops no run.
 */
export function doorOf(argv: readonly string[], cwd: string, call: JobCall | null, options: DoorOptions): string | null {
  if (options.mem !== undefined || options.limit === true || options.loan !== undefined) return null;
  if (call !== null) return call.procedure;
  try {
    return callOfCommand(argv, jobFolder(argv, cwd))?.procedure ?? (kindOfWords(argv) === "push" ? PUSH_DOOR : null);
  } catch {
    return null;
  }
}

/** This function gives the line of a run that the door gave its memory. */
export function doorLine(name: string): string {
  return `headroom: this run states no memory. The command is ${name}, so it takes the predicted amount, as with --mem auto.`;
}
