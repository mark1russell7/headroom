#!/usr/bin/env node
/** The entry of the command `headroom-leased`. The host is in `host.ts`. */

import { runLeasedHost } from "./host.ts";

process.exitCode = await runLeasedHost(process.argv.slice(2));
