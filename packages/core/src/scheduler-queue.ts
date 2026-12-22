/**
 * The queue of the leases on a scheduler core.
 *
 * The broker has its own rules for a lease inside a lease (`lease-tree.ts`). The core of `@mark1russell7/scheduler` has one
 * rule for them: a job starts only when a safe order of the running jobs remains. This module gives the leases to such a
 * core as data, and it reads the picks of the core.
 *
 * - `schedulerState` gives the state of the leases as the data of the core: resources, jobs, claims and parents.
 * - `SchedulerQueue` has the methods that a replay needs. The option `makeBroker` of `poolReplay` takes it, and
 *   `comparePicks` then compares its picks with the picks of the broker.
 * - The core is a parameter. The released version of the package has no safe order, so this module does not import it.
 *   `SchedulerCore` is the form of its function `tick`.
 *
 * The parts of the host stay outside the core. They are the end of a process, the conflicts of the start cap and the
 * measured memory of the other processes. The core has no loans and no shrinking holds, so a lease holds its full amount here.
 */

import type { Broker, BrokerOptions, Capacity, GroupConflict, HeadView, Lease, LeaseRequest } from "./broker.ts";
import { heldAmounts, isActive, PERSON_PRIORITY, waitsSince } from "./broker.ts";
import type { ReplayBroker } from "./pool-replay.ts";
import { MEMORY } from "./types.ts";

/** The amounts of a job of the core, by the id of each resource. */
export type SchedulerAmounts = Readonly<Record<string, number>>;

/** One lease as a job of the core. */
export interface SchedulerJob {
  readonly id: string;
  readonly queue: string;
  /** The expected run, in ms. The core does not read it in a tick. */
  readonly size: number;
  readonly needs: SchedulerAmounts;
  /** The most that the job and its inner jobs hold together. */
  readonly claim: SchedulerAmounts;
  readonly deps: readonly string[];
  /** The order of the queue. The lowest number comes first. */
  readonly priority: number;
  readonly affinity: null;
  readonly since: number;
  readonly parent?: string | undefined;
}

/** The state of the leases as the state of the core. */
export interface SchedulerLeases {
  readonly resources: readonly { readonly id: string; readonly capacity: number }[];
  readonly tree: { readonly queues: readonly { readonly id: string; readonly share: number }[]; readonly spill: null };
  readonly waiting: readonly SchedulerJob[];
  readonly running: readonly { readonly job: SchedulerJob; readonly start: number }[];
  readonly ended: readonly never[];
  readonly warm: readonly never[];
  readonly seed: number;
  readonly ticks: number;
  readonly reservation?: { readonly afterMs: number } | undefined;
}

/** The policy of a tick, as data. */
export interface SchedulerPolicy {
  readonly kind: string;
  readonly params?: Readonly<Record<string, number>> | undefined;
}

/** The function `tick` of a scheduler core. It gives the jobs that start at this time, in their order. */
export type SchedulerCore = (state: SchedulerLeases, policy: SchedulerPolicy, now: number) => { readonly picks: readonly { readonly job: string }[] };

/** The one queue of the leases. */
export const LEASE_QUEUE = "leases";

/** The steps of the order of the queue. Each step is larger than all the priorities and all the ages below it. */
const PERSON_STEP = 1e9;
const INNER_STEP = 1e12;

/** The default time after which a wait raises a lease by one priority, as in the broker. */
const AGING_DEFAULT_MS = 60_000;

/** The options of `schedulerState`. */
export interface SchedulerStateOptions {
  readonly now: number;
  readonly reserveMb: number;
  /** The measured use of a granted lease, or `null` with no measure. */
  readonly used: (lease: Lease, id: string) => number | null;
  /** The expected run of a lease, in ms. */
  readonly runMs?: ((lease: Lease) => number | null) | undefined;
  /** The wait after which the first lease that cannot start keeps the room of its claim. The default is no reservation. */
  readonly headWaitMs?: number | undefined;
}

/** This function gives a granted parent of a lease, or `undefined`. A detached job runs outside the job of its parent. */
function parentOf(lease: Lease, byId: ReadonlyMap<string, Lease>): string | undefined {
  if (lease.parent === undefined || lease.detached === true) return undefined;
  return byId.get(lease.parent)?.state === "granted" ? lease.parent : undefined;
}

/**
 * This function gives the state of the leases as the data of a scheduler core. The capacity of the memory is the part that
 * the leases can hold together. It is the memory of the computer, less the reserve and the use of the other processes.
 * A lease that uses more than its amount needs its use.
 */
