/**
 * The service managers of the daemon (H269): Task Scheduler on Windows, and the systemd user manager on Linux.
 *
 * Each manager does the steps of one operating system through an injected host: the commands, the files, the
 * daemon process and the printed lines. Thus a test of each manager operates on each platform with a fake host,
 * and examines each command and each line.
 */

import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { StartedProcess } from "@headroom/core";
import { utf16le } from "@mark1russell7/service/host";
import { argsAfterCli, readTaskFile, SERVICE_NAME, systemdArgs, systemdUnit, unxml, windowsArgs, windowsTaskXml, type ServiceCommand } from "./service-definition.ts";

/** The exit code of a command, and the text that it wrote. */
export interface ExecResult {
  readonly code: number;
  readonly out: string;
}

/** The parts of the computer that a service manager uses. The daemon gives the real host, and a test gives a fake. */
export interface ServiceHost {
  /** This function starts a program with its arguments and no shell. Without `quiet`, it prints what the program writes. */
  exec(file: string, args: readonly string[], quiet?: boolean): ExecResult;
  /** The folder of headroom, for the definition of the task. */
  readonly home: string;
  /** The log file of the daemon. */
  readonly logPath: string;
  /** The file of the systemd user unit. */
  readonly unitPath: string;
  /** The user of the task, for example `HOST\name`. */
  readonly taskUser: string;
  /** The login name of the user, for linger. */
  readonly userName: string;
  /** This function gives the process ID of the daemon from its discovery file, or `null`. */
  daemonPid(): number | null;
  /** This function tells if a process is alive. */
  isAlive(pid: number): boolean;
  /** This function marks the stop of the daemon as planned, and stops its process tree. */
  stopDaemon(pid: number): void;
  /** This function marks the next stop of the daemon as planned. */
  planStop(pid: number): void;
  /** This function removes the mark of a planned stop. */
  unplanStop(): void;
  /** This function starts a process outside the job object of this process (Windows). */
  startOutsideJob(commandLine: string, cwd: string): Promise<StartedProcess>;
  /** This function prints a line of progress. */
  say(line: string): void;
  /** This function prints a line of failure. */
  fail(line: string): void;
}

/** The steps of the service on one operating system. */
export interface ServiceManager {
  readonly platform: "win32" | "linux";
  /** The name of the service in a line, for example `the task "headroom"`. */
  readonly label: string;
  /** This function gives the arguments after the CLI in the registered definition, or `null` when no definition is found. */
  registeredArgs(): string[] | null;
  /** This function writes the definition and registers it. It does not start or stop the daemon. */
  define(command: ServiceCommand, quiet: boolean): ExecResult;
  /** This function registers the service and starts it. It gives the exit code. */
  install(command: ServiceCommand): number;
  /**
   * This function starts the restart of the service. `oldPid` is the daemon before the restart. `waited` is true when
   * the caller waited for the exit of that daemon already. It gives the exit code.
   */
  restart(oldPid: number | null, waited: boolean): number;
  /** This function starts the service again while a restart waits for the new daemon. `attempt` counts from 1. */
  kick(attempt: number): void;
  /** This function starts the restart from the daemon itself. It gives true when the daemon must stop itself. */
  restartFromDaemon(pid: number, helperLine: string, log: (line: string) => void): Promise<boolean>;
  /** This function stops the daemon and keeps it stopped until `start`. It gives the exit code. */
  stop(): number;
  /** This function enables the service again and starts the daemon. It gives the exit code. */
  start(): number;
  /** This function stops the service and removes its definition. It gives the exit code. */
  remove(): number;
  /** This function prints the state of the service. It gives the exit code of the query. */
  status(): number;
}

/** The count of checks of 1 s between two starts of the task while a restart waits. */
const KICK_EVERY = 10;

/** The lines of `schtasks /Query /V /FO LIST` that `status` prints. */
const TASK_KEYS = /^(Status|Last Run Time|Last Result|Next Run Time|Task To Run):/;

