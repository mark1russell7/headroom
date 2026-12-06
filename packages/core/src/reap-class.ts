/**
 * The keep rule of the reap list (H214). A process whose parent is proven gone is no reap case when it belongs to the
 * system or to a known app.
 *
 * On 2026-11-19 the list of `headroom reap --all` named OneDrive, the AMD software, `csrss`, `winlogon` and `Registry`.
 * Their parents ended at the start of the computer or at the logon, so the parent rule of H182 marked them as orphans. The
 * parent link alone does not tell a program of a session from a program of the system. Thus the class of a process is a
 * query over its facts, in this order:
 *
 * - `service`: the process is the process of a running service.
 * - `app`: the program is in the catalog of known apps (`KNOWN_APPS`), or a shell starts a program of such an app.
 * - `protected`: the read of the program of the process failed. The process is protected, of another user, or ended.
 * - `system`: the program is in the Windows folder, and it is not a console program. The console programs of the Windows
 *   folder, for example `curl`, `tar`, `findstr` and `cmd`, are tools of a session, so they stay reap cases.
 *
 * A fact with no read skips its rule. The session of the record stays the owner of the process in the memory view.
 */

import { closeSync, openSync, readSync } from "node:fs";
import { listOf } from "@mark1russell7/text/english";
import { programName } from "./owners.ts";
import { wideAt } from "./system-information.ts";
import { isInside } from "./worktrees.ts";

/** The kind of the reason that keeps a process out of the reap list (H214). */
export type KeepKind = "service" | "protected" | "app" | "system";

/** The reason that keeps a process out of the reap list (H214). */
export interface KeepReason {
  readonly kind: KeepKind;
  /** The names of the services, the key of the app, the program, or the name of the process. */
  readonly detail: string;
  /** The reason in words, for example "a program of OneDrive". */
  readonly text: string;
}

/** One app of the catalog of known user apps (H214). */
export interface KnownApp {
  /** The key of the app, for example `onedrive`. */
  readonly id: string;
  /** The name of the app in a text, for example "OneDrive". */
  readonly name: string;
  /** The names of the programs of the app, in lower case and with no `.exe`. */
  readonly programs: readonly string[];
  /** The install folders of the app, as parts of a path in lower case with forward slashes, for example `/microsoft/onedrive/`. */
  readonly folders: readonly string[];
  /**
   * The command lines with which a program of the app is a tool of a session, for example a browser with `--headless`.
   * Such a process stays a reap case.
   */
  readonly sessionWhen?: RegExp | undefined;
}

/** The command line of a browser that a session controls: headless, or with a port or a pipe for remote control. */
const BROWSER_OF_SESSION = /(?:^|\s)--(?:headless|remote-debugging-(?:port|pipe))(?=[=\s]|$)/;

/**
 * The catalog of known user apps (H214). A new app is one row. The Docker CLI is not in the catalog, because a session
 * starts it, so Docker Desktop has its programs and no folder.
 */
export const KNOWN_APPS: readonly KnownApp[] = [
  {
    id: "onedrive",
    name: "OneDrive",
    programs: ["onedrive", "onedrive.sync.service", "filecoauth", "onedrivestandaloneupdater", "onedrivesetup"],
    folders: ["/microsoft/onedrive/", "/microsoft onedrive/"],
  },
  {
    id: "amd",
    name: "the AMD software",
    programs: ["radeonsoftware", "amdrsserv", "amdrssrcext", "amdow", "cncmd", "atieclxx", "atiesrxx", "amdfendrsr"],
    folders: ["/amd/cnext/", "/program files/amd/"],
  },
  {
    id: "docker",
    name: "Docker Desktop",
    programs: ["docker desktop", "com.docker.backend", "com.docker.build", "com.docker.service", "com.docker.dev-envs", "vpnkit"],
    folders: [],
  },
  {
    id: "editor",
    name: "VS Code",
    programs: ["code", "code - insiders"],
    folders: ["/microsoft vs code/", "/microsoft vs code insiders/"],
  },
  {
    id: "browser",
    name: "the browser",
    programs: ["msedge", "chrome", "firefox", "brave", "msedgewebview2"],
    folders: ["/microsoft/edge/application/", "/microsoft/edgewebview/application/", "/google/chrome/application/", "/mozilla firefox/"],
    sessionWhen: BROWSER_OF_SESSION,
  },
];

