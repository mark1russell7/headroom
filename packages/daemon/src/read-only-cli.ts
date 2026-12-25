/**
 * The command `headroom serve --read-only`. `cli.ts` loads this module in place of the other commands. So a
 * node that only gives its readings does not hold the modules of the full daemon in its memory (H341).
 */

import { parseArgs } from "node:util";
import { printer } from "./print.ts";
import { serveReadOnly } from "./read-only.ts";
import { fileLog } from "./serve-parts.ts";

/** This function runs `headroom serve --read-only`. It gives the exit code. */
export async function readOnlyCommand(argv: readonly string[]): Promise<number> {
  try {
    const { values } = parseArgs({
      args: argv.slice(1),
      options: { port: { type: "string" }, reserve: { type: "string" }, background: { type: "boolean" }, log: { type: "string" }, "read-only": { type: "boolean" }, canary: { type: "string" } },
    });
    if (values.reserve !== undefined) throw new Error("--reserve has no use with --read-only: the read-only daemon grants nothing.");
    return await serveReadOnly({
      port: values.port ? Number(values.port) : undefined,
      mode: values.background ? "background" : "foreground",
      log: values.log ? fileLog(values.log) : (line) => printer.line(line),
    });
  } catch (error) {
    printer.error(`headroom: ${error instanceof Error ? error.message : String(error)}`);
    return 1;
  }
}
