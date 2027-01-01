/**
 * The lease broker: it grants leases on the resources, in the order of their priority. Each id has a room with an
 * admit mode. A measured id, for example the memory, uses its measured free part. A counted id, for example `cpu` or a slot, uses its capacity.
 * Each room keeps its reserve out of the leases: the memory for the system, and the cores for Mark (H23).
 *
 * The broker has no clock, no timer and no input or output of its own. The caller gives the time,
 * the measured capacity and the liveness of the processes, and calls `tick()` after each change.
 */

import { withErrorKind } from "@mark1russell7/otel-ts/error-kind";
import { randomUUID } from "node:crypto";
import { HeadHolds, type HeadHold } from "./head-holds.ts";
import { leaseConditions, type LeaseConditions, type UnmetCondition } from "./conditions.ts";
import type { LeaseEnd } from "./ends.ts";
import type { JobUsage, ResourceId, Room } from "./resources.ts";
import type { SpawnClass } from "./spawn.ts";
import type { JobKey } from "./predict.ts";
import { processState, REUSED_PID_SLACK_MS, type ClientEnd, type ProcessState } from "./process-state.ts";
import { addGrowth, EMPTY_POOL, growthOf, HOLDS_POLICY, POOLED_LEVEL, poolMargin, type GrantPolicy, type Growth, type PoolSums, type RatioTable } from "./pool.ts";
import { nextPick, type EnginePick, type EngineRun, type EngineState, type EngineWaiter, type QueueEngine, type QueuePlace } from "./queue-engine.ts";
import { growthRatio, HOLD_STEP_MB, LONG_HOLD_MARGIN, longHold, peakWindow, type LongHoldRule } from "./long-hold.ts";
import { deadlockStep, drawnOf, drawOf as treeDraw, heldNodes, unusedOf, type Draw, type DrawSource, type TreeFacts, type Waiter, type WaitNode } from "@mark1russell7/scheduler/lease-tree";
import { KIND_MAX_LENGTH, KIND_RUN_MIN_MS, youngHold } from "./young-hold.ts";
import { MEMORY, type Amounts } from "./types.ts";
import { waitCycles, type WaitGraphNode } from "./wait-graph.ts";
import { conditionCause, shortCause, WaitClocks, type LeaseWait, type WaitChanges } from "./wait-causes.ts";
import { isItemId } from "./item-ranks.ts";
import { newerGrantNumber, nextGrantNumber, type GrantNumber } from "./grant-number.ts";
import { GUESSED_START_DEFAULT, type GuessedStartRule } from "./guessed-start.ts";
import type { StoreIdentity } from "./store.ts";
import { applyRoomOrder, attachedRoom, roomReport, settleRoom, type RoomAnswer, type RoomOrder, type RoomReport, type RoomState } from "./room-grant.ts";

/** The state of a lease. Only `waiting` and `granted` are active. */
export type LeaseState = "waiting" | "granted" | "released" | "expired" | "cancelled";

/** A request for a lease. */
export interface LeaseRequest {
  /** The holder: a session or a role, for example `shop`. */
  readonly holder: string;
  /** The name of the job, for example `pnpm test`. */
  readonly job: string;
  /** The amounts: `memory` in MB, `cpu` in processors, or a slot of a named pool. */
  readonly amounts: Amounts;
  /** A higher priority goes first. The default is 0. A person waits on a lease with `PERSON_PRIORITY`. */
  readonly priority?: number | undefined;
  /** The process that holds the lease. The lease ends when this process exits. */
  readonly pid?: number | undefined;
  /** A lease without a process ends when no heartbeat comes for this time. The default is 5 minutes. */
  readonly ttlMs?: number | undefined;
  /** The absolute path of the log file of the job (`headroom run --log`). */
  readonly log?: string | undefined;
  /**
   * The spawn option of the run (H47). True (`--spawn-heavy`): the job starts many processes. False (`--no-spawn-heavy`):
   * the job is normal, also with a high peak in its past runs. Without it, the past runs decide.
   */
  readonly spawnHeavy?: boolean | undefined;
  /** The conditions of `--when` (H31), for example `ac` or `usage<80`. The lease waits until each one holds. */
  readonly when?: readonly string[] | undefined;
  /** `--timing` (H31): the job measures time, so it waits for AC power. */
  readonly timing?: boolean | undefined;
  /** `--battery-ok` (H31): a heavy job starts also on battery below the floor. */
  readonly batteryOk?: boolean | undefined;
  /** `--during-drain` (H34): the job starts also in a planned drain for a reboot. */
  readonly duringDrain?: boolean | undefined;
  /** `--ignore-presence` (H33): a heavy job does not wait while Mark is busy, and gets no efficiency mode for Mark. */
  readonly ignorePresence?: boolean | undefined;
  /** The big download of the job (H39), for example "an install". Its start waits on a metered or offline network. */
  readonly download?: string | undefined;
  /** `--any-network` (H39): a job with a big download starts also on a metered or offline network. */
  readonly anyNetwork?: boolean | undefined;
  /**
   * `--force`: the lease can use the memory reserve. It still waits for free memory. The engine takes it only from a
   * person holder (`person.ts`).
   */
  readonly force?: boolean | undefined;
  /** The hard cap of the job in cores, with `--cpu N --limit` (H23). The client of `headroom run` sets it on the job object. */
  readonly cpuCap?: number | undefined;
  /** The full path of the folder of the job, from the client of `headroom run` (H62). The rules of the containers read it. */
  readonly folder?: string | undefined;
  /**
   * The typed key of the job (H78), from the client. The engine writes it with its predictions to the store, and the
   * ladder of `--mem auto` matches it. The broker does not read it. An older client sends none.
   */
  readonly key?: JobKey | null | undefined;
  /**
   * The reason to start below the floor of the signature of the job (H215), from `--below-peak`. Without it, a stated
   * memory below the floor gets a refusal. The engine reads it. The broker does not read it.
   */
  readonly belowPeak?: string | undefined;
  /**
   * The wall-clock time limit of a job that can borrow, in ms (H219), from `headroom run --loan`. Such a job can start in
   * the unused hold of a long lease. A limit above `loanMaxMs` gets no loan, and the lease waits as usual.
   */
  readonly loanMs?: number | undefined;
  /**
   * The stated start budget of the job (H233), from `headroom run --starts N`: the most process starts before a warning.
   * Without it, the daemon learns the budget from the past runs of the job.
   */
  readonly startBudget?: number | undefined;
  /**
   * The lease of the outer job (h290), from `HEADROOM_LEASE` of the client of `headroom run`. The job of this request runs
   * inside that job. While the outer lease is granted, this lease takes the unused room of the outer lease first. No rule
   * of the queue makes it wait. Thus the outer job does not wait for a lease that waits for it. A lease that the broker
   * does not know at the request is not a parent.
   */
  readonly parent?: string | undefined;
  /**
   * The claim of the lease in MB of memory (h305), from `headroom run --claim`. It is the most memory that its job and
   * its inner jobs use at one time. The broker grants the lease only when the claim fits. The granted lease holds its
   * claim, also after a long run, and lends no part of it. Thus an inner job in the unused part of the claim does not
   * wait for memory at any time.
   */
  readonly claim?: number | undefined;
  /**
   * The work item that the job serves, as `<group>/<id>`, from `headroom run --item`. The option `itemClass` of the broker
   * ranks the waiting leases by it. An inner lease with no item gets the item of its outer lease.
   */
  readonly item?: string | undefined;
  /**
   * The job is detached (H64, `headroom run --detach`): the daemon starts its client, outside the job of its outer lease.
   * Thus the end of the outer lease does not end this lease (h321). The daemon sets it, not the client.
   */
  readonly detached?: boolean | undefined;
  /**
   * The time in ms that the job waited before this request, from `headroom run --waited`. A job that waits for an outside
   * result holds no lease in its wait, and it asks for its lease at its turn. The age of its wait counts in the order of
   * the queue, so the job does not start again at the end of the queue.
   */
  readonly waitedMs?: number | undefined;
  /**
   * The kind of the job: the stated kind from `headroom run --kind`, or the kind that the engine gets from the key.
   * A young lease of a kind with enough past runs holds the peak of its kind times the margin, not its stated amount.
   */
  readonly kind?: string | undefined;
  /**
   * The time of the place in the queue that this request takes. It comes from an earlier request of the same job and
   * holder that ended with no run. The engine sets it, not the client. Without it, the time of the request gives the place.
   */
  readonly placeAt?: number | undefined;
  /** The command that queues the job again, from the client of `headroom run --detach`. The engine redacts its secrets. */
  readonly requeue?: string | undefined;
}

/** The start of the id of a turn. A turn is one ordered slot, for example the merge queue of one repository. */
export const TURN_PREFIX = "turn:";

/** The longest age of a wait that a request can state: 24 hours. */
export const WAITED_MAX_MS = 86_400_000;

/**
 * This function gives the id of the slot of a turn. The leases of one turn start in the order of the queue, also when a
 * later lease is smaller. One grant gives the turn and the other amounts of a request. Thus a job does not hold one of
 * them while it waits for the other one.
 */
export function turnId(name: string): ResourceId {
  return `${TURN_PREFIX}${name.trim().toLowerCase()}`;
}

/**
 * The measured amounts that a granted lease gave back while its job waits. The lease stays granted and keeps its slots,
 * because a slot is a lock of the job. The memory that the job uses still counts in the measured use of the computer.
 */
export interface GivenBack {
  /** The ids of the measured amounts that the lease does not hold at this time. */
  readonly ids: readonly ResourceId[];
  readonly at: number;
  /** `wait`: the client told that its job waits for an outside result. `cycle`: the broker ended a cycle of waits. */
  readonly why: "wait" | "cycle";
  readonly reason: string;
  /** True after the end of an outside wait: the lease gets its amounts again when they fit. */
  readonly ended?: boolean | undefined;
}

/**
 * This function gives the amounts that a lease holds (h305): its amounts, with the memory raised to its claim. A lease
 * with no claim holds its amounts. A lease does not hold an amount that it gave back.
 */
export function heldAmounts(lease: Pick<LeaseRequest, "amounts" | "claim"> & Pick<Lease, "gaveBack">): Amounts {
  const amounts = lease.claim === undefined ? lease.amounts : { ...lease.amounts, [MEMORY]: Math.max(lease.amounts[MEMORY] ?? 0, lease.claim) };
  const back = lease.gaveBack;
  return back === undefined ? amounts : Object.fromEntries(Object.entries(amounts).filter(([id]) => !back.ids.includes(id)));
}

/**
 * The loan of a granted lease (H219). `amounts` is the part of each measured id that the lease borrows from the unused
 * hold of the long leases. `until` is the end of the loan. At that time, the loan returns, or the lease ends.
 * `kept` tells that the loan also uses the room that a waiting inner lease keeps. Such a loan returns only when that room is
 * not necessary any more.
 */
export interface Loan {
  readonly amounts: Amounts;
  readonly until: number;
  readonly kept?: true | undefined;
}

/** The default of `loanMaxMs` (H219): a job with a longer time limit gets no loan. */
export const LOAN_MAX_DEFAULT_MS = 120_000;

/**
 * The longest wait of an inner lease whose kept room a loan can use, in ms. A waiting inner lease keeps the free room that
 * it cannot use yet. A loan can use that room, because the loan ends in `loanMaxMs`. After this wait, no new loan uses it.
 * Thus a row of loans does not hold an inner lease back without an end. It is the wait of a job with no known run.
 */
export const KEPT_LOAN_WAIT_MS = 600_000;

/** This function gives the sum of two rooms for each id. An id that one room does not have counts as 0 there. */
function sumOf(room: Readonly<Record<string, number>>, more: Readonly<Record<string, number>>): Record<string, number> {
  const sum: Record<string, number> = { ...room };
  for (const [id, part] of Object.entries(more)) sum[id] = (sum[id] ?? 0) + part;
  return sum;
}

/** The start of the reason of a lease whose loan ended with no room for its job (H219). */
export const LOAN_END_START = "the loan ended";

/** The exit of a job, from its holder at the release (H26). */
export interface JobExit {
  /** The exit code of the job. It is `null` when a signal stopped the job. */
  readonly code: number | null;
  /** The signal that stopped the job, for example `SIGTERM`, or `null`. */
  readonly signal: string | null;
}

/**
 * The default head wait (H178, h316): after this wait, the first request keeps its place. A later request then goes first
 * only when it cannot delay the start of the first request (EASY backfill).
 *
 * It was 10 minutes. A replay of 2026-12-12 07:35 to 08:31 UTC measured the values (85 leases, 8 pushes, the run ladder of
 * each lease). The 8 pushes waited 140.3 minutes in sum at 10 minutes, and 51.4 at 1 minute. At 0, 15 and 30 seconds the
 * sums were the same as at 1 minute. At 2 and 5 minutes they were the same as at 10 minutes. The longest wait of a lease went from 40.0 to
 * 25.9 minutes. The cost: the largest lease (3000 MB) waited 13.0 minutes, not 12.7. The start cap keeps its own wait of
 * 10 minutes (`START_CAP_PROGRESS_MS`). A job with no known run keeps the wait of 10 minutes (`HEAD_WAIT_UNKNOWN_RUN_MS`).
 */
export const HEAD_WAIT_DEFAULT_MS = 60_000;

/**
 * The priority of a lease that a person waits on: the highest priority of `headroom run --priority`. No wait of another lease
 * gives that lease a place before it, and it keeps its place from its first tick.
 */
export const PERSON_PRIORITY = 100;

/** This function tells if a person waits on a lease. */
function forPerson(lease: Lease): boolean {
  return lease.priority >= PERSON_PRIORITY;
}

/** This function tells if a lease can use the memory reserve (`--force`). */
function usesReserve(lease: Lease): boolean {
  return lease.conditions?.force === true;
}

/**
 * The head wait for a later request with no known run (h316). The backfill rule cannot tell when such a job ends, so it
 * cannot tell if the job delays the first request. Thus such a job keeps the old head wait of 10 minutes.
 *
 * The replay of the long holds (`long-hold-replay.test.ts`) has no known runs. With one head wait of 1 minute for all
 * jobs, its first 6 pushes waited up to 6 minutes, not 2.
 */
export const HEAD_WAIT_UNKNOWN_RUN_MS = 600_000;

/**
 * The default grace time of a cycle of waits (h243). An inner lease that no end of a lease can fit is stuck. After this
 * time of a stuck lease, the broker cancels the youngest stuck inner lease. Thus no tree of jobs waits for ever.
 */
export const DEADLOCK_GRACE_DEFAULT_MS = 600_000;

/** The start of the reason of an inner lease that the broker cancelled to end a cycle of waits (h243). */
export const DEADLOCK_REASON_START = "cancelled to end a cycle of waits";

/** The reason of an inner lease that the broker cancelled to end a cycle of waits (h243). */
export const DEADLOCK_REASON: string = `${DEADLOCK_REASON_START} (h243): the outer jobs wait for their inner jobs, and no end of a lease can give the room. Give the outer job a claim for its inner jobs (headroom run --claim).`;

/** The parts of the grant of an inner lease (h243), in MB of memory. */
export interface LeaseDraw {
  /** The part from the unused holds of its chain of outer leases. */
  readonly chainMb: number;
  /** The part from the free room. */
  readonly freeMb: number;
  /** The part that other lease trees lent from the idle holds of their waiting outer jobs. */
  readonly lentMb: number;
}

/**
 * One cycle of waits that the broker ended at a tick. Each job of the cycle held a resource and waited for a resource of
 * another job of the cycle.
 */
export interface CycleBreak {
  readonly at: number;
  /** The leases of the cycle. */
  readonly leases: readonly { readonly id: string; readonly job: string; readonly holder: string }[];
  /** The ids of the resources that the waiting leases of the cycle are short of. */
  readonly short: readonly ResourceId[];
  /** The lease that gave back its measured amounts, or the waiting lease that the broker cancelled. */
  readonly victim: string;
  readonly action: "gave-back" | "cancelled";
}

/** This function gives the text of a cycle of waits for a person: its jobs, the resources that they are short of, and the action. */
export function cycleText(cycle: CycleBreak): string {
  const jobs = cycle.leases.map((lease) => `${lease.job} (${lease.holder})`).join(", ");
  const victim = cycle.leases.find((lease) => lease.id === cycle.victim)?.job ?? cycle.victim;
  const action = cycle.action === "gave-back" ? `The lease of ${victim} gave back its memory while its job waits.` : `headroom cancelled the waiting lease of ${victim}.`;
  return `${cycle.leases.length} leases waited for each other: ${jobs}. They are short of ${cycle.short.join(" and ")}. ${action}`;
}

/** The start of the reason of a lease in a cycle between locks that the broker cancelled. */
export const LOCK_CYCLE_REASON_START = "cancelled to end a cycle of locks";

/** The counts of the lease trees at one time (h243). The metrics of the daemon read them. */
export interface LeaseTreeView {
  /** The memory that the granted inner leases borrowed from the idle holds of other trees, in MB. */
  readonly lentMb: number;
  /** The grants with a lent part, since the start of the broker. */
  readonly lends: number;
  /** The inner leases that the broker cancelled to end a cycle of waits, since the start of the broker. */
  readonly deadlocks: number;
  /** The inner leases that no end of a lease can fit at the last tick. */
  readonly stuck: number;
  /** The inner leases that ended with their outer lease, since the start of the broker (h321). */
  readonly parentEnds: number;
  /** The cycles of waits over two or more resources that the broker ended, since the start of the broker. */
  readonly cycles: number;
  /** The granted leases that gave back their measured amounts while their jobs wait. */
  readonly gaveBack: number;
  /** The grants on a loan, since the start of the broker. */
  readonly loans: number;
  /** The grants on a loan that used the room that a waiting inner lease keeps, since the start of the broker. */
  readonly keptLoans: number;
}

/** The cap of the disk rate of a job (H37), as its lease keeps it. */
export interface LeaseDiskCap {
  /** The MB in each second that the client asked for, for the reads and for the writes. */
  readonly mbPerSecond: number;
  /** `null`: the cap is active. A text: the cap is not active, and the text tells why. */
  readonly error: string | null;
}