/** This function gives the manager of the scheduled task of the user on Windows. */
export function windowsTaskManager(host: ServiceHost): ServiceManager {
  const label = `the task "${SERVICE_NAME}"`;
  const file = join(host.home, "service.xml");
  const run = (quiet: boolean): ExecResult => host.exec("schtasks", ["/Run", "/TN", SERVICE_NAME], quiet);
  const define = (command: ServiceCommand, quiet: boolean): ExecResult => {
    // Task Scheduler reads the definition as UTF-16 with a byte order mark.
    writeFileSync(file, utf16le(windowsTaskXml(command, host.taskUser)));
    return host.exec("schtasks", ["/Create", "/TN", SERVICE_NAME, "/XML", file, "/F"], quiet);
  };
  return {
    platform: "win32",
    label,
    registeredArgs() {
      try {
        const match = /<Arguments>([\s\S]*?)<\/Arguments>/.exec(readTaskFile(file));
        return match?.[1] === undefined ? null : argsAfterCli(windowsArgs(unxml(match[1])));
      } catch {
        return null;
      }
    },
    define,
    install(command) {
      const created = define(command, false);
      if (created.code !== 0) return created.code;
      const started = run(false);
      if (started.code === 0) host.say(`The task "${SERVICE_NAME}" starts headroom at logon. The log is ${host.logPath}.`);
      return started.code;
    },
    restart(oldPid, waited) {
      if (!waited && oldPid !== null && host.isAlive(oldPid)) host.stopDaemon(oldPid);
      const code = run(true).code;
      if (code !== 0) host.fail(`The task "${SERVICE_NAME}" did not start. Register it with: headroom service install`);
      return code;
    },
    kick(attempt) {
      // The task ignores a start while its old instance still ends (IgnoreNew). Thus the restart starts the task again.
      if (attempt % KICK_EVERY === 0) run(true);
    },
    async restartFromDaemon(pid, helperLine, log) {
      host.planStop(pid);
      try {
        const helper = await host.startOutsideJob(helperLine, host.home);
        const job = helper.jobFlags === null ? "The daemon is in no job." : `The job of the daemon has the limit flags 0x${helper.jobFlags.toString(16)}.`;
        const where = helper.breakaway ? "outside the job of the task" : "in the job of the task, because the job refused a breakaway";
        log(`The helper (process ${helper.pid}) runs ${where}. It starts the task after this daemon stops. ${job}`);
      } catch (error) {
        log(`The helper did not start: ${error instanceof Error ? error.message : String(error)}. The task starts the daemon in 2 minutes or less.`);
      }
      return true;
    },
    stop() {
      const disabled = host.exec("schtasks", ["/Change", "/TN", SERVICE_NAME, "/DISABLE"], true).code;
      if (disabled !== 0) return (host.fail(`The task "${SERVICE_NAME}" is not registered.`), disabled);
      const pid = host.daemonPid();
      if (pid !== null && host.isAlive(pid)) host.stopDaemon(pid);
      host.say(`headroom stopped. The task "${SERVICE_NAME}" is disabled until: headroom service start`);
      return 0;
    },
    start() {
      const enabled = host.exec("schtasks", ["/Change", "/TN", SERVICE_NAME, "/ENABLE"], true).code;
      if (enabled !== 0) return (host.fail(`The task "${SERVICE_NAME}" is not registered. Register it with: headroom service install`), enabled);
      return run(false).code;
    },
    remove() {
      host.exec("schtasks", ["/End", "/TN", SERVICE_NAME], true);
      return host.exec("schtasks", ["/Delete", "/TN", SERVICE_NAME, "/F"], false).code;
    },
    status() {
      const query = host.exec("schtasks", ["/Query", "/TN", SERVICE_NAME, "/V", "/FO", "LIST"], true);
      if (query.code !== 0) {
        host.say(`The task "${SERVICE_NAME}" is not registered. Register it with: headroom service install`);
        return query.code;
      }
      // The list has one record for each trigger, so the same line can come twice.
      const lines = [...new Set(query.out.split(/\r?\n/).filter((line) => TASK_KEYS.test(line)))];
      host.say((lines.length > 0 ? lines : query.out.split(/\r?\n/)).join("\n"));
      return 0;
    },
  };
}

