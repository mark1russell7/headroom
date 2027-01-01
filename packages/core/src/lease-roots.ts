/**
 * The root process of each granted lease, by its process ID and its start.
 *
 * Windows gives the ID of an ended process to a new process. A lease with a process ends only when no process has its ID
 * (`Broker`). Thus a lease whose `headroom run` ended can stay granted while a new process has the ID. On 2026-12-01, a
 * `claude.exe` session got the ID of the process of a lease. The lease then got the 969 `git` starts of that session.
 *
 * The rules:
 *
 * - The client of a lease gives its own ID while it runs. Thus the true root started before the daemon first saw the lease
 *   with that ID. A process with that ID and a later start is a new process, and it is not the root.
 * - At its first match, the root keeps its start. A later read accepts only a process with the ID and the same start.
 * - A process with no start is not proof of a new process, so it stays the root, as before this rule.
 * - A lease that came after the last read has no match yet. Its client asked for it a moment ago, so its ID is the root
 *   until the next read (`current`). Without this rule, the first starts of a new job count for no lease.
 */

import type { Lease } from "./broker.ts";
import { parentOf, sameStart } from "./owners.ts";
import type { ProcessInfo } from "./types.ts";

/** The root process of a lease: its ID and its start, or `undefined` when the reads have no start. */
export interface LeaseRoot {
  readonly pid: number;
  readonly startedAt: number | undefined;
}

/**
 * The time that a root can start after the daemon first saw its lease, in ms. It covers a difference of the clock of the
 * start and the clock of the daemon.
 */
export const LEASE_ROOT_SLACK_MS = 1000;

/** What `LeaseRoots` keeps for one lease. */
interface Seen {
  readonly pid: number;
  /** The time of the first read of the lease with this process ID. */
  readonly seenAt: number;
  /** The start of the root at its first match, or `undefined` before a match with a start. */
  startedAt: number | undefined;
}

/**
 * The roots of the granted leases. The engine gives it each read of the processes. It gives the root of each lease whose
 * process runs, by its process ID and its start.
 */
export class LeaseRoots {
  readonly #seen = new Map<string, Seen>();

  /** This function reads the processes at the time `now`, and gives the root of each granted lease, by lease id. */
  observe(now: number, processes: readonly ProcessInfo[], leases: readonly Lease[]): Map<string, LeaseRoot> {
    const byPid = new Map(processes.map((info) => [info.pid, info]));
    const roots = new Map<string, LeaseRoot>();
    const granted = new Set<string>();
    for (const lease of leases) {
      if (lease.state !== "granted" || lease.pid === null) continue;
      granted.add(lease.id);
      let seen = this.#seen.get(lease.id);
      if (seen === undefined || seen.pid !== lease.pid) {
        seen = { pid: lease.pid, seenAt: now, startedAt: undefined };
        this.#seen.set(lease.id, seen);
      }
      const info = byPid.get(lease.pid);
      if (info === undefined) continue;
      if (rootMatches(seen, info.startedAt)) roots.set(lease.id, { pid: lease.pid, startedAt: seen.startedAt ?? info.startedAt });
    }
    for (const id of this.#seen.keys()) if (!granted.has(id)) this.#seen.delete(id);
    return roots;
  }

  /**
   * This function gives the roots of the last read, `roots`, and a root for each granted lease that no read saw yet. Such a
   * root has no start. The engine uses it for the starts that it reads between two reads of the processes.
   */
  current(roots: ReadonlyMap<string, LeaseRoot>, leases: readonly Lease[]): Map<string, LeaseRoot> {
    const all = new Map(roots);
    for (const lease of leases) {
      if (lease.state !== "granted" || lease.pid === null || this.#seen.get(lease.id)?.pid === lease.pid) continue;
      all.set(lease.id, { pid: lease.pid, startedAt: undefined });
    }
    return all;
  }
}

/** This function tells if a process with the ID of a lease and the start `startedAt` is its root. A first match keeps the start. */
function rootMatches(seen: Seen, startedAt: number | undefined): boolean {
  if (startedAt === undefined) return true;
  if (seen.startedAt !== undefined) return sameStart(seen.startedAt, startedAt);
  if (startedAt > seen.seenAt + LEASE_ROOT_SLACK_MS) return false;
  seen.startedAt = startedAt;
  return true;
}

/** The part of the sampler that gives the lease of the job mark of a process, or `null`. */
export type JobLeaseOf = (info: Pick<ProcessInfo, "pid" | "ppid">) => string | null;

/** The programs that get a process whose parent ended: the system manager and the managers of the users. */
const MANAGERS: ReadonlySet<string> = new Set(["systemd", "init"]);

/**
 * This function gives the processes of a read, and puts each process that lost its parent back under the client of its
 * lease. A process of a job can lose its parent while the job runs, for example a server that a test starts in the
 * background. Then no process tree has it, and its memory counts for no lease.
 *
 * `jobLease` gives the lease of the job mark of such a process. The process gets the client of the lease as its parent, so
 * the memory, the owner and the alerts see one tree. It keeps its parent when the lease is not granted, or when its client
 * does not run. `jobLease` is absent on Windows.
 */
export function adoptMarked(processes: readonly ProcessInfo[], leases: readonly Lease[], jobLease: JobLeaseOf | undefined): readonly ProcessInfo[] {
  if (jobLease === undefined) return processes;
  const byPid = new Map(processes.map((info) => [info.pid, info]));
  const clients = new Map<string, number>();
  for (const lease of leases) if (lease.state === "granted" && lease.pid !== null && byPid.has(lease.pid)) clients.set(lease.id, lease.pid);
  if (clients.size === 0) return processes;
  const held = new Set(clients.values());
  return processes.map((info) => {
    if (held.has(info.pid) || !lostParent(info, byPid)) return info;
    const client = clients.get(jobLease(info) ?? "");
    return client === undefined ? info : { ...info, ppid: client };
  });
}

/** This function tells if a process can have lost its parent: no process is its parent, or a manager is. */
function lostParent(info: ProcessInfo, byPid: ReadonlyMap<number, ProcessInfo>): boolean {
  const parent = parentOf(info, byPid);
  return parent === undefined || parent.pid === 1 || MANAGERS.has(parent.name);
}
