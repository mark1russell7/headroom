/**
 * The state of a job (H26): the answer to `headroom job <name|id>` and `resources.job`.
 *
 * A job of `headroom run` can run after the shell that started it stops. This query tells a session if the job
 * is queued, running or exited, with its exit code and its log.
 */

import type { Lease, LeaseDiskCap, ProgramStarts } from "./broker.ts";
import type { LeaseConditions, UnmetCondition } from "./conditions.ts";
import { redactCommand } from "./redact.ts";
import { averageRate, type SpawnClass } from "./spawn.ts";
import type { Store } from "./store.ts";

/** The state of a job: `queued` (the lease waits), `running` (granted) or `exited` (released, cancelled or expired). */
export type JobPhase = "queued" | "running" | "exited";

/** The state of one job, from its lease. Each time is an ISO string or `null`. */
export interface JobState {
  /** The id of the lease. */
  readonly id: string;
  /** The name of the job. */
  readonly job: string;
  /** The holder of the lease. */
  readonly holder: string;
  readonly state: JobPhase;
  /** The exit code of the job. It is `null` while the job runs, and for a lease that ended without a job exit. */
  readonly exitCode: number | null;
  /** The signal that stopped the job, or `null`. */
  readonly signal: string | null;
  /** Why the lease ended, or why it waits. */
  readonly reason: string | null;
  readonly queuedAt: string;
  readonly startedAt: string | null;
  readonly endedAt: string | null;
  /** The time from the request to the grant, or to the end of a lease that was not granted. A queued job waits still. */
  readonly waitedMs: number;
  /** The time from the grant to the end, or to this time for a running job. It is `null` for a job that did not start. */
  readonly ranMs: number | null;
  /** The peak memory of the job in MB, or `null`. */
  readonly peakMb: number | null;
  /** The processes that the job started so far, from its job object (H29) or from the tree of its command. It is `null` with no count. */
  readonly processes: number | null;
  /** The highest count of process starts in one minute, over a window of 30 seconds (H47), or `null` without two counts. */
  readonly peakStartsPerMin: number | null;
  /**
   * The average process starts in one minute: the processes over the run time (H47). A run shorter than 30 seconds counts
   * as 30 seconds. It is `null` for a job with no count or no start.
   */
  readonly averageStartsPerMin: number | null;
  /**
   * The starts of the job by program, from the start trace, the program with the most starts first. It has one row
   * for each image, also `conhost.exe`. It is `null` for a job that is not over and for a job that the trace did not follow.
   */
  readonly programs: readonly ProgramStarts[] | null;
  /** The spawn class of the job (H47), or `null` for a lease of an older version. */
  readonly spawn: SpawnClass | null;
  /** The absolute path of the log file of the job (`headroom run --log`), or `null`. */
  readonly log: string | null;
  /** The conditions of the job (H31): `--when`, `--timing` and `--battery-ok`, or `null` for a job with none. */
  readonly conditions: LeaseConditions | null;
  /** The record of a time when the job ran without one of its conditions (H31), or `null`. */
  readonly unmet: UnmetCondition | null;
  /** The highest cores of the job over one minute, or over its run at the release (H23), or `null` before a measure. */
  readonly peakCores: number | null;
  /** The highest GPU memory of the job in MB (H36), or `null` when the job used no GPU memory. */
  readonly peakGpuMb: number | null;
  /** The hard cap of the job in cores (H23), or `null` for a job with no cap. */
  readonly cpuCap: number | null;
  /** The cap of the disk rate of the job (H37), with the reason when it is not active. It is `null` for a job with no cap. */
  readonly diskCap: LeaseDiskCap | null;
}

/** A query for jobs. */
export interface JobQuery {
  /** The id of a lease, a prefix of 8 or more characters of the id, or the name of a job. */
  readonly query: string;
  /** Only the leases of this holder. */
  readonly holder?: string | undefined;
  /** True: each match of the last 24 hours, the newest first. False: only the latest match. */
  readonly all?: boolean | undefined;
}

/** The shortest prefix of a lease id that the query accepts. */
export const MIN_ID_PREFIX = 8;