/** The state of linger of a user: on, off, or not known when `loginctl` did not answer. */
export type Linger = "on" | "off" | "unknown";

/**
 * This function gives the manager of the systemd user unit on Linux.
 *
 * A user unit operates in the user manager of systemd. Without linger, systemd starts that manager at the first
 * login and stops it at the last logout. Thus `install` turns on linger. Then the daemon starts at boot, and operates
 * on a computer with no login, for example a virtual machine of the workers.
 */
export function systemdUserManager(host: ServiceHost): ServiceManager {
  const unit = `${SERVICE_NAME}.service`;
  const systemctl = (args: readonly string[], quiet: boolean): ExecResult => host.exec("systemctl", ["--user", ...args], quiet);
  const define = (command: ServiceCommand, quiet: boolean): ExecResult => {
    mkdirSync(dirname(host.unitPath), { recursive: true });
    writeFileSync(host.unitPath, systemdUnit(command));
    return systemctl(["daemon-reload"], quiet);
  };
  const linger = (): Linger => {
    const shown = host.exec("loginctl", ["show-user", host.userName, "--property=Linger", "--value"], true);
    if (shown.code !== 0) return "unknown";
    return shown.out.trim() === "yes" ? "on" : "off";
  };
  const lingerOff = `An administrator turns it on with: loginctl enable-linger ${host.userName}`;
  return {
    platform: "linux",
    label: `the unit ${unit}`,
    registeredArgs() {
      try {
        const match = /^ExecStart=(.*)$/m.exec(readFileSync(host.unitPath, "utf8"));
        return match?.[1] === undefined ? null : argsAfterCli(systemdArgs(match[1]));
      } catch {
        return null;
      }
    },
    define,
    install(command) {
      const reloaded = define(command, false);
      if (reloaded.code !== 0) return reloaded.code;
      const enabled = systemctl(["enable", "--now", unit], false);
      if (enabled.code !== 0) return enabled.code;
      host.say(`The unit ${host.unitPath} starts headroom at login. Its log: journalctl --user -u ${SERVICE_NAME}`);
      if (linger() !== "on") {
        const turned = host.exec("loginctl", ["enable-linger", host.userName], true);
        if (turned.code === 0) host.say("Linger is on: systemd starts the unit at boot, also with no login.");
        else host.fail(`Linger is off: the unit stops at the last logout, and does not start at boot. ${lingerOff}`);
      }
      return 0;
    },
    restart() {
      // systemd stops the daemon with a signal, so the daemon stops cleanly and the stop is not reported.
      return systemctl(["restart", unit], false).code;
    },
    kick() {
      // systemd does not ignore a start, so a restart needs no second start.
    },
    async restartFromDaemon(pid) {
      host.planStop(pid);
      const result = systemctl(["--no-block", "restart", unit], true);
      if (result.code === 0) return false;
      host.unplanStop();
      throw new Error(`systemctl did not restart the unit: ${result.out}`);
    },
    stop() {
      return systemctl(["stop", unit], false).code;
    },
    start() {
      return systemctl(["start", unit], false).code;
    },
    remove() {
      const code = systemctl(["disable", "--now", unit], false).code;
      rmSync(host.unitPath, { force: true });
      systemctl(["daemon-reload"], true);
      return code;
    },
    status() {
      const code = systemctl(["status", unit, "--no-pager"], false).code;
      if (existsSync(host.unitPath)) {
        const state = linger();
        if (state === "on") host.say("Linger: on. systemd starts the unit at boot, also with no login.");
        else if (state === "off") host.say(`Linger: off. The unit stops at the last logout. ${lingerOff}`);
      }
      return code;
    },
  };
}

/** This function gives the service manager of a platform, or `null` when headroom has no service on it. */
export function serviceManagerOf(platform: NodeJS.Platform, host: ServiceHost): ServiceManager | null {
  if (platform === "win32") return windowsTaskManager(host);
  if (platform === "linux") return systemdUserManager(host);
  return null;
}
