/**
 * A daemon for a test, on a free port that the system gives. Some tests made the port from the process ID, for example
 * `48_000 + (process.pid % 1000)`. Two test processes, or another process, then got the same port, and the daemon did not
 * bind it (EADDRINUSE). With `serve --port 0`, the early listener binds a free port, and the discovery file names it.
 *
 * The procedure host binds the port after the early listener closes it. In that short gap, another process can take the
 * port. Thus the helper starts the daemon one more time when the first daemon stops with EADDRINUSE in its output.
 */

import { spawn, type ChildProcess } from "node:child_process";
import { closeSync, existsSync, openSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { answers } from "../client.ts";
import type { Discovery } from "../paths.ts";

/** The options of `startTestDaemon`. */
export interface TestDaemonOptions {
  /** The path of `cli.ts`. */
  readonly cli: string;
  /** The folder of headroom for the daemon: the value of `HEADROOM_HOME` in `env`. */
  readonly home: string;
  readonly env: NodeJS.ProcessEnv;
  /** The arguments after `serve --port <port>`, for example `["--reserve", "1"]`. */
  readonly args: readonly string[];
  /**
   * The port. The default is 0: a free port that the system gives. A test of a restart gives the port of the daemon before
   * it, as a real restart does.
   */
  readonly port?: number | undefined;
  /** The file that gets the output of the daemon. The default is `daemon.log` in `home`. */
  readonly log?: string | undefined;
  /** The time limit of each start, in milliseconds. The default is 30 000. */
  readonly limitMs?: number | undefined;
}

/** A daemon that answers. */
export interface TestDaemon {
  readonly child: ChildProcess;
  /** The exit code of the daemon, when it stops. */
  readonly stopped: Promise<number | null>;
  /** The discovery file of the daemon. */
  readonly discovery: Discovery;
  /** The port that the system gave. */
  readonly port: number;
  /** This function stops the daemon. It waits 10 seconds at most for the exit. */
  readonly stop: () => Promise<void>;
}

/** The count of the starts when the port is in use: the first start and one more. */
export const TEST_DAEMON_STARTS = 2;

const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

function readDiscoveryOf(home: string): Discovery | null {
  const file = join(home, "daemon.json");
  if (!existsSync(file)) return null;
  try {
    return JSON.parse(readFileSync(file, "utf8")) as Discovery;
  } catch {
    // The daemon writes the file at this time. The next look reads it.
    return null;
  }
}

function outputAfter(log: string, offset: number): string {
  return existsSync(log) ? readFileSync(log).subarray(offset).toString("utf8") : "";
}

/**
 * This function starts `headroom serve` and waits until the daemon of this process writes its discovery file and
 * answers. When the daemon stops with EADDRINUSE in its output, the function starts it one more time. On a failure, it
 * stops the daemon and gives an error with the end of the output.
 */
export async function startTestDaemon(options: TestDaemonOptions): Promise<TestDaemon> {
  const log = options.log ?? join(options.home, "daemon.log");
  const limitMs = options.limitMs ?? 30_000;
  let said = "";
  for (let start = 1; start <= TEST_DAEMON_STARTS; start++) {
    const offset = existsSync(log) ? statSync(log).size : 0;
    const output = openSync(log, "a");
    const child = spawn(process.execPath, [options.cli, "serve", "--port", String(options.port ?? 0), ...options.args], {
      env: options.env,
      stdio: ["ignore", output, output],
      cwd: options.home,
    });
    closeSync(output);
    const stopped = new Promise<number | null>((resolve) => child.once("exit", resolve));
    const stop = async (): Promise<void> => {
      if (child.exitCode === null && child.signalCode === null) child.kill();
      await Promise.race([stopped, pause(10_000)]);
    };
    const limit = Date.now() + limitMs;
    while (Date.now() < limit && child.exitCode === null && child.signalCode === null) {
      const found = readDiscoveryOf(options.home);
      if (found !== null && found.pid === child.pid && (await answers(found))) {
        return { child, stopped, discovery: found, port: Number(new URL(found.endpoint).port), stop };
      }
      await pause(250);
    }
    await stop();
    said = outputAfter(log, offset);
    if (!said.includes("EADDRINUSE")) break;
  }
  throw new Error(`The test daemon did not answer in ${limitMs} ms. Its output: ${said.slice(-2000) || "none"}`);
}