/** A lease and its history. */
export interface Lease {
  readonly id: string;
  readonly holder: string;
  readonly job: string;
  readonly amounts: Amounts;
  readonly priority: number;
  readonly pid: number | null;
  readonly ttlMs: number;
  readonly state: LeaseState;
  readonly requestedAt: number;
  readonly grantedAt: number | null;
  readonly endedAt: number | null;
  readonly heartbeatAt: number;
  /** Why the lease ended, or why it waits. */
  readonly reason: string | null;
  /** The peak memory of the job in MB, from its holder at the release. It is `null` before the job ends and without a job object. */
  readonly peakMb: number | null;
  /** The use of the job at its release, from its holder, for example the size of its temp folder (H19). */
  readonly usage?: JobUsage | undefined;
  /** The exit code of the job, from its holder at the release (H26). A lease that ended without a job exit has none. */
  readonly exitCode?: number | undefined;
  /** The signal that stopped the job, from its holder at the release (H26). */
  readonly signal?: string | undefined;
  /** The absolute path of the log file of the job (`headroom run --log`). */
  readonly log?: string | undefined;
  /**
   * The processes that the job started so far, from its job object (H29). The client reports the count with its heartbeat
   * and its release. A job with no job object has none.
   */
  readonly processes?: number | undefined;
  /**
   * The highest count of process starts of the job in one minute, over a window of 30 seconds (H47). The engine measures
   * it from the counts of the heartbeats and of the release.
   */
  readonly peakStartsPerMin?: number | undefined;
  /**
   * The starts of the job by program, from the start trace, when the job ends. The program with the most starts
   * comes first. Each name has its own row, also `conhost.exe`. A job that the trace did not follow has none.
   */
  readonly programs?: readonly ProgramStarts[] | undefined;
  /** The spawn class of the job (H47): a spawn-heavy job and a browser test do not run at the same time. */
  readonly spawn?: SpawnClass | undefined;
  /** The conditions of the lease (H31): `--when`, `--timing` and `--battery-ok`. A lease with none has no field. */
  readonly conditions?: LeaseConditions | undefined;
  /** The time when the conditions held after a wait for them (H31). The dashboard draws the condition wait up to this time. */
  readonly conditionsMetAt?: number | undefined;
  /** The record of a granted lease that runs without one of its conditions (H31). */
  readonly unmet?: UnmetCondition | undefined;
  /** The hard cap of the job in cores (H23). `headroom status` names the capped jobs. A job with no cap has none. */
  readonly cpuCap?: number | undefined;
  /** The cap of the disk rate of the job (H37), from its client. A job with no cap has none. */
  readonly diskCap?: LeaseDiskCap | undefined;
  /**
   * The highest cores of the job (H23): the cores of its processes over one minute, or its processor time over its run
   * time at the release. `--cpu auto` learns from it.
   */
  readonly peakCores?: number | undefined;
  /** The highest GPU memory of the job in MB (H36): the dedicated and the shared GPU memory of its processes at one read. */
  readonly peakGpuMb?: number | undefined;
  /** Who took the waiting lease off the queue with `headroom cancel`: the holder of the caller, or "cli". */
  readonly cancelledBy?: string | undefined;
  /** The full path of the folder of the job (H62). A container of a compose project in this folder can count for the lease. */
  readonly folder?: string | undefined;
  /** The time limit of a job that can borrow, in ms (H219), from its request. A lease with no `--loan` has none. */
  readonly loanMs?: number | undefined;
  /** The stated start budget of the job (H233), from its request. A lease with no `--starts` has none. */
  readonly startBudget?: number | undefined;
  /**
   * The loan of a granted lease (H219): the borrowed part of each measured id, and the end of the loan. A lease that fits
   * with no loan has none. A returned loan goes away, and an ended lease keeps its loan as a record.
   */
  readonly loan?: Loan | undefined;
  /** The lease of the outer job (h290), from its request. A lease of a job that no leased job started has none. */
  readonly parent?: string | undefined;
  /** The claim of the lease in MB of memory (h305), from its request. A lease with no `--claim` has none. */
  readonly claim?: number | undefined;
  /** The work item of the job, from its request or from its outer lease. */
  readonly item?: string | undefined;
  /** The job is detached (H64): its client runs outside the job of its outer lease (h321). Other leases have none. */
  readonly detached?: boolean | undefined;
  /** The time in ms that the job waited before its request, from its request. */
  readonly waitedMs?: number | undefined;
  /** The measured amounts that the granted lease does not hold while its job waits. A lease that holds all its amounts has none. */
  readonly gaveBack?: GivenBack | undefined;
  /**
   * The number of the last decision on the lease: its request, a change of its state or a change of its loan. A box
   * refuses a message about the lease with an older number. A lease of a version before the numbers has none.
   */
  readonly number?: GrantNumber | undefined;
  /** The kind of the job, from its request. A lease with no key and no `--kind` has none. */
  readonly kind?: string | undefined;
  /**
   * The time of the place of the lease in the queue. It comes from an earlier request of the same job and holder that
   * ended with no run. A lease with no such request has none, and `requestedAt` gives its place.
   */
  readonly placeAt?: number | undefined;
  /** The command that queues the job again, with a mark in place of each secret. Only a detached job has it. */
  readonly requeue?: string | undefined;
  /**
   * The memory of an inner lease that its outer leases gave at its start, in MB, by the id of the outer lease (H333). While
   * the outer lease holds its memory, that part is no new memory of the box.
   */
  readonly chainMb?: Readonly<Record<string, number>> | undefined;
  /** How the client of the lease ended with no release. The store does not keep it. Each other lease has none. */
  readonly clientEnd?: ClientEnd | undefined;
}

/** This function gives the time that sets the place of a lease in the queue: the time of its old place, or of its request. */
export function placeOf(lease: Pick<Lease, "requestedAt" | "placeAt">): number {
  return lease.placeAt ?? lease.requestedAt;
}

/** The process starts of one program in a job. `program` is the name of the image, for example `git.exe`. */
export interface ProgramStarts {
  readonly program: string;
  readonly starts: number;
}

/** The fields of a lease that the engine measures while its job runs (H47, H23, H36), and the record of a condition that stops (H31). */
export interface LeaseMeasures {
  readonly diskCap?: LeaseDiskCap | undefined;
  readonly programs?: readonly ProgramStarts[] | undefined;
  readonly peakCores?: number | undefined;
  readonly peakGpuMb?: number | undefined;
  readonly peakStartsPerMin?: number | undefined;
  readonly spawn?: SpawnClass | undefined;
  readonly unmet?: UnmetCondition | undefined;
}

/** One waiting lease with its place in the queue of a tick. */
interface Queued {
  readonly lease: Lease;
  /** The lease before the tick changed it. */
  readonly from: Lease;
  /** The granted outer leases, the nearest first. */
  readonly ancestors: readonly Lease[];
  readonly inner: boolean;
  /** The place in the queue, from 0. An inner lease has -1. */
  readonly index: number;
}

/**
 * The reservation of a first request after its long wait (H178). `startAt` is its expected start, or `null` when no end
 * of a granted lease lets it start. `extra` is the room at that start that it does not need: a later request that fits
 * in it cannot delay the first request.
 */
interface Hold {
  readonly head: Lease;
  readonly startAt: number | null;
  readonly extra: Record<string, number> | null;
  /** True when `startAt` comes from the end of a lease with no known run. That lease can end at any time, so the start is a guess. */
  readonly guessed: boolean;
}

/** The capacity at one time. */
export interface Capacity {
  /** The total physical memory, in MB. */
  readonly totalMb: number;
  /** The available memory at the time of the sample, in MB. */
  readonly availableMb: number;
  /** The capacity of each configured pool. A pool with no entry has a capacity of 1: a lock. */
  readonly pools: Amounts;
  /**
   * The room of each id, from the measurements and the admit part of its kind. Without a room, the memory
   * fields above give the room of `memory`, and each other id is a slot.
   */
  readonly rooms?: Readonly<Record<ResourceId, Room>> | undefined;
}

/**
 * This function tells why a lease cannot run beside the other leases together, or gives `null` (H47). `before` has the leases
 * that wait before the lease in the queue. `next` has the part of `before` that waits only for this rule: the jobs that start
 * when the rule lets them. A lease of `before` that waits for room, or for the end of one other lease, is not in `next`.
 */
export type GroupConflict = (lease: Lease, granted: readonly Lease[], before: readonly Lease[], next: readonly Lease[]) => string | null;

/** The options of a broker. Each option has a default. */
export interface BrokerOptions {
  readonly now?: (() => number) | undefined;
  readonly newId?: (() => string) | undefined;
  /** This function tells if a process runs. With it, the broker does not use `processState`. */
  readonly isAlive?: ((pid: number) => boolean) | undefined;
  /** This function gives the state of a process. The default asks the operating system. */
  readonly processState?: ((pid: number) => ProcessState) | undefined;
  /**
   * This function gives the start of a live process, as a time. With it, the broker finds a process that got the process ID
   * of an ended client. Without it, such a process keeps the lease.
   */
  readonly processStart?: ((pid: number) => number | undefined) | undefined;
  /** This function gives the memory, in MB, that the processes of a granted lease use at this time. It is the memory case of `used`. */
  readonly usedMb?: ((lease: Lease) => number) | undefined;
  /**
   * This function gives the part of the amount of an id that a granted lease uses at this time. It gives `null` when the
   * read does not measure the job (H187). The default uses `usedMb` for the memory.
   */
  readonly used?: ((lease: Lease, id: ResourceId) => number | null) | undefined;
  /**
   * After the broker measured a granted lease for this time, the lease holds its measured use of each measured id, not
   * its amount (H187). The rule `longHold` gives that hold (h308). The default is 30 minutes.
   */
  readonly longRunMs?: number | undefined;
  /**
   * This function gives the margin of the long holds of an id on their recent peaks (h308). The engine takes it from the
   * growths of the past long leases. The default is `LONG_HOLD_MARGIN`.
   */
  readonly holdMargin?: ((id: ResourceId) => number) | undefined;
  /** The step of the hold of a long lease above the use of its memory at this time, in MB (h308). The default is `HOLD_STEP_MB`. */
  readonly holdStepMb?: number | undefined;
  /**
   * This function gives the floor of the memory of the command of a lease in MB (H215), or `null`. The hold of a long lease
   * is not below it at any time. The default gives `null`.
   */
  readonly floorOf?: ((lease: Lease) => number | null) | undefined;
  /** The rule of the hold of a long lease (h308). The default is `longHold`. A replay gives `uncappedHold` for the rule of H187. */
  readonly holdRule?: LongHoldRule | undefined;
  /**
   * This function gives the peak of the kind of a lease for an id. It is the 95th percentile of the own peaks of the past
   * runs of the kind. It gives `null` for a kind with too few runs. Then a young lease holds its stated amount. The engine
   * reads the peaks from the store. The default gives `null`.
   */
  readonly kindPeakOf?: ((lease: Lease, id: ResourceId) => number | null) | undefined;
  /**
   * The peak of the hold of a long lease is the peak of this recent window, not the peak since the grant (h232). Thus an
   * old burst stops to hold room, and a job that peaks each day keeps its hold. The default is 24 hours.
   */
  readonly peakWindowMs?: number | undefined;
  /**
   * This function gives the longest past run of the job of a lease in ms. With too few runs of the same job, it gives
   * `null`. A job that always ends in a few hours gets a shorter window of its peak (`peakWindow`). The default gives `null`.
   */
  readonly longestRunMs?: ((lease: Lease) => number | null) | undefined;
  /** The memory that the broker keeps free, in MB. The default is 1024. */
  readonly reserveMb?: number | undefined;
  /** A waiting request gains 1 of priority for each period of this length. The default is 1 minute. */
  readonly agingMs?: number | undefined;
  /**
   * After this wait, the first request keeps its place: a later request goes before it only when it cannot delay its
   * start (H178). The default is 1 minute (`HEAD_WAIT_DEFAULT_MS`, h316).
   */
  readonly headWaitMs?: number | undefined;
  /**
   * The head wait for a later request with no known run (h316). Until the first request waited this long, such a request
   * can go before it. The default is 10 minutes (`HEAD_WAIT_UNKNOWN_RUN_MS`).
   */
  readonly headWaitUnknownRunMs?: number | undefined;
  /** The rule of a guessed start of the first request. The default is `GUESSED_START_DEFAULT`. `setGuessedStart()` changes it. */
  readonly guessedStart?: GuessedStartRule | undefined;
  /**
   * This function gives the expected run time of the job of a lease in ms, or `null` when no run is known (H178). The
   * engine takes it from the last runs of the job. The default knows no run. Then a later request goes before a first
   * request that waited past `headWaitMs` only in the room that the first request does not need.
   */
  readonly runMs?: ((lease: Lease) => number | null) | undefined;
  /**
   * This function gives the expected time in ms that the job of a granted lease has left at the age `elapsedMs` (H225).
   * The broker uses it after the job ran past its expected run time. It gives `null` when the job ran longer than each
   * known run. Then the lease has no expected end, and its room does not give a start to the first request. The engine takes it from the runs that were
   * longer than the age. The default is 0: an overdue lease can end at any time, as before H225.
   */
  readonly runLeftMs?: ((lease: Lease, elapsedMs: number) => number | null) | undefined;
  /**
   * When no end of a granted lease lets the first request start, its start is not known: the room is held outside the
   * leases (H178). Then a later request goes first only when its expected run time is at most this time. The default
   * is 10 minutes.
   */
  readonly backfillMs?: number | undefined;
  /** The heartbeat limit of a lease without a process. The default is 5 minutes. */
  readonly defaultTtlMs?: number | undefined;
  /**
   * This function tells why a lease cannot run beside another lease, or gives `null` (H47). The other lease is granted, or
   * it waits before the lease in the queue. Thus a later lease does not go before an earlier lease that it conflicts with.
   * The default gives `null`.
   */
  readonly conflict?: ((lease: Lease, other: Lease) => string | null) | undefined;
  /** The rule for a lease beside all the other leases together. The broker calls it when no pair conflicts. The default gives `null`. */
  readonly groupConflict?: GroupConflict | undefined;
  /**
   * This function tells why a waiting lease waits for a condition (H31), or gives `null` when each condition holds. A lease
   * that waits for a condition keeps no place in the queue. Thus it does not hold the head, and no later lease waits for it.
   * The default gives `null`.
   */
  readonly condition?: ((lease: Lease) => string | null) | undefined;
  /**
   * This function gives the class of a waiting lease from its work item. A smaller class starts first. In one class, the
   * priority and the wait give the order. The default gives one class for all leases.
   */
  readonly itemClass?: ((lease: Lease) => number) | undefined;
  /**
   * This function gives the end that the client of a lease wrote before its release, or `null` (H202). The broker reads it
   * when the process of an active lease exited. Thus a job that ended while the daemon did not answer keeps its exit. The
   * default gives `null`.
   */
  readonly endOf?: ((lease: Lease) => LeaseEnd | null) | undefined;
  /**
   * The longest time limit of a job that can borrow, in ms (H219). A request with a larger `loanMs` gets no loan, and it
   * waits as usual. The default is 2 minutes.
   */
  readonly loanMaxMs?: number | undefined;
  /**
   * The grant policy of the memory (h296). The default is `HOLDS_POLICY`: each granted lease holds its amount until its
   * job uses more. With the policy `pooled`, each granted lease counts at its peak so far, and one margin covers the
   * growth of all of them. `setPolicy()` changes it.
   */
  readonly grant?: GrantPolicy | undefined;
  /**
   * This function gives the table of the peak ratios of the kind of a lease (h296), or `null` when too few runs are known.
   * A lease with no table keeps the rule of the holds, also under the pooled policy. The default gives `null`.
   */
  readonly ratios?: ((lease: Lease) => RatioTable | null) | undefined;
  /**
   * The engine that picks the next lease of the queue. The default is `broker`: the rules of this class. With `scheduler`,
   * the policy `lease-queue` of `@mark1russell7/scheduler` picks it (`queue-engine.ts`). `setQueueEngine()` changes it.
   */
  readonly queueEngine?: QueueEngine | undefined;
  /** The pick of the scheduler engine. The default is `nextPick`. A test gives an engine with a fault here. */
  readonly pickNext?: ((state: EngineState) => EnginePick | null) | undefined;
  /**
   * The grace time of a cycle of waits of the inner leases (h243). After it, the broker cancels the youngest stuck inner
   * lease. The default is 10 minutes (`DEADLOCK_GRACE_DEFAULT_MS`).
   */
  readonly deadlockMs?: number | undefined;
  /**
   * The epoch of the decisions: the store makes it go up at each start of the daemon. Each decision gets a number with this
   * epoch and the next sequence. The default is 0.
   */
  readonly epoch?: number | undefined;
}

/** The numbers of the decisions of a broker. */
export interface GrantNumberView {
  /** The epoch of this start of the broker. */
  readonly epoch: number;
  /** The number of the last decision, or `null` before the first decision and with no restored number. */
  readonly last: GrantNumber | null;
  /** The id of the store that keeps the epoch (H332), from the engine. A new or a restored store has a new id. */
  readonly store?: string | undefined;
  /** What the start of the daemon found in the store: the id of the last start, no id, or the id of another file. */
  readonly storeStart?: StoreIdentity["start"] | undefined;
}

/** The pooled count of the memory at one time (h296). The metrics and the procedure `resources.grant` read it. */
export interface PoolView {
  readonly policy: GrantPolicy;
  /** The count of the granted leases in the pool: the leases with a table and a measured use. */
  readonly members: number;
  /** The pooled margin, in MB: the room that the pool keeps for the growth of its members. */
  readonly marginMb: number;
  /** The sum of the mean growths of the members, in MB. */
  readonly meanMb: number;
  /** The square root of the sum of the variances of the growths of the members, in MB. */
  readonly sdMb: number;
  /** The sum of the parts of the peaks so far that the members do not use at this time, in MB. */
  readonly dipsMb: number;
  /** The room that the rule of the holds keeps for the same leases, in MB: the sum of the unused parts of their holds. */
  readonly holdsMb: number;
}

/**
 * The kinds of a pick of the scheduler engine that the rules of the broker do not give:
 *
 * - `refused`: the engine picked a lease that does not fit or that has a conflict. The broker did not grant it.
 * - `passed`: the engine picked a lease that the broker holds back for the first request. The broker granted it.
 * - `kept`: the engine did not pick a lease that the rules of the broker grant. The broker granted it.
 */
export type EngineDifference = "refused" | "passed" | "kept";

/** The first difference of one kind for one lease. The log of the daemon has one line for each event. */
export interface EngineDifferenceEvent {
  readonly leaseId: string;
  readonly job: string;
  readonly kind: EngineDifference;
  readonly at: number;
}

/**
 * The step of a pick that failed. `queue.ask` is the read of the leases for the scheduler engine, and it is code of the
 * broker. `queue.pick` is the scheduler engine: it threw, or it picked a lease that is not in the queue.
 */
export type PickOperation = "queue.ask" | "queue.pick";

/** The fault of a pick in one tick. The rules of the broker gave the rest of the picks of that tick. */
export interface PickFault {
  readonly operation: PickOperation;
  readonly error: unknown;
  /** True when the same operation failed at the last question with a waiting lease. */
  readonly repeat: boolean;
}

/** The engine of the queue at one time. The metrics and the report of the picks read it. */
export interface QueueEngineView {
  /** The engine of the setting. */
  readonly engine: QueueEngine;
  /** The engine that picked at the last tick. The broker picks after a fault of the scheduler. */
  readonly picks: QueueEngine;
  /** The leases that the scheduler engine started since the start of this broker. */
  readonly starts: number;
  /** The picks that the rules of the broker do not give, since the start of this broker. */
  readonly differences: Readonly<Record<EngineDifference, number>>;
  /** The ticks with a fault of the scheduler engine, since the start of this broker. */
  readonly faults: number;
}

/** The inner leases that wait at one time (h305). The metrics of the daemon read it. */
export interface InnerWaits {
  /** The count of the waiting leases whose outer lease is granted. */
  readonly waiting: number;
  /** The longest wait of one of them in ms, or `null` when no inner lease waits. */
  readonly oldestMs: number | null;
}

/** The id of the request of a dry tick (H220). No real lease has this id, because the broker makes UUIDs. */
export const DRY_TICK_ID = "dry-tick";

/** The holder and the job of a dry tick that names none (H220). No run of this job is known, so it has no expected run time. */
export const FITS_DEFAULT = "headroom fits";

/** The answer of a dry tick (H220): what the next tick does with a request at this time. */
export interface Fits {
  /** True when the next tick grants the request. */
  readonly fits: boolean;
  /** True when the grant is a loan of the unused hold of a long lease (H219). */
  readonly loan: boolean;
  /** The reason that the request waits or cannot start, or `null` when it fits. */
  readonly reason: string | null;
  /** The state of the request after the dry tick: `granted`, `waiting`, or `cancelled` when it cannot fit at any time. */
  readonly state: LeaseState;
}

const ACTIVE: ReadonlySet<LeaseState> = new Set(["waiting", "granted"]);

export { LONG_HOLD_MARGIN } from "./long-hold.ts";

/** The default window of the peak of the hold of a long lease: 24 hours (h232). */
export const PEAK_WINDOW_DEFAULT_MS = 86_400_000;

/** The window of the peak has this count of slots. A measure leaves the window between 1 window and 1 window plus 1 slot after it (h232). */
export const PEAK_WINDOW_SLOTS = 24;

/** The record of the measured use of an id of a granted lease (H187, h232). */
export interface PeakRecord {
  /** The peak since the grant (H62). */
  readonly peak: number;
  /** The time of the first measure, or of the last rise of the use above the lowered hold (h308). */
  readonly since: number;
  /** The peak of each slot of the recent window that has a measure, the oldest first. */
  readonly slots: readonly { readonly start: number; readonly peak: number }[];
  /**
   * The largest growth of a measure after the long mark (h308): the use over the peak of the recent window before it. A
   * lease with no measure after its long mark has none. The store keeps it.
   */
  readonly growth?: number | undefined;
  /** The hold at the last measure (h308). A use above it gives the lease its stated amount again. The store does not keep it. */
  readonly held?: number | undefined;
}

/** The largest growth of one id of a lease after its long mark, at the end of its grant (h308). The margin of the long holds comes from them. */
export interface HoldGrowth {
  readonly leaseId: string;
  readonly id: ResourceId;
  readonly growth: number;
}

/**
 * The view of the head of the queue (h316). The metrics read the head wait in force, the first request that keeps its
 * place and the count of the backfill starts. They also read the rule of a guessed start.
 */
