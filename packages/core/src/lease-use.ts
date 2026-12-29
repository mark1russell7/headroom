/**
 * The use of each granted lease against its stated memory (H62).
 *
 * - The stated memory of a lease is its amount of the id `memory`, for example `--mem 500`.
 * - The measured use is the memory of its job at the last read. The peak is the largest measured use since the grant. A
 *   restart of the daemon keeps each peak (h289).
 * - A lease is over when its peak is at least `overMinMb` above its stated memory, and `overFactor` times it or more. The
 *   default factor of 1 leaves the decision to `overMinMb`. A large job and a small job that are 1 GB above their amounts
 *   take the same room from the others.
 * - The free memory for new leases counts the use of each lease, also above its amount (H187). Thus an over lease does not
 *   make the broker grant memory that is not there. The finding tells the holder that its amount is wrong.
 * - A lease is oversized when its job uses far less than the lease states for a long time (`oversized.ts`).
 * - The hold of a lease is the part of the memory that the grant check counts for it (h308). After 30 minutes of measures,
 *   it follows the measured use, below the stated memory. The over finding reads the stated memory, not the hold.
 */

import type { Lease } from "./broker.ts";
import type { Oversized } from "./oversized.ts";
import { diskSize } from "./units.ts";

/** The id of the memory in the amounts of a lease. */
const MEMORY = "memory";

/** The limits of the over finding: two fields of the alert rules. */
export interface OverRules {
  /** A lease with a peak of this many times its stated memory or more is over. The default is 1. */
  readonly overFactor: number;
  /** The peak of an over lease is at least this many MB above its stated memory. The default is 1024. */
  readonly overMinMb: number;
}

/** The use of one granted lease with a memory amount. */
export interface LeaseUse {
  readonly id: string;
  readonly holder: string;
  readonly job: string;
  /** The process of the lease, or `null` for a lease with no process. A daemon of an older version gives none. */
  readonly pid?: number | null;
  /** The memory amount of the lease, in MB. */
  readonly statedMb: number;
  /** The memory of the job at the last read, in MB, or `null` when the read does not measure the job. */
  readonly usedMb: number | null;
  /** The largest measured use since the grant, in MB, or `null` before the first measure. */
  readonly peakMb: number | null;
  /** The peak divided by the stated memory, with 1 decimal, or `null` with no peak or no stated memory. */
  readonly times: number | null;
  /** True when the peak is `overFactor` times the stated memory or more, and at least `overMinMb` above it. */
  readonly over: boolean;
  /** The names of the containers that count for the lease (H62). A lease with no container has none. */
  readonly containers?: readonly string[];
  /**
   * The hold of the memory of the lease in the grant check, in MB (h308). It is the stated memory, or the lowered hold of
   * a long lease. A daemon of an older version gives none.
   */
  readonly heldMb?: number;
  /** The state of a lease that uses far less than it states for a long time. Another lease has none. */
  readonly oversized?: Oversized;
}

/** The use of one lease at one time, from the store. */
export interface LeaseUseRow {
  readonly at: number;
  readonly lease: string;
  readonly holder: string;
  readonly job: string;
  /** The memory amount of the lease, in MB. */
  readonly grantedMb: number;
  /** The measured memory of its job, in MB. */
  readonly usedMb: number;
}

/** The rows of the use of the leases, and the size of their table. */
export interface LeaseUseRows {
  /** The rows of the window, the newest first. */
  readonly rows: readonly LeaseUseRow[];
  readonly table: LeaseUseTable;
}

/** The size of the table of the use of the leases. */
export interface LeaseUseTable {
  readonly rows: number;
  /** The bytes of the pages of the table, or `null` when this SQLite does not give them. */
  readonly bytes: number | null;
  /** The bytes that `leaseUseBytes` gives for this count of rows. */
  readonly lawBytes: number;
}

/** The bytes of one row of the table of the use of the leases, with its part of the pages. A test fits it on a real store. */
export const LEASE_USE_ROW_BYTES = 57;

/**
 * This function gives the size of the table of the use of the leases, in bytes. It is a law over the count of the leases.
 * Each held lease adds one row for each minute, and each ended lease adds at most one last row. `held` is the mean count
 * of the leases that run at one time. `ended` is the count of the leases that end in the kept time.
 */
export function leaseUseBytes(held: number, ended: number, keptMs: number, everyMs = 60_000): number {
  return LEASE_USE_ROW_BYTES * ((held * keptMs) / everyMs + ended);
}

/** This function tells if a peak is far above the stated memory. A stated memory of 0 is over at a peak of `overMinMb`. */
export function isOver(statedMb: number, peakMb: number | null, rules: OverRules): boolean {
  if (peakMb === null || !Number.isFinite(peakMb)) return false;
  return peakMb >= rules.overFactor * statedMb && peakMb - statedMb >= rules.overMinMb;
}

/**
 * This function gives the use of a lease, or `null` for a lease that is not granted or has no memory amount. The peak is
 * at least the use at this time. `containers` are the names of the containers that count for the lease. `heldMb` is the
 * hold of the lease in the grant check (h308), or `null` with no read.
 */