/** The window of `all`: each match of the last 24 hours. */
export const ALL_JOBS_MS: number = 24 * 3_600_000;

const iso = (at: number | null): string | null => (at === null ? null : new Date(at).toISOString());

/** This function gives the state of the job of a lease at a time. */
export function jobState(lease: Lease, now: number): JobState {
  const state: JobPhase = lease.state === "waiting" ? "queued" : lease.state === "granted" ? "running" : "exited";
  const end = lease.endedAt ?? now;
  const peak = lease.peakMb ?? lease.usage?.peakMb ?? null;
  return {
    id: lease.id,
    job: lease.job,
    holder: lease.holder,
    state,
    exitCode: lease.exitCode ?? null,
    signal: lease.signal ?? null,
    reason: lease.reason,
    queuedAt: new Date(lease.requestedAt).toISOString(),
    startedAt: iso(lease.grantedAt),
    endedAt: iso(lease.endedAt),
    waitedMs: Math.max(0, (lease.grantedAt ?? end) - lease.requestedAt),
    ranMs: lease.grantedAt === null ? null : Math.max(0, end - lease.grantedAt),
    peakMb: peak === null ? null : Math.round(peak),
    processes: lease.processes ?? null,
    peakStartsPerMin: lease.peakStartsPerMin ?? null,
    averageStartsPerMin:
      lease.processes === undefined || lease.grantedAt === null ? null : Math.round(averageRate(lease.processes, end - lease.grantedAt)),
    programs: lease.programs ?? null,
    spawn: lease.spawn ?? null,
    log: lease.log ?? null,
    conditions: lease.conditions ?? null,
    unmet: lease.unmet ?? null,
    peakCores: lease.peakCores ?? null,
    peakGpuMb: lease.peakGpuMb ?? null,
    cpuCap: lease.cpuCap ?? null,
    diskCap: lease.diskCap ?? null,
  };
}

/** The two reads that find leases: by the start of the id, and by the name of the job, each the newest first. */
export type LeaseSource = Pick<Store, "leasesByPrefix" | "leasesOfJob">;

/** This function gives a source over a list of leases, for example the active leases of the broker. */
export function leaseSource(leases: readonly Lease[]): LeaseSource {
  const newest = [...leases].sort((a, b) => b.requestedAt - a.requestedAt);
  return {
    leasesByPrefix: (prefix, limit = 10) => newest.filter((lease) => lease.id.startsWith(prefix)).slice(0, limit),
    leasesOfJob: (job, { holder, since = 0, limit = 100 } = {}) =>
      newest
        .filter((lease) => lease.job === job && (holder === undefined || lease.holder === holder) && (lease.endedAt === null || lease.endedAt >= since || lease.requestedAt >= since))
        .slice(0, limit),
  };
}

/**
 * The one matcher of a job reference: `headroom job`, `headroom cancel` and `headroom release` use it. A reference is the
 * id of a lease, the name of a job, or a unique prefix of 8 or more characters of the id. The function tries the id first,
 * and then the name. The leases keep the names of jobs with a mark in place of each secret (H186). Thus the name
 * of the reference gets the same marks.
 */
export function matchLeases(source: LeaseSource, reference: string, options: { readonly holder?: string | undefined; readonly since?: number | undefined; readonly limit?: number | undefined } = {}): Lease[] {
  const text = reference.trim();
  if (text === "") return [];
  if (text.length >= MIN_ID_PREFIX) {
    const byId = source.leasesByPrefix(text, 10).filter((lease) => options.holder === undefined || lease.holder === options.holder);
    if (byId.length === 1) return byId;
  }
  return source.leasesOfJob(redactCommand(text), options);
}

/**
 * This function finds the jobs of a query, the newest first, with the matcher of each job reference (`matchLeases`).
 * Without `all`, it gives at most one job.
 */
export function findJobs(store: LeaseSource, query: JobQuery, now: number): JobState[] {
  const all = query.all === true;
  return matchLeases(store, query.query, { holder: query.holder, since: all ? now - ALL_JOBS_MS : undefined, limit: all ? 200 : 1 }).map((lease) => jobState(lease, now));
}