export interface HeadView {
  /** The head wait in force, in ms: after it, the first request keeps its place (H178). */
  readonly headWaitMs: number;
  /** The id of the first request that kept its place at the last tick, or `null`. */
  readonly held: string | null;
  /** The later leases that started before a first request that kept its place, since the start of the broker. */
  readonly backfills: number;
  /** The rule of a later request with a known run, when the start of the first request is a guess. */
  readonly guessedStart: GuessedStartRule;
  /** The backfill starts by the rule `pass` of a guessed start, since the start of the broker. */
  readonly guessedPasses: number;
}

/**
 * The sums of the holds of the granted leases with a memory amount or a claim at one time (h308). The metrics read them.
 * The two sums use one base, the larger of the amount and the claim. Thus `heldMb` is not above `statedMb` under the rule `longHold`.
 */
export interface HoldView {
  /** The sum of the stated memory of the leases, in MB. A lease with a claim above its amount states its claim. */
  readonly statedMb: number;
  /** The sum of the holds of the same leases in the grant check, in MB. */
  readonly heldMb: number;
  /** The count of the leases with a hold below their stated memory. */
  readonly lowered: number;
  /** The count of the leases with a window of the peak below the full window, because their job always ends in a few hours. */
  readonly shortWindows: number;
  /** The count of the young leases with a hold below their stated memory: the hold of their kind. */
  readonly young: number;
  /** The margin of the long holds on their recent peaks. */
  readonly margin: number;
}

/**
 * The kept record of the measured use of one id of a granted lease (h289). It has the peak, the time of the first
 * measure and the peak of each slot of the window. The store keeps each record, so a restart reads it again.
 */
export interface LeasePeak extends PeakRecord {
  readonly leaseId: string;
  readonly id: ResourceId;
}

/**
 * The changes of the kept records since the last read (h289): the new and the changed records, and the leases that lost
 * their records. A lease that lost its record after its long mark gives its growth (h308).
 */
export interface PeakChanges {
  readonly saved: readonly LeasePeak[];
  readonly dropped: readonly string[];
  readonly growths?: readonly HoldGrowth[] | undefined;
  /** The own peaks of the ended leases of a known kind. The young holds of each kind come from them. */
  readonly kindPeaks?: readonly KindPeak[] | undefined;
  /** The young leases with a use above the hold of their kind. Each one holds its stated amount again. */
  readonly kindBreaks?: readonly KindBreak[] | undefined;
}

/** A young lease with a use above the hold of its kind. From that measure, the lease holds its stated amount. */
export interface KindBreak {
  readonly leaseId: string;
  readonly id: ResourceId;
  readonly kind: string;
  /** The use at the measure. */
  readonly used: number;
  /** The hold of the kind before the measure. */
  readonly held: number;
  /** The stated amount, with the claim. */
  readonly amount: number;
}

/**
 * The own peak of one id of an ended lease of a known kind. It is the peak of the measured use since the grant,
 * with no inner lease. A lease that ran less than `KIND_RUN_MIN_MS` gives none.
 */
export interface KindPeak {
  readonly leaseId: string;
  readonly id: ResourceId;
  readonly kind: string;
  readonly peak: number;
  /** The time from the grant to the end, in ms. */
  readonly runMs: number;
}

/** The reason of a waiting lease from the store that no client called for in its heartbeat limit after a restart of the daemon. */
export const NO_REJOIN_REASON = "no client came back after a restart of the daemon";

/**
 * The reason of a waiting lease from the store while its client did not call yet (h291). The broker does not grant it,
 * because no process can start its job. When its client calls, the lease goes back to its place in the queue.
 */
export const REJOIN_WAIT_REASON = "waits for its client to come back after a restart of the daemon";

/** The reason of the end of a lease whose client waited for its full `--wait` with no grant. */
export const WAIT_ENDED_REASON = "the wait ended";

/** The reason of a lease whose process exited with no release. */
export const EXITED_REASON = "the process exited";

/** The reason of a lease with no process whose heartbeat stopped. */
export const NO_HEARTBEAT_REASON = "no heartbeat";

/** The start of the reason of an inner lease that ended with its outer lease. */
export const INNER_END_START = "its outer lease ";

/** The words in the reason of a lease that cannot fit at any time. */
export const NEVER_FITS_MARK = " is more than the capacity of ";

/**
 * This function gives the reason of an inner lease that ended with its outer lease (h321), for example "its outer lease
 * claude (4a4fb407) ended (h321)".
 */
export function innerEndReason(outer: Pick<Lease, "id" | "job">): string {
  return `${INNER_END_START}${outer.job} (${outer.id}) ended (h321)`;
}

/** The note after the reason of a lease that ended by the end record of its client (H202). */
export const RECORDED_END_NOTE = "(from the end record: the daemon did not answer the release)";

/**
 * This function gives a granted lease, ended by the end record of its client (H202). The end time is the time of the
 * record, unless the record is from the future or from before the grant. A lease that waited is cancelled.
 */
function endedLease(lease: Lease, end: LeaseEnd, now: number): Lease {
  const start = lease.grantedAt ?? lease.requestedAt;
  return {
    ...lease,
    state: lease.state === "waiting" ? "cancelled" : "released",
    endedAt: end.at >= start && end.at <= now ? end.at : now,
    reason: `${end.reason} ${RECORDED_END_NOTE}`,
    peakMb: end.peakMb ?? null,
    ...(end.usage === undefined ? {} : { usage: end.usage }),
    ...(end.exitCode === undefined ? {} : { exitCode: end.exitCode }),
    ...(end.signal === undefined ? {} : { signal: end.signal }),
    ...(end.diskCap === undefined ? {} : { diskCap: end.diskCap }),
    ...processesOf(lease, end.processes),
  };
}

/** This function gives the field `processes` of a report. A count only grows, so a smaller count keeps the count of the lease. */
function processesOf(lease: Lease, processes: number | undefined): { processes?: number } {
  if (processes === undefined) return {};
  return { processes: Math.max(processes, lease.processes ?? 0) };
}

/** This function gives the field `spawn` of a new lease: the class from the engine, else the class from the option of the request. */
function spawnOf(request: LeaseRequest, spawn: SpawnClass | undefined): { spawn?: SpawnClass } {
  if (spawn !== undefined) return { spawn };
  if (request.spawnHeavy === undefined) return {};
  return { spawn: { heavy: request.spawnHeavy, source: request.spawnHeavy ? "declared" : "opted-out", perMinute: null, runs: 0 } };
}

/** This function tells if a lease is active: waiting or granted. */
export function isActive(lease: Lease): boolean {
  return ACTIVE.has(lease.state);
}

/** The broker of the leases. */
export class Broker {
  readonly #leases = new Map<string, Lease>();
  readonly #now: () => number;
  readonly #newId: () => string;
  readonly #stateOf: (pid: number) => ProcessState;
  readonly #processStart: ((pid: number) => number | undefined) | undefined;
  /** The last heartbeat of each lease from the store, before `restore()` moved it, until its client calls again. */
  readonly #heardAt = new Map<string, number>();
  readonly #used: (lease: Lease, id: ResourceId) => number | null;
  readonly #longRunMs: number;
  readonly #holdMargin: (id: ResourceId) => number;
  readonly #holdStepMb: number;
  readonly #floorOf: (lease: Lease) => number | null;
  readonly #holdRule: LongHoldRule;
  readonly #kindPeakOf: (lease: Lease, id: ResourceId) => number | null;
  readonly #peakSlotMs: number;
  readonly #peakWindowMs: number;
  readonly #longestRunMs: (lease: Lease) => number | null;
  readonly #reserveMb: number;
  readonly #agingMs: number;
  readonly #headWaitMs: number;
  readonly #runMs: (lease: Lease) => number | null;
  readonly #runLeftMs: (lease: Lease, elapsedMs: number) => number | null;
  readonly #backfillMs: number;
  readonly #headWaitUnknownRunMs: number;
  #guessedStart: GuessedStartRule;
  readonly #defaultTtlMs: number;
  readonly #conflict: (lease: Lease, other: Lease) => string | null;
  readonly #groupConflict: GroupConflict;
  readonly #condition: (lease: Lease) => string | null;
  readonly #itemClass: (lease: Lease) => number;
  readonly #recordedEnd: (lease: Lease) => LeaseEnd | null;
  readonly #loanMaxMs: number;
  /** The grant policy of the memory (h296). */
  #grant: GrantPolicy;
  #queueEngine: QueueEngine;
  /** The engine that picked at the last tick. Before the first tick, it is the engine of the setting. */
  #enginePicks: QueueEngine;
  #engineStarts = 0;
  /** The kind of the last difference of each lease. A lease that waits for many ticks gives one event. */
  readonly #engineDiffers = new Map<string, EngineDifference>();
  #engineEvents: EngineDifferenceEvent[] = [];
  readonly #engineDifferences: Record<EngineDifference, number> = { refused: 0, passed: 0, kept: 0 };
  readonly #pickNext: (state: EngineState) => EnginePick | null;
  #engineFaults = 0;
  /** The operation that failed at the last question with a waiting lease, or `null` after a good answer. */
  #engineFailed: PickOperation | null = null;
  #pickFaults: PickFault[] = [];
  readonly #ratios: (lease: Lease) => RatioTable | null;
  /** The waiting leases that waited for a condition at the last tick (H31). */
  readonly #held = new Set<string>();
  /**
   * The leases that waited at a restart of the daemon, until their client calls again. Such a lease ends after its
   * heartbeat limit with no call, also when a process has its process ID.
   */
  readonly #rejoin = new Set<string>();
  /** The record of the measured use of each id of each granted lease (H187, h232). */
  readonly #peaks = new Map<string, Map<ResourceId, PeakRecord>>();
  /** The records that changed since the last `takePeaks()`, by lease and id, and the leases that lost their records (h289). */
  readonly #savedPeaks = new Map<string, LeasePeak>();
  readonly #droppedPeaks = new Set<string>();
  /** The growths of the leases that lost their records since the last `takePeaks()` (h308). */
  readonly #endedGrowths: HoldGrowth[] = [];
  /** The own peaks of the ended leases of a known kind since the last `takePeaks()`. */
  readonly #endedKindPeaks: KindPeak[] = [];
  /** The young leases with a use above the hold of their kind since the last `takePeaks()`. */
  readonly #kindBreaks: KindBreak[] = [];
  /** The options of this broker. A dry tick makes a copy of the broker with them (H220). */
  readonly #options: BrokerOptions;
  /** The first request that kept its place at the last tick (h316), or `null`. */
  #headHeld: string | null = null;
  /** The later leases that started before a first request that kept its place (h316). */
  #backfills = 0;
  #guessedPasses = 0;
  /** The holds of the first request, with their lengths and their overruns (h318). */
  readonly #headHolds = new HeadHolds();
  /** The grace time of a cycle of waits (h243). */
  readonly #deadlockMs: number;
  /** The granted leases by the id of their outer lease (h243), or `null` after a change of a lease. */
  #childIndex: Map<string, Lease[]> | null = null;
  /**
   * The room that each granted inner lease borrowed from the idle hold of each lender (h243). The keys are the borrower,
   * then the lender, then the id. The part counts in the hold of the borrower, not in the unused hold of the lender.
   */
  readonly #borrowed = new Map<string, Map<string, Record<ResourceId, number>>>();
  /** The parts of the grant of each inner lease (h243), for the spans of the daemon. */
  readonly #draws = new Map<string, LeaseDraw>();
  /** The time since when each stuck inner lease is stuck (h243). */
  #stuckSince = new Map<string, number>();
  /** The counts of the lease trees (h243). */
  #lends = 0;
  #loans = 0;
  #keptLoans = 0;
  #deadlocks = 0;
  #stuck = 0;
  #parentEnds = 0;
  /** The cycles of waits over two or more resources that this broker ended, and the breaks since the last `takeCycles()`. */
  #cycles = 0;
  readonly #cycleBreaks: CycleBreak[] = [];
  /** The time that each waiting lease waited, by cause. */
  readonly #waits = new WaitClocks();
  /** The epoch of the decisions of this start. */
  readonly #epoch: number;
  /** The number of the last decision, or the newest restored number. The next decision gets a newer number. */
  #lastNumber: GrantNumber | null = null;
  /** H333: the room that the parent of this broker gave it, or `null` for a broker with no parent. */
  #grantedRoom: RoomState | null = null;
  /** The granted inner leases that ended with their outer lease since the last `takeInnerEnds()`, each outer lease first. */
  readonly #innerEnds: string[] = [];

  constructor(options: BrokerOptions = {}) {
    this.#options = options;
    this.#now = options.now ?? Date.now;
    this.#newId = options.newId ?? randomUUID;
    const { isAlive } = options;
    this.#stateOf = isAlive === undefined ? (options.processState ?? ((pid) => processState(pid))) : (pid) => (isAlive(pid) ? "runs" : "gone");
    this.#processStart = options.processStart;
    const usedMb = options.usedMb ?? (() => 0);
    this.#used = options.used ?? ((lease, id) => (id === MEMORY ? usedMb(lease) : null));
    this.#longRunMs = options.longRunMs ?? 1_800_000;
    this.#holdMargin = options.holdMargin ?? (() => LONG_HOLD_MARGIN);
    this.#holdStepMb = options.holdStepMb ?? HOLD_STEP_MB;
    this.#floorOf = options.floorOf ?? (() => null);
    this.#holdRule = options.holdRule ?? longHold;
    this.#kindPeakOf = options.kindPeakOf ?? (() => null);
    this.#peakWindowMs = options.peakWindowMs ?? PEAK_WINDOW_DEFAULT_MS;
    this.#longestRunMs = options.longestRunMs ?? (() => null);
    this.#peakSlotMs = this.#peakWindowMs / PEAK_WINDOW_SLOTS;
    this.#reserveMb = options.reserveMb ?? 1024;
    this.#agingMs = options.agingMs ?? 60_000;
    this.#headWaitMs = options.headWaitMs ?? HEAD_WAIT_DEFAULT_MS;
    this.#runMs = options.runMs ?? (() => null);
    this.#runLeftMs = options.runLeftMs ?? (() => 0);
    this.#backfillMs = options.backfillMs ?? 600_000;
    this.#headWaitUnknownRunMs = options.headWaitUnknownRunMs ?? HEAD_WAIT_UNKNOWN_RUN_MS;
    this.#guessedStart = options.guessedStart ?? GUESSED_START_DEFAULT;
    this.#defaultTtlMs = options.defaultTtlMs ?? 300_000;
    this.#conflict = options.conflict ?? (() => null);
    this.#groupConflict = options.groupConflict ?? (() => null);
    this.#condition = options.condition ?? (() => null);
    this.#itemClass = options.itemClass ?? (() => 0);
    this.#recordedEnd = options.endOf ?? (() => null);
    this.#loanMaxMs = options.loanMaxMs ?? LOAN_MAX_DEFAULT_MS;
    this.#grant = options.grant ?? HOLDS_POLICY;
    this.#queueEngine = options.queueEngine ?? "broker";
    this.#enginePicks = this.#queueEngine;
    this.#pickNext = options.pickNext ?? nextPick;
    this.#ratios = options.ratios ?? (() => null);
    this.#deadlockMs = options.deadlockMs ?? DEADLOCK_GRACE_DEFAULT_MS;
    const epoch = options.epoch ?? 0;
    if (!(Number.isSafeInteger(epoch) && epoch >= 0)) throw withErrorKind(new RangeError("The epoch must be a whole number of 0 or more"), "invalid");
    this.#epoch = epoch;
  }

