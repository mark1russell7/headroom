/**
 * The service: the daemon starts at login, and starts again when it stops.
 *
 * - On Windows, a scheduled task of the user starts `headroom serve` at logon. The task starts it again
 *   every 2 minutes when it stops. `conhost --headless` keeps the console window hidden.
 * - On Linux, a systemd user unit starts it, and starts it again after a failure.
 *
 * A service manager starts the daemon outside the process tree of a Claude Code session, so the
 * low-memory guard of a session cannot stop it.
 */

import { withErrorKind } from "@mark1russell7/otel-ts/error-kind";
import { spawnSync } from "node:child_process";
import { mkdirSync } from "node:fs";
import { homedir, userInfo } from "node:os";
import { join } from "node:path";
import { nodeHostPorts, type HostPorts } from "@mark1russell7/service/host";
import { NOT_SUPPORTED, noteOwnStart, processIsAlive, startOutsideJob, utcClock, waitsForRoom, type Lease, type Status } from "@headroom/core";
import { answers, connect, connectTo, isNetworkError, type Connection } from "./client.ts";
import { killTree } from "./gateway.ts";
import { discoveryPath, headroomHome, logPath, readDiscovery, takePlannedStop, writePlannedStop } from "./paths.ts";
import { stableCli } from "./deploy.ts";
import { printer } from "./print.ts";
import type { DaemonStatus, StopAnswer } from "./procedures.ts";
import type { IdleRestartState, PendingRestart } from "./restart.ts";
import { SERVICE_NAME, serviceSpec, windowsArg, windowsTaskUser, type ServiceCommand } from "./service-definition.ts";
import { serviceManagerOf, type ExecResult, type ServiceHost, type ServiceManager } from "./service-manager.ts";
import { endService } from "./service-stop.ts";

/**
 * The title of the daemon process. The command line of the daemon contains it. Thus a search can find
 * the daemon by its title, not by `cli.ts`.
 */
export const DAEMON_TITLE = "headroom-daemon";

export { argsAfterCli, SERVICE_NAME, systemdArg, systemdArgs, systemdUnit, windowsArg, windowsArgs, windowsTaskUser, windowsTaskXml, type ServiceCommand } from "./service-definition.ts";

/**
 * This function gives the command of the service: this Node and a CLI, with the arguments of `serve`. The default CLI
 * is this CLI. A CLI of the current release of `headroom deploy` gives its path through the link `current`, so the
 * next deploy changes only the link.
 */
export function serviceCommand(serveArgs: readonly string[] = [], cli: string = stableCli(join(import.meta.dirname, "cli.ts"))): ServiceCommand {
  return { node: process.execPath, nodeOptions: [`--title=${DAEMON_TITLE}`], cli, args: ["serve", "--background", "--log", logPath(), ...serveArgs] };
}

function unitPath(): string {
  return join(process.env["XDG_CONFIG_HOME"] ?? join(homedir(), ".config"), "systemd", "user", `${SERVICE_NAME}.service`);
}

function windowsUser(): string {
  return windowsTaskUser(process.env["USERDOMAIN"], userInfo().username);
}

/** This function starts a program, prints what it writes, and gives its exit code. */
function exec(file: string, args: readonly string[], quiet: boolean = false): ExecResult {
  noteOwnStart(file);
  const result = spawnSync(file, args, { encoding: "utf8", windowsHide: true });
  const out = `${result.stdout ?? ""}${result.stderr ?? ""}`.trim();
  if (result.error) return { code: 127, out: result.error.message };
  if (!quiet && out) printer.line(out);
  return { code: result.status ?? 1, out };
}

/** This function gives the ports of the shared service host. Each command goes in the count of the own starts. */
function hostPorts(): HostPorts {
  const ports = nodeHostPorts();
  return {
    ...ports,
    commands: {
      run: (file, args, options) => {
        noteOwnStart(file);
        return ports.commands.run(file, args, options);
      },
    },
  };
}

