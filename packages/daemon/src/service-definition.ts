/**
 * The definition of the service: the text of the scheduled task on Windows and of the systemd user unit on Linux.
 * The parse functions give the arguments back from that text. These functions read no file, except readTaskFile.
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { escapeAttribute as xml } from "@mark1russell7/text";
import { headroomHome } from "./paths.ts";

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
    args.push(value.replace(/%%/g, "%"));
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
 * This function quotes one argument for a Windows command line. Backslashes before a quote and at the end are doubled.
 * One pass over the characters keeps the time linear, also for a long run of backslashes.
 */
export function windowsArg(arg: string): string {
  if (arg !== "" && !/[\s"]/.test(arg)) return arg;
  let quoted = '"';
  let slashes = 0;
  for (const char of arg) {
    if (char === "\\") {
      slashes += 1;
      continue;
    }
    quoted += char === '"' ? `${"\\".repeat(slashes * 2 + 1)}"` : `${"\\".repeat(slashes)}${char}`;
    slashes = 0;
  }
  return `${quoted}${"\\".repeat(slashes * 2)}"`;
}

/**
 * This function gives the user of the scheduled task: the domain and the name, with one backslash between them. With no
 * domain, it gives the name only. In a template, a single backslash escapes the dollar sign of the next placeholder.
 * Thus the code has two backslashes (h298).
 */
export function windowsTaskUser(domain: string | undefined, name: string): string {
  return domain ? `${domain}\\${name}` : name;
}

/**
 * This function gives the definition of the scheduled task for a user, for example `HOST\name`. One trigger
 * starts the task at logon. A second trigger starts it every few minutes from the time of the install. When the
 * daemon runs, the task ignores the second start.
 */
export function windowsTaskXml(command: ServiceCommand, user: string, everyMinutes: number = 2, from: Date = new Date()): string {
  const conhost = join(process.env["SystemRoot"] ?? "C:\\Windows", "System32", "conhost.exe");
  const args = ["--headless", command.node, ...command.nodeOptions, command.cli, ...command.args].map(windowsArg).join(" ");
  return `<?xml version="1.0" encoding="UTF-16"?>
<Task version="1.4" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">
  <RegistrationInfo>
    <Description>headroom: the memory and job broker of this computer. https://github.com/mark1russell7/headroom</Description>
    <URI>\\${SERVICE_NAME}</URI>
  </RegistrationInfo>
  <Triggers>
    <LogonTrigger>
      <Enabled>true</Enabled>
      <UserId>${xml(user)}</UserId>
    </LogonTrigger>
    <TimeTrigger>
      <Enabled>true</Enabled>
      <StartBoundary>${from.toISOString().slice(0, 19)}Z</StartBoundary>
      <Repetition>
        <Interval>PT${everyMinutes}M</Interval>
        <StopAtDurationEnd>false</StopAtDurationEnd>
      </Repetition>
    </TimeTrigger>
  </Triggers>
  <Principals>
    <Principal id="Author">
      <UserId>${xml(user)}</UserId>
      <LogonType>InteractiveToken</LogonType>
      <RunLevel>LeastPrivilege</RunLevel>
    </Principal>
  </Principals>
  <Settings>
    <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>
    <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>
    <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>
    <AllowHardTerminate>true</AllowHardTerminate>
    <StartWhenAvailable>true</StartWhenAvailable>
    <RunOnlyIfNetworkAvailable>false</RunOnlyIfNetworkAvailable>
    <IdleSettings>
      <StopOnIdleEnd>false</StopOnIdleEnd>
      <RestartOnIdle>false</RestartOnIdle>
    </IdleSettings>
    <AllowStartOnDemand>true</AllowStartOnDemand>
    <Enabled>true</Enabled>
    <Hidden>false</Hidden>
    <RunOnlyIfIdle>false</RunOnlyIfIdle>
    <WakeToRun>false</WakeToRun>
    <ExecutionTimeLimit>PT0S</ExecutionTimeLimit>
    <Priority>5</Priority>
  </Settings>
  <Actions Context="Author">
    <Exec>
      <Command>${xml(conhost)}</Command>
      <Arguments>${xml(args)}</Arguments>
      <WorkingDirectory>${xml(headroomHome())}</WorkingDirectory>
    </Exec>
  </Actions>
</Task>
`;
}

/** This function quotes one argument for the `ExecStart` line of a systemd unit. */
export function systemdArg(arg: string): string {
  const escaped = arg.replace(/%/g, "%%");
  return /[\s"'\\]/.test(escaped) || escaped === "" ? `"${escaped.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"` : escaped;
}

/** This function gives the systemd user unit. */
export function systemdUnit(command: ServiceCommand): string {
  const exec = [command.node, ...command.nodeOptions, command.cli, ...command.args].map(systemdArg).join(" ");
  return `[Unit]
Description=headroom: the memory and job broker of this computer
Documentation=https://github.com/mark1russell7/headroom

[Service]
ExecStart=${exec}
Restart=on-failure
RestartSec=10
KillMode=process

[Install]
WantedBy=default.target
`;
}
