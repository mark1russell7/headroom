/**
 * The guests of a Proxmox node: each virtual machine and each container, with its memory.
 *
 * The functions only read files. They start no process, and they need no API token:
 *
 * - `/etc/pve/qemu-server/<id>.conf` and `/etc/pve/lxc/<id>.conf` give the name and the size of each guest. The group
 *   `www-data` can read them. `/etc/pve` is a FUSE file system, and a read of it can hang. So the daemon reads it with
 *   asynchronous calls, and the caller sets a deadline.
 * - The cgroup of a guest tells if it runs, and how much memory it uses.
 * - `/proc/spl/kstat/zfs/arcstats` gives the largest size of the disk cache of ZFS.
 */

import { withErrorKind } from "@mark1russell7/otel-ts/error-kind";
import { BAD_ANSWER } from "./error-kinds.ts";
import { readFileSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import { MB } from "./sampler.ts";

/** The kind of a guest: a virtual machine (QEMU) or a container (LXC). */
export type GuestKind = "vm" | "container";

/** One guest of the hypervisor. */
export interface Guest {
  /** The number that the hypervisor gives to the guest. */
  readonly id: number;
  readonly kind: GuestKind;
  readonly name: string;
  /** The size of the memory of the guest, in MB, as the hypervisor has it at this time. */
  readonly memoryMb: number;
  readonly running: boolean;
  /** The memory that the guest uses on the node, in MB, or `null` when the guest does not run. */
  readonly usedMb: number | null;
}

/** The guests and the disk cache of a node. */
export interface Hypervisor {
  /** The guests by number. A template is not in the list, because it cannot run. */
  readonly guests: readonly Guest[];
  /** The largest size of the disk cache of ZFS, in MB, or `null` on a node with no ZFS. */
  readonly cacheMaxMb: number | null;
}

/** The result of a read: the hypervisor, or the cause when the read failed. A computer with no hypervisor gives `null` two times. */
export interface HypervisorRead {
  readonly hypervisor: Hypervisor | null;
  readonly problem: string | null;
}

/** The folders that the read uses. The tests give false folders. */
export interface HypervisorRoots {
  /** The folder of the configuration of Proxmox. The default is `/etc/pve`. */
  readonly pve?: string | undefined;
  /** The mount point of cgroup v2. The default is `/sys/fs/cgroup`. */
  readonly cgroup?: string | undefined;
  /** The folder of `/proc`. */
  readonly proc?: string | undefined;
}

/** The reads of the folder of the configuration of Proxmox. The tests give reads that end late, and reads that do not end. */
export interface PveFiles {
  readonly readdir: (path: string) => Promise<string[]>;
  readonly readFile: (path: string) => Promise<string>;
}

/** The reads of the real file system, with no block of the event loop. */
export const NODE_PVE_FILES: PveFiles = { readdir: (path) => readdir(path), readFile: (path) => readFile(path, "utf8") };

/** The memory of a guest whose file has no line `memory`: the default of Proxmox, in MB. */
const DEFAULT_GUEST_MB = 512;

/** The folder of the files and the cgroup of each kind of guest. */
const KINDS = [
  { kind: "vm", folder: "qemu-server", cgroup: (id: number) => `qemu.slice/${id}.scope` },
  { kind: "container", folder: "lxc", cgroup: (id: number) => `lxc/${id}` },
] as const;

/** The values of a guest file that the daemon uses. */
export interface GuestConfig {
  readonly name: string | null;
  readonly memoryMb: number;
  readonly template: boolean;
}

/**
 * This function reads the text of a guest file. Only the first part of the file counts. The line `[PENDING]` or the name
 * of a snapshot starts a later part, and those values are not the values of this time.
 */
export function parseGuestConfig(text: string, kind: GuestKind): GuestConfig {
  const values = new Map<string, string>();
  for (const line of text.split("\n")) {
    if (line.startsWith("[")) break;
    // The trim is not in the expression: there, a line with many spaces takes quadratic time.
    const match = /^([a-z0-9_]+):(.*)$/.exec(line.trimEnd());
    if (match?.[1] !== undefined && match[2] !== undefined) values.set(match[1], match[2].trim());
  }
  const memory = values.get("memory");
  const size = memory === undefined ? DEFAULT_GUEST_MB : Number(/^(?:current=)?(\d+)(?:,|$)/.exec(memory)?.[1]);
  if (!Number.isFinite(size)) throw withErrorKind(new Error(`the memory "${memory}" is not a size`), BAD_ANSWER);
  return { name: values.get(kind === "vm" ? "name" : "hostname") ?? null, memoryMb: size, template: values.get("template") === "1" };
}

/** This function reads the largest size of the disk cache, in MB, from the text of `arcstats`. A text with no size gives `null`. */
export function parseArcMax(text: string): number | null {
  const match = /^c_max\s+\d+\s+(\d+)/m.exec(text);
  return match?.[1] === undefined ? null : Math.round(Number(match[1]) / MB);
}

/** This function gives the error code of the system, for example `ENOENT`. */
function codeOf(error: unknown): unknown {
  return typeof error === "object" && error !== null ? (error as { code?: unknown }).code : undefined;
}

/** This function gives `null` when the file or the folder does not exist. A different failure throws. */
async function ifExistsAsync<T>(read: () => Promise<T>): Promise<T | null> {
  try {
    return await read();
  } catch (error) {
    if (codeOf(error) === "ENOENT" || codeOf(error) === "ENODEV") return null;
    throw error;
  }
}

/** This function gives `null` when the file or the folder does not exist. A different failure throws. */
function ifExists<T>(read: () => T): T | null {
  try {
    return read();
  } catch (error) {
    // A cgroup that ends during the read gives ENODEV.
    if (codeOf(error) === "ENOENT" || codeOf(error) === "ENODEV") return null;
    throw error;
  }
}

/** This function tells if the cgroup of a guest has processes, and gives its memory. */
function useOf(folder: string): { readonly running: boolean; readonly usedMb: number | null } {
  const events = ifExists(() => readFileSync(`${folder}/cgroup.events`, "utf8"));
  if (events === null || !/^populated 1$/m.test(events)) return { running: false, usedMb: null };
  const bytes = ifExists(() => readFileSync(`${folder}/memory.current`, "utf8"));
  return { running: true, usedMb: bytes === null ? null : Math.round(Number(bytes.trim()) / MB) };
}

/**
 * This function reads the guests and the disk cache of this node. A computer with no folder of Proxmox has no hypervisor. A
 * folder that the daemon cannot read gives a problem, not an empty list: an empty list looks like a node with no guests.
 *
 * The files of `/etc/pve` come from `files`, with asynchronous calls. A read that hangs leaves a promise that does not end,
 * so the caller must race it with a deadline. The cgroup files and `/proc` are not FUSE files, and they stay synchronous.
 */
export async function readHypervisor(roots: HypervisorRoots = {}, files: PveFiles = NODE_PVE_FILES): Promise<HypervisorRead> {
  const { pve = "/etc/pve", cgroup = "/sys/fs/cgroup", proc = "/proc" } = roots;
  try {
    const guests: Guest[] = [];
    let found = false;
    for (const each of KINDS) {
      const names = await ifExistsAsync(() => files.readdir(`${pve}/${each.folder}`));
      if (names === null) continue;
      found = true;
      for (const name of names) {
        const id = Number(/^(\d+)\.conf$/.exec(name)?.[1]);
        if (!Number.isInteger(id)) continue;
        // A guest that the hypervisor removed during the read is not in the list.
        const text = await ifExistsAsync(() => files.readFile(`${pve}/${each.folder}/${name}`));
        if (text === null) continue;
        const config = parseGuestConfig(text, each.kind);
        if (config.template) continue;
        guests.push({ id, kind: each.kind, name: config.name ?? String(id), memoryMb: config.memoryMb, ...useOf(`${cgroup}/${each.cgroup(id)}`) });
      }
    }
    if (!found) return { hypervisor: null, problem: null };
    const arc = ifExists(() => readFileSync(`${proc}/spl/kstat/zfs/arcstats`, "utf8"));
    return { hypervisor: { guests: guests.sort((a, b) => a.id - b.id), cacheMaxMb: arc === null ? null : parseArcMax(arc) }, problem: null };
  } catch (error) {
    return { hypervisor: null, problem: error instanceof Error ? error.message : String(error) };
  }
}