  /** This function gives the epoch of this start and the number of the last decision. */
  grantNumber(): GrantNumberView {
    return { epoch: this.#epoch, last: this.#lastNumber };
  }

  /** This function gives the room that the parent of this broker gave it (H333), or `null` for a broker with no parent. */
  room(): RoomState | null {
    return this.#grantedRoom;
  }

  /**
   * This function gives this broker a parent (H333). From this time, the room of the broker is a grant. Its first limit is
   * the memory that its leases hold, so no new room starts a job before the first order of the parent.
   */
  attachRoom(parent: string, box: string, attach: string): RoomReport {
    this.#grantedRoom = attachedRoom(parent, box, attach, this.roomHeldMb());
    return roomReport(this.#grantedRoom, this.roomHeldMb(), this.roomWish());
  }

  /** This function takes the parent away (H333). The broker uses the memory of its computer again. */
  detachRoom(): void {
    this.#grantedRoom = null;
  }

  /** This function sets the room that a store kept (H333), after `restore()`. The broker keeps its last grant with no word of its parent. */
  restoreRoom(state: RoomState | null): void {
    this.#grantedRoom = state === null ? null : settleRoom(state, this.roomHeldMb());
  }

  /** This function applies an order of the parent (H333). A broker with no parent throws. The next tick uses the new room. */
  applyRoom(order: RoomOrder): RoomAnswer {
    if (this.#grantedRoom === null) throw withErrorKind(new RangeError("This broker has no parent, so no order applies"), "conflict");
    const heldMb = this.roomHeldMb();
    const { state, verdict } = applyRoomOrder(this.#grantedRoom, order, heldMb);
    this.#grantedRoom = state;
    return { verdict, applied: verdict === "newer", report: roomReport(state, heldMb, this.roomWish()) };
  }

  /** This function gives the report of this broker to its parent (H333), or `null` for a broker with no parent. */
  roomReport(): RoomReport | null {
    this.#settleRoom();
    return this.#grantedRoom === null ? null : roomReport(this.#grantedRoom, this.roomHeldMb(), this.roomWish());
  }

  /**
   * This function gives the memory that the granted leases hold, in MB (H333). An inner lease adds only the part that its
   * outer leases did not give. The value does not use the lower holds of the long leases, because their jobs can grow again.
   */
  roomHeldMb(): number {
    let sum = 0;
    for (const lease of this.#leases.values()) if (lease.state === "granted") sum += this.#ownRoomMb(lease);
    return sum;
  }

  /**
   * This function gives the wish of this box for the policy of its parent (H333). The wish has the memory that its leases
   * hold and wait for. It also has the first waiting lease. An inner lease adds only the part above the holds of its outer leases.
   */
  roomWish(): Required<Pick<RoomReport, "wantMb">> & Pick<RoomReport, "first"> {
    const heldMb = this.roomHeldMb();
    let wantMb = heldMb;
    let first: { readonly lease: Lease; readonly mb: number } | null = null;
    for (const lease of this.#leases.values()) {
      if (lease.state !== "waiting") continue;
      const given = this.#ancestors(lease).reduce((total, outer) => total + this.#ownRoomMb(outer), 0);
      const mb = Math.max(0, (heldAmounts(lease)[MEMORY] ?? 0) - given);
      if (mb === 0) continue;
      wantMb += mb;
      if (first === null || lease.requestedAt < first.lease.requestedAt) first = { lease, mb };
    }
    return { wantMb, ...(first === null ? {} : { first: { needMb: heldMb + first.mb, waitedMs: Math.max(0, this.#now() - first.lease.requestedAt) } }) };
  }

  /** This function gives the memory that a granted lease adds to the held memory of the box (H333). */
  #ownRoomMb(lease: Lease): number {
    const amount = heldAmounts(lease)[MEMORY] ?? 0;
    let given = 0;
    for (const [outer, part] of Object.entries(lease.chainMb ?? {})) {
      const holder = this.#leases.get(outer);
      if (holder?.state === "granted" && heldAmounts(holder)[MEMORY] !== undefined) given += part;
    }
    return Math.max(0, amount - given);
  }

  /** This function brings the limit of the room down to the held memory during a shrink (H333). */
  #settleRoom(): void {
    if (this.#grantedRoom !== null) this.#grantedRoom = settleRoom(this.#grantedRoom, this.roomHeldMb());
  }

  /** This function tells why more memory does not fit in the room of the parent (H333), or gives `null` when it fits. */
  #roomShort(moreMb: number): string | null {
    const room = this.#grantedRoom;
    if (room === null || moreMb <= 0) return null;
    const heldMb = this.roomHeldMb();
    if (heldMb + moreMb <= room.targetMb) return null;
    return `waits for room of ${room.parent}: needs ${Math.ceil(moreMb)} MB, the leases hold ${Math.ceil(heldMb)} MB, and the limit of this broker is ${Math.floor(room.targetMb)} MB`;
  }

  /**
   * This function tells why a lease is larger than the whole room of the parent (H333), or gives `null`. Such a lease waits
   * for a larger grant, not for a place. Thus it does not hold the queue.
   */
  #overRoom(lease: Lease): string | null {
    const amount = heldAmounts(lease)[MEMORY] ?? 0;
    return this.#grantedRoom === null || amount <= this.#grantedRoom.targetMb || this.#ancestors(lease).length > 0 ? null : this.#roomShort(amount);
  }

  /** This function gives the head wait in force, the first request that keeps its place and the backfill starts (h316). It also gives the rule of a guessed start. */
  head(): HeadView {
    return { headWaitMs: this.#headWaitMs, held: this.#headHeld, backfills: this.#backfills, guessedStart: this.#guessedStart, guessedPasses: this.#guessedPasses };
  }

  /** This function gives the holds of the first request that ended since the last call (h318). */
  takeHeadHolds(): HeadHold[] {
    return this.#headHolds.take();
  }

  /** This function gives the grant policy of the memory (h296). */
  policy(): GrantPolicy {
    return this.#grant;
  }

  /** This function changes the grant policy of the memory (h296). The next tick uses it. */
  setPolicy(policy: GrantPolicy): void {
    this.#grant = policy;
  }

  /** This function gives the engine of the queue, and the differences of its picks from the rules of the broker. */
  queueEngine(): QueueEngineView {
    return { engine: this.#queueEngine, picks: this.#enginePicks, starts: this.#engineStarts, differences: { ...this.#engineDifferences }, faults: this.#engineFaults };
  }

  /** This function gives the new faults of the scheduler engine, and forgets them. */
  takePickFaults(): PickFault[] {
    const faults = this.#pickFaults;
    this.#pickFaults = [];
    return faults;
  }

  /** This function gives the new events of the differences, and forgets them. A lease gives an event only when its kind changes. */
  takeEngineDifferences(): EngineDifferenceEvent[] {
    const events = this.#engineEvents;
    this.#engineEvents = [];
    return events;
  }

  /** This function changes the rule of a guessed start. The next tick uses it. The leases do not change. */
  setGuessedStart(rule: GuessedStartRule): void {
    this.#guessedStart = rule;
  }

  /** This function changes the engine of the queue. The next tick uses it. The leases do not change. */
  setQueueEngine(engine: QueueEngine): void {
    this.#queueEngine = engine;
  }

  /**
   * This function adds leases that a store kept, for example after a restart of the daemon. While the daemon was stopped,
   * no heartbeat came, so each active lease gets a new heartbeat limit from this time. A waiting lease ends after
   * that limit when its client does not call `renew()` again, also when a process has its process ID.
   */
  restore(leases: readonly Lease[]): void {
    const now = this.#now();
    for (const lease of leases) {
      // A restored number keeps the order: the next decision gets a newer number, also when the epoch did not go up.
      if (lease.number !== undefined) this.#lastNumber = newerGrantNumber(this.#lastNumber, lease.number);
      if (!isActive(lease)) {
        this.#leases.set(lease.id, lease);
        continue;
      }
      if (lease.state === "waiting") this.#rejoin.add(lease.id);
      this.#heardAt.set(lease.id, lease.heartbeatAt);
      this.#leases.set(lease.id, { ...lease, heartbeatAt: Math.max(lease.heartbeatAt, now) });
    }
    this.#childIndex = null;
  }

  /**
   * This function adds the records of the measured use that a store kept, after `restore()` (h289). Only a record of a
   * granted lease that the broker knows counts. Thus a restart keeps the measured hold of each lease, and does not start
   * its `longRunMs` again. Before the first read of the use after the start, a lease holds its amount.
   */
  restorePeaks(records: Iterable<LeasePeak>): void {
    for (const record of records) {
      if (this.#leases.get(record.leaseId)?.state !== "granted") continue;
      if (!(Number.isFinite(record.peak) && record.peak >= 0 && Number.isFinite(record.since))) continue;
      const slots = record.slots.filter((slot) => Number.isFinite(slot.start) && Number.isFinite(slot.peak) && slot.peak >= 0);
      const peaks = this.#peaks.get(record.leaseId) ?? new Map<ResourceId, PeakRecord>();
      // h308: the growth after the long mark. The hold of the last measure is not kept, so the first measure sets it again.
      const growth = record.growth !== undefined && Number.isFinite(record.growth) && record.growth > 0 ? record.growth : undefined;
      peaks.set(record.id, { peak: record.peak, since: record.since, slots, ...(growth === undefined ? {} : { growth }) });
      this.#peaks.set(record.leaseId, peaks);
    }
  }

  /**
   * This function gives the changes of the records of the measured use since its last call, and clears them (h289). A
   * record changes at its first measure, when a peak grows and when a new slot of the window starts. Thus the count of
   * changes of a lease has a bound.
   */
  takePeaks(): PeakChanges {
    const growths = this.#endedGrowths.splice(0);
    const kindPeaks = this.#endedKindPeaks.splice(0);
    const kindBreaks = this.#kindBreaks.splice(0);
    const changes = {
      saved: [...this.#savedPeaks.values()],
      dropped: [...this.#droppedPeaks],
      ...(growths.length === 0 ? {} : { growths }),
      ...(kindPeaks.length === 0 ? {} : { kindPeaks }),
      ...(kindBreaks.length === 0 ? {} : { kindBreaks }),
    };
    this.#savedPeaks.clear();
    this.#droppedPeaks.clear();
    return changes;
  }

  /**
   * This function adds a request. The lease waits until a `tick()` grants it. `spawn` is the spawn class from the engine.
   * Without it, `spawnHeavy` of the request gives the class. A wrong condition of `when` throws a `ConditionError` (H31).
   */
  request(request: LeaseRequest, spawn?: SpawnClass): Lease {
    for (const [name, amount] of Object.entries(request.amounts)) {
      if (!Number.isFinite(amount) || amount < 0) throw withErrorKind(new RangeError(`The amount of ${name} must be a number of 0 or more`), "invalid");
    }
    if (request.cpuCap !== undefined && !(Number.isFinite(request.cpuCap) && request.cpuCap > 0)) throw withErrorKind(new RangeError("The CPU cap must be a number above 0"), "invalid");
    if (request.loanMs !== undefined && !(Number.isFinite(request.loanMs) && request.loanMs > 0)) throw withErrorKind(new RangeError("The time limit of a loan must be a number above 0"), "invalid");
    if (request.startBudget !== undefined && !(Number.isInteger(request.startBudget) && request.startBudget > 0)) throw withErrorKind(new RangeError("The start budget must be a whole number above 0"), "invalid");
    if (request.claim !== undefined && !(Number.isFinite(request.claim) && request.claim > 0)) throw withErrorKind(new RangeError("The claim must be a number of MB above 0"), "invalid");
    if (request.waitedMs !== undefined && !(Number.isFinite(request.waitedMs) && request.waitedMs >= 0)) throw withErrorKind(new RangeError("The time that the job waited must be a number of 0 or more"), "invalid");
    if (request.item !== undefined && !isItemId(request.item)) throw withErrorKind(new RangeError("The item must have the form <group>/<id>"), "invalid");
    if (request.kind !== undefined && !(request.kind.trim().length > 0 && request.kind.length <= KIND_MAX_LENGTH)) throw withErrorKind(new RangeError(`The kind must be a text of 1 to ${KIND_MAX_LENGTH} characters`), "invalid");
    const conditions = leaseConditions(request.when, request.timing, request.batteryOk, request.duringDrain, request.ignorePresence, request.download, request.force);
    const now = this.#now();
    const item = request.item ?? (request.parent === undefined ? undefined : this.#leases.get(request.parent)?.item);
    const lease: Lease = {
      id: this.#newId(),
      holder: request.holder,
      job: request.job,
      amounts: { ...request.amounts },
      priority: request.priority ?? 0,
      pid: request.pid ?? null,
      ttlMs: request.ttlMs ?? this.#defaultTtlMs,
      state: "waiting",
      requestedAt: now,
      grantedAt: null,
      endedAt: null,
      heartbeatAt: now,
      reason: null,
      peakMb: null,
      ...(request.log === undefined ? {} : { log: request.log }),
      ...spawnOf(request, spawn),
      ...(conditions === undefined ? {} : { conditions }),
      ...(request.cpuCap === undefined ? {} : { cpuCap: request.cpuCap }),
      ...(request.folder === undefined ? {} : { folder: request.folder }),
      ...(request.loanMs === undefined ? {} : { loanMs: request.loanMs }),
      ...(request.startBudget === undefined ? {} : { startBudget: request.startBudget }),
      // h290: the parent is a lease that the broker knows before this request. Thus the parents make no loop.
      ...(request.parent !== undefined && this.#leases.has(request.parent) ? { parent: request.parent } : {}),
      ...(request.claim === undefined ? {} : { claim: request.claim }),
      ...(item === undefined ? {} : { item }),
      ...(request.detached === true ? { detached: true } : {}),
      ...(request.waitedMs === undefined || request.waitedMs === 0 ? {} : { waitedMs: Math.min(request.waitedMs, WAITED_MAX_MS) }),
      ...(request.kind === undefined ? {} : { kind: request.kind.trim() }),
      ...(request.placeAt === undefined ? {} : { placeAt: Math.min(now, request.placeAt) }),
      ...(request.requeue === undefined ? {} : { requeue: request.requeue }),
    };
    return this.#set(lease);
  }

  /**
   * This function tells what the next tick does with a request at this time (H220). It is a dry tick. The request and the
   * tick operate on a copy of the leases, the conditions, the rejoins and the measured peaks, with the same options.
   * Thus the answer uses each rule of `tick()`. These are the free room, the rank in the queue, the conflicts, the loans and
   * the hold of a long first request (H178). The state of this broker does not change, and the id maker of the options is not used.
   */
  fits(request: LeaseRequest, capacity: Capacity, spawn?: SpawnClass): Fits {
    const { lease } = this.#dryTick(request, capacity, spawn);
    const state = lease?.state ?? "cancelled";
    const fits = state === "granted";
    return { fits, loan: fits && lease?.loan !== undefined, reason: fits ? null : (lease?.reason ?? "the dry tick lost the request"), state };
  }

  /** This function makes a copy of the leases, adds the request and ticks one time. It gives the copy and the request after the tick. */
  #dryTick(request: LeaseRequest, capacity: Capacity, spawn?: SpawnClass): { readonly copy: Broker; readonly lease: Lease | undefined } {
    const copy = new Broker({ ...this.#options, grant: this.#grant, queueEngine: this.#queueEngine, guessedStart: this.#guessedStart, newId: () => DRY_TICK_ID });
    for (const [id, lease] of this.#leases) copy.#leases.set(id, lease);
    for (const id of this.#held) copy.#held.add(id);
    for (const id of this.#rejoin) copy.#rejoin.add(id);
    copy.#lastNumber = this.#lastNumber;
    for (const [id, peaks] of this.#peaks) copy.#peaks.set(id, new Map(peaks));
    // h243: the borrowed parts. The stuck times stay out of the copy, so a dry tick cancels no lease.
    for (const [borrower, lenders] of this.#borrowed) copy.#borrowed.set(borrower, new Map([...lenders].map(([lender, amounts]) => [lender, { ...amounts }])));
    copy.#grantedRoom = this.#grantedRoom;
    copy.request(request, spawn);
    copy.tick(capacity);
    return { copy, lease: copy.#leases.get(DRY_TICK_ID) };
  }

  /**
   * This function gives the time in ms until a request can start: 0 when the next tick grants it. Else it is the first
   * expected end of the granted leases after which the request fits (H178). It gives `null` when no run tells it, and when
   * the request cannot fit at any time. A lease with no known run gives no end here. The other waiting leases can start
   * first, so the real start can be later. A request that waits gets 1 ms or more. The place of a lease compares this time
   * between computers.
   */
  startIn(request: LeaseRequest, capacity: Capacity, spawn?: SpawnClass): number | null {
    const { copy, lease } = this.#dryTick(request, capacity, spawn);
    if (lease?.state === "granted") return 0;
    if (lease?.state !== "waiting") return null;
    const now = copy.#now();
    const granted = [...copy.#leases.values()].filter((each) => each.state === "granted");
    const { startAt } = copy.#holdFor(lease, capacity, copy.#free(capacity, Object.keys(heldAmounts(lease)), now), granted, now, (each) => (copy.#runOf(each) === null ? Number.POSITIVE_INFINITY : copy.#endOfRun(each, now)));
    return startAt === null ? null : Math.max(1, startAt - now);
  }

  /**
   * This function ends an active lease. It gives the lease, or `undefined` for an unknown id. The usage and the exit
   * are the use and the exit of the job, from its holder. `processes` is the count of processes that the job started.
   */
  release(id: string, reason = "released", peakMb: number | null = null, usage?: JobUsage, exit?: JobExit, processes?: number): Lease | undefined {
    const lease = this.#leases.get(id);
    if (!lease || !isActive(lease)) return lease;
    this.#held.delete(id);
    const state = lease.state === "waiting" ? "cancelled" : "released";
    return this.#set({
      ...lease,
      state,
      endedAt: this.#now(),
      reason,
      peakMb,
      ...(usage === undefined ? {} : { usage }),
      ...(exit?.code === null || exit?.code === undefined ? {} : { exitCode: exit.code }),
      ...(exit?.signal === null || exit?.signal === undefined ? {} : { signal: exit.signal }),
      ...processesOf(lease, processes),
    });
  }

  /**
   * This function cancels a waiting lease: it leaves the queue, and its job does not start. `by` is who cancelled it. It
   * gives the lease, or `undefined` for an unknown id. A lease that does not wait does not change.
   */
  cancel(id: string, by: string): Lease | undefined {
    const lease = this.#leases.get(id);
    if (!lease || lease.state !== "waiting") return lease;
    this.#held.delete(id);
    return this.#set({ ...lease, state: "cancelled", endedAt: this.#now(), reason: `cancelled by ${by} (headroom cancel)`, cancelledBy: by });
  }

  /**
   * This function ends a granted lease whose job `headroom cancel` stopped (H238). `by` is who cancelled it, and `reason`
   * tells what the stop did. It gives the lease, or `undefined` for an unknown id. A lease that is not granted does not change.
   */
  cancelRunning(id: string, by: string, reason: string): Lease | undefined {
    const lease = this.#leases.get(id);
    if (!lease || lease.state !== "granted") return lease;
    this.#held.delete(id);
    return this.#set({ ...lease, state: "cancelled", endedAt: this.#now(), reason, cancelledBy: by });
  }

  /**
   * This function records that the job of a granted lease waits for an outside result, for example a CI run or a release.
   * The lease gives back its measured amounts at once, so the room does not stay idle for the wait. It keeps its slots.
   * It gives the lease, or `undefined` for an unknown id. A lease that is not granted does not change.
   */
  startOutsideWait(id: string, reason: string, capacity: Capacity): Lease | undefined {
    const lease = this.#leases.get(id);
    if (lease?.state !== "granted" || lease.loan !== undefined) return lease;
    if (lease.gaveBack?.why === "wait" && lease.gaveBack.ended !== true) return lease;
    const { gaveBack: _before, ...full } = lease;
    return this.#set({ ...full, gaveBack: { ids: this.#measuredIds(full, capacity), at: this.#now(), why: "wait", reason } });
  }

  /** This function records the end of the outside wait of a lease. A later tick gives the lease its amounts again when they fit. */
  endOutsideWait(id: string): Lease | undefined {
    const lease = this.#leases.get(id);
    if (lease?.state !== "granted" || lease.gaveBack?.why !== "wait" || lease.gaveBack.ended === true) return lease;
    return this.#set({ ...lease, gaveBack: { ...lease.gaveBack, ended: true } });
  }

  /** This function sets the clocks of the waiting leases from the rows of a store, after `restore()`. */
  restoreWaits(rows: Iterable<LeaseWait>): void {
    this.#waits.restore([...rows].filter((row) => this.#leases.get(row.leaseId)?.state === "waiting"));
  }

  /** This function gives the changes of the waits by cause since the last call, and clears them. */
  takeWaits(): WaitChanges {
    return this.#waits.take();
  }

  /** This function gives the cycles of waits that the broker ended since the last call, and clears them. */
  takeCycles(): CycleBreak[] {
    return this.#cycleBreaks.splice(0);
  }

  /**
   * This function gives the granted inner leases that ended with their outer lease since its last call, and clears them.
   * The deepest lease is first. A waiting inner lease is not in the list: its job did not start, and its client ends.
   */
  takeInnerEnds(): Lease[] {
    return this.#innerEnds.splice(0).reverse().flatMap((id) => this.#leases.get(id) ?? []);
  }

  /** This function adds a note to the reason of an ended lease, for example what the stop of its job did. */
  noteEnd(id: string, note: string): Lease | undefined {
    const lease = this.#leases.get(id);
    if (!lease || isActive(lease)) return lease;
    return this.#set({ ...lease, reason: lease.reason === null ? note : `${lease.reason}: ${note}` });
  }

  /** This function gives an active lease its process (H64). The daemon started the client of a lease that had no process. */
  adopt(id: string, pid: number): Lease | undefined {
    const lease = this.#leases.get(id);
    if (!lease || !isActive(lease)) return lease;
    this.#rejoin.delete(id);
    this.#heardAt.delete(id);
    return this.#set({ ...lease, pid, heartbeatAt: this.#now() });
  }

  /** This function records a heartbeat of an active lease. `processes` is the count of processes that its job started so far (H29). */
  renew(id: string, processes?: number): Lease | undefined {
    const lease = this.#leases.get(id);
    if (!lease || !isActive(lease)) return lease;
    this.#rejoin.delete(id);
    this.#heardAt.delete(id);
    return this.#set({ ...lease, heartbeatAt: this.#now(), ...processesOf(lease, processes) });
  }

  /** This function sets the measured fields of a lease (H47): its peak rate of starts and its spawn class. It gives `undefined` for an unknown id. */
  update(id: string, measures: LeaseMeasures): Lease | undefined {
    const lease = this.#leases.get(id);
    if (!lease) return undefined;
    return this.#set({ ...lease, ...measures });
  }

  /**
   * This function moves the heartbeat of each active lease forward by the time that the computer slept (H30). Thus a lease
   * does not end for no heartbeat because of a sleep. A heartbeat does not move past the time of the call. It gives the
   * leases that changed.
   */
  resume(sleptMs: number): Lease[] {
    if (!(sleptMs > 0)) return [];
    const now = this.#now();
    const changed: Lease[] = [];
    for (const lease of this.#leases.values()) {
      if (!isActive(lease)) continue;
      const heartbeatAt = Math.min(now, lease.heartbeatAt + sleptMs);
      if (heartbeatAt !== lease.heartbeatAt) changed.push(this.#set({ ...lease, heartbeatAt }));
    }
    return changed;
  }

  /** This function gives one lease. */
  get(id: string): Lease | undefined {
    return this.#leases.get(id);
  }

  /** This function gives the leases, the active ones first. */
  leases(): Lease[] {
    return [...this.#leases.values()].sort((a, b) => Number(isActive(b)) - Number(isActive(a)) || a.requestedAt - b.requestedAt);
  }

  /** This function removes the ended leases that ended before a time. The store keeps their history. */
  forget(endedBefore: number): void {
    for (const [id, lease] of this.#leases) {
      if (!isActive(lease) && (lease.endedAt ?? 0) < endedBefore) {
        this.#leases.delete(id);
        this.#draws.delete(id);
        this.#borrowed.delete(id);
        this.#stuckSince.delete(id);
        this.#engineDiffers.delete(id);
      }
    }
    this.#childIndex = null;
  }

  /**
   * This function gives the amounts that a new lease can get at this time. A measured id gives its free part less
   * the reserve, less the part of each granted lease that its job does not use yet. A counted id gives its capacity less
   * the reserve and the granted amounts.
   */
  free(capacity: Capacity): Record<string, number> {
    return this.#free(capacity, []);
  }

  /**
   * This function gives the inner leases that wait at this time (h305). These are the waiting leases whose outer lease is
   * granted. It also gives the longest wait of one of them in ms, or `null` when no inner lease waits.
   */
  innerWaits(): InnerWaits {
    const now = this.#now();
    let waiting = 0;
    let oldestMs: number | null = null;
    for (const lease of this.#leases.values()) {
      if (lease.state !== "waiting" || this.#ancestors(lease).length === 0) continue;
      waiting += 1;
      oldestMs = Math.max(oldestMs ?? 0, now - lease.requestedAt);
    }
    return { waiting, oldestMs };
  }

  /**
   * This function gives the parts of the grant of an inner lease in MB of memory (h243). The parts come from its chain of
   * outer leases, from the free room and from other trees. A lease that got no grant inside a tree gives `null`.
   */
  drawOf(leaseId: string): LeaseDraw | null {
    return this.#draws.get(leaseId) ?? null;
  }

  /** This function gives the counts of the lease trees (h243): the lent memory, the lends, the ended cycles of waits and the stuck leases. */
  leaseTree(): LeaseTreeView {
    let lentMb = 0;
    for (const [borrower, lenders] of this.#borrowed) {
      if (this.#leases.get(borrower)?.state !== "granted") continue;
      for (const amounts of lenders.values()) lentMb += amounts[MEMORY] ?? 0;
    }
    return { lentMb, lends: this.#lends, deadlocks: this.#deadlocks, stuck: this.#stuck, parentEnds: this.#parentEnds, cycles: this.#cycles, gaveBack: [...this.#leases.values()].filter((lease) => lease.state === "granted" && lease.gaveBack !== undefined).length, loans: this.#loans, keptLoans: this.#keptLoans };
  }

  /**
   * This function gives the measured peak of an id of a granted lease since its grant, or `null` before its first measure
   * (H62). A restart of the daemon keeps each peak (h289).
   */
  peakOf(leaseId: string, id: ResourceId): number | null {
    return this.#peaks.get(leaseId)?.get(id)?.peak ?? null;
  }

  /**
   * This function gives the hold of an id of a granted lease in the grant check (h308). A lease that is not granted gives
   * `null`, and so does a lease with no amount of the id. It is the amount, or the lowered hold of a long lease. A lease
   * with a use above its hold uses more than it holds.
   */
  holdOf(leaseId: string, id: ResourceId): number | null {
    const lease = this.#leases.get(leaseId);
    if (lease?.state !== "granted" || heldAmounts(lease)[id] === undefined) return null;
    return this.#holdOf(lease, id, this.#now());
  }

  /** This function gives the sums of the holds of the granted leases with a memory amount or a claim (h308). The metrics read them. */
  holds(): HoldView {
    const now = this.#now();
    let statedMb = 0;
    let heldMb = 0;
    let lowered = 0;
    let shortWindows = 0;
    let young = 0;
    for (const lease of this.#leases.values()) {
      // The hold starts from the larger of the amount and the claim, so the stated sum takes the same base.
      const stated = lease.state === "granted" ? heldAmounts(lease)[MEMORY] : undefined;
      if (stated === undefined) continue;
      const held = this.#holdOf(lease, MEMORY, now);
      statedMb += stated;
      heldMb += held;
      if (held < stated) {
        lowered += 1;
        if (!this.#measuredLong(lease, MEMORY, now)) young += 1;
      }
      if (this.#windowOf(lease, now) < this.#peakWindowMs) shortWindows += 1;
    }
    return { statedMb, heldMb, lowered, young, shortWindows, margin: this.#holdMargin(MEMORY) };
  }

  #free(capacity: Capacity, more: Iterable<ResourceId>, now = this.#now()): Record<string, number> {
    const granted = [...this.#leases.values()].filter((lease) => lease.state === "granted");
    const base = this.#baseRooms(capacity);
    const ids = new Set([...Object.keys(capacity.pools), ...Object.keys(capacity.rooms ?? {}), ...granted.flatMap((lease) => Object.keys(heldAmounts(lease))), ...more]);
    // The ids of the base rooms go last, as before.
    for (const id of Object.keys(base)) {
      ids.delete(id);
      ids.add(id);
    }
    const free: Record<string, number> = {};
    for (const id of ids) {
      const room = this.#room(id, capacity, base);
      let left = room.mode === "measured" ? (room.free ?? 0) - room.reserve : room.capacity - room.reserve;
      for (const lease of granted) left -= this.#heldOf(lease, id, room, now);
      // h296: the pooled policy keeps one margin for the growth of all the granted leases in the pool.
      if (this.#pools(id, room)) left -= poolMargin(this.#poolOf(granted, now), this.#level());
      free[id] = left;
    }
    // H333: the room of the parent is a second limit on the memory. The smaller of the two decides.
    if (this.#grantedRoom !== null) free[MEMORY] = Math.min(free[MEMORY] ?? 0, this.#grantedRoom.targetMb - this.roomHeldMb());
    return free;
  }

  /**
   * This function gives the part of the room of an id that a granted lease takes from the free room. A measured id gives
   * the part of the hold that the job does not use yet. A counted id gives the amount. A lease with no amount of the id gives 0.
   */
  #heldOf(lease: Lease, id: ResourceId, room: Room, now: number): number {
    // h305: a lease with a claim holds the claim.
    const amount = heldAmounts(lease)[id];
    if (amount === undefined) return 0;
    // h296: a lease in the pool counts at its peak so far. The measured free room has its use, so it holds only the dip below its peak.
    const member = this.#pools(id, room) ? this.#memberOf(lease, now) : null;
    if (member !== null) return member.heldMb;
    // h290, h243: the granted inner leases took the room of their subtrees from this hold first. The borrowers of other
    // trees took a part of it too. A counted id has no use.
    return unusedOf(lease.id, this.#facts(id, room, now));
  }

  /**
   * This function gives the part of the hold of an id of a granted lease that its inner leases and its borrowers took
   * (h290, h243). An inner lease takes the room of its subtree. That room is the larger of two values: its hold (its
   * claim, h305), and its use plus the rooms of its own inner leases.
   */
  #drawnOf(lease: Lease, id: ResourceId, room: Room, now: number): number {
    return drawnOf(lease.id, this.#facts(id, room, now));
  }

  /**
   * This function ends the inner leases of the ended outer leases (h321). A waiting or granted inner lease ends as
   * cancelled, and its reason names its outer lease. The end goes down the tree. A detached job stays, because its client
   * runs outside the job of its outer lease. A lease whose request came after the end of its outer lease also stays. The
   * broker stops no process: `takeInnerEnds()` gives the ended leases that had a grant, and the engine stops their jobs.
   * The function gives the ended leases.
   */
  #endInner(now: number): Lease[] {
    const ended: Lease[] = [];
    for (let more = true; more; ) {
      more = false;
      for (const lease of this.#leases.values()) {
        const outer = this.#endedOuter(lease);
        if (outer === null) continue;
        this.#held.delete(lease.id);
        ended.push(this.#set({ ...lease, state: "cancelled", endedAt: now, reason: innerEndReason(outer) }));
        if (lease.state === "granted") this.#innerEnds.push(lease.id);
        this.#parentEnds += 1;
        more = true;
      }
    }
    return ended;
  }

  /** This function gives the ended outer lease of an active inner lease that ends with it (h321), or `null`. */
  #endedOuter(lease: Lease): Lease | null {
    if (!isActive(lease) || lease.parent === undefined || lease.detached === true) return null;
    const outer = this.#leases.get(lease.parent);
    if (outer === undefined || isActive(outer) || outer.endedAt === null || lease.requestedAt > outer.endedAt) return null;
    return outer;
  }

  /** This function gives the granted leases by the id of their outer lease (h243). A change of a lease clears it. */
  #children(): Map<string, Lease[]> {
    if (this.#childIndex !== null) return this.#childIndex;
    const index = new Map<string, Lease[]>();
    for (const lease of this.#leases.values()) {
      if (lease.state !== "granted" || lease.parent === undefined) continue;
      const list = index.get(lease.parent) ?? [];
      list.push(lease);
      index.set(lease.parent, list);
    }
    this.#childIndex = index;
    return index;
  }

  /**
   * This function gives the facts of the lease trees for an id (h243). The hold of a measured id is the hold of the
   * grant check (h308). Its use is the measured use of the own job of the lease. A counted id holds its amount and
   * has no use. A lease with no amount of the id holds 0.
   */
  #facts(id: ResourceId, room: Room, now: number): TreeFacts {
    const children = this.#children();
    const measured = room.mode === "measured";
    return {
      children: (leaseId) => (children.get(leaseId) ?? []).map((each) => each.id),
      hold: (leaseId) => {
        const lease = this.#leases.get(leaseId);
        if (lease === undefined || heldAmounts(lease)[id] === undefined) return 0;
        return measured ? this.#holdOf(lease, id, now) : (heldAmounts(lease)[id] ?? 0);
      },
      used: (leaseId) => {
        const lease = this.#leases.get(leaseId);
        return measured && lease !== undefined ? (this.#used(lease, id) ?? 0) : 0;
      },
      lent: (leaseId) => this.#lentOf(leaseId, id),
    };
  }

  /** This function gives the part of an id that the granted inner leases of other trees borrowed from a lease (h243). */
  #lentOf(lenderId: string, id: ResourceId): number {
    let lent = 0;
    for (const [borrower, lenders] of this.#borrowed) {
      const part = lenders.get(lenderId)?.[id];
      if (part !== undefined && this.#leases.get(borrower)?.state === "granted") lent += part;
    }
    return lent;
  }

  /**
   * This function gives the granted outer leases of a lease (h290): its parent, the parent of its parent, and so on. The
   * chain stops at a lease that is not granted, or at a loop. A lease with no granted parent gives an empty list.
   */
  #ancestors(lease: Lease): Lease[] {
    const chain: Lease[] = [];
    const seen = new Set<string>([lease.id]);
    for (let id = lease.parent; id !== undefined && !seen.has(id); ) {
      const parent = this.#leases.get(id);
      if (parent?.state !== "granted") break;
      chain.push(parent);
      seen.add(id);
      id = parent.parent;
    }
    return chain;
  }

  /**
   * This function gives the draw of each id of a waiting inner lease (h290, h305, h243). The room has three parts:
   * the unused hold of its outer leases, the free room above 0 and the idle holds of other trees. The part of
   * the chain adds no new promise, because the outer leases can grow to their holds anyway. Thus a free room below 0 does
   * not cancel the hold of the chain.
   *
   * A lender is a granted lease outside the chain with a waiting inner lease: its job waits, so its unused hold is idle.
   * Only a measured id lends, because a slot is a lock. A lease with a claim lends no memory (h305), and the pool holds no
   * unused room of its members (h296).
   */
  #drawsOf(lease: Lease, needs: Amounts, ancestors: readonly Lease[], free: Record<string, number>, capacity: Capacity, now: number, lend = true): Record<ResourceId, Draw> {
    const draws: Record<ResourceId, Draw> = {};
    const chainIds = new Set([lease.id, ...ancestors.map((each) => each.id)]);
    const waitingParents = new Set<string>();
    for (const each of this.#leases.values()) if (each.state === "waiting" && each.parent !== undefined) waitingParents.add(each.parent);
    for (const [id, need] of Object.entries(needs)) {
      const room = this.#room(id, capacity);
      const pooled = this.#pools(id, room);
      // h296: an outer lease in the pool holds no unused room. The inner lease adds its own growth to the pool.
      const chain: DrawSource[] = ancestors.filter((each) => !(pooled && this.#memberOf(each, now) !== null)).map((each) => ({ id: each.id, unused: this.#heldOf(each, id, room, now) }));
      const lenders: DrawSource[] = [];
      if (lend && room.mode === "measured" && !pooled) {
        for (const each of this.#leases.values()) {
          if (each.state !== "granted" || chainIds.has(each.id) || !waitingParents.has(each.id)) continue;
          if (heldAmounts(each)[id] === undefined || (id === MEMORY && each.claim !== undefined)) continue;
          lenders.push({ id: each.id, unused: this.#heldOf(each, id, room, now) });
        }
      }
      draws[id] = treeDraw(need, chain, free[id] ?? 0, lenders);
    }
    return draws;
  }

  /**
   * This function gives the room that the long leases can lend at this time (H219). For each measured id, it is the sum of
   * the parts of the measured holds that the jobs do not use. A lease lends after a full `longRunMs` of measures. A young
   * lease lends only when it holds the peak of its kind, because past runs then tell its use. Its stated amount does not.
   * A lease on a loan lends nothing. The free room already has the reserve taken off, so the reserve stays out of a loan.
   */
  #lendable(capacity: Capacity, now: number): Record<string, number> {
    const lendable: Record<string, number> = {};
    for (const lease of this.#leases.values()) {
      if (lease.state !== "granted" || lease.loan !== undefined) continue;
      for (const id of Object.keys(lease.amounts)) {
        const room = this.#room(id, capacity);
        // h296: the pool holds no unused room of a lease, so a lease in the pool lends nothing.
        if (room.mode !== "measured" || this.#pools(id, room) || !(this.#measuredLong(lease, id, now) || this.#holdsKind(lease, id, now))) continue;
        // h305: the unused claim of a lease is for its inner jobs, so a lease with a claim lends no memory.
        if (id === MEMORY && lease.claim !== undefined) continue;
        const used = this.#used(lease, id);
        if (used === null) continue;
        lendable[id] = (lendable[id] ?? 0) + Math.max(0, this.#holdOf(lease, id, now) - used - this.#drawnOf(lease, id, room, now));
      }
    }
    return lendable;
  }

  /** This function tells if a lease can borrow (H219): its request has a time limit of at most `loanMaxMs`. */
  #canBorrow(lease: Lease): boolean {
    return lease.loanMs !== undefined && lease.loanMs <= this.#loanMaxMs;
  }

  /**
   * This function gives the loan of a waiting lease that does not fit in the free room (H219), or `null`. The lease gets a
   * loan when it can borrow, and when it fits in the free room and the lendable room together. It must also have no
   * conflict, and it must not delay the first request of a hold. The loan has the part of each id above the free room.
   * `lendable` has the unused holds, and the room that the waiting inner leases keep.
   */
  #loanFor(lease: Lease, free: Record<string, number>, lendable: Record<string, number>, admits: () => boolean, now: number): Loan | null {
    const held = heldAmounts(lease);
    if (!this.#canBorrow(lease) || this.#shortOf(held, free) === null) return null;
    if (this.#shortOf(held, sumOf(free, lendable)) !== null || !admits()) return null;
    const amounts: Record<string, number> = {};
    for (const [id, amount] of Object.entries(held)) {
      const part = amount - Math.max(0, free[id] ?? 0);
      if (part > 0) amounts[id] = part;
    }
    return { amounts, until: now + (lease.loanMs ?? 0) };
  }

  /**
   * This function ends the loans of this tick (H219), before the waiting leases get their grants. A loan ends early when
   * the measured free part of a borrowed id falls under its reserve: the long lease takes its memory back. At its time
   * limit, a loan returns when the lease fits with no loan. The lease then stays granted as a normal lease. Else the lease
   * ends. A loan of kept room must also leave the room of the waiting inner leases, because a normal lease has no end. Each ended lease gives its room back to the free room of this tick.
   */
  #endLoans(capacity: Capacity, free: Record<string, number>, now: number): Lease[] {
    const changed: Lease[] = [];
    for (const lease of [...this.#leases.values()]) {
      if (lease.state !== "granted" || lease.loan === undefined) continue;
      const ids = Object.keys(lease.loan.amounts);
      const taken = ids.find((id) => {
        const room = this.#room(id, capacity);
        return room.mode === "measured" && (room.free ?? 0) < room.reserve;
      });
      let reason: string;
      if (taken !== undefined) {
        reason = `${LOAN_END_START} early: the free ${taken} fell under its reserve, so the long leases take their room back (H219)`;
      } else {
        if (now < lease.loan.until) continue;
        const short = ids.find((id) => (free[id] ?? 0) < 0);
        const inner = short === undefined && lease.loan.kept === true ? this.#innerShortId(free) : undefined;
        if (short === undefined && inner === undefined) {
          const { loan: _loan, ...returned } = lease;
          changed.push(this.#set(returned));
          continue;
        }
        reason =
          inner === undefined
            ? `${LOAN_END_START} at its time limit, and the job does not fit in the free ${short} with no loan (H219)`
            : `${LOAN_END_START} at its time limit, and a waiting inner job needs the free ${inner} (H219)`;
      }
      for (const id of Object.keys(heldAmounts(lease))) free[id] = (free[id] ?? 0) + this.#heldOf(lease, id, this.#room(id, capacity), now);
      this.#held.delete(lease.id);
      changed.push(this.#set({ ...lease, state: "expired", endedAt: now, reason }));
    }
    return changed;
  }

  /**
   * This function gives the first measured or counted id whose free room is too small for the waiting inner leases together,
   * or `undefined`. It does not count the unused holds of their outer leases, so it can only give an id too many.
   */
  #innerShortId(free: Readonly<Record<string, number>>): ResourceId | undefined {
    let needs: Record<string, number> = {};
    for (const lease of this.#leases.values()) if (lease.state === "waiting" && this.#ancestors(lease).length > 0) needs = sumOf(needs, heldAmounts(lease));
    return Object.keys(needs).find((id) => (needs[id] ?? 0) > (free[id] ?? Number.POSITIVE_INFINITY));
  }

  /** This function gives the rooms that each capacity has: the room of the memory, from the memory fields of the capacity. */
  #baseRooms(capacity: Capacity): Record<ResourceId, Room> {
    return { [MEMORY]: { mode: "measured", capacity: capacity.totalMb, free: capacity.availableMb, reserve: this.#reserveMb } };
  }

  /** This function gives the room of an id. An id with no room is a slot, with the capacity of its pool or 1. */
  #room(id: ResourceId, capacity: Capacity, base: Record<ResourceId, Room> = this.#baseRooms(capacity)): Room {
    return capacity.rooms?.[id] ?? base[id] ?? { mode: "counted", capacity: capacity.pools[id] ?? 1, free: null, reserve: 0 };
  }

  /**
   * This function ends the leases whose process exited or whose heartbeat stopped. Then it grants
   * the waiting leases that fit, in the order of their priority. It gives the leases that changed.
   */
  tick(capacity: Capacity): Lease[] {
    const now = this.#now();
    const changed: Lease[] = [];
    for (const lease of this.#leases.values()) {
      if (!isActive(lease)) continue;
      const reason = this.#endOf(lease, now);
      if (reason === null) continue;
      const clientEnd = reason === EXITED_REASON ? this.#clientEndOf(lease) : null;
      this.#heardAt.delete(lease.id);
      this.#held.delete(lease.id);
      // H202: the client wrote the end of its job, and the daemon did not answer its release. The lease ends as released.
      const end = reason === EXITED_REASON ? this.#recordedEnd(lease) : null;
      if (end !== null) {
        changed.push(this.#set(endedLease(lease, end, now)));
        continue;
      }
      changed.push(this.#set({ ...lease, state: "expired", endedAt: now, reason, ...(clientEnd === null ? {} : { clientEnd }) }));
    }
    // h321: the end of an outer lease, in this tick or before it, ends its inner leases.
    changed.push(...this.#endInner(now));
    this.#settleRoom();

    // h243: the inner leases go first. Each outer job waits for its inner job, so the room of an inner lease ends a wait of
    // two jobs or more. Then the leases that a person waits on: the wait of another lease does not raise it above them. Then
    // the order of the work items, then the order of the priority, then the order of the requests.
    const waiting = [...this.#leases.values()]
      .filter((lease) => lease.state === "waiting")
      .map((lease) => ({ lease, inner: this.#ancestors(lease).length > 0 ? 1 : 0, itemClass: this.#itemClass(lease) }))
      .sort((a, b) => b.inner - a.inner || Number(forPerson(b.lease)) - Number(forPerson(a.lease)) || a.itemClass - b.itemClass || this.#rank(b.lease, now) - this.#rank(a.lease, now) || waitsSince(a.lease) - waitsSince(b.lease))
      .map((each) => each.lease);
    this.#measure(capacity, now);
    const free = this.#free(capacity, waiting.flatMap((lease) => Object.keys(lease.amounts)), now);
    // h243: the free room that the waiting inner leases keep from the leases with no parent. The keeper is the first inner
    // lease that keeps a part. A lease that asks for its given-back amounts after an outside wait keeps the room too.
    const kept: Record<string, number> = {};
    // The part of the kept room that a loan can use: the inner lease did not wait for `KEPT_LOAN_WAIT_MS` yet.
    const keptLendable: Record<string, number> = {};
    let keeper: string | null = null;
    const returned = this.#returnHolds(capacity, free, kept, now);
    changed.push(...returned.changed);
    if (returned.first !== null) keeper = `waits for the job (${returned.first.job}) that asks for its amounts again after its wait`;
    // h296: the pool of the granted leases, as the free room counts it. Each grant of this tick adds its growth to the pool.
    let pool = this.#pools(MEMORY, this.#room(MEMORY, capacity)) ? this.#poolOf([...this.#leases.values()].filter((lease) => lease.state === "granted"), now) : EMPTY_POOL;
    // H219: the loans end first, so an ended loan gives its room back to the queue of this tick.
    changed.push(...this.#endLoans(capacity, free, now));
    const lendable = this.#lendable(capacity, now);
    // The granted leases, with the leases that this tick grants, and the leases that wait before the next lease (H47).
    const granted = [...this.#leases.values()].filter((lease) => lease.state === "granted");
    const before: Lease[] = [];
    // The leases of `before` that wait only for the group rule. Each other lease of `before` cannot start at this time.
    const next: Lease[] = [];
    // The place of a lease in the queue. A lease that waits for a condition has no place (H31).
    let place = 0;
    // H178: the reservation of the first request after its long wait. A later request goes first only when it cannot delay it.
    let hold = null as Hold | null;
    // The amounts that each lease of this tick took from the free room. Under the pooled policy, they are below its hold.
    const taken = new Map<string, Amounts>();
    // h243: the inner leases that wait for room at the end of the loop, for the check of a cycle of waits.
    const innerShort: Array<{ lease: Lease; needs: Amounts }> = [];
    // The inner leases that wait for room or for the end of another lease, for the graph of the waits.
    const innerWaits: Array<{ lease: Lease; needs: Amounts }> = [];
    /** This function examines the facts of the host for a waiting lease. It gives the lease in the queue, or `null` when the lease has no place. */
    const admit = (waitingLease: Lease): Queued | null => {
      let lease = waitingLease;
      const never = this.#neverFits(lease, capacity);
      if (never) {
        this.#held.delete(lease.id);
        changed.push(this.#set({ ...lease, state: "cancelled", endedAt: now, reason: never }));
        // h243: an inner lease has no place in the queue.
        if (this.#ancestors(lease).length === 0) place += 1;
        return null;
      }
      // h291: a lease from the store gets no grant before its client calls. A grant with no client holds room that no job uses.
      // The lease has no place and holds no room, so it does not delay the leases after it.
      if (this.#rejoin.has(lease.id)) {
        this.#waits.mark(lease.id, lease.requestedAt, "restart", now);
        if (lease.reason !== REJOIN_WAIT_REASON) changed.push(this.#set({ ...lease, reason: REJOIN_WAIT_REASON }));
        return null;
      }
      const condition = this.#condition(lease);
      const unmet = condition ?? this.#overRoom(lease);
      if (unmet !== null) {
        this.#held.add(lease.id);
        this.#waits.mark(lease.id, lease.requestedAt, condition === null ? MEMORY : conditionCause(unmet), now);
        if (lease.reason !== unmet) changed.push(this.#set({ ...lease, reason: unmet }));
        return null;
      }
      // The conditions held after a wait for them: the lease keeps the time for the timeline of the dashboard.
      if (this.#held.delete(lease.id)) lease = this.#set({ ...lease, conditionsMetAt: now });
      // h290: the job of a lease inside a granted lease keeps its outer job running. The outer job waits for it, so no rule
      // of the queue makes it wait: not the hold of the first request, not a lease that waits before it, not a conflict with
      // an outer lease. It waits only for room, and it takes the unused room of its chain of outer leases first (h243).
      const ancestors = this.#ancestors(lease);
      const inner = ancestors.length > 0;
      // h243: an inner lease has no place in the queue, so it does not become the first request of a hold.
      const index = inner ? -1 : place;
      if (!inner) place += 1;
      return { lease, from: waitingLease, ancestors, inner, index };
    };
    /**
     * This function grants a lease of the queue, or it writes the reason of its wait. It tells if the lease started. With
     * no pick, the rules of the broker decide. With the pick `start` or `loan`, the scheduler engine did, and the room and
     * the conflicts are still limits. The pick `loan` is a start in the room that the long leases lend (H219). With the pick
     * `wait`, the engine did not pick the lease. A lease that the rules of the broker grant then starts, so an engine that gives no pick stops no start. The broker cannot tell such an engine from
     * an engine with a stricter order. Thus this rule stays until the local rules of the queue go.
     */
    const visit = ({ lease, from, ancestors, inner, index }: Queued, pick?: "start" | "loan" | "wait"): boolean => {
      // h243: a lease with no parent gets the free room less the room that the inner leases that wait keep.
      // A lease with `force` can also use the memory reserve, so its free room is larger by the reserve.
      const usable: Record<string, number> = usesReserve(lease) ? { ...free, [MEMORY]: (free[MEMORY] ?? 0) + this.#room(MEMORY, capacity).reserve } : free;
      const open: Record<string, number> = { ...usable };
      for (const [id, part] of Object.entries(kept)) open[id] = (open[id] ?? 0) - part;
      const others = inner ? granted.filter((each) => !ancestors.includes(each)) : granted;
      const pair = (): string | null => this.#pairConflictOf(lease, others, inner ? [] : before);
      const group = (): string | null => this.#groupConflict(lease, others, inner ? [] : before, inner ? [] : next);
      const conflict = (): string | null => pair() ?? group();
      const delays = (): string | null => (hold === null || inner ? null : this.#delays(lease, hold, now, open, granted, capacity));
      // h296: under the pooled policy, a lease in the pool needs the growth of the margin, not its amount.
      const { needs, pool: grown } = this.#needsOf(lease, pool, capacity, now);
      // h305, h243: an inner lease gets the unused hold of its chain, the free room above 0 and the idle holds of other trees.
      const draws = inner ? this.#drawsOf(lease, needs, ancestors, usable, capacity, now) : null;
      const room: Record<string, number> = draws === null ? open : { ...usable };
      const loanRoom: Record<string, number> = { ...room };
      for (const [id, draw] of Object.entries(draws ?? {})) {
        room[id] = draw.room;
        // H219: a loan of an inner lease uses no lent room, so the loan does not count the idle holds two times.
        loanRoom[id] = draw.room - draw.lentRoom;
      }
      // H333: the room of the parent is a hard limit, also for a lease that uses the reserve, a loan or a lent hold.
      const chainParts = new Map((draws?.[MEMORY]?.chain ?? []).map((part) => [part.id, part.amount]));
      const over = this.#roomShort((heldAmounts(lease)[MEMORY] ?? 0) - [...chainParts.values()].reduce((sum, part) => sum + part, 0));
      const tight = over ?? this.#shortOf(needs, room);
      // h243: a lease with no parent that fits in the free room, but not beside the inner leases that wait, waits for them.
      const keeps = tight !== null && keeper !== null && !inner && this.#shortOf(needs, usable) === null ? keeper : null;
      const against = keeps === null && tight === null ? pair() : null;
      const blocked = keeps ?? tight ?? against;
      const grouped = blocked === null ? group() : null;
      const limit = blocked ?? grouped;
      const own = limit ?? delays();
      const passes = pick === "start" && limit === null && own !== null;
      const short = passes ? null : own;
      // H219: a job that can borrow, and that does not fit in the free room, can start in the room that the long leases lend.
      // A loan that the scheduler engine picks can pass the first request, as its pick `start` can.
      let loanPasses = false;
      const admits = (): boolean => {
        if (conflict() !== null) return false;
        if (delays() === null) return true;
        loanPasses = pick === "loan";
        return loanPasses;
      };
      const loan = short === null || over !== null ? null : this.#loanFor(lease, loanRoom, inner ? lendable : sumOf(lendable, keptLendable), admits, now);
      const starts = short === null || loan !== null;
      let differs: EngineDifference | null = null;
      if (pick === "wait") differs = starts ? "kept" : null;
      else if (pick !== undefined) differs = passes || loanPasses ? "passed" : short === null || (pick === "loan" && loan !== null) ? null : "refused";
      if (differs !== null) {
        this.#engineDifferences[differs] += 1;
        if (this.#engineDiffers.get(lease.id) !== differs) {
          this.#engineDiffers.set(lease.id, differs);
          this.#engineEvents.push({ leaseId: lease.id, job: lease.job, kind: differs, at: now });
        }
      }
      if (starts) {
        // The amounts of a loan come off the free room too, so a second loan cannot borrow the same room. The part that
        // the chain gives (h290, h243) comes off the holds of the chain, and the next `#heldOf` tells it. h305: the lease
        // takes the unused holds of its chain first, also when the free room is below 0. h243: the lent part comes off the
        // holds of the lenders. Only the rest comes off the free room.
        const lent = loan === null ? this.#borrow(lease, draws ?? {}) : 0;
        const usesKept = loan !== null && this.#shortOf(heldAmounts(lease), sumOf(loanRoom, lendable)) !== null;
        if (loan !== null) this.#loans += 1;
        if (usesKept) this.#keptLoans += 1;
        for (const [name, amount] of Object.entries(needs)) {
          const draw = draws?.[name];
          const fromChain = draw === undefined ? 0 : draw.chain.reduce((sum, part) => sum + part.amount, 0);
          const fromLent = draw === undefined || loan !== null ? 0 : draw.lent.reduce((sum, part) => sum + part.amount, 0);
          free[name] = (free[name] ?? 0) - (amount - fromChain - fromLent);
        }
        const memoryDraw = draws?.[MEMORY];
        if (memoryDraw !== undefined) {
          const chainMb = memoryDraw.chain.reduce((sum, part) => sum + part.amount, 0);
          this.#draws.set(lease.id, { chainMb, freeMb: Math.max(0, (needs[MEMORY] ?? 0) - chainMb - lent), lentMb: lent });
        }
        pool = grown;
        taken.set(lease.id, needs);
        const next = this.#set({ ...lease, state: "granted", grantedAt: now, reason: null, ...(loan === null ? {} : { loan: usesKept ? { ...loan, kept: true } : loan }), ...(chainParts.size === 0 ? {} : { chainMb: Object.fromEntries(chainParts) }) });
        granted.push(next);
        changed.push(next);
        // h316: a later lease that starts while the first request keeps its place is a backfill start.
        if (hold !== null && !inner) {
          this.#backfills += 1;
          if (this.#onlyPasses(lease, hold, now)) this.#guessedPasses += 1;
        }
        return true;
      }
      before.push(lease);
      if (grouped !== null) next.push(lease);
      const cause = keeps !== null ? "inner" : over !== null ? MEMORY : tight !== null ? shortCause(this.#shortId(needs, room) ?? "") : against !== null || grouped !== null ? "conflict" : "head";
      this.#waits.mark(lease.id, lease.requestedAt, cause, now);
      if (lease.reason !== short || lease !== from) changed.push(this.#set({ ...lease, reason: short }));
      if (inner) innerWaits.push({ lease, needs });
      if (inner && tight !== null) {
        innerShort.push({ lease, needs });
        // h243: a waiting inner lease keeps the free room that it can use. Thus a later lease with no parent does not take
        // it. Its outer jobs wait for it.
        for (const [id, need] of Object.entries(needs)) {
          const fromChain = draws?.[id]?.chain.reduce((sum, part) => sum + part.amount, 0) ?? 0;
          const part = Math.min(Math.max(0, (free[id] ?? 0) - (kept[id] ?? 0)), Math.max(0, need - fromChain));
          if (part <= 0) continue;
          kept[id] = (kept[id] ?? 0) + part;
          const measured = this.#room(id, capacity);
          if (measured.mode === "measured" && !this.#pools(id, measured) && now - waitsSince(lease) < KEPT_LOAN_WAIT_MS) keptLendable[id] = (keptLendable[id] ?? 0) + part;
          keeper ??= `waits for the inner job (${lease.job}) that keeps the free room`;
        }
      }
      // The first request keeps its place after a long wait: from now on, a later request goes first only when it cannot delay it.
      // A lease that a person waits on keeps it from its first tick.
      if (index === 0 && this.#keepsPlace(lease, now)) hold = this.#holdFor(lease, capacity, open, granted, now);
      return false;
    };
    this.#enginePicks = this.#queueEngine;
    if (this.#enginePicks === "broker") {
      for (const lease of waiting) {
        const queued = admit(lease);
        if (queued !== null) visit(queued);
      }
    } else {
      // The inner leases go first, and no rule of the queue makes them wait. Their room comes from the lease tree.
      const queue: Queued[] = [];
      for (const lease of waiting) {
        const queued = admit(lease);
        if (queued === null) continue;
        if (queued.inner) visit(queued);
        else queue.push(queued);
      }
      const innerBefore = [...before];
      const innerNext = [...next];
      const left = new Set(queue);
      const refused = new Set<Queued>();
      let seen = 0;
      // After a fault of the engine, the rules of the broker decide for each lease that the tick did not examine yet.
      let failed: PickOperation | null = null;
      let answered = false;
      while (seen < queue.length || left.size > 0) {
        // The outer lease of a lease can start in this tick. Then the lease is an inner lease at its place, with no question.
        // A lease that waited before that start stays in the question, because it can be the first request with its hold.
        const asked = queue.filter((each, index) => left.has(each) && !refused.has(each) && (index < seen || this.#ancestors(each.lease).length === 0));
        let pick: Queued | null = null;
        let loan = false;
        if (failed === null) {
          let operation: PickOperation = "queue.ask";
          try {
            const question = this.#questionOf(asked, { now, capacity, free, kept, granted, before: innerBefore, next: innerNext, hold, pool, taken, lendable: sumOf(lendable, keptLendable) });
            operation = "queue.pick";
            const answer = this.#answerOf(asked, question);
            pick = answer?.queued ?? null;
            loan = answer?.loan === true;
            answered ||= question.waiting.length > 0;
          } catch (error) {
            failed = operation;
            this.#enginePicks = "broker";
            this.#engineFaults += 1;
            this.#pickFaults.push({ operation, error, repeat: this.#engineFailed === operation });
          }
        }
        const until = pick === null ? queue.length : queue.indexOf(pick);
        // The leases before the pick wait. The engine gives the first lease that can start, so no later start helps them.
        let again = false;
        while (seen < until && !again) {
          const each = queue[seen] as Queued;
          seen += 1;
          if (!left.has(each)) continue;
          const ancestors = this.#ancestors(each.lease);
          const inner = ancestors.length > 0;
          const started = inner ? visit({ ...each, ancestors, inner, index: -1 }) : visit(each, failed === null ? "wait" : undefined);
          if (started || inner) left.delete(each);
          if (inner && !started) innerBefore.push(each.lease);
          again = started || inner;
        }
        // A lease that the rules of the broker start, or an inner lease, took a part of the room. So the engine picks again.
        if (again) continue;
        if (pick === null) break;
        if (seen === until) seen += 1;
        // The pick can be a lease that waited before in this tick. Then it is not a lease that waits before itself.
        for (const list of [before, next]) if (list.includes(pick.lease)) list.splice(list.indexOf(pick.lease), 1);
        if (visit(pick, loan ? "loan" : "start")) {
          left.delete(pick);
          this.#engineStarts += 1;
        } else refused.add(pick);
      }
      // A tick with no waiting lease does not ask the engine, so it does not end a row of faults.
      if (failed !== null || answered) this.#engineFailed = failed;
    }
    this.#headHeld = hold === null ? null : hold.head.id;
    this.#headHolds.tick(hold === null ? null : { leaseId: hold.head.id, startAt: hold.startAt }, now, (id) => this.#leases.get(id)?.state);
    const broken = this.#breakCycles(innerWaits, capacity, now);
    changed.push(...broken);
    changed.push(...this.#endCycles(innerShort, capacity, broken.length === 0 ? free : this.#free(capacity, [], now), now));
    return changed;
  }

  /**
   * This function gives the question for the scheduler engine. The leases are the queue in its order, with no inner lease. A
   * lease that waits for a rule of the host is not in the question. The first request stays in it with a gate, because it
   * can hold its place.
   */
  #questionOf(queue: readonly Queued[], at: { readonly now: number; readonly capacity: Capacity; readonly free: Readonly<Record<string, number>>; readonly kept: Readonly<Record<string, number>>; readonly granted: readonly Lease[]; readonly before: readonly Lease[]; readonly next: readonly Lease[]; readonly hold: Hold | null; readonly pool: PoolSums; readonly taken: ReadonlyMap<string, Amounts>; readonly lendable: Amounts }): EngineState {
    const { now, capacity, granted } = at;
    const open: Record<string, number> = { ...at.free };
    for (const [id, part] of Object.entries(at.kept)) open[id] = (open[id] ?? 0) - part;
    const reserve = this.#room(MEMORY, capacity).reserve;
    const ends = granted.map((lease) => ({ lease, at: this.#endOfRun(lease, now) }));
    // The policy knows only the runs. A lease that goes before a guessed start is thus a lease with no known run for it.
    const head = queue.find((each) => each.index === 0)?.lease;
    const hold = at.hold ?? (head === undefined || this.#guessedStart === "hold" || !this.#keepsPlace(head, now) ? null : this.#holdFor(head, capacity, open, granted, now));
    const passes = (lease: Lease): boolean => hold !== null && lease.id !== hold.head.id && this.#passesHead(lease, hold, now);
    const placeOfLease = (lease: Lease): QueuePlace => ({ since: waitsSince(lease), priority: lease.priority, person: forPerson(lease), itemClass: this.#itemClass(lease), runMs: passes(lease) ? null : this.#runOf(lease) });
    const before = [...at.before];
    const next = [...at.next];
    const waiting: EngineWaiter[] = [];
    for (const { lease, index } of queue) {
      const amounts = heldAmounts(lease);
      // h296: under the pooled policy, a lease needs the growth of the margin, and it claims its amount.
      const { needs } = this.#needsOf(lease, at.pool, capacity, now);
      const force = usesReserve(lease) && amounts[MEMORY] !== undefined;
      const room = force ? { ...open, [MEMORY]: (open[MEMORY] ?? 0) + reserve } : open;
      const over = this.#roomShort(amounts[MEMORY] ?? 0);
      const pair = this.#pairConflictOf(lease, granted, before);
      const group = over === null && pair === null && this.#shortOf(needs, room) === null ? this.#groupConflict(lease, granted, before, next) : null;
      before.push(lease);
      if (group !== null) next.push(lease);
      const blocked = over ?? pair ?? group;
      if (blocked !== null && index !== 0) continue;
      waiting.push({ ...placeOfLease(lease), id: lease.id, needs, claim: amounts, ...(force ? { reserve: { [MEMORY]: reserve } } : {}), ...(this.#canBorrow(lease) ? { loanMs: lease.loanMs } : {}), ...(blocked === null ? {} : { gate: { opener: this.#openerOf(lease, ends) } }) });
    }
    const ids = new Set(waiting.flatMap((each) => Object.keys(each.needs)));
    // Only a lease that started after the place of the first request passed it. The place is not before the start of its wait.
    const first = queue.find((each) => each.index === 0)?.lease;
    const startOf = (at: number): number => (first !== undefined && at <= placeOf(first) ? Math.min(at, waitsSince(first)) : at);
    // A lease that this tick granted took its amounts from the free room. Each other lease gives back its use or its hold.
    const inTick = (lease: Lease): boolean => lease.grantedAt === now && this.#ancestors(lease).length === 0;
    const running = ends.map(({ lease, at: endAt }): EngineRun => ({
      id: lease.id,
      start: startOf(lease.grantedAt ?? now),
      endAt: endAt === Number.POSITIVE_INFINITY ? null : endAt,
      back: Object.fromEntries(Object.entries(heldAmounts(lease)).flatMap(([id, amount]) => (ids.has(id) ? [[id, inTick(lease) ? (at.taken.get(lease.id)?.[id] ?? amount) : this.#backOf(lease, id, capacity, now)]] : []))),
      ...(inTick(lease) ? { place: placeOfLease(lease) } : {}),
    }));
    return {
      now,
      free: open,
      waiting,
      running,
      lendable: at.lendable,
      placeTaken: queue.every((each) => each.index !== 0) && !running.some((run) => run.place !== undefined),
      agingMs: this.#agingMs,
      headWaitMs: this.#headWaitMs,
      backfillMs: this.#backfillMs,
      headWaitUnknownRunMs: this.#headWaitUnknownRunMs,
    };
  }

  /** This function gives the next lease that the scheduler engine starts, and tells if it starts on a loan. No pick gives `null`. A pick that is not in the queue is a fault, so this function throws. */
  #answerOf(queue: readonly Queued[], question: EngineState): { readonly queued: Queued; readonly loan: boolean } | null {
    const pick = this.#pickNext(question);
    if (pick === null) return null;
    const queued = queue.find((each) => each.lease.id === pick.id);
    if (queued === undefined) throw withErrorKind(new Error(`The scheduler engine picked ${pick.id}, and no waiting lease has this id.`), "bug");
    return { queued, loan: pick.loan };
  }

  /** This function gives the granted lease whose end lets a lease pass the conflicts of the host, or `null` when no end does. */
  #openerOf(lease: Lease, ends: readonly { readonly lease: Lease; readonly at: number }[]): string | null {
    const left = ends.map((each) => each.lease);
    for (const end of [...ends].sort((a, b) => a.at - b.at)) {
      if (end.at === Number.POSITIVE_INFINITY) return null;
      left.splice(left.indexOf(end.lease), 1);
      if (this.#conflictOf(lease, left) === null) return end.lease.id;
    }
    return null;
  }

  /** This function gives the ids of the measured amounts of a lease. A counted id is a slot, and a slot is a lock. */
  #measuredIds(lease: Lease, capacity: Capacity): ResourceId[] {
    return Object.keys(heldAmounts(lease)).filter((id) => this.#room(id, capacity).mode === "measured");
  }

  /** This function gives the part of each given-back amount that a lease needs from the free room: its hold less its measured use. */
  #returnNeeds(lease: Lease): Record<ResourceId, number> {
    const { gaveBack, ...full } = lease;
    const amounts = heldAmounts(full);
    return Object.fromEntries((gaveBack?.ids ?? []).map((id) => [id, Math.max(0, (amounts[id] ?? 0) - (this.#used(lease, id) ?? 0))]));
  }

  /**
   * This function tells if a lease asks for its given-back amounts again. The outside wait of its job ended, or no inner
   * job of a lease of an ended cycle waits.
   */
  #returns(lease: Lease): boolean {
    if (lease.state !== "granted" || lease.gaveBack === undefined) return false;
    if (lease.gaveBack.why === "wait") return lease.gaveBack.ended === true;
    return ![...this.#leases.values()].some((each) => each.parent === lease.id && each.state === "waiting" && each.detached !== true);
  }

  /**
   * This function gives the leases their given-back amounts again, before the waiting leases get their grants. The job of
   * such a lease already runs, so it goes before a job that did not start. Some leases do
   * not fit after an outside wait. Such a lease keeps the free room that it can use, so smaller leases do not take it.
   */
  #returnHolds(capacity: Capacity, free: Record<string, number>, kept: Record<string, number>, now: number): { readonly changed: Lease[]; readonly first: Lease | null } {
    const changed: Lease[] = [];
    let first: Lease | null = null;
    const returning = [...this.#leases.values()].filter((lease) => this.#returns(lease)).sort((a, b) => waitsSince(a) - waitsSince(b));
    for (const lease of returning) {
      const needs = this.#returnNeeds(lease);
      // H333: the lease holds its full amount again after the return, also the part that its job uses now.
      const over = this.#roomShort(lease.gaveBack?.ids.includes(MEMORY) === true ? (heldAmounts({ ...lease, gaveBack: undefined })[MEMORY] ?? 0) : 0);
      if (over === null && this.#shortOf(needs, Object.fromEntries(Object.entries(free).map(([id, room]) => [id, room - (kept[id] ?? 0)]))) === null) {
        const { gaveBack: _gaveBack, ...full } = lease;
        changed.push(this.#set(full));
        for (const id of Object.keys(needs)) free[id] = (free[id] ?? 0) - this.#heldOf(full, id, this.#room(id, capacity), now);
        continue;
      }
      if (lease.gaveBack?.why !== "wait") continue;
      for (const [id, need] of Object.entries(needs)) kept[id] = (kept[id] ?? 0) + Math.min(need, Math.max(0, (free[id] ?? 0) - (kept[id] ?? 0)));
      first ??= lease;
    }
    return { changed, first };
  }

  /**
   * This function gives the graph of the waits. A granted lease waits for each inner lease of its job. An inner lease
   * waits for the holders of the room that it is short of. It also waits for each granted lease that it conflicts with. A
   * lease that asks for its amounts again waits for the holders of that room. A waiting lease with no granted parent is not in the graph, because no job waits for it.
   */
  #waitGraph(waits: ReadonlyArray<{ lease: Lease; needs: Amounts }>, capacity: Capacity, now: number): WaitGraphNode[] {
    const free = this.#free(capacity, waits.flatMap((each) => Object.keys(each.needs)), now);
    const granted = [...this.#leases.values()].filter((lease) => lease.state === "granted");
    const inner = new Map<string, string[]>();
    for (const lease of this.#leases.values()) {
      if (!isActive(lease) || lease.parent === undefined || lease.detached === true) continue;
      inner.set(lease.parent, [...(inner.get(lease.parent) ?? []), lease.id]);
    }
    const nodes: WaitGraphNode[] = granted.map((lease) => ({
      id: lease.id,
      waitsFor: inner.get(lease.id) ?? [],
      gives: Object.fromEntries(Object.keys(heldAmounts(lease)).map((id) => [id, this.#backOf(lease, id, capacity, now)])),
      ...(this.#returns(lease) && lease.gaveBack?.why === "wait" ? { needs: this.#returnNeeds(lease), room: free } : {}),
    }));
    for (const { lease, needs } of waits) {
      if (this.#leases.get(lease.id)?.state !== "waiting") continue;
      const ancestors = this.#ancestors(lease);
      const draws = this.#drawsOf(lease, needs, ancestors, free, capacity, now);
      nodes.push({
        id: lease.id,
        waitsFor: granted.filter((other) => !ancestors.includes(other) && this.#conflict(lease, other) !== null).map((other) => other.id),
        needs,
        room: Object.fromEntries(Object.entries(draws).map(([id, draw]) => [id, draw.room])),
        gives: {},
        counted: new Set(ancestors.map((each) => each.id)),
      });
    }
    return nodes;
  }

  /**
   * This function ends each cycle of waits. In such a cycle, for example, one job holds memory and waits for a slot, and
   * the job with the slot waits for memory. The youngest granted lease of the cycle with an unused measured hold
   * gives it back. It stays granted, and its job goes on with its wait. A slot does not go back, because its job can be inside
   * the lock. Thus a cycle of locks only ends when the broker cancels its youngest waiting lease.
   *
   * A cycle whose memory is in real use has no hold to give back. It keeps the grace time of `#endCycles`, because the
   * use of a job changes with no end of a lease.
   */
  #breakCycles(waits: ReadonlyArray<{ lease: Lease; needs: Amounts }>, capacity: Capacity, now: number): Lease[] {
    const changed: Lease[] = [];
    if (waits.length === 0) return changed;
    for (let more = true; more; ) {
      more = false;
      for (const cycle of waitCycles(this.#waitGraph(waits, capacity, now))) {
        const measured = cycle.short.filter((id) => this.#room(id, capacity).mode === "measured");
        const leases = cycle.nodes.flatMap((id) => this.#leases.get(id) ?? []);
        const unused = (lease: Lease): boolean => measured.some((id) => this.#heldOf(lease, id, this.#room(id, capacity), now) > 0);
        const holder = leases.filter((lease) => lease.state === "granted" && lease.loan === undefined && unused(lease)).sort((a, b) => (b.grantedAt ?? 0) - (a.grantedAt ?? 0))[0];
        const waiter = measured.length > 0 ? undefined : leases.filter((lease) => lease.state === "waiting").sort((a, b) => b.requestedAt - a.requestedAt)[0];
        const victim = holder ?? waiter;
        if (victim === undefined) continue;
        const names = leases.map((lease) => lease.job).join(", ");
        const next: Lease =
          holder === undefined
            ? { ...victim, state: "cancelled", endedAt: now, reason: `${LOCK_CYCLE_REASON_START}: the jobs ${names} wait for each other. Take all the slots of a job with one lease.` }
            : { ...victim, gaveBack: { ids: [...new Set([...(victim.gaveBack?.ids ?? []), ...this.#measuredIds(victim, capacity)])], at: now, why: "cycle", reason: `a cycle of waits: ${names}` } };
        if (holder === undefined) this.#held.delete(victim.id);
        changed.push(this.#set(next));
        this.#cycles += 1;
        this.#cycleBreaks.push({
          at: now,
          leases: leases.map(({ id, job, holder: owner }) => ({ id, job, holder: owner })),
          short: cycle.short,
          victim: victim.id,
          action: holder === undefined ? "cancelled" : "gave-back",
        });
        // The break changes the room of each other cycle, so the graph is made again.
        more = true;
        break;
      }
    }
    return changed;
  }

  /**
   * This function records the parts that an inner lease borrows from the idle holds of other trees (h243). It gives the
   * sum of its memory parts. The parts count in the drawn room of each lender, so a second inner lease cannot use them.
   */
  #borrow(lease: Lease, draws: Record<ResourceId, Draw>): number {
    const lenders = new Map<string, Record<ResourceId, number>>();
    for (const [id, draw] of Object.entries(draws)) {
      for (const part of draw.lent) {
        const amounts = lenders.get(part.id) ?? {};
        amounts[id] = (amounts[id] ?? 0) + part.amount;
        lenders.set(part.id, amounts);
      }
    }
    if (lenders.size === 0) return 0;
    this.#borrowed.set(lease.id, lenders);
    this.#lends += 1;
    let lent = 0;
    for (const amounts of lenders.values()) lent += amounts[MEMORY] ?? 0;
    return lent;
  }

  /**
   * This function ends a cycle of waits of the inner leases (h243). An inner lease is stuck when it does not fit, also
   * after the end of each granted lease outside its chain that can end. A lease cannot end when its job waits for an inner
   * job, or when its job has no expected end (H225). After a lease was stuck for `deadlockMs`, the broker cancels the
   * youngest stuck lease whose own tree blocks it, else the youngest stuck lease. Its outer job then goes on.
   */
  #endCycles(innerShort: ReadonlyArray<{ lease: Lease; needs: Amounts }>, capacity: Capacity, free: Record<string, number>, now: number): Lease[] {
    if (innerShort.length === 0) {
      this.#stuckSince = new Map();
      this.#stuck = 0;
      return [];
    }
    const active = [...this.#leases.values()].filter(isActive);
    const held = heldNodes(
      active.map((lease): WaitNode => ({ id: lease.id, parent: lease.parent, state: lease.state === "granted" ? "granted" : "waiting", endless: lease.state === "granted" && this.#endOfRun(lease, now) === Number.POSITIVE_INFINITY })),
    );
    const granted = active.filter((lease) => lease.state === "granted");
    const waiters: Waiter[] = [];
    for (const { lease, needs } of innerShort) {
      if (this.#leases.get(lease.id)?.state !== "waiting") continue;
      const ancestors = this.#ancestors(lease);
      const chain = new Set(ancestors.map((each) => each.id));
      const afterEnds: Record<string, number> = { ...free };
      const afterAll: Record<string, number> = { ...free };
      for (const each of granted) {
        if (chain.has(each.id)) continue;
        for (const id of Object.keys(needs)) {
          if (heldAmounts(each)[id] === undefined) continue;
          const back = this.#backOf(each, id, capacity, now);
          afterAll[id] = (afterAll[id] ?? 0) + back;
          if (!held.has(each.id)) afterEnds[id] = (afterEnds[id] ?? 0) + back;
        }
      }
      // The held leases still lend their idle holds. After the end of all the other trees, no lease lends.
      const roomOf = (draws: Record<ResourceId, Draw>): Record<string, number> => Object.fromEntries(Object.entries(draws).map(([id, draw]) => [id, draw.room]));
      const roomAfterEnds = roomOf(this.#drawsOf(lease, needs, ancestors, afterEnds, capacity, now));
      const roomAfterAll = roomOf(this.#drawsOf(lease, needs, ancestors, afterAll, capacity, now, false));
      waiters.push({ id: lease.id, requestedAt: lease.requestedAt, need: needs, roomAfterEnds, roomAfterAll });
    }
    const step = deadlockStep(waiters, this.#stuckSince, now, this.#deadlockMs);
    this.#stuckSince = step.since;
    // The cancelled lease is no longer stuck.
    this.#stuck = step.stuck.filter((id) => id !== step.victim).length;
    if (step.victim === null) return [];
    const victim = this.#leases.get(step.victim);
    if (victim === undefined) return [];
    this.#deadlocks += 1;
    this.#held.delete(victim.id);
    return [this.#set({ ...victim, state: "cancelled", endedAt: now, reason: DEADLOCK_REASON })];
  }

  /**
   * This function tells why an active lease ends at a time, or gives `null`. A lease with a process ends when the process
   * exits, also when no process read the exit. A lease without a process ends when no heartbeat comes in its limit. A lease
   * that waited at a restart of the daemon also ends when its client does not call in that limit. After the limit, a lease
   * also ends when another process has the process ID of its client.
   */
  #endOf(lease: Lease, now: number): string | null {
    if (lease.pid !== null && this.#stateOf(lease.pid) !== "runs") return EXITED_REASON;
    if (now - lease.heartbeatAt <= lease.ttlMs) return null;
    if (this.#rejoin.has(lease.id)) return NO_REJOIN_REASON;
    if (lease.pid === null) return NO_HEARTBEAT_REASON;
    return this.#clientEndOf(lease) === null ? null : EXITED_REASON;
  }

  /**
   * This function tells how the client of a lease ended, or gives `null` for a client that runs. A process that started after
   * the last heartbeat is not the client. The system gave it the process ID, for example after a restart of the computer.
   */
  #clientEndOf(lease: Lease): ClientEnd | null {
    if (lease.pid === null) return null;
    const state = this.#stateOf(lease.pid);
    if (state !== "runs") return state;
    const startedAt = this.#processStart?.(lease.pid);
    const heardAt = this.#heardAt.get(lease.id) ?? lease.heartbeatAt;
    return startedAt !== undefined && startedAt > heardAt + REUSED_PID_SLACK_MS ? "reused" : null;
  }

  /** This function tells if the process of a lease runs. A lease without a process gives false. */
  clientRuns(lease: Lease): boolean {
    return lease.pid !== null && this.#stateOf(lease.pid) === "runs";
  }

  #rank(lease: Lease, now: number): number {
    return lease.priority + Math.floor((now - waitsSince(lease)) / this.#agingMs);
  }

  /**
   * This function gives a waiting lease a higher priority. The lease keeps the time of its request, so it does not lose its
   * wait. A priority that is not higher changes nothing. It gives the lease, or `undefined` for an unknown id.
   */
  raise(id: string, priority: number): Lease | undefined {
    const lease = this.#leases.get(id);
    if (!lease || lease.state !== "waiting" || priority <= lease.priority) return lease;
    return this.#set({ ...lease, priority });
  }

  /** This function tells why a lease cannot fit at any time, or gives `null` when it can fit. */
  #neverFits(lease: Lease, capacity: Capacity): string | null {
    // h305: a claim above the capacity cannot fit at any time.
    for (const [name, amount] of Object.entries(heldAmounts(lease))) {
      const room = this.#room(name, capacity);
      // H33: a reserve that is larger while Mark works does not cancel a lease. The lease waits until Mark is away.
      const reserve = name === MEMORY && usesReserve(lease) ? 0 : Math.min(room.reserve, room.lowestReserve ?? room.reserve);
      const limit = room.capacity - reserve;
      if (amount > limit) return `${name}: ${amount}${NEVER_FITS_MARK}${limit}`;
    }
    return null;
  }

  /**
   * This function tells why a lease cannot run beside one granted lease, or beside one lease that waits before it (H47). It
   * gives `null` when no lease conflicts. The granted leases come first.
   */
  #pairConflictOf(lease: Lease, granted: readonly Lease[], before: readonly Lease[]): string | null {
    // The leases of one turn start in the order of the queue, also when a later lease needs less room.
    const turns = Object.keys(lease.amounts).filter((id) => id.startsWith(TURN_PREFIX));
    for (const turn of turns) {
      const first = before.find((other) => other.amounts[turn] !== undefined);
      if (first !== undefined) return `waits for ${turn}: the job ${first.job} asked first`;
    }
    for (const other of [...granted, ...before]) {
      const reason = this.#conflict(lease, other);
      if (reason !== null) return reason;
    }
    return null;
  }

  /** This function tells why a lease cannot run beside the granted leases, one by one and then all together. */
  #conflictOf(lease: Lease, granted: readonly Lease[]): string | null {
    return this.#pairConflictOf(lease, granted, []) ?? this.#groupConflict(lease, granted, [], []);
  }

  /**
   * This function gives the reservation of a first request that waited past `headWaitMs` (H178). The granted leases end
   * in the order of their expected end, and each end gives its room back. The start of the request is the first end after
   * which it fits and has no conflict. The extra room is the room at that start that the request does not need. When no
   * end lets the request start, the room is held outside the leases, and the start is not known. A lease with no expected
   * end (H225) gives no start: its room comes back at a time that no run tells.
   */
  #holdFor(head: Lease, capacity: Capacity, free: Record<string, number>, granted: readonly Lease[], now: number, endOf = (lease: Lease): number => this.#endOfRun(lease, now)): Hold {
    const room = { ...free };
    const left = [...granted];
    const need = heldAmounts(head);
    const ends = granted.map((lease) => ({ lease, at: endOf(lease) })).sort((a, b) => a.at - b.at);
    let guessed = false;
    for (const { lease, at } of ends) {
      if (at === Number.POSITIVE_INFINITY) break;
      guessed ||= this.#runOf(lease) === null;
      for (const id of Object.keys(heldAmounts(lease))) room[id] = (room[id] ?? 0) + this.#backOf(lease, id, capacity, now);
      left.splice(left.indexOf(lease), 1);
      if (this.#shortOf(need, room) === null && this.#conflictOf(head, left) === null) {
        const extra = Object.fromEntries(Object.entries(room).map(([id, value]) => [id, value - (need[id] ?? 0)]));
        return { head, startAt: at, extra, guessed };
      }
    }
    return { head, startAt: null, extra: null, guessed: false };
  }

  /**
   * This function records the measured use of each granted lease at a tick (H187). The record of each measured id has its
   * peak and the time of its first measure. It also has the peak of each slot of the recent window (h232). A lease that is
   * not granted loses its record. A lease holds its measured use only after a full `longRunMs` of measures. A restart of
   * the daemon keeps each record (h289): `takePeaks()` gives each change to the store.
   */
  #measure(capacity: Capacity, now: number): void {
    for (const [id, records] of this.#peaks) {
      const ended = this.#leases.get(id);
      if (ended?.state === "granted") continue;
      // h308: the growth of each id after the long mark is a sample of the margin of the long holds.
      for (const [resource, record] of records) if (record.growth !== undefined) this.#endedGrowths.push({ leaseId: id, id: resource, growth: record.growth });
      // The own peak of a lease of a known kind is a sample of the young holds of its kind.
      const runMs = ended?.grantedAt === null || ended?.grantedAt === undefined ? null : (ended.endedAt ?? now) - ended.grantedAt;
      if (ended?.kind !== undefined && runMs !== null && runMs >= KIND_RUN_MIN_MS) {
        for (const [resource, record] of records) if (record.peak > 0) this.#endedKindPeaks.push({ leaseId: id, id: resource, kind: ended.kind, peak: record.peak, runMs });
      }
      this.#peaks.delete(id);
      this.#droppedPeaks.add(id);
      for (const [key, record] of this.#savedPeaks) if (record.leaseId === id) this.#savedPeaks.delete(key);
    }
    for (const lease of this.#leases.values()) {
      if (lease.state !== "granted") continue;
      for (const id of Object.keys(heldAmounts(lease))) {
        if (this.#room(id, capacity).mode !== "measured") continue;
        const used = this.#used(lease, id);
        if (used === null) continue;
        const peaks = this.#peaks.get(lease.id) ?? new Map<ResourceId, PeakRecord>();
        const last = peaks.get(id);
        const long = last !== undefined && now - last.since >= this.#longRunMs;
        // h308: a use above the lowered hold of the last measure gives the lease its stated amount again, for a full `longRunMs`.
        // The same holds for the hold of the kind of a young lease.
        const amount = heldAmounts(lease)[id] ?? 0;
        const broke = last?.held !== undefined && last.held < amount && used > last.held;
        if (broke && !long && lease.kind !== undefined) this.#kindBreaks.push({ leaseId: lease.id, id, kind: lease.kind, used, held: last.held, amount });
        // h308: the growth of this measure over the peak of the recent window before it.
        const ratio = long ? growthRatio(used, this.#recentPeak(last.slots, now, this.#windowOf(lease, now))) : null;
        const growth = ratio === null ? last?.growth : Math.max(last?.growth ?? 0, ratio);
        // h232: a new object each time, so the copy of a dry tick keeps its own records.
        const measured: PeakRecord = {
          peak: Math.max(last?.peak ?? 0, used),
          since: last === undefined || broke ? now : last.since,
          slots: this.#slotsAt(last?.slots ?? [], used, now),
          ...(growth === undefined ? {} : { growth }),
        };
        const next: PeakRecord = { ...measured, held: this.#holdWith(lease, id, measured, used, now) };
        peaks.set(id, next);
        this.#peaks.set(lease.id, peaks);
        // h289: the store removes the dropped leases first, so a lease that gets a new grant keeps only its new records.
        if (last === undefined || peakChanged(last, next)) this.#savedPeaks.set(`${lease.id} ${id}`, { leaseId: lease.id, id, ...measured });
      }
    }
  }

  /**
   * This function adds a measure to the slots of the recent window, and drops each slot that is out of the window
   * (h232). The window holds at most `PEAK_WINDOW_SLOTS` + 1 slots.
   */
  #slotsAt(slots: PeakRecord["slots"], used: number, now: number): PeakRecord["slots"] {
    const start = Math.floor(now / this.#peakSlotMs) * this.#peakSlotMs;
    const kept = this.#recentSlots(slots, now);
    const tail = kept.at(-1);
    if (tail?.start === start) return [...kept.slice(0, -1), { start, peak: Math.max(tail.peak, used) }];
    return [...kept, { start, peak: used }];
  }

  /** This function gives the peak of the slots in the recent window at a time (h232), or 0 with no slot. */
  #recentPeak(slots: PeakRecord["slots"], now: number, windowMs: number): number {
    return Math.max(0, ...this.#recentSlots(slots, now, windowMs).map((slot) => slot.peak));
  }

  /** This function gives the slots that are in the recent window at a time (h232). A record keeps the slots of the full window. */
  #recentSlots(slots: PeakRecord["slots"], now: number, windowMs: number = this.#peakWindowMs): PeakRecord["slots"] {
    return slots.filter((slot) => slot.start + this.#peakSlotMs > now - windowMs);
  }

  /** This function gives the window of the peak of a granted lease from the longest past run of its job. */
  #windowOf(lease: Lease, now: number): number {
    return peakWindow(this.#longestRunMs(lease), now - (lease.grantedAt ?? now), this.#peakWindowMs, this.#longRunMs);
  }

  /**
   * This function gives the part of a measured id that a granted lease holds (H187). Before a full `longRunMs` of
   * measures, it is the amount, or the hold of the kind of the lease (`youngHold`). After it, the rule `longHold` gives it (h308): the peak of the recent window times the
   * margin, or the use plus the step. It is not above the amount, and not below the floor or the claim. Thus a server that
   * asked for 1024 MB and uses 32 MB holds 96 MB after 30 minutes. A burst older than the window holds no room (h232).
   * The window is shorter for a job that always ends in a few hours.
   */
  #holdOf(lease: Lease, id: ResourceId, now: number): number {
    const record = this.#peaks.get(lease.id)?.get(id);
    const used = this.#used(lease, id);
    if (record === undefined || used === null) return heldAmounts(lease)[id] ?? 0;
    return this.#holdWith(lease, id, record, used, now);
  }

  /** This function gives the hold of a measured id of a granted lease from its record and its use (h308). */
  #holdWith(lease: Lease, id: ResourceId, record: PeakRecord, used: number, now: number): number {
    const amount = heldAmounts(lease)[id] ?? 0;
    if (now - record.since < this.#longRunMs) return this.#youngHoldOf(lease, id, record, amount, now);
    const memory = id === MEMORY;
    return this.#holdRule({
      amount,
      recentPeak: this.#recentPeak(record.slots, now, this.#windowOf(lease, now)),
      used,
      margin: this.#holdMargin(id),
      // The step and the floor are amounts of memory.
      step: memory ? this.#holdStepMb : 0,
      floor: memory ? this.#floorOf(lease) : null,
      // h305: a lease holds its claim for its full run, so an inner job in the claim never waits.
      claim: memory ? (lease.claim ?? 0) : 0,
    });
  }

  /**
   * This function gives the hold of a measured id of a young lease. A lease of a kind with enough past runs holds the
   * peak of its kind times the margin, from its first measure. A lease with a peak above that hold holds its amount. Its
   * use rose above the hold of its kind once, so its kind does not fit it. A long lease can hold its amount again after a
   * rise above its long hold. It gets no hold of its kind, because it is not young.
   */
  #youngHoldOf(lease: Lease, id: ResourceId, record: PeakRecord, amount: number, now: number): number {
    if (lease.kind === undefined || lease.grantedAt === null || now - lease.grantedAt >= this.#longRunMs) return amount;
    const kindPeak = this.#kindPeakOf(lease, id);
    if (kindPeak === null || !Number.isFinite(kindPeak) || kindPeak <= 0) return amount;
    const memory = id === MEMORY;
    const hold = youngHold({
      amount,
      kindPeak,
      margin: this.#holdMargin(id),
      floor: memory ? this.#floorOf(lease) : null,
      claim: memory ? (lease.claim ?? 0) : 0,
    });
    return record.peak > hold ? amount : hold;
  }

  /**
   * This function tells if a young lease holds the peak of its kind, and not its stated amount. A lease of a kind with too
   * few runs does not, and also not a lease that used more than the hold of its kind.
   */
  #holdsKind(lease: Lease, id: ResourceId, now: number): boolean {
    return this.#holdOf(lease, id, now) < (heldAmounts(lease)[id] ?? 0);
  }

  /** This function tells if the broker measured an id of a granted lease for a full `longRunMs` (H187). */
  #measuredLong(lease: Lease, id: ResourceId, now: number): boolean {
    const record = this.#peaks.get(lease.id)?.get(id);
    return record !== undefined && now - record.since >= this.#longRunMs;
  }

  /**
   * This function gives the expected run time of the job of a lease in ms, or `null` when no run is known (H178). A job
   * that can borrow states its time limit (H219), so its run time is at most that limit.
   */
  #runOf(lease: Lease): number | null {
    const run = this.#runMs(lease);
    if (!this.#canBorrow(lease) || lease.loanMs === undefined) return run;
    return Math.min(run ?? lease.loanMs, lease.loanMs);
  }

  /**
   * This function gives the room that the end of a granted lease gives back. A measured id gets back the use of the job and
   * the part of the hold that the job does not use. A counted id gets back the amount. The part that the inner leases took
   * from the hold does not count two times (h290).
   */
  #backOf(lease: Lease, id: ResourceId, capacity: Capacity, now: number): number {
    const amount = heldAmounts(lease)[id] ?? 0;
    const room = this.#room(id, capacity);
    // h290, h243: the leases of the inner jobs give back the part that they took from this hold. The part that a borrower
    // took stays with the borrower.
    const drawn = this.#drawnOf(lease, id, room, now);
    if (room.mode !== "measured") return Math.max(0, amount - drawn);
    // h296: the end of a lease in the pool gives back its use, the part that the pool counts, and its mean growth up to its cap.
    const member = this.#pools(id, room) ? this.#memberOf(lease, now) : null;
    if (member !== null) return (this.#used(lease, id) ?? 0) + member.heldMb + Math.min(member.growth.meanMb, member.capMb);
    return Math.max(this.#holdOf(lease, id, now) - drawn, this.#used(lease, id) ?? 0);
  }

  /**
   * This function tells if a lease can go before the first request of a hold with no known start (H187). Other processes
   * hold the room that the first request waits for. The leases that went before the first request hold at most that room,
   * so they at most double the room that it waits for. An id where the first request does not wait for other processes
   * takes a lease only when the first request still fits beside it.
   */
  #inCap(lease: Lease, head: Lease, free: Record<string, number>, granted: readonly Lease[], capacity: Capacity, now: number): boolean {
    const passed = granted.filter((each) => (each.grantedAt ?? 0) > placeOf(head));
    const needs = heldAmounts(head);
    return Object.entries(heldAmounts(lease)).every(([id, amount]) => {
      const need = needs[id];
      if (need === undefined) return true;
      const left = free[id] ?? 0;
      const held = passed.reduce((sum, each) => sum + (heldAmounts(each)[id] === undefined ? 0 : this.#backOf(each, id, capacity, now)), 0);
      // The room that the first request waits for from other processes: its amount, less the free room and the room of the leases that went before it.
      const outside = need - left - held;
      return outside > 0 ? held + amount <= outside : left - amount >= need;
    });
  }

  /**
   * This function gives the expected end of the job of a granted lease. A lease with no known run time can end at any
   * time. Thus its expected end is the time of the tick. So the expected start of the first request does not come later
   * than the facts tell. A lease that ran past its expected run time ends after the time that it has left (H225). A job
   * that ran longer than each known run, for example a server, has no expected end (`Infinity`). A lease that can borrow
   * ends at its time limit (H219), so it can end at any time after it.
   */
  #endOfRun(lease: Lease, now: number): number {
    const run = this.#runOf(lease);
    if (run === null || lease.grantedAt === null) return now;
    const end = lease.grantedAt + run;
    if (end >= now || (this.#canBorrow(lease) && lease.loanMs !== undefined)) return Math.max(now, end);
    const left = this.#runLeftMs(lease, now - lease.grantedAt);
    return left === null ? Number.POSITIVE_INFINITY : now + Math.max(0, left);
  }

  /**
   * This function tells if a lease goes before the first request with no look at the start of that request. A lease with no
   * known run does so for `headWaitUnknownRunMs`. With the rule `pass`, a lease with a known run of `backfillMs` or less
   * does so too when that start is a guess. No lease goes before a request that a person waits on.
   */
  #passesHead(lease: Lease, hold: Hold, now: number): boolean {
    if (forPerson(hold.head) || now - waitsSince(hold.head) > this.#headWaitUnknownRunMs) return false;
    const run = this.#runOf(lease);
    return run === null || (this.#guessedStart === "pass" && hold.guessed && run <= this.#backfillMs);
  }

  /** This function tells if a first request keeps its place: after `headWaitMs` of wait, or at once when a person waits on it. */
  #keepsPlace(head: Lease, now: number): boolean {
    return forPerson(head) || now - waitsSince(head) > this.#headWaitMs;
  }

  /** This function tells if a lease fits in the extra room of a hold. */
  #inExtra(lease: Lease, hold: Hold): boolean {
    const extra = hold.extra;
    return extra !== null && Object.entries(heldAmounts(lease)).every(([id, amount]) => amount <= (extra[id] ?? 0));
  }

  /** This function tells if a lease with a known run goes before the first request only because of the rule `pass`. */
  #onlyPasses(lease: Lease, hold: Hold, now: number): boolean {
    const run = this.#runOf(lease);
    return run !== null && this.#passesHead(lease, hold, now) && now + run > (hold.startAt ?? now + this.#backfillMs) && !this.#inExtra(lease, hold);
  }

  /**
   * This function tells why a lease that fits at this time cannot go before the first request of a hold (H178). It gives
   * `null` when the lease can go. The lease can go when its expected end comes before the start of the first request.
   * When that start is not known, the lease can go when its expected run time is at most `backfillMs`. A lease with no
   * known run time has no end. A lease that fits in the extra room of the hold can also go, and it takes that room. When
   * the start is not known, a lease can also go in the cap of the room that the first request waits for (H187). A lease
   * with no known run can go until the first request waited `headWaitUnknownRunMs` (h316). It
   * cannot go before a first request that a person waits on.
   */
  #delays(lease: Lease, hold: Hold, now: number, free: Record<string, number>, granted: readonly Lease[], capacity: Capacity): string | null {
    const run = this.#runOf(lease);
    if (this.#passesHead(lease, hold, now)) return null;
    const end = run === null ? Number.POSITIVE_INFINITY : now + run;
    if (end <= (hold.startAt ?? now + this.#backfillMs)) return null;
    const extra = hold.extra;
    if (extra !== null && this.#inExtra(lease, hold)) {
      for (const [id, amount] of Object.entries(heldAmounts(lease))) extra[id] = (extra[id] ?? 0) - amount;
      return null;
    }
    // H187: when other processes hold the room of the first request, a later lease can go in the cap of that room.
    if (hold.startAt === null && this.#inCap(lease, hold.head, free, granted, capacity, now)) return null;
    const first = `waits for the first request (${hold.head.job})`;
    if (run === null) return `${first}: the run time of this job is not known`;
    return `${first}: its run of ${Math.ceil(run / 60_000)} min would delay that request`;
  }

  /** This function tells which amount does not fit at this time, or gives `null` when all fit. */
  #shortOf(amounts: Amounts, free: Record<string, number>): string | null {
    const name = this.#shortId(amounts, free);
    return name === null ? null : `waits for ${name}: needs ${amounts[name] ?? 0}, ${Math.max(0, Math.floor(free[name] ?? 0))} free`;
  }

  /** This function gives the id of the first amount that does not fit at this time, or `null` when all fit. */
  #shortId(amounts: Amounts, free: Record<string, number>): ResourceId | null {
    return Object.entries(amounts).find(([name, amount]) => amount > (free[name] ?? 0))?.[0] ?? null;
  }

  /**
   * This function gives the pooled count of the memory at this time (h296). Under the policy of the holds, it gives the
   * pool that the pooled policy counts at the level `POOLED_LEVEL`. Thus the metrics show the gain before a switch.
   */
  pool(shadowLevel: number = POOLED_LEVEL): PoolView {
    const granted = [...this.#leases.values()].filter((lease) => lease.state === "granted");
    const now = this.#now();
    let sums = EMPTY_POOL;
    let dipsMb = 0;
    let holdsMb = 0;
    for (const lease of granted) {
      const member = this.#memberOf(lease, now);
      if (member === null) continue;
      sums = addGrowth(sums, member.growth, member.capMb);
      dipsMb += member.heldMb;
      holdsMb += member.holdsMb;
    }
    const level = this.#grant.mode === "pooled" ? this.#grant.level : shadowLevel;
    return { policy: this.#grant, members: sums.members, marginMb: poolMargin(sums, level), meanMb: sums.meanMb, sdMb: Math.sqrt(sums.varianceMb2), dipsMb, holdsMb };
  }

  /** This function tells if the pooled policy counts an id of a room (h296): the measured memory under the policy `pooled`. */
  #pools(id: ResourceId, room: Room): boolean {
    return this.#grant.mode === "pooled" && id === MEMORY && room.mode === "measured";
  }

  /** This function gives the level of the pooled margin, or 1 under the policy of the holds. */
  #level(): number {
    return this.#grant.mode === "pooled" ? this.#grant.level : 1;
  }

  /**
   * This function gives a lease as a member of the pool (h296), or `null` when the lease keeps the rule of the holds.
   * A lease keeps that rule when it has no memory amount or no table, or when it is granted with no measured use. A
   * waiting lease grows from 0, and its cap is its amount.
   *
   * - `holdsMb` is the room that the rule of the holds keeps for a granted lease: the unused part of its hold.
   * - `heldMb` is the part that the pool counts: the dip below the peak so far, at most `holdsMb`. A lease over its hold
   *   thus counts at its real use.
   * - `capMb` is the rest of `holdsMb`: the most margin that the lease can need. Thus the pool does not keep more room
   *   than the rule of the holds.
   */
  #memberOf(lease: Lease, now: number): { readonly growth: Growth; readonly heldMb: number; readonly capMb: number; readonly holdsMb: number } | null {
    const amount = lease.amounts[MEMORY];
    // h305: a lease with a claim keeps the rule of the holds, so it holds its claim for its inner jobs.
    if (amount === undefined || lease.claim !== undefined || lease.gaveBack?.ids.includes(MEMORY) === true) return null;
    const table = this.#ratios(lease);
    if (table === null) return null;
    if (lease.state !== "granted") return { growth: growthOf(amount, 0, table), heldMb: 0, capMb: amount, holdsMb: amount };
    const used = this.#used(lease, MEMORY);
    if (used === null) return null;
    const peak = Math.max(this.peakOf(lease.id, MEMORY) ?? 0, used);
    const holdsMb = Math.max(0, this.#holdOf(lease, MEMORY, now) - used);
    const heldMb = Math.min(peak - used, holdsMb);
    return { growth: growthOf(amount, peak, table), heldMb, capMb: holdsMb - heldMb, holdsMb };
  }

  /** This function gives the sums of the pool of the granted leases with a growth (h296). */
  #poolOf(granted: readonly Lease[], now: number): PoolSums {
    let pool = EMPTY_POOL;
    for (const lease of granted) {
      const member = this.#memberOf(lease, now);
      if (member !== null) pool = addGrowth(pool, member.growth, member.capMb);
    }
    return pool;
  }

  /**
   * This function gives the amounts that a waiting lease needs at this tick (h296), and the pool after its grant. Under the
   * pooled policy, a lease with a growth needs the growth of the margin, in whole MB. Each other lease needs its amounts.
   */
  #needsOf(lease: Lease, pool: PoolSums, capacity: Capacity, now: number): { readonly needs: Amounts; readonly pool: PoolSums } {
    // h305: a lease with a claim needs its claim.
    const held = heldAmounts(lease);
    if (held[MEMORY] === undefined || !this.#pools(MEMORY, this.#room(MEMORY, capacity))) return { needs: held, pool };
    const member = this.#memberOf(lease, now);
    if (member === null) return { needs: held, pool };
    const next = addGrowth(pool, member.growth, member.capMb);
    const level = this.#level();
    return { needs: { ...lease.amounts, [MEMORY]: Math.max(0, Math.ceil(poolMargin(next, level) - poolMargin(pool, level))) }, pool: next };
  }

  #set(change: Lease): Lease {
    const before = this.#leases.get(change.id);
    // h243: a new state or a new outer lease changes the lease trees.
    if (before?.state !== change.state || before.parent !== change.parent) this.#childIndex = null;
    // A decision gets the next number: a new lease, a new state or a new loan. A heartbeat or a measure is no decision.
    let lease = change;
    if (isDecision(before, change)) {
      this.#lastNumber = nextGrantNumber(this.#lastNumber, this.#epoch);
      lease = { ...change, number: this.#lastNumber };
    }
    this.#leases.set(lease.id, lease);
    if (before?.state === "waiting" && lease.state !== "waiting") {
      this.#waits.end(lease.id, lease.requestedAt, lease.grantedAt ?? lease.endedAt ?? this.#now(), lease.state === "granted");
    }
    if (!isActive(lease)) {
      this.#rejoin.delete(lease.id);
      // h243: an ended borrower gives the lent room back to its lenders.
      this.#borrowed.delete(lease.id);
      this.#stuckSince.delete(lease.id);
    }
    return lease;
  }
}

/**
 * This function gives the start of the wait of a lease, for the order of the queue. The start is the time of its place,
 * less the time that its job waited before it.
 */
export function waitsSince(lease: Pick<Lease, "requestedAt" | "placeAt" | "waitedMs">): number {
  return placeOf(lease) - (lease.waitedMs ?? 0);
}

/**
 * This function tells if a change of a lease is a decision. A decision is a new lease, a new state, a new loan or the
 * return of a loan. A change of the given-back amounts is a decision too. A box acts on these changes only.
 */
function isDecision(before: Lease | undefined, after: Lease): boolean {
  if (before === undefined || before.state !== after.state) return true;
  if (before.gaveBack !== after.gaveBack) return true;
  const a = before.loan;
  const b = after.loan;
  if (a === b) return false;
  if (a === undefined || b === undefined) return true;
  return a.until !== b.until || JSON.stringify(a.amounts) !== JSON.stringify(b.amounts);
}

/**
 * This function tells if a record of the measured use changed (h289): a higher peak, or a change of the slots. A slot
 * changes only at the end of the list: a new slot, or a higher peak of the last slot. A new slot can drop old slots.
 */
function peakChanged(last: PeakRecord, next: PeakRecord): boolean {
  if (next.peak !== last.peak || next.slots.length !== last.slots.length) return true;
  // h308: a new long run after a rise above the lowered hold, and a new largest growth, are changes too.
  if (next.since !== last.since || next.growth !== last.growth) return true;
  const a = last.slots.at(-1);
  const b = next.slots.at(-1);
  return a?.start !== b?.start || a?.peak !== b?.peak;
}