/** This function stops the service or removes it, through the shared service host. */
function end(operation: "stop" | "remove"): Promise<number> {
  return endService(operation, {
    spec: serviceSpec(serviceCommand(), process.platform),
    ports: hostPorts(),
    discovery: discoveryPath(),
    pid: readDiscovery()?.pid ?? null,
    connection: connect(),
    waitMs: CLEAN_STOP_WAIT_MS,
    plan: writePlannedStop,
    unplan: () => void takePlannedStop(),
    say: (line) => printer.line(line),
    fail: (line) => printer.error(line),
  });
}

/** This function gives the host of this computer for a service manager. */
function thisHost(): ServiceHost {
  return {
    exec,
    home: headroomHome(),
    logPath: logPath(),
    unitPath: unitPath(),
    taskUser: windowsUser(),
    userName: userInfo().username,
    daemonPid: () => readDiscovery()?.pid ?? null,
    isAlive: processIsAlive,
    stopDaemon: (pid) => {
      writePlannedStop(pid);
      killTree(pid);
    },
    planStop: writePlannedStop,
    unplanStop: () => void takePlannedStop(),
    startOutsideJob: (commandLine, cwd) => startOutsideJob(commandLine, cwd),
    say: (line) => printer.line(line),
    fail: (line) => printer.error(line),
  };
}

/** This function gives the service manager of this computer, or `null` when headroom has no service on its platform. */
function manager(print: Partial<Pick<ServiceHost, "say" | "fail">> = {}): ServiceManager | null {
  return serviceManagerOf(process.platform, { ...thisHost(), ...print });
}

function unsupported(): number {
  printer.error(`headroom service supports Windows and Linux, not ${process.platform}.`);
  return 1;
}

/** This function gives the arguments of the registered service after its CLI, or `null` when no definition is found. */
export function registeredArgs(): string[] | null {
  return manager()?.registeredArgs() ?? null;
}

/**
 * This function registers the service again with another CLI, and keeps the arguments of the definition. It does not
 * start or stop the daemon: the next start uses the new CLI. With no registered service, it changes nothing.
 */
export function pointTo(cli: string): ExecResult {
  const service = manager();
  const args = service?.registeredArgs() ?? null;
  if (service === null || args === null) return { code: 0, out: "headroom: no service definition is registered, so only the command file changed." };
  const defined = service.define({ ...serviceCommand([], cli), args }, true);
  return defined.code === 0 ? { code: 0, out: `headroom: ${service.label} starts ${cli}.` } : defined;
}

/** This function registers the service and starts it. It gives the exit code. */
export function install(serveArgs: readonly string[] = []): number {
  const service = manager();
  if (service === null) return unsupported();
  mkdirSync(headroomHome(), { recursive: true });
  return service.install(serviceCommand(serveArgs));
}

