/**
 * The queue of the leases on the engine of `@mark1russell7/scheduler`.
 *
 * The broker asks one question here: which waiting lease starts next? `nextPick` gives the leases to the policy
 * `lease-queue` of the scheduler as data, and it gives back the first pick. The policy has the order of the queue, the
 * aging, the hold of the first request, the backfill rule and the choice of a loan. The broker keeps the facts of the host:
 * the ends of the processes, the conditions, the conflicts and the start cap. It also keeps the measured holds, the end of
 * each loan and the room of an inner lease.
 *
 * - A granted lease is a running job. Its needs are the room that its end gives back, so its hold can be below its amount.
 * - The capacity of a resource is the free room, the room of the running jobs and the room that no end gives back.
 * - The room that no end gives back is with other processes, for example. A nested job that cannot start keeps it
 *   (`KEEPER`), because the policy keeps free room for such a job.
 * - The first request can wait for a rule of the host, for example a conflict. Then it also needs the resource `GATE`. The
 *   granted lease whose end opens the gate holds that resource.
 * - A lease with `--force` has a `reserve`: the room above the capacity that only this lease can use.
 * - A lease that can borrow has `loanMs`, and the state has the room that the long leases lend. Each lease that does not
 *   fit in the free room also needs the resource `LOAN`. Only a loan gives that resource.
 * - Under the pooled policy, a lease needs the growth of the margin, and its `claim` is its amount. The hold of the first
 *   request then keeps the claim.
 *
 * The switch is the setting `queueEngine`. With no setting, the platform gives the engine (`defaultQueueEngine`).
 */

import { tick, type Job, type RunningJob } from "@mark1russell7/scheduler";
import type { Amounts } from "./types.ts";

/** The engine that picks the next lease: the rules of the broker, or the scheduler package. */
export type QueueEngine = "broker" | "scheduler";

/** The engines of the queue. The first one is the default. */
export const QUEUE_ENGINES: readonly QueueEngine[] = ["broker", "scheduler"];

/** This function tells if a value is the name of an engine. */
export function isQueueEngine(value: unknown): value is QueueEngine {
  return QUEUE_ENGINES.some((engine) => engine === value);
}

/**
 * This function gives the engine for no setting. On Linux it is the scheduler: the replay of a recorded queue gives equal
 * picks there. On each other platform it is the broker, because no replay of a recorded queue passed there.
 */
export function defaultQueueEngine(platform: NodeJS.Platform = process.platform): QueueEngine {
  return platform === "linux" ? "scheduler" : "broker";
}

/** This function gives the engine of a stored setting. No setting and an unknown name give the default of the platform. */
export function queueEngineOf(value: string | undefined, platform: NodeJS.Platform = process.platform): QueueEngine {
  return isQueueEngine(value) ? value : defaultQueueEngine(platform);
}

/** The facts of the queue that the policy reads for one lease. */
export interface QueuePlace {
  /** The start of the wait, in ms. */
  readonly since: number;
  readonly priority: number;
  /** True for a lease that a person waits on. */
  readonly person: boolean;
  /** The class of the work item. A smaller class starts first. */
  readonly itemClass: number;
  /** The expected run, in ms, or `null` when no run is known. */
  readonly runMs: number | null;
}

/** One waiting lease. The list of the waiting leases has the order of the queue. */
export interface EngineWaiter extends QueuePlace {
  readonly id: string;
  /** The amounts that must fit in the free room. */
  readonly needs: Amounts;
  /** The amounts that the lease takes from the extra room of the first request. The default is `needs`. */
  readonly claim?: Amounts | undefined;
  /** The room above the free room that only this lease can use: the memory reserve of a lease with `--force`. */
  readonly reserve?: Amounts | undefined;
  /** The time limit of a lease that can borrow, in ms. A lease with no value gets no loan. */
  readonly loanMs?: number | undefined;
  /**
   * The first request that waits for a rule of the host has a gate. `opener` is the granted lease whose end opens it, or
   * `null` when no end opens it. No other lease has a gate.
   */
  readonly gate?: { readonly opener: string | null } | undefined;
}

/** One granted lease. */
export interface EngineRun {
  readonly id: string;
  readonly start: number;
  /** The expected end, in ms, or `null` when no end is expected. */
  readonly endAt: number | null;
  /** The room that the end gives back. */
  readonly back: Amounts;
  /** The facts of the queue of a lease that this tick granted. It keeps its place in the queue of the tick. */
  readonly place?: QueuePlace | undefined;
}

/** The state of the queue at one pick. */
export interface EngineState {
  readonly now: number;
  /** The free room of each resource. It can be below 0. */
  readonly free: Amounts;
  readonly waiting: readonly EngineWaiter[];
  /** The granted leases, in the order of their grants. */
  readonly running: readonly EngineRun[];
  /** The room that the long leases and the waiting inner leases lend, for each resource (H219). The default is no such room. */
  readonly lendable?: Amounts | undefined;
  /** True when the tick cancelled the first request, so no other request takes its place in this tick. */
  readonly placeTaken: boolean;
  readonly agingMs: number;
  readonly headWaitMs: number;
  readonly backfillMs: number;
  readonly headWaitUnknownRunMs: number;
}