/** The shells whose command line names the program that they start (H214). */
const SHELL_PROGRAMS: ReadonlySet<string> = new Set(["cmd", "powershell", "pwsh", "bash", "sh", "dash", "zsh", "wscript", "cscript"]);

/** The PE subsystem of a console program (`IMAGE_SUBSYSTEM_WINDOWS_CUI`). */
export const CONSOLE_SUBSYSTEM = 3;

/** The facts of one process for the keep rule (H214). A fact that is `undefined` has no read, and its rule does not apply. */
export interface ProcessFacts {
  /** The name of the process, for example `OneDrive.Sync.Service.exe`. */
  readonly name: string;
  /** The command line from the record of the process, or `null` for a protected process. */
  readonly command: string | null;
  /** The full path of the program, `null` when the read failed, or `undefined` when the computer has no such read. */
  readonly image?: string | null | undefined;
  /** The services of the process: an empty list for no service, or `undefined` when the computer has no such read. */
  readonly services?: readonly string[] | undefined;
}

/** The context of the keep rule (H214). */
export interface KeepContext {
  /** The Windows folder, for example `C:\Windows`, or `null` on Linux. */
  readonly systemRoot: string | null;
  /** This function reads the PE subsystem of a program, or gives `null` when the read failed. */
  readonly subsystemOf?: ((image: string) => number | null) | undefined;
  /** The catalog of known apps. The default is `KNOWN_APPS`. */
  readonly apps?: readonly KnownApp[] | undefined;
}

/**
 * This function gives the reason that keeps a process out of the reap list (H214), or `null` for a reap case. The rules
 * apply in the order of the list at the top of this file.
 */
export function keepReason(facts: ProcessFacts, context: KeepContext): KeepReason | null {
  const services = facts.services ?? [];
  if (services.length > 0) return { kind: "service", detail: services.join(", "), text: serviceText(services) };
  const app = appReason(facts, context.apps ?? KNOWN_APPS);
  if (app !== null) return app;
  const image = facts.image;
  if (image === null) {
    return { kind: "protected", detail: facts.name, text: "a process whose program is not readable: a protected process, a process of another user, or a process that ended" };
  }
  if (image === undefined || context.systemRoot === null || !isInside(context.systemRoot, image, "win32")) return null;
  // An unread subsystem keeps the process: a false keep leaves a process that runs, and a false reap stops the system.
  const subsystem = context.subsystemOf === undefined ? null : context.subsystemOf(image);
  if (subsystem === CONSOLE_SUBSYSTEM) return null;
  return { kind: "system", detail: image, text: `a program of Windows (${baseName(image)})` };
}

/** This function writes the services of a process, for example "the process of the services Dhcp, Dnscache and 4 more". */
function serviceText(services: readonly string[]): string {
  if (services.length === 1) return `the process of the service ${services[0] ?? ""}`;
  const shown = services.length > 3 ? [...services.slice(0, 3), `${services.length - 3} more`] : services;
  return `the process of the services ${listOf(shown)}`;
}

