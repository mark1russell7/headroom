/**
 * The parts of the start that the full daemon and the read-only daemon share: the port, the registry, the policy and the
 * log file. The read-only daemon imports this module and not `daemon.ts`, so it does not load the parts of the full daemon.
 */

import { appendFileSync, renameSync, statSync } from "node:fs";
import { defineModule, hostPolicy, manifestProcedure, ProcedureRegistry, REGISTRY_READ_EFFECTS, registerModules, tracingInterceptor, withEffects, type AnyProcedure, type HostPolicy } from "@procedures/client";
import { withConnection } from "./caller.ts";

/** The default port of the daemon. */
export const DEFAULT_PORT = 4730;

/** A time between two ticks that counts as a sleep of the computer, also with no resume event (H30). The daemon ticks every 2 seconds. */
export const SLEEP_GAP_MS = 60_000;

/**
 * This function gives the registry of the daemon: the procedures of the daemon and `procedure.manifest`. The manifest lists
 * each procedure that the policy of the host exposes, with its schemas and effects. A procedures server reads it, and
 * forwards each call of a daemon procedure to the daemon over HTTP (`peerModule` of `@procedures/client`). The manifest
 * only reads the registry.
 */
export function daemonRegistry(procedures: readonly AnyProcedure[]): ProcedureRegistry {
  const registry = new ProcedureRegistry();
  registerModules(registry, [
    defineModule("@headroom/daemon", [...procedures]),
    defineModule("@headroom/manifest", withEffects(REGISTRY_READ_EFFECTS, [manifestProcedure])),
  ]);
  return registry;
}

/**
 * This function gives the policy of the host of the daemon: the token, and a span for each procedure call. The span continues
 * the trace of the `traceparent` of the caller, and the handler runs in it. With no context of OpenTelemetry, the interceptor
 * makes no span of the API. The principal of each call has the ports of its connection, so a handler can prove its caller.
 */
export function daemonPolicy(token: string): HostPolicy {
  return hostPolicy({ token, principalOf: withConnection, interceptors: [tracingInterceptor({ onSpan: () => undefined })] });
}

/** The options of `serve()`. */
export interface ServeOptions {
  /**
   * The port of the daemon. The default is `DEFAULT_PORT`. The port 0 gives a free port: the early listener binds it, and
   * the procedure host and the discovery file use the same port.
   */
  readonly port?: number | undefined;
  /** The time between two ticks of the engine. The default is 2 seconds. */
  readonly tickMs?: number | undefined;
  /** The memory that the broker keeps free, in MB. The default is 1024. */
  readonly reserveMb?: number | undefined;
  /** `foreground` in a terminal: a second Ctrl-C exits at once. `background` for a service. */
  readonly mode?: "foreground" | "background" | undefined;
  readonly log?: ((line: string) => void) | undefined;
  /** The time between two rounds of the canary lease, in ms. The default is `CANARY_EVERY_MS`, and 0 turns the canary off. */
  readonly canaryMs?: number | undefined;
}

/** The size at which the log file moves to `<file>.1`. */
const LOG_LIMIT = 1024 * 1024;

/** This function gives the size of a file, or 0 when the file does not exist. */
function sizeOf(path: string): number {
  try {
    return statSync(path).size;
  } catch {
    return 0;
  }
}

/**
 * This function gives a log that adds each line to a file, with the time. At `limit` bytes, the file moves to `<file>.1`.
 * When the move fails, the log reads the real size of the file and writes the line all the same.
 */
export function fileLog(path: string, limit: number = LOG_LIMIT): (line: string) => void {
  let size = sizeOf(path);
  return (line) => {
    const text = `${new Date().toISOString()} ${line}\n`;
    try {
      if (size + text.length > limit) {
        try {
          // A plain rename: this moves an old log, and a second try is not worth a wait of the daemon.
          renameSync(path, `${path}.1`);
          size = 0;
        } catch {
          // Another process removed the file, moved it or holds it open.
          size = sizeOf(path);
        }
      }
      appendFileSync(path, text);
      size += text.length;
    } catch {
      // A log that cannot write does not stop the daemon.
    }
  };
}
