/** A test daemon in a folder of its own, and calls of the procedures under its leases. */

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connectTo, type Connection } from "@headroom/daemon/src/client.ts";
import { startTestDaemon } from "@headroom/daemon/src/fixtures/test-daemon.ts";
import { invokePath, outputValue, type Interceptor, type ProcedureRegistry } from "@procedures/client";
import { vi } from "vitest";
import { leaseMiddleware, type LeaseMiddlewareOptions } from "../middleware.ts";
import { leasedRegistry } from "../module.ts";
import { falseProject, type FalseProject } from "./project.ts";

const cli = join(import.meta.dirname, "..", "..", "..", "daemon", "src", "cli.ts");
/** The program of headroom for the tests: the source of this repository, and not the program of this computer. */
export const HEADROOM: readonly string[] = [process.execPath, cli];

export interface CallOptions {
  readonly signal?: AbortSignal | undefined;
  readonly registry?: ProcedureRegistry | undefined;
  readonly interceptors?: readonly Interceptor[] | undefined;
}

/** This function calls a procedure by its name, with `interceptors` around it. */
export async function call<T>(name: string, input: unknown, options: CallOptions = {}): Promise<T> {
  return (await outputValue(
    await invokePath(name.split("."), input, {
      registry: options.registry ?? leasedRegistry(),
      interceptors: options.interceptors ?? [testMiddleware()],
      ...(options.signal === undefined ? {} : { signal: options.signal }),
    }),
    name.split("."),
  )) as T;
}

/** This function makes the middleware on the headroom of this repository. */
export function testMiddleware(options: LeaseMiddlewareOptions = {}): Interceptor {
  return leaseMiddleware({ command: HEADROOM, holder: "tests", strict: true, ...options });
}

/** The daemon and the project of one test file. */
export interface TestHost {
  readonly home: string;
  readonly project: FalseProject;
  readonly daemon: Connection;
  readonly stop: () => Promise<void>;
}

/**
 * This function starts a daemon with its own folder, database and port, and makes a project with false tools. The
 * environment of this process then names that folder. The test can run in a lease of the computer, and that lease goes away.
 */
export async function startTestHost(): Promise<TestHost> {
  const home = mkdtempSync(join(tmpdir(), "headroom-leased-home-"));
  const project = falseProject();
  vi.stubEnv("HEADROOM_LEASE", undefined);
  vi.stubEnv("TRACEPARENT", undefined);
  vi.stubEnv("HEADROOM_HOME", home);
  vi.stubEnv("HEADROOM_HOLDER", "tests");
  const daemon = await startTestDaemon({ cli, home, env: { ...process.env }, args: ["--reserve", "0m", "--canary", "off"] });
  for (const [name, value] of Object.entries(project.env)) vi.stubEnv(name, value);
  return {
    home,
    project,
    daemon: connectTo(daemon.discovery),
    stop: async () => {
      vi.unstubAllEnvs();
      await daemon.stop();
      project.remove();
      rmSync(home, { recursive: true, force: true, maxRetries: 5 });
    },
  };
}