/** One pick of the engine. */
export interface EnginePick {
  /** The id of the lease that starts next. */
  readonly id: string;
  /** True when the lease starts on a loan (H219). The broker calculates the amounts of the loan from its own measure. */
  readonly loan: boolean;
}

/** The one queue of the leases. */
const QUEUE = "leases";
/** The resource of the gate of the first request. */
const GATE = "host:gate";
/** The resource that keeps the nested job of `KEEPER` from its start, and the two running jobs that hold it. */
const TOKEN = "host:token";
const OUTER = "host:outer";
const HOLDER = "host:holder";
/** The nested job that keeps the room that no end gives back. */
const KEEPER = "host:keeper";
/** The resource that a lease needs when it does not fit in the free room, and the running job that holds it. */
const LOAN = "host:loan";
const LENDER = "host:lender";
/** The started job that has the place of a cancelled first request. */
const PLACE = "host:place";

/** The largest time of a param of the policy: 365 days. A run of this length or more is not known. */
const UNKNOWN_MS: number = 365 * 86_400_000;
/** The step of one class of the work items. It is larger than each priority and each age below it. */
const CLASS_STEP = 1e9;
/** The step below 0 of a lease that a person waits on. */
const PERSON_STEP = 1e13;

/** This function gives the priority number of the policy. The lowest number comes first, and 0 or less is urgent. */
function priorityOf(place: QueuePlace): number {
  const own = place.itemClass * CLASS_STEP - place.priority;
  return place.person ? own - PERSON_STEP : own + CLASS_STEP;
}

/** This function gives a job of the policy. */
function jobOf(id: string, needs: Amounts, place?: QueuePlace, more: Pick<Job, "parent" | "claim" | "reserve" | "loanMs"> = {}): Job {
  return {
    id,
    queue: QUEUE,
    size: place?.runMs === null ? UNKNOWN_MS : Math.min(UNKNOWN_MS - 1, Math.max(0, place?.runMs ?? 0)),
    needs,
    claim: more.claim ?? needs,
    deps: [],
    priority: place === undefined ? 0 : priorityOf(place),
    affinity: null,
    since: place?.since ?? 0,
    ...(more.parent === undefined ? {} : { parent: more.parent }),
    ...(more.reserve === undefined ? {} : { reserve: more.reserve }),
    ...(more.loanMs === undefined ? {} : { loanMs: more.loanMs }),
  };
}

/** This function puts a time into the range of a param of the policy. */
const param = (ms: number, least = 0): number => Math.min(UNKNOWN_MS, Math.max(least, ms));

/**
 * This function gives the room that is left of an extra room of a resource after a free room below 0. The policy counts the
 * free room from 0, so the extra room pays the part below 0.
 */
const paidRoom = (extra: number, free: number): number => Math.max(0, extra + Math.min(0, free));

/**
 * This function gives the lease that starts next, or `null` when no waiting lease can start. It is one pick of the policy `lease-queue`. The host grants the lease and asks again with the new state, because a grant can change a
 * conflict or the start cap.
 */
