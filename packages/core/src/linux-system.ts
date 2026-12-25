/**
 * The facts of systemd and of the packages of Linux: the service of a process, and the mark of a reboot that waits. The
 * module only reads files, so it starts no process.
 */

import { existsSync, readFileSync } from "node:fs";
import type { WindowsReboot } from "./reboot.ts";
import type { WindowsService } from "./types.ts";

/**
 * This function gives the system service of a process from the text of `/proc/<pid>/cgroup`, or `null`. The path of
 * cgroup v2 is on the line `0::`, and on a hybrid computer on the line `name=systemd`.
 *
 * - The first part after the slices is the unit of the system manager. Only a `.service` is a service. A session of a
 *   login, a lease of headroom and a container are a `.scope`.
 * - A process in `user@<uid>.service` belongs to the manager of a user. It gives `null`, because each program of that user
 *   can make a unit there with any name. A caller trusts a service because only an administrator can change it.
 * - A service can make groups under its own unit. Their names have no effect, because the unit comes first.
 */
export function systemServiceOf(text: string): string | null {
  const unit = cgroupPath(text).split("/").slice(1).find((part) => !part.endsWith(".slice"));
  if (unit === undefined || !/^[^/]+\.service$/.test(unit) || /^user@[^/]*\.service$/.test(unit)) return null;
  return unitName(unit);
}

/** This function gives the path of systemd from the text of `/proc/<pid>/cgroup`. */
function cgroupPath(text: string): string {
  const paths = new Map(text.split("\n").map((line) => /^\d+:([^:]*):(\/.*)$/.exec(line)).flatMap((match) => (match === null ? [] : [[match[1] ?? "", match[2] ?? ""] as const])));
  const unified = paths.get("") ?? "/";
  return unified === "/" ? (paths.get("name=systemd") ?? "/") : unified;
}

/** This function gives the name of a unit from its folder. systemd writes "_" before a name that the kernel uses for its own files. */
const unitName = (folder: string): string => folder.replace(/^_/, "");

/** This function gives the account of a process from `/proc/<pid>/status`: `root`, or `uid 1001`. */
export function accountOf(status: string): string | null {
  // The second number is the effective user ID.
  const uid = /^Uid:\s+\d+\s+(\d+)/m.exec(status)?.[1];
  if (uid === undefined) return null;
  return uid === "0" ? "root" : `uid ${uid}`;
}

/**
 * This function gives the system service of a process, in the form of the Windows services. The list has one row or none.
 * The program and the account are the ones of the process, because each child of a service is in its unit too. The program
 * of a process of another user is `null`. A failed read of the unit throws, so the caller keeps no answer.
 */
export function linuxServices(pid: number, root: string, programPath: (pid: number) => string | undefined): WindowsService[] {
  const name = systemServiceOf(readFileSync(`${root}/${pid}/cgroup`, "utf8"));
  if (name === null) return [];
  return [{ name, pid, program: programPath(pid) ?? null, account: accountOf(readFileSync(`${root}/${pid}/status`, "utf8")) }];
}

/** The most packages that the reboot state names. */
const MAX_PACKAGES = 4;

/**
 * This function gives the reboot state of Debian and Ubuntu. The packages make the file `/var/run/reboot-required` when an
 * update needs a reboot, and `reboot-required.pkgs` names them. The folder is empty after a start of the computer. Another
 * distribution has no such mark, so it gives `null`.
 */
export function linuxReboot(files = "/"): WindowsReboot | null {
  const base = files.endsWith("/") ? files : `${files}/`;
  if (!existsSync(`${base}etc/debian_version`)) return null;
  const mark = `${base}var/run/reboot-required`;
  if (!existsSync(mark)) return { system: "Linux", pending: false, sources: [] };
  let packages: string[] = [];
  try {
    packages = [...new Set(readFileSync(`${mark}.pkgs`, "utf8").split("\n").map((line) => line.trim()).filter((line) => line !== ""))];
  } catch {
    // The mark is enough: only the names are unknown.
  }
  if (packages.length === 0) return { system: "Linux", pending: true, sources: ["/var/run/reboot-required"] };
  const more = packages.length - MAX_PACKAGES;
  return { system: "Linux", pending: true, sources: more > 0 ? [...packages.slice(0, MAX_PACKAGES), `${more} more`] : packages };
}

/**
 * This function gives the unit of systemd from the text of `/proc/<pid>/cgroup`: the deepest service or scope of the path.
 * The unit of the user manager and the scope of a login hold the programs of a person, so they give no unit. A program of
 * the user can make a unit with any name. Thus the name is good for a reading, and `systemServiceOf` is for trust.
 */
export function systemdUnit(text: string): string | null {
  const unit = cgroupPath(text).split("/").findLast((part) => part.endsWith(".service") || part.endsWith(".scope"));
  return unit === undefined || /^(user@\d+\.service|session-[^/]+\.scope|init\.scope)$/.test(unit) ? null : unitName(unit);
}
