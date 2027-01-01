/**
 * The speed gate of the daemon: `node packages/daemon/bench/speed-gate.ts --base <commit> --dir <new folder>`. The head takes
 * at most 1.5 times the time of the base commit in each case. Each run also times a base that is 2 times slower, and the gate
 * must read it as a block. Run it in CI only: the times of a shared computer tell nothing.
 */
import { fileURLToPath } from "node:url";
import { speedGateCli } from "@mark1russell7/rigor-bench/speed-gate";
import { CASES } from "./speed-cases.ts";

process.exitCode = await speedGateCli(process.argv.slice(2), {
  gate: "daemon-speed",
  title: "The speed of the readings, of the mapper and of the lease middleware",
  cases: Object.keys(CASES),
  command: [process.execPath, fileURLToPath(new URL("speed-child.ts", import.meta.url))],
});
