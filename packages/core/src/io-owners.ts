/**
 * The owners of the reads, the writes and the processor time of the processes.
 *
 * The owner of the memory (`owners.ts`) comes from the ancestors of a process. A detached job and a system service have
 * no session above them, so their owner is `other`. For the bytes that a process moves, three facts give a better owner:
 *
 * - The lease of the process. A job tree under a granted lease belongs to the holder of the lease.
 * - The service manager of Windows. Each child of `services.exe` is a service. Its program names it, for example
 *   `service:backup`. The kind is `system`, so the alert of the readers still examines it.
 * - The unit of systemd on Linux. A process keeps its unit when its parent ends. Thus a process whose parents ended goes
 *   to the one session of its unit. Each other process of a service unit goes to the unit, for example `service:backup`.
 *
 * Only the owner `other` changes. The owners of the memory do not change.
 */

import type { Lease } from "./broker.ts";
import { parentOf, programName } from "./owners.ts";
import type { OwnerKind, ProcessInfo } from "./types.ts";

/** The program of Windows that starts each service. */
const SERVICE_MANAGER = "services";

/** The owner of each process and the kind of each owner. */
export interface IoOwners {
  readonly ownerOf: ReadonlyMap<number, string>;
  readonly kindOf: ReadonlyMap<string, OwnerKind>;
}

/** The part of the sampler that gives the unit of systemd of a process, for example `backup.service`, or `null`. */
export type UnitOf = (info: Pick<ProcessInfo, "pid" | "ppid">) => string | null;

/** The end of the name of a service unit. */
const SERVICE_UNIT = ".service";

/**
 * This function gives the owners of the bytes and of the processor time. `leaseOf` gives the ID of the lease of each process.
 * `unitOf` gives the unit of systemd of a process, and it is absent on Windows.
 */
export function ioOwners(
  processes: readonly ProcessInfo[],
  owners: IoOwners & { readonly leaseOf: ReadonlyMap<number, string> },
  leases: readonly Pick<Lease, "id" | "holder">[],
  unitOf?: UnitOf | undefined,
): IoOwners {
  const holders = new Map(leases.map((lease) => [lease.id, lease.holder]));
  const byPid = new Map(processes.map((info) => [info.pid, info]));
  const ownerOf = new Map(owners.ownerOf);
  const kindOf = new Map(owners.kindOf);
  const unitOwner = unitOf === undefined ? null : unitOwners(processes, owners, byPid, unitOf);
  for (const info of processes) {
    if ((owners.ownerOf.get(info.pid) ?? "other") !== "other") continue;
    const holder = holders.get(owners.leaseOf.get(info.pid) ?? "");
    const service = holder === undefined ? serviceOf(info, byPid) : null;
    const owner = holder !== undefined ? `session:${holder}` : service !== null ? `service:${service}` : (unitOwner?.(info) ?? null);
    if (owner === null) continue;
    ownerOf.set(info.pid, owner);
    if (!kindOf.has(owner)) kindOf.set(owner, owner.startsWith("session:") ? "session" : "system");
  }
  return { ownerOf, kindOf };
}

/**
 * This function gives the owner of a process from its unit of systemd. A process below a parent of a session, for example
 * a starter of sessions, is a part of the service itself. A process that lost its parents goes to the session of the unit,
 * when the unit has one session.
 */
function unitOwners(processes: readonly ProcessInfo[], owners: IoOwners, byPid: ReadonlyMap<number, ProcessInfo>, unitOf: UnitOf): (info: ProcessInfo) => string | null {
  const units = new Map<number, string | null>();
  const unit = (info: ProcessInfo): string | null => {
    const known = units.get(info.pid);
    if (known !== undefined) return known;
    const read = unitOf(info);
    units.set(info.pid, read);
    return read;
  };
  // The sessions of each unit, and the processes above a session. The first orphan of a unit starts this read.
  let sessions: Map<string, Set<string>> | null = null;
  const above = new Set<number>();
  const readSessions = (): Map<string, Set<string>> => {
    const found = new Map<string, Set<string>>();
    for (const info of processes) {
      const owner = owners.ownerOf.get(info.pid) ?? "other";
      if (owners.kindOf.get(owner) !== "session") continue;
      const parent = parentOf(info, byPid);
      // Only the top process of a session is necessary: its parent has another owner, or no parent is alive.
      if (parent !== undefined && owners.ownerOf.get(parent.pid) === owner) continue;
      const name = unit(info);
      if (name === null) continue;
      found.set(name, (found.get(name) ?? new Set()).add(owner));
      for (const each of chainOf(info, byPid)) above.add(each.pid);
    }
    return found;
  };
  return (info) => {
    const name = unit(info);
    if (name === null) return null;
    sessions ??= readSessions();
    const [session, ...more] = sessions.get(name) ?? [];
    const starter = above.has(info.pid) || chainOf(info, byPid).some((each) => above.has(each.pid) && unit(each) === name);
    if (session !== undefined && more.length === 0 && !starter) return session;
    return name.endsWith(SERVICE_UNIT) ? `service:${name.slice(0, -SERVICE_UNIT.length)}` : null;
  };
}