/** The options of `restart()`. */
export interface RestartOptions {
  /** True: restart at once. False (the default): wait until no lease waits, because an old client can lose its wait. */
  readonly now?: boolean | undefined;
  /** The longest wait for the queue, in ms. The default is 60 minutes. */
  readonly waitMs?: number | undefined;
  /**
   * The process ID of a daemon that stops by itself, for the helper of `--when-idle`. The restart waits until this
   * process exits, and does not stop its process tree, because the helper is in that tree.
   */
  readonly after?: number | undefined;
  /** This function prints the lines of the restart. The default is the output of the command. */
  readonly log?: ((line: string) => void) | undefined;
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** A job with a process that runs at a restart (H202). */
export interface RunningJob {
  readonly id: string;
  readonly job: string;
  readonly pid: number;
}

/** This function gives the jobs with a process among the leases. A granted lease with no process has no job that runs yet. */
export function runningJobs(leases: readonly Pick<Lease, "id" | "job" | "pid" | "state">[]): RunningJob[] {
  return leases.flatMap((lease) => (lease.state === "granted" && lease.pid !== null ? [{ id: lease.id, job: lease.job, pid: lease.pid }] : []));
}

/**
 * This function gives the lines about the jobs across a restart (H202). One line comes before the stop of the daemon,
 * and one line comes after the start of the new daemon. A job that ended in the restart can have ended by itself. Thus
 * the line names the command that tells its exit.
 */
export function acrossLines(running: readonly RunningJob[], isAlive: (pid: number) => boolean): { readonly before: string | null; readonly after: string | null } {
  if (running.length === 0) return { before: null, after: null };
  const names = running.map((each) => `${each.job} (process ${each.pid})`).join(", ");
  const ended = running.filter((each) => !isAlive(each.pid));
  const kept = running.length - ended.length;
  const after =
    ended.length === 0
      ? `The ${running.length} jobs that ran before the restart still run.`
      : `${kept} of ${running.length} jobs still run. These jobs ended in the restart: ${ended.map((each) => `${each.job} (lease ${each.id})`).join(", ")}. The command headroom job <lease> tells the exit of each.`;
  return { before: `${running.length} jobs run across the restart: ${names}.`, after };
}

/** This function reads the jobs that run from the daemon, or gives none when it does not answer. */
async function readRunningJobs(): Promise<RunningJob[]> {
  const connection = connect();
  if (!connection) return [];
  try {
    return runningJobs((await connection.call<Status>(["resources", "status"], {})).leases);
  } catch {
    return [];
  }
}

/** This function waits until a process exits. It gives false when the process is still alive at the end of the time. */
async function exited(pid: number, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  // no-raw-loop: one command waits for the exit of a process (ends at its time limit)
  while (processIsAlive(pid)) {
    if (Date.now() > deadline) return false;
    await sleep(250);
  }
  return true;
}

/** The longest wait for a clean stop of the daemon before a forced stop, in milliseconds (h291). */
export const CLEAN_STOP_WAIT_MS = 30_000;

/** The parts of `stopCleanly`. A test gives fakes. */
export interface CleanStopParts {
  /** The connection to the daemon, or `null` when none runs. */
  readonly connection: Connection | null;
  /** This function tells if the process `pid` exited in `timeoutMs`. */
  readonly exited: (pid: number, timeoutMs: number) => Promise<boolean>;
  readonly say: (line: string) => void;
  readonly waitMs?: number;
}

/**
 * This function asks the daemon `pid` for a clean stop, and waits until it exits (h291). It gives true when the daemon
 * stopped. A forced stop skips the hand-off of the daemon queue. Thus each detached job that waits loses its start,
 * because the daemon holds the start in memory only (H64). On 2026-12-11, `service restart --now` lost 6 jobs that way. A
 * daemon of an older version has no `service.stop`. Then the function gives false, and the caller forces the stop as before.
 */
export async function stopCleanly(pid: number, reason: string, parts: CleanStopParts): Promise<boolean> {
  if (parts.connection === null) return false;
  let handOff: number;
  try {
    handOff = (await parts.connection.call<StopAnswer>(["service", "stop"], { reason })).handOff;
  } catch (error) {
    parts.say(`headroom: the daemon (process ${pid}) did not take a clean stop: ${error instanceof Error ? error.message : String(error)}`);
    return false;
  }
  const waitMs = parts.waitMs ?? CLEAN_STOP_WAIT_MS;
  if (await parts.exited(pid, waitMs)) {
    parts.say(`headroom: the daemon (process ${pid}) stopped cleanly. ${handOff} detached jobs that waited got a client, which waits for the next daemon.`);
    return true;
  }
  parts.say(`headroom: the daemon (process ${pid}) did not stop in ${waitMs / 1000} s after its clean stop.`);
  return false;
}

/**
 * This function restarts the daemon through its service, for example to load a new version. It marks the stop
 * as planned, so the next daemon does not report it as a stop by another process. It gives the exit code.
 */
export async function restart(options: RestartOptions = {}): Promise<number> {
  const say = options.log ?? ((line: string) => printer.line(line));
  const fail = options.log ?? ((line: string) => printer.error(line));
  const service = manager({ say, fail });
  if (service === null) return unsupported();
  const deadline = Date.now() + (options.waitMs ?? 3_600_000);
  // no-raw-loop: one restart waits for the jobs in the queue (ends at the deadline of the command)
  while (!options.now && options.after === undefined) {
    const connection = connect();
    if (!connection) break;
    // H31: a lease that waits for a condition does not hold the restart. The new daemon keeps it.
    const waiting = (await connection.call<Status>(["resources", "status"], {})).leases.filter(waitsForRoom).length;
    if (waiting === 0) break;
    if (Date.now() > deadline) {
      fail(`headroom: ${waiting} leases still wait. No restart. Use --now to restart anyway, or --when-idle.`);
      return 75;
    }
    say(`${waiting} leases wait. The restart waits for them. Next check in 30 s. With --when-idle, the daemon does the wait.`);
    await sleep(30_000);
  }
  let oldPid = readDiscovery()?.pid ?? null;
  // H202: the jobs that run keep running across the restart. The restart names them, and checks them after the restart.
  const running = options.after === undefined ? await readRunningJobs() : [];
  const before = acrossLines(running, () => true).before;
  if (before !== null) say(before);
  if (options.after !== undefined) {
    oldPid = options.after;
    if (!(await exited(options.after, 30_000))) {
      fail(`The daemon (process ${options.after}) did not stop in 30 s. The restart stops it.`);
      try {
        process.kill(options.after);
      } catch {
        // The process stopped before the kill.
      }
    }
  }
  // h291: a clean stop first, so each detached job that waits gets a client. A daemon that does not stop gets the kill of the service.
  if (options.after === undefined && oldPid !== null && processIsAlive(oldPid)) {
    writePlannedStop(oldPid);
    await stopCleanly(oldPid, "a restart of the service", { connection: connect(), exited, say });
  }
  const code = service.restart(oldPid, options.after !== undefined);
  if (code !== 0) return code;
  // no-raw-loop: one restart waits for the new daemon (ends after 60 looks)
  for (let attempt = 1; attempt <= 60; attempt++) {
    await sleep(1000);
    const fresh = readDiscovery();
    if (fresh && fresh.pid !== oldPid && (await answers(fresh))) {
      say(`headroom restarted: process ${fresh.pid}.`);
      const after = acrossLines(running, processIsAlive).after;
      if (after !== null) say(after);
      return 0;
    }
    service.kick(attempt);
  }
  fail("headroom did not answer 60 s after the restart. Look at the log: headroom service status");
  return 1;
}

/** The title of the helper process of `--when-idle`. It is not the title of the daemon, so a search for the daemon does not find the helper. */
export const RESTART_TITLE = "headroom-restart";

/** This function gives the command line of the helper that restarts the task after the daemon `pid` stops. */
export function helperCommandLine(pid: number, command: ServiceCommand = serviceCommand()): string {
  const args = [command.node, `--title=${RESTART_TITLE}`, command.cli, "service", "restart", "--after", String(pid), "--log", logPath()];
  return args.map(windowsArg).join(" ");
}

/**
 * This function starts the restart of the daemon from the daemon itself, at the first tick when no lease waits. It
 * gives true when the daemon must stop itself after the call.
 *
 * The choice of the mechanism on Windows:
 *
 * - The task has the `MultipleInstancesPolicy` `IgnoreNew`. Thus `schtasks /Run` has no effect while the old daemon runs.
 * - Task Scheduler puts the processes of the task in a job object. A process in that job can keep the task active, or
 *   stop with the task.
 * - Option a: the daemon stops, and the repeat trigger of the task starts it again. The gap is up to 2 minutes.
 * - Option b, the choice: the daemon starts a helper outside the job, with `CREATE_BREAKAWAY_FROM_JOB`. Then the daemon
 *   stops cleanly. The helper waits for the exit of the daemon and starts the task. The gap is approximately 3 seconds.
 * - Option a stays as the fallback. When the helper does not start the task, the repeat trigger starts the daemon.
 * - The daemon writes the mark of a planned stop first. Thus no `stop` alert starts, and `headroom run` waits for the
 *   new daemon.
 *
 * On Linux, `systemctl --no-block restart` gives the restart to systemd. systemd stops the daemon with a signal.
 */
export async function restartFromDaemon(pid: number, log: (line: string) => void): Promise<boolean> {
  const service = manager();
  if (service === null) throw withErrorKind(new Error(`headroom service supports Windows and Linux, not ${process.platform}`), NOT_SUPPORTED);
  return service.restartFromDaemon(pid, helperCommandLine(pid), log);
}

/** The options of `restartWhenIdle()`. */
export interface RestartWhenIdleOptions {
  /** True: cancel the restart that waits. */
  readonly cancel?: boolean | undefined;
  /** The bound of the wait, in ms (h297). At the bound, the daemon restarts also while leases wait. The default of the daemon is 10 minutes. */
  readonly boundMs?: number | undefined;
}

/** This function writes the line of a restart that waits for an idle queue. */
export function pendingLine(pending: PendingRestart): string {
  const bound = pending.boundAt === undefined ? "" : `, at ${utcClock(pending.boundAt)} at the latest`;
  return `A restart waits for an idle queue (asked at ${utcClock(pending.askedAt)}${bound}).`;
}

/**
 * This function writes the answer to a request for a restart for an idle queue. A daemon before h297 gives no bound, and
 * then the line names no bound.
 */
export function whenIdleLine(state: IdleRestartState): string {
  const boundAt = state.pending?.boundAt;
  const bound = boundAt === undefined ? "" : `, or at ${utcClock(boundAt)} at the latest. At the bound, each lease that waits keeps its place`;
  return `headroom restarts when no lease waits${bound} (now: ${state.waiting} waiting).`;
}

/**
 * This function asks the daemon to restart itself at the first tick when no lease waits, or at the bound (h297). It does
 * not wait. Without a daemon, it starts the normal restart. It gives the exit code.
 */
export async function restartWhenIdle(options: RestartWhenIdleOptions = {}): Promise<number> {
  const cancel = options.cancel === true;
  const connection = connect();
  if (!connection) {
    if (cancel) return (printer.line("headroom does not run, so no restart waits."), 0);
    printer.line("headroom does not run, so the normal restart starts.");
    return restart({ now: true });
  }
  let state: IdleRestartState;
  try {
    state = await connection.call<IdleRestartState>(["service", "restartWhenIdle"], { cancel, ...(options.boundMs === undefined ? {} : { boundMs: options.boundMs }) });
  } catch (error) {
    if (isNetworkError(error)) {
      if (cancel) return (printer.line("The daemon does not answer, so no restart waits."), 0);
      printer.line("The daemon does not answer, so the normal restart starts.");
      return restart({ now: true });
    }
    printer.error(`headroom: the daemon refused the request (${error instanceof Error ? error.message : String(error)}).`);
    printer.error("An older daemon has no --when-idle. Use: headroom service restart");
    return 1;
  }
  if (cancel) printer.line(state.restarting ? "The restart started already." : "No restart waits for an idle queue.");
  else if (state.restarting) printer.line("headroom restarts.");
  else printer.line(whenIdleLine(state));
  return 0;
}

/**
 * This function stops the daemon and keeps it stopped until `start()`, for example while its folder moves. On Windows, it
 * disables the task. On Linux, it disables the unit, so the next login or boot does not start the daemon again.
 */
export async function stop(): Promise<number> {
  return end("stop");
}

/**
 * This function stops the daemon at once with no clean stop, and keeps it stopped until `start()`. The rollback of a deploy
 * uses it: a broken release can give no answer. A detached job that waits loses its start, and its log tells it (h291).
 */
export function stopAtOnce(): number {
  return manager()?.stop() ?? unsupported();
}

/** This function enables the service again and starts the daemon. It gives the exit code. */
export function start(): number {
  return manager()?.start() ?? unsupported();
}

/** This function stops the daemon and removes the service. It gives the exit code. */
export async function uninstall(): Promise<number> {
  return end("remove");
}

/** This function prints the state of the service and tells if the daemon answers. */
export async function status(): Promise<number> {
  const service = manager();
  if (service === null) return unsupported();
  service.status();
  const running = readDiscovery();
  const live = running !== null && (await answers(running));
  printer.line(live && running ? `The daemon answers at ${running.endpoint} (process ${running.pid}).` : "The daemon does not answer.");
  if (live && running) {
    const pending = (await connectTo(running).call<DaemonStatus>(["resources", "status"], {}).catch(() => null))?.restart;
    if (pending) printer.line(pendingLine(pending));
  }
  return live ? 0 : 1;
}
