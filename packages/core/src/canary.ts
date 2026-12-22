/**
 * The rules of the canary lease (H336): a small lease that goes through each broker level each minute.
 *
 * The canary asks for 16 MB, waits for the grant, sends the first heartbeat and releases the lease. The time of each step
 * has a target. After the release, the canary compares the book of the level with the machine. A lease that no process and
 * no heartbeat holds is an unheld lease: the book counts its memory, and no job uses it.
 *
 * This module has the rules with no I/O. The daemon makes the calls and records the telemetry.
 */
import type { Lease } from "./broker.ts";

/** The holder of each canary lease. The reports of the history leave out the leases of this holder. */
export const CANARY_HOLDER = "headroom:canary";
/** The name of the job of each canary lease. */
export const CANARY_JOB = "headroom canary";
/** The memory of a canary lease, in MB. */
export const CANARY_MB = 16;
/** The time between two rounds of the canary, in ms. */
export const CANARY_EVERY_MS = 60_000;
/** The heartbeat limit of a canary lease, in ms. The broker ends a canary lease whose daemon stopped after this time. */
export const CANARY_TTL_MS = 90_000;
/** The time with no heartbeat after which a lease with no process is unheld, in ms. It is the default heartbeat limit of a lease. */
export const CANARY_QUIET_MS: number = 5 * 60_000;
/**
 * The set time of the canary: it finds each lease with no holder inside this time after the last sign of the holder. The
 * two rounds are the round that comes after the quiet time, and one round that a slow round took away.
 */
export const CANARY_FIND_MS: number = CANARY_QUIET_MS + 2 * CANARY_EVERY_MS;

/** The steps of a canary lease, in their order. */
export const CANARY_STEPS = ["claim", "grant", "start", "release"] as const;
/** A step of a canary lease. */
export type CanaryStep = (typeof CANARY_STEPS)[number];

/** The target of each step in ms. A step above its target makes the round slow. The grant has the wait of a full queue. */
export const CANARY_TARGETS_MS: Readonly<Record<CanaryStep, number>> = { claim: 1000, grant: 10_000, start: 1000, release: 1000 };

/**
 * The result of a round at one level.
 *
 * - `ok`: each step ended in its target.
 * - `slow`: each step ended, and one or more of them ran past the target.
 * - `waiting`: the queue gave no grant inside the target of the grant. The canary took its request back.
 * - `held`: a call got no answer, or the lease was still in the book after its release. Its memory counts as held, not as free.
 */
export type CanaryOutcome = "ok" | "slow" | "waiting" | "held";

/** The cause of an unheld lease: its process ended, or no heartbeat came. */
export type UnheldCause = "process-ended" | "no-heartbeat";

/** A granted lease in the book with no holder on the machine. */
export interface UnheldLease {
  readonly leaseId: string;
  readonly holder: string;
  readonly job: string;
  readonly memoryMb: number;
  readonly cause: UnheldCause;
  /** The time of the last heartbeat of the lease. */
  readonly lastSignAt: number;
}

/** The facts of the machine for `unheldLeases`. */
export interface MachineFacts {
  readonly now: number;
  /** This function tells if a process of the machine runs. Without it, a lease with a process is not compared: the machine is another one. */
  readonly isAlive?: ((pid: number) => boolean) | undefined;
  /** The default is `CANARY_QUIET_MS`. */
  readonly quietMs?: number | undefined;
}

/** This function gives the granted leases of a book that have no holder on the machine, in the order of the book. */
export function unheldLeases(leases: readonly Lease[], machine: MachineFacts): UnheldLease[] {
  const quietMs = machine.quietMs ?? CANARY_QUIET_MS;
  const unheld: UnheldLease[] = [];
  for (const lease of leases) {
    if (lease.state !== "granted") continue;
    const cause = causeOf(lease, machine, quietMs);
    if (cause === null) continue;
    unheld.push({ leaseId: lease.id, holder: lease.holder, job: lease.job, memoryMb: lease.amounts["memory"] ?? 0, cause, lastSignAt: lease.heartbeatAt });
  }
  return unheld;
}

/** This function tells why a lease has no holder, or gives `null`. */
function causeOf(lease: Lease, machine: MachineFacts, quietMs: number): UnheldCause | null {
  if (lease.pid !== null) return machine.isAlive === undefined || machine.isAlive(lease.pid) ? null : "process-ended";
  return machine.now - lease.heartbeatAt > quietMs ? "no-heartbeat" : null;
}

/** This function gives the steps whose time is above the target, in their order. */
export function slowSteps(times: Readonly<Partial<Record<CanaryStep, number>>>, targets: Readonly<Record<CanaryStep, number>> = CANARY_TARGETS_MS): CanaryStep[] {
  return CANARY_STEPS.filter((step) => (times[step] ?? 0) > targets[step]);
}
