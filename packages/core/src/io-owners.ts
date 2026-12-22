/**
 * The owners of the reads, the writes and the processor time of the processes.
 *
 * The owner of the memory (`owners.ts`) comes from the ancestors of a process. A detached job and a system service have
 * no session above them, so their owner is `other`. For the bytes that a process moves, two facts give a better owner:
 *
 * - The lease of the process. A job tree under a granted lease belongs to the holder of the lease.
 * - The service manager of Windows. Each child of `services.exe` is a service. Its program names it, for example
 *   `service:backup`. The kind is `system`, so the alert of the readers still examines it.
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

/** This function gives the owners of the bytes and of the processor time. `leaseOf` gives the ID of the lease of each process. */
export function ioOwners(
  processes: readonly ProcessInfo[],
  owners: IoOwners & { readonly leaseOf: ReadonlyMap<number, string> },
  leases: readonly Pick<Lease, "id" | "holder">[],
): IoOwners {
  const holders = new Map(leases.map((lease) => [lease.id, lease.holder]));
  const byPid = new Map(processes.map((info) => [info.pid, info]));
  const ownerOf = new Map(owners.ownerOf);
  const kindOf = new Map(owners.kindOf);
  for (const info of processes) {
    if ((owners.ownerOf.get(info.pid) ?? "other") !== "other") continue;
    const holder = holders.get(owners.leaseOf.get(info.pid) ?? "");
    const service = holder === undefined ? serviceOf(info, byPid) : null;
    if (holder === undefined && service === null) continue;
    const owner = holder === undefined ? `service:${service}` : `session:${holder}`;
    ownerOf.set(info.pid, owner);
    if (!kindOf.has(owner)) kindOf.set(owner, holder === undefined ? "system" : "session");
  }
  return { ownerOf, kindOf };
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