export function schedulerState(leases: readonly Lease[], capacity: Capacity, options: SchedulerStateOptions): SchedulerLeases {
  const active = leases.filter(isActive);
  const byId = new Map(active.map((lease) => [lease.id, lease]));
  const jobOf = (lease: Lease): SchedulerJob => {
    const needs: Record<string, number> = {};
    const claim: Record<string, number> = {};
    for (const [id, amount] of Object.entries(heldAmounts(lease))) {
      needs[id] = lease.state === "granted" && id === MEMORY ? Math.max(amount, options.used(lease, id) ?? 0) : amount;
      claim[id] = needs[id];
    }
    const parent = parentOf(lease, byId);
    const run = options.runMs?.(lease) ?? 0;
    const step = (parent === undefined ? 0 : INNER_STEP) + (lease.priority >= PERSON_PRIORITY ? PERSON_STEP : 0);
    return {
      id: lease.id,
      queue: LEASE_QUEUE,
      size: Number.isFinite(run) ? Math.max(0, run) : Number.MAX_SAFE_INTEGER,
      needs,
      claim,
      deps: [],
      priority: -lease.priority - step,
      affinity: null,
      since: waitsSince(lease),
      ...(parent === undefined ? {} : { parent }),
    };
  };
  const granted = active.filter((lease) => lease.state === "granted").sort((a, b) => (a.grantedAt ?? 0) - (b.grantedAt ?? 0));
  const measured = granted.reduce((sum, lease) => sum + (options.used(lease, MEMORY) ?? 0), 0);
  const others = Math.max(0, capacity.totalMb - capacity.availableMb - measured);
  const ids = new Set(active.flatMap((lease) => Object.keys(lease.amounts)));
  ids.delete(MEMORY);
  return {
    resources: [
      { id: MEMORY, capacity: Math.max(0, capacity.totalMb - options.reserveMb - others) },
      // A pool with no capacity is a lock.
      ...[...ids].sort().map((id) => ({ id, capacity: capacity.pools[id] ?? 1 })),
    ],
    tree: { queues: [{ id: LEASE_QUEUE, share: 1 }], spill: null },
    waiting: active.filter((lease) => lease.state === "waiting").map(jobOf),
    running: granted.map((lease) => ({ job: jobOf(lease), start: lease.grantedAt ?? options.now })),
    ended: [],
    warm: [],
    seed: 0,
    ticks: 0,
    ...(options.headWaitMs === undefined ? {} : { reservation: { afterMs: options.headWaitMs } }),
  };
}

/** The options of the broker that the queue reads. */
export type SchedulerQueueOptions = Pick<BrokerOptions, "now" | "newId" | "isAlive" | "used" | "reserveMb" | "runMs" | "headWaitMs" | "agingMs" | "groupConflict">;

/** A queue of leases whose picks come from a scheduler core. It keeps the methods of the broker that a replay needs. */
export class SchedulerQueue implements ReplayBroker {
  readonly #core: SchedulerCore;
  readonly #options: SchedulerQueueOptions;
  readonly #leases = new Map<string, Lease>();
  readonly #conflict: GroupConflict;

  constructor(core: SchedulerCore, options: SchedulerQueueOptions) {
    this.#core = core;
    this.#options = options;
    this.#conflict = options.groupConflict ?? (() => null);
  }