/** This function gives the reason of the app rule, or `null` when no app of the catalog matches. */
function appReason(facts: ProcessFacts, apps: readonly KnownApp[]): KeepReason | null {
  const program = programName(facts.name);
  const image = facts.image === undefined || facts.image === null ? "" : pathText(facts.image);
  for (const app of apps) {
    const own = app.programs.includes(program) || app.folders.some((folder) => image.includes(folder));
    if (!own) continue;
    if (app.sessionWhen !== undefined && facts.command !== null && app.sessionWhen.test(facts.command)) return null;
    return { kind: "app", detail: app.id, text: `a program of ${app.name}` };
  }
  if (!SHELL_PROGRAMS.has(program) || facts.command === null) return null;
  // A shell that starts a program of an app names the program with its folder or its `.exe` in the command line. A word
  // with no folder and no `.exe` is an argument, for example the pattern of `grep onedrive`.
  const command = pathText(facts.command);
  const words = command.split(/[\s"']+/).filter((word) => word.endsWith(".exe"));
  for (const app of apps) {
    const named = app.folders.some((folder) => command.includes(folder)) || words.some((word) => app.programs.includes(programName(baseName(word))));
    if (named) return { kind: "app", detail: app.id, text: `a shell that starts a program of ${app.name}` };
  }
  return null;
}

/** This function gives a path in lower case with forward slashes, for a match with the folders of the catalog. */
function pathText(path: string): string {
  return path.replaceAll("\\", "/").toLowerCase();
}

/** This function gives the last part of a path, after the last slash or backslash. */
function baseName(path: string): string {
  const parts = path.split(/[\\/]/);
  return parts[parts.length - 1] ?? path;
}

/** The count of bytes from the start of a program that `readImageSubsystem` reads. The PE header is in them. */
const HEADER_BYTES = 4096;

/**
 * This function gives the PE subsystem of a program from the bytes at its start (H214), or `null` when the bytes are not
 * a PE file. The subsystem is 2 for a program with windows, 3 for a console program, and 1 for a native program.
 */
export function peSubsystem(bytes: Uint8Array): number | null {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (bytes.byteLength < 64 || view.getUint16(0, true) !== 0x5a4d) return null;
  const header = view.getUint32(0x3c, true);
  if (header + 94 > bytes.byteLength || view.getUint32(header, true) !== 0x4550) return null;
  // The optional header starts 24 bytes after "PE\0\0". Its magic is 0x10b for 32 bits and 0x20b for 64 bits, and the
  // subsystem is at the same offset 68 in the two forms.
  const magic = view.getUint16(header + 24, true);
  if (magic !== 0x10b && magic !== 0x20b) return null;
  return view.getUint16(header + 92, true);
}

/** This function reads the PE subsystem of a program file (H214), or gives `null` when the read fails. */
export function readImageSubsystem(path: string): number | null {
  let fd: number | undefined;
  try {
    fd = openSync(path, "r");
    const bytes = Buffer.alloc(HEADER_BYTES);
    const count = readSync(fd, bytes, 0, HEADER_BYTES, 0);
    return peSubsystem(bytes.subarray(0, count));
  } catch {
    return null;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/**
 * This function gives the service of a process from the text of `/proc/<pid>/cgroup` on Linux (H214), or `null`. A unit
 * of `system.slice` whose name ends with `.service` is a service. A unit of a user, for example `user@1000.service`, is
 * under `user.slice`, so it is no service of the system.
 */
export function serviceOfCgroup(text: string): string | null {
  for (const line of text.split("\n")) {
    const path = line.split(":").slice(2).join(":");
    const match = /^\/system\.slice\/(?:[^/]+\.slice\/)*([^/]+)\.service(?:\/|$)/.exec(path.trim());
    if (match?.[1] !== undefined) return match[1];
  }
  return null;
}

/** The size of one `ENUM_SERVICE_STATUS_PROCESSW` on 64-bit Windows: two pointers, then `SERVICE_STATUS_PROCESS`. */
export const SERVICE_ENTRY_BYTES = 56;
/** The offset of the pointer to the display name in an entry. The name of the service is at offset 0. */
const DISPLAY_NAME_OFFSET = 8;
/** The offset of `dwProcessId` in an entry: 16 for the two pointers, then 7 numbers of 4 bytes. */
const SERVICE_PID_OFFSET = 44;

/**
 * This function parses the entries of `EnumServicesStatusExW` (H214) into the services of each process ID. The names
 * point into the same buffer, and `base` is the address of the buffer. Each name is the display name, or the name of the
 * service when the display name is empty. A process of the service host has many services. The process ID 0 is a
 * service that does not run, so it is not in the result.
 */
export function parseServiceProcesses(buffer: Buffer, count: number, base: bigint, into: Map<number, string[]> = new Map()): Map<number, string[]> {
  for (let index = 0; index < count; index++) {
    const at = index * SERVICE_ENTRY_BYTES;
    if (at + SERVICE_ENTRY_BYTES > buffer.length) break;
    const pid = buffer.readUInt32LE(at + SERVICE_PID_OFFSET);
    if (pid === 0) continue;
    const display = wideAt(buffer, Number(buffer.readBigUInt64LE(at + DISPLAY_NAME_OFFSET) - base));
    const name = display === "" ? wideAt(buffer, Number(buffer.readBigUInt64LE(at) - base)) : display;
    const list = into.get(pid);
    if (list === undefined) into.set(pid, [name]);
    else list.push(name);
  }
  return into;
}

/** This function gives the Windows folder from the environment (H214), or `null` on another platform. */
export function systemRootOf(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): string | null {
  if (platform !== "win32") return null;
  return env["SystemRoot"] ?? env["windir"] ?? null;
}
