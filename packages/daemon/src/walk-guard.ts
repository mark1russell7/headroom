/**
 * The guard of the tree walks of `headroom worktree` (h245).
 *
 * A walk of all the worktrees reads many files. On 2026-11-08 and two times on 2026-12-01, such a walk filled the file
 * cache of Windows, and the available memory fell under 1 GB. A run under `headroom run --slot files` had the same
 * result, because the walk is in the command itself. Thus each subcommand that walks the trees takes the guard itself:
 *
 * - First, the walk waits while a memory hold is on: while the available memory is under the hold line (`--min-free-mem`,
 *   2 GB by default).
 * - Then it asks the daemon for a lease with the slot `files`, so one walk of many files runs at a time. A walk in a job
 *   of `headroom run` whose lease has the slot uses that lease.
 * - A hold is also on while the non-paged pool is above its warning level (H264, `poolMb` of the alert limits). Each git
 *   command of a walk can add to that pool, and only a reboot gives a leak back.
 * - During the walk, the gate waits again before each main checkout, each tree and each orphan while a hold is on.
 * - When a wait is longer than `--wait` (30 minutes by default), the walk stops before it changes a file.
 *
 * With no daemon, the walk takes no lease, but it still waits for the end of a hold.
 */

import { withErrorKind } from "@mark1russell7/otel-ts/error-kind";
import { trace } from "@opentelemetry/api";
import { WAIT_ENDED_REASON, type Lease, type PoolLevel } from "@headroom/core";
import { waitForGrant, type Connection } from "./client.ts";

/** The slot of the jobs that read many files. A slot is a lock of 1 unless `headroom pool files <capacity>` sets more. */
export const WALK_SLOT = "files";

/** The memory of the lease of a walk, in MB: the process of the walk and a part of the file cache that it fills. */
export const WALK_LEASE_MB = 600;

/** The longest wait of a walk for the end of a hold or for its lease, when the command gives no `--wait`: 30 minutes. */
export const WALK_WAIT_MS: number = 30 * 60_000;

/** The time between two reads of the memory while a hold is on: 10 seconds. */
export const HOLD_CHECK_MS = 10_000;

/** The error of a walk that waited longer than its wait for the end of a hold or for its lease. The walk changed nothing. */
export class WalkHeldError extends Error {
  override readonly name = "WalkHeldError";
  constructor(message: string) {
    super(message);
    withErrorKind(this, "busy");
  }
}

/** The options of the guard of one walk. */
export interface WalkGuardOptions {
  /** The command, for the messages, for example `headroom worktree list`. */
  readonly command: string;
  /** The name of the job of the lease, for example `worktree list`. */
  readonly job: string;
  /** The connection to the daemon, or `null` when no daemon runs. */
  readonly connection: Connection | null;
  /** This function gives the holder of the lease. */
  readonly holder: () => Promise<string>;
  /** This function gives the available memory in MB, or `null` when it cannot read it. `null` is no hold. */
  readonly memory: () => number | null;
  /**
   * This function gives the non-paged pool and its warning level (H264), or `null` when it cannot read them. `null` is no
   * hold. A warning level of 0 is no hold too.
   */
  readonly pool?: (() => PoolLevel | null) | undefined;
  /** The hold line: while less memory than this is available, a hold is on. 0 turns the wait off, also the wait for the pool. */
  readonly minFreeMb: number;
  /** The longest wait for the end of a hold or for the lease, in ms. */
  readonly waitMs: number;
  /** The lease of the job of `headroom run` that runs this command (`HEADROOM_LEASE`), or `undefined`. */
  readonly outerLease?: string | undefined;
  /** This function writes one line for the reader. */
  readonly say: (line: string) => void;
  /** The process that holds the lease. The default is this process. */
  readonly pid?: number | undefined;
  /** The folder of the job. The default is the current folder. */
  readonly folder?: string | undefined;
  /** This function waits. The tests replace it. */
  readonly sleep?: ((ms: number) => Promise<void>) | undefined;
  /** This function gives the time. The tests replace it. */
  readonly now?: (() => number) | undefined;
}

/** The guard of one walk. */
export interface WalkGuard {
  /** The ID of the lease that holds the slot, or `null` with no daemon. */
  readonly lease: string | null;
  /** True when the lease is the lease of an outer `headroom run`. The guard then does not release it. */
  readonly outer: boolean;
  /** This function waits while a hold is on. It throws `WalkHeldError` when the hold is longer than the wait. */
  gate(): Promise<void>;
  /** This function ends the lease of the guard. It does nothing for an outer lease or with no lease. */
  release(reason: string): Promise<void>;
}

/** This function gives the text of an amount of memory, for example `1.4 GB` or `800 MB`. */
function memoryText(mb: number): string {
  return mb >= 1024 ? `${(mb / 1024).toFixed(1)} GB` : `${Math.round(mb)} MB`;
}

/** The cause of a hold: too little available memory, or a non-paged pool above its warning level (H264). */
export type HoldCause = "memory" | "pool";