export function nextPick(state: EngineState): EnginePick | null {
  const { now, waiting } = state;
  if (waiting.length === 0) return null;
  const first = waiting[0] as EngineWaiter;
  // Each lease that does not fit in the free room with its own reserve needs the resource `LOAN`. So no such lease starts
  // in the room of the keeper, or in the room of a lease that this tick granted.
  const reserves = new Map(waiting.flatMap((waiter) => (waiter.reserve === undefined ? [] : [[waiter.id, Object.fromEntries(Object.entries(waiter.reserve).map(([id, room]) => [id, paidRoom(room, state.free[id] ?? 0)]))]])));
  const reserveOf = (waiter: EngineWaiter, id: string): number => reserves.get(waiter.id)?.[id] ?? 0;
  const isShort = (waiter: EngineWaiter): boolean => Object.entries(waiter.needs).some(([id, need]) => need > Math.max(0, state.free[id] ?? 0) + reserveOf(waiter, id));
  const short = new Set(waiting.filter(isShort));
  // The first request has no expected start when the leases with an expected end do not give its room. Then its gate stays
  // closed, and the leases with no expected end are running jobs: the cap of its room counts the ones that passed it.
  const open = Object.entries({ ...first.needs, ...first.claim }).some(([id, need]) => need > state.running.reduce((sum, run) => sum + (run.endAt === null ? 0 : (run.back[id] ?? 0)), (state.free[id] ?? 0) + (first.reserve?.[id] ?? 0)));
  const opener = open ? null : (first.gate?.opener ?? null);
  // A first request whose needs fit has no gate, also when its claim is above the room.
  const gated = first.gate !== undefined || (open && short.has(first));
  const needsOf = (waiter: EngineWaiter): Amounts => ({ ...waiter.needs, ...(gated && waiter === first ? { [GATE]: 1 } : {}), ...(short.has(waiter) ? { [LOAN]: 1 } : {}) });
  const most: Record<string, number> = {};
  for (const waiter of waiting) for (const [id, need] of [...Object.entries(needsOf(waiter)), ...Object.entries(waiter.claim ?? {})]) if (id !== LOAN) most[id] = Math.max(most[id] ?? 0, need - reserveOf(waiter, id));

  // The end of a lease with no expected end gives no room to a first request with an expected start. So the keeper has that
  // room. A lease that this tick granted keeps its place in the queue, and no hold of the tick reads its end.
  const ending = state.running.flatMap((run, index) => (run.endAt === null && !open && run.place === undefined ? [] : [{ run, index, endAt: run.endAt ?? now + UNKNOWN_MS }]));
  const backs = new Map(ending.map(({ run }) => [run.id, Object.fromEntries(Object.keys(most).map((id) => [id, id === GATE ? Number(run.id === opener) : (run.back[id] ?? 0)]))]));
  const capacity: Record<string, number> = {};
  const kept: Record<string, number> = {};
  for (const [id, need] of Object.entries(most)) {
    // The first ends pay a free room below 0, because the policy counts from 0.
    let debt = Math.max(0, -(state.free[id] ?? 0));
    for (const { run } of [...ending].sort((a, b) => a.endAt - b.endAt)) {
      const back = backs.get(run.id) as Record<string, number>;
      const paid = Math.min(debt, back[id] ?? 0);
      back[id] = (back[id] ?? 0) - paid;
      debt -= paid;
    }
    const room = Math.max(0, state.free[id] ?? 0) + [...backs.values()].reduce((sum, back) => sum + (back[id] ?? 0), 0);
    if (need > room) kept[id] = need - room;
    capacity[id] = Math.max(need, room);
  }

  const running: RunningJob[] = ending.map(({ run, index, endAt }) => {
    const needs = backs.get(run.id) as Record<string, number>;
    if (run.place !== undefined && run.start === now) return { job: jobOf(run.id, needs, run.place), start: now };
    // A job that started before this tick has no place in the queue. Its number keeps the order of the ends at one time.
    const start = Math.min(run.start, now - 1);
    return { job: { ...jobOf(run.id, needs, { since: index, priority: 0, person: false, itemClass: 0, runMs: endAt - start }), priority: 0 }, start };
  });
  const jobs: Job[] = waiting.map((waiter) => jobOf(waiter.id, needsOf(waiter), waiter, { claim: waiter.claim, reserve: reserves.get(waiter.id), loanMs: waiter.loanMs }));
  if (Object.keys(kept).length > 0) {
    capacity[TOKEN] = 2;
    running.push({ job: jobOf(OUTER, { [TOKEN]: 1 }), start: 0 }, { job: jobOf(HOLDER, { [TOKEN]: 1 }), start: 0 });
    jobs.unshift(jobOf(KEEPER, { ...kept, [TOKEN]: 2 }, undefined, { parent: OUTER }));
  }
  // A loan also opens the gate of a first request with no expected start, but not the gate of a rule of the host.
  // The lender ends at this time, so the hold of the first request and its extra room do not wait for the resource `LOAN`.
  if (short.size > 0) {
    capacity[LOAN] = short.size + 1;
    running.unshift({ job: { ...jobOf(LENDER, { [LOAN]: short.size + 1 }), size: now }, start: 0 });
  }
  const lendable = Object.fromEntries(Object.entries(state.lendable ?? {}).map(([id, room]) => [id, paidRoom(room, state.free[id] ?? 0)]));
  if (state.placeTaken) running.push({ job: jobOf(PLACE, {}, { since: 0, priority: 0, person: true, itemClass: 0, runMs: 0 }), start: now });

  // The policy breaks a tie of the wait by the id. The ids of the waiting jobs have the order of the queue.
  const names = new Map(jobs.map((job, index) => [`${String(index).padStart(6, "0")} ${job.id}`, job]));
  const { picks } = tick(
    {
      resources: Object.entries(capacity).map(([id, amount]) => ({ id, capacity: amount })),
      tree: { queues: [{ id: QUEUE, share: 1 }], spill: null },
      waiting: [...names].map(([id, job]) => ({ ...job, id })),
      running,
      ended: [],
      warm: [],
      seed: 0,
      ticks: 0,
      ...(short.size === 0 ? {} : { lendable: { ...lendable, [LOAN]: 1, [GATE]: Number(first.gate === undefined) } }),
    },
    {
      kind: "lease-queue",
      params: {
        agingMs: param(state.agingMs, 1),
        headWaitMs: param(state.headWaitMs),
        backfillMs: param(state.backfillMs),
        unknownWaitMs: param(state.headWaitUnknownRunMs),
        unknownMs: UNKNOWN_MS,
        urgentMaxPriority: 0,
        openHold: "claim",
        loanMaxMs: UNKNOWN_MS,
      },
    },
    now,
  );
  const pick = picks[0];
  const id = pick === undefined ? undefined : names.get(pick.job)?.id;
  return pick === undefined || id === undefined ? null : { id, loan: pick.loan !== undefined };
}