/** This function gives the processes above a process, the nearest first. */
function chainOf(info: ProcessInfo, byPid: ReadonlyMap<number, ProcessInfo>): ProcessInfo[] {
  const chain: ProcessInfo[] = [];
  for (let at = parentOf(info, byPid); at !== undefined && chain.length < 64; at = parentOf(at, byPid)) chain.push(at);
  return chain;
}

/** This function gives the program of the service above a process, or `null` when the service manager is not above it. */
function serviceOf(info: ProcessInfo, byPid: ReadonlyMap<number, ProcessInfo>): string | null {
  let at = info;
  for (let depth = 0; depth < 64; depth++) {
    const parent = parentOf(at, byPid);
    if (parent === undefined) return null;
    if (programName(parent.name) === SERVICE_MANAGER) return programName(at.name);
    at = parent;
  }
  return null;
}

/** The part of the bytes of the last hour with no owner, from 0 to 1. A part is `null` when no process moved a byte. */
export interface UnownedIo {
  readonly read: number | null;
  readonly write: number | null;
}

/** This function gives the part of the bytes that belongs to the owner `other`, or `null` with no byte. */
export function unownedShare(bytes: ReadonlyMap<string, number>): number | null {
  let sum = 0;
  for (const amount of bytes.values()) sum += amount;
  return sum <= 0 ? null : (bytes.get("other") ?? 0) / sum;
}

/** The bytes of a window by owner, from the minutes of the store. */
export interface IoWindow {
  readonly since: number;
  /** The count of minutes with a sample. A daemon that did not run for a part of the window has fewer minutes. */
  readonly minutes: number;
  readonly readMb: number;
  readonly writeMb: number;
  /** The part of the read bytes with no owner, from 0 to 1, or `null` with no byte. */
  readonly read: number | null;
  /** The part of the written bytes with no owner, from 0 to 1, or `null` with no byte. */
  readonly write: number | null;
  /** The part of all the bytes with no owner, from 0 to 1, or `null` with no byte. */
  readonly unowned: number | null;
  /** The owners with the most bytes, the largest first. */
  readonly owners: readonly { readonly owner: string; readonly readMb: number; readonly writeMb: number }[];
  /** The holder with the most open files in one sample of the window, or `null` with no sample. */
  readonly mostFiles: FilesHolder | null;
}

/** The open files of one holder in one sample. The sample has only the processes with the most open files. */
export interface FilesHolder {
  readonly at: number;
  /** The holder of the lease of the processes, or their owner outside each lease. */
  readonly holder: string;
  readonly files: number;
  readonly processes: number;
}

/** The count of owners in the read of a window. */
const WINDOW_OWNERS = 10;

/** This function gives the read of a window from the MB of each owner. The owner `other` is the part with no owner. */
export function ioWindow(since: number, minutes: number, owners: readonly { readonly owner: string; readonly readMb: number; readonly writeMb: number }[], mostFiles: FilesHolder | null): IoWindow {
  const read = new Map(owners.map((each) => [each.owner, each.readMb]));
  const write = new Map(owners.map((each) => [each.owner, each.writeMb]));
  const both = new Map(owners.map((each) => [each.owner, each.readMb + each.writeMb]));
  const sum = (bytes: ReadonlyMap<string, number>): number => Math.round([...bytes.values()].reduce((total, amount) => total + amount, 0));
  return {
    since,
    minutes,
    readMb: sum(read),
    writeMb: sum(write),
    read: unownedShare(read),
    write: unownedShare(write),
    unowned: unownedShare(both),
    owners: owners.toSorted((a, b) => b.readMb + b.writeMb - a.readMb - a.writeMb || a.owner.localeCompare(b.owner)).slice(0, WINDOW_OWNERS),
    mostFiles,
  };
}
