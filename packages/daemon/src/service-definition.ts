/**
 * The definition of the service: the text of the scheduled task on Windows and of the systemd user unit on Linux.
 * The parse functions give the arguments back from that text. These functions read no file, except readTaskFile.
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { renderSystemdUnit, renderTaskXml, systemdArg, windowsArg, type ServiceSpec } from "@mark1russell7/service/host";
import { headroomHome } from "./paths.ts";

// The quotes of the arguments, the task of Windows and the unit of systemd come from the shared service host.
export { systemdArg, windowsArg };

/** The name of the scheduled task and of the systemd unit. */
export const SERVICE_NAME = "headroom";

/** The command that the service starts. */
export interface ServiceCommand {
  readonly node: string;
  /** The options of Node before the script, for example the title that marks the process. */
  readonly nodeOptions: readonly string[];
  readonly cli: string;
  readonly args: readonly string[];
}

/**
 * This function splits a Windows command line into its arguments, by the rules of `CommandLineToArgvW`: it is the
 * inverse of {@link windowsArg}.
 */
export function windowsArgs(line: string): string[] {
  const args: string[] = [];
  let current = "";
  let quoted = false;
  let started = false;
  for (let index = 0; index < line.length; index += 1) {
    const char = line[index] ?? "";
    if (char === "\\") {
      let slashes = 0;
      while (line[index] === "\\") {
        slashes += 1;
        index += 1;
      }
      if (line[index] === '"') {
        current += "\\".repeat(Math.floor(slashes / 2));
        if (slashes % 2 === 1) current += '"';
        else quoted = !quoted;
      } else {
        current += "\\".repeat(slashes);
        index -= 1;
      }
      started = true;
    } else if (char === '"') {
      quoted = !quoted;
      started = true;
    } else if (/\s/.test(char) && !quoted) {
      if (started) args.push(current);
      current = "";
      started = false;
    } else {
      current += char;
      started = true;
    }
  }
  if (started) args.push(current);
  return args;
}

/** This function splits the `ExecStart` line of a systemd unit into its arguments: it is the inverse of {@link systemdArg}. */
export function systemdArgs(line: string): string[] {
  const args: string[] = [];
  const pattern = /"((?:[^"\\]|\\.)*)"|(\S+)/g;
  for (const match of line.matchAll(pattern)) {
    const value = match[1] === undefined ? (match[2] ?? "") : match[1].replace(/\\(.)/g, "$1");
    args.push(value.replace(/%%/g, "%").replace(/\$\$/g, () => "$"));
  }
  return args;
}

/** This function gives the text of an XML file of Task Scheduler, which is UTF-16 with a byte order mark, or UTF-8. */
export function readTaskFile(file: string): string {
  const bytes = readFileSync(file);
  return bytes[0] === 0xff && bytes[1] === 0xfe ? bytes.subarray(2).toString("utf16le") : bytes.toString("utf8");
}

/** This function reverses the escapes of an XML text. */
export function unxml(text: string): string {
  return text.replace(/&(lt|gt|quot|apos|amp);/g, (_, name: string) => ({ lt: "<", gt: ">", quot: '"', apos: "'", amp: "&" })[name] ?? "");
}

/**
 * This function gives the arguments after the CLI in the command of a service definition, or `null` when the
 * definition has no CLI. Thus a new CLI path keeps the options of the install, for example `--port`.
 */
export function argsAfterCli(args: readonly string[]): string[] | null {
  const index = args.findIndex((arg) => arg.endsWith("cli.ts"));
  return index < 0 ? null : args.slice(index + 1);
}

/**
 * This function gives the user of the scheduled task: the domain and the name, with one backslash between them. With no
 * domain, it gives the name only. In a template, a single backslash escapes the dollar sign of the next placeholder.
 * Thus the code has two backslashes (h298).
 */
export function windowsTaskUser(domain: string | undefined, name: string): string {
  return domain ? `${domain}\\${name}` : name;
}

/** The time between two starts of the task of Windows, in minutes. While the daemon operates, the task ignores the start. */
const TASK_START_MINUTES = 2;

/** The wait of systemd before it starts the daemon again after a failure, in seconds. */
const UNIT_RESTART_SECONDS = 10;

/**
 * This function gives the service of the daemon as data for the shared service host. The shared host renders the definition,
 * stops the service and removes it.
 *
 * - On Windows, the task starts at logon. A second trigger starts it again every few minutes, when the daemon stopped.
 * - On Linux, `on: "failure"` keeps a daemon stopped that ended with the code 0, for example a second daemon.
 * - `keepsChildren` gives `KillMode=process`: a detached job lives across a restart of the daemon.
 */
export function serviceSpec(command: ServiceCommand, platform: NodeJS.Platform, everyMinutes: number = TASK_START_MINUTES): ServiceSpec {
  const windows = platform === "win32";
  return {
    name: SERVICE_NAME,
    description: "headroom: the memory and job broker of this computer. https://github.com/mark1russell7/headroom",
    program: command.node,
    args: [...command.nodeOptions, command.cli, ...command.args],
    ...(windows ? { cwd: headroomHome() } : {}),
    start: "logon",
    restart: windows ? { after: { value: everyMinutes, unit: "min" } } : { after: { value: UNIT_RESTART_SECONDS, unit: "s" }, on: "failure" },
    keepsChildren: true,
    stateDir: headroomHome(),
    console: "hidden",
  };
}

/** This function gives the definition of the scheduled task for a user, for example `HOST\name`. */
export function windowsTaskXml(command: ServiceCommand, user: string, everyMinutes: number = TASK_START_MINUTES): string {
  return renderTaskXml(serviceSpec(command, "win32", everyMinutes), { user, conhost: join(process.env["SystemRoot"] ?? "C:\\Windows", "System32", "conhost.exe") });
}

/** This function gives the systemd user unit. */
export function systemdUnit(command: ServiceCommand): string {
  return renderSystemdUnit(serviceSpec(command, "linux"));
}