export function leaseUse(
  lease: Lease,
  usedMb: number | null,
  peakMb: number | null,
  rules: OverRules,
  containers: readonly string[] = [],
  heldMb: number | null = null,
): LeaseUse | null {
  const statedMb = lease.amounts[MEMORY];
  if (lease.state !== "granted" || statedMb === undefined) return null;
  const peak = peakMb === null && usedMb === null ? null : Math.max(peakMb ?? 0, usedMb ?? 0);
  const times = peak === null || statedMb <= 0 ? null : Math.round((peak / statedMb) * 10) / 10;
  return {
    id: lease.id,
    holder: lease.holder,
    job: lease.job,
    pid: lease.pid,
    statedMb,
    usedMb: usedMb === null ? null : Math.round(usedMb),
    peakMb: peak === null ? null : Math.round(peak),
    times,
    over: isOver(statedMb, peak, rules),
    ...(containers.length === 0 ? {} : { containers }),
    ...(heldMb === null ? {} : { heldMb: Math.round(heldMb) }),
  };
}

/** The count of leases that the text of the over alert names. The rest is a count. */
const NAMED = 3;

/**
 * This function gives the text of the over alert: the leases above their stated memory, the largest excess first. The
 * size of the alert is the sum of the excess. `sessions` are the holders of the leases, so a reader can route the alert.
 */
export function overText(uses: readonly LeaseUse[]): { readonly subject: string; readonly mb: number; readonly message: string; readonly sessions: readonly string[] } {
  const over = uses.filter((use) => use.over).sort((a, b) => excess(b) - excess(a));
  const named = over.slice(0, NAMED).map((use) => {
    const times = use.times === null ? "" : `, ${use.times} times its amount`;
    const count = use.containers?.length ?? 0;
    const containers = count === 0 ? "" : ` Its use holds ${count === 1 ? "the container" : "the containers"} ${use.containers?.join(", ") ?? ""}.`;
    return ` The lease ${use.job} of ${use.holder}${placeText(use)} states ${diskSize(use.statedMb)} and used up to ${diskSize(use.peakMb ?? 0)}${times}.${containers}`;
  });
  const more = over.length > NAMED ? ` ${over.length - NAMED} more leases are over.` : "";
  const first = over.length === 1 ? "A lease uses more memory than it states." : `${over.length} leases use more memory than they state.`;
  return {
    subject: over.length === 1 ? (over[0]?.job ?? "lease") : "leases",
    mb: Math.round(over.reduce((sum, use) => sum + excess(use), 0)),
    message: `${first}${named.join("")}${more} The free memory for new leases counts this use. Give the job a larger --mem, or --mem auto.`,
    sessions: [...new Set(over.map((use) => use.holder))],
  };
}

/** This function gives the lease and the process of a use for a text: ` (lease 1a2b3c4d, pid 4321)`. */
function placeText(use: LeaseUse): string {
  const pid = use.pid === undefined || use.pid === null ? "" : `, pid ${use.pid}`;
  return ` (lease ${use.id.slice(0, 8)}${pid})`;
}

/** A use at this time that is less than this many MB above its stated memory gets no name in the memory alert. */
const NAMED_EXCESS_MB = 256;

/**
 * This function gives the sentence of the memory alert with the leases that use more than they state at this time, the
 * largest excess first. It gives an empty text when no lease does. It reads the use at this time, not the peak, because
 * the alert tells who holds the missing memory.
 */
export function overNowText(uses: readonly LeaseUse[]): string {
  const now = uses
    .map((use) => ({ use, mb: (use.usedMb ?? 0) - use.statedMb }))
    .filter((each) => each.mb >= NAMED_EXCESS_MB)
    .sort((a, b) => b.mb - a.mb);
  if (now.length === 0) return "";
  const named = now
    .slice(0, NAMED)
    .map(({ use }) => `${use.job} of ${use.holder}${placeText(use)} uses ${diskSize(use.usedMb ?? 0)} and states ${diskSize(use.statedMb)}`);
  const more = now.length > NAMED ? `, and ${now.length - NAMED} more` : "";
  return `. Over their leases: ${named.join("; ")}${more}`;
}

/** One holder gets at most one notice about the same lease in this time. */
export const OVER_NOTICE_EVERY_MS: number = 30 * 60_000;

/** This function gives the notice to the holder of a lease that is over. */
export function overNoticeText(use: LeaseUse): string {
  return `headroom: your job ${use.job}${placeText(use)} states ${diskSize(use.statedMb)} and used up to ${diskSize(use.peakMb ?? 0)}. The other sessions have less room than the leases show. Give the job a larger --mem at its next start, or --mem auto. headroom does not stop it.`;
}

/** This function gives the MB of a lease above its stated memory. */
function excess(use: LeaseUse): number {
  return Math.max(0, (use.peakMb ?? 0) - use.statedMb);
}

/** This function gives the result of a read of the table `dbstat`, or `null` for a SQLite with no such table. Each other error goes to the caller. */
export function bytesOfTable(read: () => number): number | null {
  try {
    return read();
  } catch (error) {
    if (error instanceof Error && error.message.includes("no such table: dbstat")) return null;
    throw error;
  }
}
