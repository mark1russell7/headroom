/**
 * The host of the leased procedures. It offers them in two ways, and each call of both has the same lease:
 *
 * - The command `headroom-leased <procedure>` runs one procedure and prints its result.
 * - `headroom-leased mcp` is an MCP server over stdio.
 *
 * Both run under `run()` of `@mark1russell7/service`. Thus a signal, or the end of the input of the MCP server, stops each
 * call. Headroom then stops the job and ends its lease. The last stop phase sends the telemetry that waits.
 */

import { createRequire } from "node:module";
import { otelEnvPath } from "@headroom/daemon/src/paths.ts";
import { loadOtelEnv } from "@mark1russell7/otel-ts/node/env";
import { ephemeral, service, type RunOptions, type ServiceBuilder, type TransportImpl } from "@mark1russell7/service";
import { createPrinter } from "@mark1russell7/text/print";
import { createProcedureCli, parseLeadingGlobals, STANDARD_GLOBAL_FLAGS, type GlobalFlag, type Globals, type Print, type ProcedureCli } from "@procedures/cli-kit";
import { Client, LocalTransport, seconds, tracingInterceptor, type Interceptor, type ProcedureRegistry } from "@procedures/client";
import { createMcpHost, type McpHost, type McpHostFaces } from "@procedures/mcp-server";
import { leaseMiddleware, type LeaseMiddlewareOptions } from "./middleware.ts";
import { leasedRegistry } from "./module.ts";

/** The name of the command, of the MCP server and of the service in the telemetry. */
export const HOST_NAME = "headroom-leased";

/** The five procedures that run a heavy command, each one under a lease. */
export const LEASED_PROCEDURES: readonly string[] = ["vitest.run", "pnpm.install", "tsc.check", "playwright.test", "docker.build"];

/**
 * The procedures that the host offers: the five procedures, and `command.map`, which starts no program. The registry also has
 * `shell.run`. The host does not offer it, because it runs each command with no lease.
 */
export const HOST_PROCEDURES: readonly string[] = [...LEASED_PROCEDURES, "command.map"];

/** The text that an MCP client gives to its model. */
const INSTRUCTIONS =
  "These tools run the heavy commands of a repository under a lease of headroom: the tests, the install, the type check, the browser tests and the image build. " +
  "A call waits until the computer has the memory. Give the folder of the project in cwd. The tool command.map tells which tool runs a command line.";

const require = createRequire(import.meta.url);

/** This function gives the headroom program of this repository: Node.js and its script. It needs no shell, also on Windows. */
export function headroomProgram(): readonly string[] {
  return [process.execPath, require.resolve("@headroom/daemon/src/cli.ts")];
}

/** This function gives the version of this package, from its `package.json`. */
export function hostVersion(): string {
  const { version } = require("../package.json") as { version?: unknown };
  return typeof version === "string" ? version : "unknown";
}

/** The options of both faces of the host. */
export interface LeasedHostOptions extends LeaseMiddlewareOptions {
  /** The registry of the procedures. The default is `leasedRegistry()`. */
  readonly registry?: ProcedureRegistry | undefined;
}

/** This function gives the interceptors of each call: first its span and its metrics, then its lease. */
export function hostInterceptors(options: LeaseMiddlewareOptions = {}): readonly Interceptor[] {
  return [tracingInterceptor({ onSpan: () => undefined }), leaseMiddleware({ command: headroomProgram(), ...options })];
}

/** The flags of the host, next to the standard flags. */
export const HOST_FLAGS: readonly GlobalFlag[] = [
  { long: "wait", takesValue: true, description: "The longest wait for a lease, for example 10m" },
  { long: "holder", takesValue: true, description: "The holder of the leases" },
];

/** This function gives the options of the middleware that the flags set. */
function leaseFlags({ wait, holder }: Globals): LeaseMiddlewareOptions {
  return { ...(typeof wait === "string" ? { wait } : {}), ...(typeof holder === "string" ? { holder } : {}) };
}

/** The options of `leasedProgram`. */
export interface LeasedProgramOptions extends LeasedHostOptions {
  /** The print functions. The default writes to the output of this process. */
  readonly print?: Print | undefined;
}

