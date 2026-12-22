/** The printer of the commands: the output for a person goes to the standard output, and an error to the standard error. */

import { createPrinter, type Printer } from "@mark1russell7/text/print";

/** The printer of the `headroom` command. New output of a command goes through it, not through `console`. */
export const printer: Printer = createPrinter({ out: process.stdout, err: process.stderr });
