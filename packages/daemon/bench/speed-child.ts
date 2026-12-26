/** The child of the speed gate: it times one case of the checkout in its working folder, and prints one JSON line. */
import { speedChild } from "@mark1russell7/rigor-bench/speed-gate";
import { CASES } from "./speed-cases.ts";

process.stdout.write(`${await speedChild(process.argv.slice(2), CASES)}\n`);