/** This function makes the command: one subcommand for each procedure of the host. The flags come from its input schema. */
export function leasedProgram({ print, registry = leasedRegistry(), ...lease }: LeasedProgramOptions = {}): ProcedureCli {
  return createProcedureCli({
    name: HOST_NAME,
    version: hostVersion(),
    description: "runs the heavy commands of a repository, each one under a lease of headroom",
    procedures: registry.getAll().filter((procedure) => HOST_PROCEDURES.includes(procedure.path.join("."))),
    globals: HOST_FLAGS,
    client: (globals) => {
      const interceptors = [...hostInterceptors({ ...lease, ...leaseFlags(globals) })];
      const client = new Client({ transport: new LocalTransport({ registry, interceptors }) }).useRegistry(registry);
      return { stream: (method, payload, call) => client.stream(method, payload, call?.signal ? { signal: call.signal } : {}) };
    },
    footer: [`${HOST_NAME} mcp starts an MCP server over stdio with the same procedures.`],
    ...(print === undefined ? {} : { print }),
  });
}

/** The options of `leasedMcpHost`. */
export interface LeasedMcpOptions extends LeasedHostOptions {
  /** The faces of the server. The default is stdio. */
  readonly faces?: McpHostFaces | undefined;
}

/** This function makes the MCP server: one tool for each procedure of the host. It starts nothing. */
export function leasedMcpHost({ faces = { stdio: true }, registry = leasedRegistry(), ...lease }: LeasedMcpOptions = {}): McpHost {
  return createMcpHost({
    registry,
    surface: [...HOST_PROCEDURES],
    interceptors: hostInterceptors(lease),
    name: HOST_NAME,
    version: hostVersion(),
    instructions: INSTRUCTIONS,
    faces,
  });
}

/** One command as a part of a service: the part for the runner, and the exit code of the command. */
interface CommandPart {
  readonly part: TransportImpl;
  readonly code: () => Promise<number>;
}

/** This function makes the part. The drain aborts the command and then waits for its end, so headroom stops its job first. */
function commandPart(run: (signal: AbortSignal) => Promise<number>): CommandPart {
  const stop = new AbortController();
  let running = false;
  let code: Promise<number> = Promise.resolve(0);
  return {
    code: () => code,
    part: {
      start: () => {
        running = true;
        code = run(stop.signal).finally(() => {
          running = false;
        });
      },
      stopIntake: () => undefined,
      drain: async () => {
        stop.abort();
        await code.catch(() => undefined);
      },
      inFlight: () => (running ? 1 : 0),
      close: () => undefined,
    },
  };
}

/** This function gives the service of the host. Its one process has no probe, so its checks gate nothing. */
function hostService(): ServiceBuilder {
  return service(HOST_NAME)
    .profile(ephemeral)
    .readiness({ type: "debounce", interval: seconds(5), failAfter: 3, recoverAfter: 1 })
    .liveness({ type: "window", failAfter: seconds(45) })
    .startup(seconds(30));
}

/**
 * This function runs the host for the arguments of its command line, and gives the exit code. The exit code is 2 for a wrong
 * command line of `mcp`. The export of the telemetry has the settings file of the daemon.
 */
export async function runLeasedHost(argv: readonly string[], options: RunOptions = {}): Promise<number> {
  // The output of the MCP server has the protocol, so each line for a person goes to the error output.
  const printer = createPrinter({ out: process.stderr });
  const settings = otelEnvPath();
  try {
    loadOtelEnv(settings);
  } catch (error) {
    printer.line(`${HOST_NAME} does not export its telemetry: the settings file ${settings} is bad: ${error instanceof Error ? error.message : String(error)}`);
  }
  const run: RunOptions = { telemetry: { version: hostVersion() }, ...options };
  const first = parseLeadingGlobals(argv, { globals: [...STANDARD_GLOBAL_FLAGS, ...HOST_FLAGS] });
  if (first.rest[0] === "mcp") {
    const after = parseLeadingGlobals(first.rest.slice(1), { globals: HOST_FLAGS });
    const problems = [...first.errors, ...after.errors, ...after.rest.map((word) => `${HOST_NAME} mcp does not know the word ${word}`)];
    if (problems.length > 0) {
      for (const problem of problems) printer.line(problem);
      return 2;
    }
    const life = await leasedMcpHost(leaseFlags({ ...first.globals, ...after.globals })).declare(hostService()).run(run);
    return life.done;
  }
  const { part, code } = commandPart((signal) => leasedProgram().run(argv, { signal }));
  const life = await hostService().server("command", {}, part).run(run);
  if (life.state !== "running") return life.done;
  return life.shutdown("the command ended", { code: await code() });
}
