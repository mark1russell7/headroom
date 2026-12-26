/**
 * The stop and the removal of the service, through the shared service host (H54). The shared host asks the daemon for its
 * clean stop, waits for its end, and stops its process tree when it stays.
 *
 * - On Windows, the shared host disables the task before it asks. Thus the trigger of every 2 minutes cannot start a new
 *   daemon in the stop.
 * - On Linux, systemd sends SIGTERM first, and the daemon does its clean stop on that signal. A daemon that stays did not
 *   start from the unit, for example `headroom serve` in a shell. Then this module asks it for its clean stop.
 * - A clean stop gives each detached job that waits a client (H64). A forced stop loses these starts (h291).
 */

import { withErrorKind } from "@mark1russell7/otel-ts/error-kind";
import { delay } from "@mark1russell7/algebra/clock";
import type { HostPorts, ServiceOutcome, ServiceSpec } from "@mark1russell7/service/host";
import { stopService, uninstallService } from "@mark1russell7/service/host";
import { errorMessage } from "@mark1russell7/text";
import type { Connection } from "./client.ts";
import type { StopAnswer } from "./procedures.ts";

/** The parts of `endService`. A test gives fakes. */
export interface EndServiceParts {
  readonly spec: ServiceSpec;
  readonly ports: HostPorts;
  /** The path of the discovery file of the daemon. */
  readonly discovery: string;
  /** The process ID of the daemon in the discovery file, or `null`. */
  readonly pid: number | null;
  /** The connection to the daemon, or `null` when none runs. */
  readonly connection: Connection | null;
  /** The longest wait for the clean stop, in milliseconds. */
  readonly waitMs: number;
  /** This function marks the stop of the daemon as planned, so the next daemon does not report it. */
  readonly plan: (pid: number) => void;
  /** This function removes the mark of a planned stop. */
  readonly unplan: () => void;
  readonly say: (line: string) => void;
  readonly fail: (line: string) => void;
}

/** This function gives the cause of an outcome that is not `done`. */
function problemOf(outcome: Exclude<ServiceOutcome, { readonly kind: "done" }>): string {
  if (outcome.kind === "failed") return outcome.problem;
  return outcome.kind === "refused" ? outcome.problems.join("; ") : `headroom service supports Windows and Linux, not ${outcome.platform}`;
}

/** The pause between two looks at a daemon that stops, in milliseconds. */
const LOOK_MS = 250;

/** This function waits until the process ends. It gives false when the process is alive at the end of the wait. */
async function ended(ports: HostPorts, pid: number, waitMs: number): Promise<boolean> {
  const deadline = ports.clock.now() + waitMs;
  // no-raw-loop: one command waits for the exit of a process (ends at its time limit)
  while (ports.processes.alive(pid) && ports.clock.now() < deadline) await delay(ports.clock, LOOK_MS);
  return !ports.processes.alive(pid);
}

/**
 * This function stops the service, or stops it and removes its definition. It gives the exit code. A forced stop keeps
 * the mark of a planned stop, because the discovery file of the daemon stays, and the next daemon finds it.
 */
export async function endService(operation: "stop" | "remove", parts: EndServiceParts): Promise<number> {
  const { spec, ports, pid, connection } = parts;
  const alive = pid !== null && ports.processes.alive(pid);
  if (alive) parts.plan(pid);
  const ask = async (): Promise<void> => {
    try {
      if (connection === null) throw withErrorKind(new Error("the daemon does not answer"), "unavailable");
      const { handOff } = await connection.call<StopAnswer>(["service", "stop"], { reason: operation === "stop" ? "a stop of the service" : "a removal of the service" });
      parts.say(`headroom: the daemon (process ${pid}) stops cleanly. ${handOff} detached jobs that waited get a client, which waits for the next daemon.`);
    } catch (error) {
      // A daemon of an older version has no `service.stop`. Then the shared host stops its process tree at once.
      parts.say(`headroom: the daemon (process ${pid}) did not take a clean stop: ${errorMessage(error)}`);
      throw error;
    }
  };
  const options = { discovery: parts.discovery, cleanStop: { wait: { value: parts.waitMs, unit: "ms" }, ask } };
  const outcome = await (operation === "stop" ? stopService(spec, ports, options) : uninstallService(spec, ports, options));
  // The stop of a unit does not touch a daemon that systemd did not start.
  const stays = alive && ports.processes.alive(pid) && !((await ask().then(() => true, () => false)) && (await ended(ports, pid, parts.waitMs)));
  // The clean stop of the daemon removes its discovery file. Then no daemon finds an old record, and the mark has no use.
  if (alive && (await ports.files.read(parts.discovery).catch(() => "")) === null) parts.unplan();
  if (outcome.kind !== "done") {
    parts.fail(`headroom: the service did not ${operation === "stop" ? "stop" : "go away"}: ${problemOf(outcome)}`);
    return 1;
  }
  if (stays) {
    parts.fail(`headroom: the service is stopped, but the daemon (process ${pid}) still runs. Stop that process.`);
    return 1;
  }
  parts.say(operation === "stop" ? "headroom stopped. It stays stopped until: headroom service start" : "headroom stopped, and its service is removed.");
  return 0;
}