/** This function gives the hold that is on, with the text of its reading and its limit, or `null` for no hold. */
function holdOf(options: WalkGuardOptions): { cause: HoldCause; reading: string; limit: string } | null {
  const available = options.memory();
  if (available !== null && available < options.minFreeMb) {
    return { cause: "memory", reading: `${memoryText(available)} available`, limit: `the hold line of ${memoryText(options.minFreeMb)}` };
  }
  const pool = options.pool?.() ?? null;
  if (pool === null || pool.alertMb <= 0 || pool.usedMb <= pool.alertMb) return null;
  return { cause: "pool", reading: memoryText(pool.usedMb), limit: `its alert level of ${memoryText(pool.alertMb)}` };
}

/**
 * This function waits while a hold is on. A hold is on while less memory than the hold line is available. It is also on
 * while the non-paged pool is above its warning level (H264). It throws `WalkHeldError` when the hold does not end in `waitMs`. A read that fails is no
 * hold. It writes one line for each cause.
 */
export async function waitForHoldEnd(options: WalkGuardOptions): Promise<void> {
  if (options.minFreeMb <= 0) return;
  const now = options.now ?? Date.now;
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((done) => setTimeout(done, ms)));
  const deadline = now() + options.waitMs;
  const said = new Set<HoldCause>();
  // no-raw-loop: one walk waits for the end of a hold (ends at waitMs)
  for (let hold = holdOf(options); hold !== null; hold = holdOf(options)) {
    const left = deadline - now();
    if (left <= 0) {
      const minutes = Math.round(options.waitMs / 60_000);
      throw new WalkHeldError(
        hold.cause === "memory"
          ? `${options.command}: the memory hold did not end in ${minutes} minutes (${hold.reading}, the hold line is ${memoryText(options.minFreeMb)}). The walk stopped before the next folder.`
          : `${options.command}: the non-paged pool did not go under its alert level in ${minutes} minutes (${hold.reading}, over ${hold.limit}). The walk stopped before the next folder. A reboot empties the pool. --min-free-mem 0 turns the waits off.`,
      );
    }
    if (!said.has(hold.cause)) {
      options.say(
        hold.cause === "memory"
          ? `${options.command}: a memory hold is on: ${hold.reading}, under ${hold.limit}. The walk waits.`
          : `${options.command}: the non-paged pool is ${hold.reading}, over ${hold.limit}. The walk waits.`,
      );
      // The span of the command records each pause with its cause.
      trace.getActiveSpan()?.addEvent("headroom.walk.held", { "headroom.walk.hold": hold.cause });
      said.add(hold.cause);
    }
    await sleep(Math.min(HOLD_CHECK_MS, left));
  }
}

/** This function tells if a lease of the status holds the slot of a walk and is granted. */
function holdsSlot(lease: Lease | undefined): boolean {
  return lease !== undefined && lease.state === "granted" && (lease.amounts[WALK_SLOT] ?? 0) >= 1;
}

/**
 * This function takes the guard of a walk. It waits for the end of a hold, then for a lease with the slot `files`. It throws
 * `WalkHeldError` when a wait is longer than `waitMs`. The caller then stops before the walk.
 */
export async function takeWalkGuard(options: WalkGuardOptions): Promise<WalkGuard> {
  const now = options.now ?? Date.now;
  const gate = (): Promise<void> => waitForHoldEnd(options);
  await gate();
  const connection = options.connection;
  if (connection === null) {
    options.say(`${options.command}: the daemon does not run, so the walk runs without the slot "${WALK_SLOT}".`);
    return { lease: null, outer: false, gate, release: async () => undefined };
  }
  if (options.outerLease !== undefined) {
    const status = await connection.call<{ leases?: readonly Lease[] }>(["resources", "status"], {}).catch(() => null);
    if (holdsSlot(status?.leases?.find((lease) => lease.id === options.outerLease))) {
      return { lease: options.outerLease, outer: true, gate, release: async () => undefined };
    }
  }
  const request = {
    holder: await options.holder(),
    job: options.job,
    amounts: { memory: WALK_LEASE_MB, [WALK_SLOT]: 1 },
    pid: options.pid ?? process.pid,
    folder: options.folder ?? process.cwd(),
  };
  const first = await connection.call<Lease>(["resources", "lease"], request);
  const { lease, connection: latest } = await waitForGrant(connection, first, now() + options.waitMs, () => false, options.say);
  if (lease.state === "waiting") {
    await latest.call(["resources", "release"], { id: lease.id, reason: WAIT_ENDED_REASON }).catch(() => undefined);
    throw new WalkHeldError(`${options.command}: the lease with the slot "${WALK_SLOT}" waited too long (${lease.reason ?? "no room"}). The walk stopped, and it changed nothing.`);
  }
  if (lease.state !== "granted") {
    throw new WalkHeldError(`${options.command}: the lease with the slot "${WALK_SLOT}" ended before its grant (${lease.reason ?? "no reason"}). The walk stopped, and it changed nothing.`);
  }
  return {
    lease: lease.id,
    outer: false,
    gate,
    release: async (reason) => {
      await latest.call(["resources", "release"], { id: lease.id, reason }).catch(() => undefined);
    },
  };
}
