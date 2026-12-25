#!/usr/bin/env node
/**
 * The entry of the `headroom` command. It turns on the compile cache of Node before it loads a command. The
 * cache has no effect on a module that is in memory. The commands are in `commands.ts`.
 *
 * This file has no static import of a command. A static import loads before the first line of this file runs.
 */

import { useCompileCache } from "./compile-cache.ts";
import { withSmallHeap } from "./small-heap.ts";

const argv = process.argv.slice(2);
const readOnly = argv[0] === "serve" && argv.includes("--read-only");
if (readOnly) withSmallHeap();
useCompileCache();
if (readOnly) {
  const { readOnlyCommand } = await import("./read-only-cli.ts");
  process.exitCode = await readOnlyCommand(argv);
} else await import("./commands.ts");
