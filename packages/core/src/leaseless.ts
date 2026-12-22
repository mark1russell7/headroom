/**
 * The job processes with no lease.
 *
 * A job can continue after the end of its lease, for example after a hand release of the lease. A stop of its processes
 * can also fail. The broker then counts no hold for its memory. `headroom status` shows these processes, so a reader sees
 * the memory that is outside each lease.
 *
 * The count is a lower bound. It has only the processes that a read saw in the tree of a granted lease, and the children
 * of those processes. A job that started and lost its lease between two reads is not in it. A restart of the daemon starts
 * it again.
 */

import type { Lease } from "./broker.ts";
import { childrenOf, processKey } from "./owners.ts";
import type { ProcessInfo } from "./types.ts";

/**
 * The time after the end of a lease in which its processes do not count, in ms. A client of `headroom run` releases its
 * lease just before its own exit. Thus a read can see the client of a normal job with no lease.
 */
export const LEASELESS_GRACE_MS = 5000;

/** The processes of one job that run with no lease. */
export interface LeaselessJob {
  /** The ID of the ended lease of the job. */
  readonly lease: string;
  readonly job: string;
  readonly holder: string;
  readonly processes: number;
  /** The private memory of the processes, in MB. */
  readonly mb: number;
}

/** The job processes with no lease at the last read of the processes. */
export interface Leaseless {
  readonly processes: number;
  /** The private memory of the processes, in MB. */
  readonly mb: number;
  /** The jobs of the processes, the largest memory first. */
  readonly jobs: readonly LeaselessJob[];
}

export const NO_LEASELESS: Leaseless = { processes: 0, mb: 0, jobs: [] };

/** The lease that a process had. */
interface Had {
  readonly lease: string;
  readonly job: string;
  readonly holder: string;
}

/** The memory of the engine for the processes of the granted leases, from read to read. */
export class LeaselessProcesses {
  /** The lease of each live job process, by `processKey()`. The key has the start, so a new process with the same ID is not in it. */
  #had = new Map<string, Had>();

  /**
   * This function takes one read of the processes, and gives the job processes with no lease. `leaseOf` gives the lease of
   * each process in the tree of a granted lease. A lease whose client is in `roots` gives no process: its client is a
   * session or the daemon, and not a job. A process with no start is not in the result.
   */
  observe(now: number, processes: readonly ProcessInfo[], leaseOf: ReadonlyMap<number, string>, leases: readonly Lease[], roots: ReadonlySet<number>): Leaseless {
    const byId = new Map(leases.map((lease) => [lease.id, lease]));
    const had = new Map<string, Had>();
    const left: { readonly info: ProcessInfo; readonly from: Had }[] = [];
    for (const info of processes) {
      if (info.startedAt === undefined) continue;
      const id = leaseOf.get(info.pid);
      if (id === undefined) {
        const from = this.#had.get(processKey(info));
        if (from !== undefined) left.push({ info, from });
        continue;
      }
      const lease = byId.get(id);
      if (lease === undefined || (lease.pid !== null && roots.has(lease.pid))) continue;
      had.set(processKey(info), { lease: id, job: lease.job, holder: lease.holder });
    }
    const jobs = new Map<string, LeaselessJob>();
    const children = left.length === 0 ? null : childrenOf(processes);
    // A child of a process with no lease is also outside each lease, unless it has a lease of its own.
    for (let next = left.pop(); next !== undefined; next = left.pop()) {
      const { info, from } = next;
      if (had.has(processKey(info))) continue;
      had.set(processKey(info), from);
      for (const child of children?.get(info.pid) ?? []) {
        if (child.startedAt !== undefined && !leaseOf.has(child.pid)) left.push({ info: child, from: this.#had.get(processKey(child)) ?? from });
      }
      const endedAt = byId.get(from.lease)?.endedAt ?? null;
      if (endedAt !== null && now - endedAt < LEASELESS_GRACE_MS) continue;
      const job = jobs.get(from.lease);
      jobs.set(from.lease, { ...from, processes: (job?.processes ?? 0) + 1, mb: (job?.mb ?? 0) + info.privateMb });
    }
    this.#had = had;
    if (jobs.size === 0) return NO_LEASELESS;
    const rows = [...jobs.values()].map((job) => ({ ...job, mb: Math.round(job.mb) })).sort((a, b) => b.mb - a.mb);
    return { processes: rows.reduce((sum, job) => sum + job.processes, 0), mb: rows.reduce((sum, job) => sum + job.mb, 0), jobs: rows };
  }
}