  #now(): number {
    return this.#options.now?.() ?? Date.now();
  }

  #set(lease: Lease): Lease {
    this.#leases.set(lease.id, lease);
    return lease;
  }

  /** This function adds a request. The lease waits until a `tick()` grants it. */
  request(request: LeaseRequest): Lease {
    const id = this.#options.newId?.();
    if (id === undefined) throw new RangeError("The queue needs the option newId");
    const now = this.#now();
    const { holder, job, amounts, parent, claim, detached, loanMs, waitedMs } = request;
    return this.#set({
      id,
      holder,
      job,
      amounts: { ...amounts },
      priority: request.priority ?? 0,
      pid: request.pid ?? null,
      ttlMs: request.ttlMs ?? Number.MAX_SAFE_INTEGER,
      state: "waiting",
      requestedAt: now,
      grantedAt: null,
      endedAt: null,
      heartbeatAt: now,
      reason: null,
      peakMb: null,
      ...(parent !== undefined && this.#leases.has(parent) ? { parent } : {}),
      ...(claim === undefined ? {} : { claim }),
      ...(detached === true ? { detached } : {}),
      ...(loanMs === undefined ? {} : { loanMs }),
      ...(waitedMs === undefined ? {} : { waitedMs }),
    });
  }

  /** This function adds leases that another queue granted. */
  restore(leases: readonly Lease[]): void {
    for (const lease of leases) this.#set(lease);
  }

  /** This function does nothing: a lease holds its full amount here, so its measured peaks change no pick. */
  restorePeaks(_records: Parameters<Broker["restorePeaks"]>[0]): void {}

  /** This function ends a lease. */
  release(id: string): Lease | undefined {
    const lease = this.#leases.get(id);
    if (lease === undefined || !isActive(lease)) return lease;
    return this.#set({ ...lease, state: lease.state === "waiting" ? "cancelled" : "released", endedAt: this.#now() });
  }

  /** This function removes the leases that ended before a time. */
  forget(endedBefore: number): void {
    for (const [id, lease] of this.#leases) if (!isActive(lease) && (lease.endedAt ?? 0) < endedBefore) this.#leases.delete(id);
  }

  /** This function gives the head wait. The core gives no count of the backfill starts, so the count is 0. */
  head(): HeadView {
    return { headWaitMs: this.#options.headWaitMs ?? Number.POSITIVE_INFINITY, held: null, backfills: 0 };
  }

  /** This function ends the leases whose process or outer lease ended, and then grants the picks of the core. */
  tick(capacity: Capacity): Lease[] {
    const now = this.#now();
    const changed: Lease[] = [];
    const isAlive = this.#options.isAlive ?? (() => true);
    for (let more = true; more; ) {
      more = false;
      for (const lease of this.#leases.values()) {
        if (!isActive(lease)) continue;
        const outer = lease.parent === undefined || lease.detached === true ? undefined : this.#leases.get(lease.parent);
        const reason = lease.pid !== null && !isAlive(lease.pid) ? "the process exited" : outer !== undefined && !isActive(outer) ? "the outer lease ended" : null;
        if (reason === null) continue;
        changed.push(this.#set({ ...lease, state: "expired", endedAt: now, reason }));
        more = true;
      }
    }
    const reserveMb = this.#options.reserveMb ?? 0;
    const state = schedulerState([...this.#leases.values()], capacity, {
      now,
      reserveMb,
      used: this.#options.used ?? (() => null),
      runMs: this.#options.runMs,
      headWaitMs: this.#options.headWaitMs,
    });
    const limit = Math.max(0, capacity.totalMb - reserveMb);
    const fits = state.waiting.filter((job) => {
      if ((job.needs[MEMORY] ?? 0) <= limit) return true;
      const lease = this.#leases.get(job.id);
      if (lease !== undefined) changed.push(this.#set({ ...lease, state: "cancelled", endedAt: now, reason: `${MEMORY}: ${job.needs[MEMORY]} is above the capacity ${limit}` }));
      return false;
    });
    // The start cap reads the leases that run, so each pick is one tick of the core. A lease with a conflict stays out of it.
    const policy: SchedulerPolicy = { kind: "strict-priority", params: { agingMs: this.#options.agingMs ?? AGING_DEFAULT_MS } };
    let waiting = fits;
    let running = state.running;
    const reasons = new Map<string, string>();
    const started: Lease[] = [];
    for (;;) {
      const granted = [...this.#leases.values()].filter((lease) => lease.state === "granted");
      const open = waiting.filter((job) => {
        const lease = this.#leases.get(job.id);
        const conflict = lease === undefined ? null : this.#conflict(lease, granted, [], []);
        if (conflict !== null) reasons.set(job.id, conflict);
        return conflict === null;
      });
      const pick = open.length === 0 ? undefined : this.#core({ ...state, waiting: open, running }, policy, now).picks[0]?.job;
      const job = open.find((each) => each.id === pick);
      const lease = job === undefined ? undefined : this.#leases.get(job.id);
      if (job === undefined || lease === undefined) break;
      started.push(this.#set({ ...lease, state: "granted", grantedAt: now, reason: null }));
      waiting = waiting.filter((each) => each !== job);
      running = [...running, { job, start: now }];
    }
    changed.push(...started);
    for (const job of waiting) {
      const lease = this.#leases.get(job.id);
      const reason = reasons.get(job.id) ?? `waits for ${MEMORY}: the scheduler core did not pick the lease`;
      if (lease !== undefined && lease.reason !== reason) changed.push(this.#set({ ...lease, reason }));
    }
    return changed;
  }
}
