/**
 * The state `oversized` of a granted lease: its job uses far less memory than the lease states, for a long time.
 *
 * On 2026-12-29, two jobs held leases of 2.7 GB for more than four hours after their results, and each used
 * approximately 480 MB. The peak of a job stays high after its work ends, so the state reads the use at each time.
 *
 * - A read is small when the use is at most `OVERSIZED_PART` of the stated memory, and at least `OVERSIZED_MIN_MB` below it.
 * - A lease is oversized after `OVERSIZED_AFTER_MS` of small reads in a line. Its age starts at the first of them.
 * - One read above the limit ends the state at once. A gap of more than `OVERSIZED_GAP_MS` between two reads starts the
 *   time again, because nobody knows the use in the gap.
 *
 * The state is a reading. It stops no job, and it changes no lease: the holder or the owner does that.
 */

/** The largest part of the stated memory that a small read uses. */
export const OVERSIZED_PART = 0.5;
/** The least memory that a small read leaves without use, in MB. */
export const OVERSIZED_MIN_MB = 1024;
/** The time of small reads in a line that makes a lease oversized. */
export const OVERSIZED_AFTER_MS: number = 30 * 60_000;
/** The longest time between two reads of one line. The use has a row each minute, so a restart of the daemon fits in it. */
export const OVERSIZED_GAP_MS: number = 5 * 60_000;

/** The state of an oversized lease. */
export interface Oversized {
  /** The time of the first small read of the line. */
  readonly since: number;
  /** The time from `since` to the last read, in ms. */
  readonly ageMs: number;
  /** The stated memory with no use at the last read, in MB. */
  readonly unusedMb: number;
}

/** The start or the end of the state of one lease. */
export interface OversizedChange extends Oversized {
  readonly change: "started" | "ended";
  readonly lease: string;
  readonly statedMb: number;
  readonly usedMb: number;
}

/** The change of the state of a lease, with the names of the lease. An unknown lease has no names. */
export interface OversizedEvent extends OversizedChange {
  readonly holder: string | null;
  readonly job: string | null;
}

/** One read of the memory of a lease. */
export interface SizeRead {
  readonly statedMb: number;
  readonly usedMb: number;
}

/** The line of small reads of one lease. */
interface Line extends SizeRead {
  readonly since: number;
  readonly at: number;
}

/** This function tells if a lease uses far less than it states at one read. */
export function isSmallUse({ statedMb, usedMb }: SizeRead): boolean {
  return usedMb <= statedMb * OVERSIZED_PART && statedMb - usedMb >= OVERSIZED_MIN_MB;
}

/** The lines of small reads of the granted leases, by the ID of the lease. */
export class OversizedLeases {
  readonly #lines = new Map<string, Line>();

  /**
   * This function takes one read of the granted leases, and gives the states that started or ended with it. A lease that is
   * not in the read has no measure at this time, so its line waits. `granted` tells which leases still hold their memory.
   */
  read(at: number, reads: ReadonlyMap<string, SizeRead>, granted: (lease: string) => boolean): OversizedChange[] {
    const changes: OversizedChange[] = [];
    for (const [lease, line] of this.#lines) {
      const next = reads.get(lease);
      if (granted(lease) && at - line.at <= OVERSIZED_GAP_MS && (next === undefined || isSmallUse(next))) continue;
      this.#lines.delete(lease);
      const state = stateOf(line);
      if (state !== null) changes.push({ change: "ended", lease, statedMb: line.statedMb, usedMb: next?.usedMb ?? line.usedMb, ...state });
    }
    for (const [lease, read] of reads) {
      if (!isSmallUse(read)) continue;
      const before = this.#lines.get(lease);
      const line: Line = { ...read, since: before?.since ?? at, at };
      this.#lines.set(lease, line);
      const state = stateOf(line);
      if (state !== null && (before === undefined || stateOf(before) === null)) changes.push({ change: "started", lease, ...read, ...state });
    }
    return changes;
  }

  /** This function gives the state of a lease, or `null` for a lease that is not oversized. */
  of(lease: string): Oversized | null {
    const line = this.#lines.get(lease);
    return line === undefined ? null : stateOf(line);
  }
}

/** This function gives the state of a line of small reads, or `null` before the full time. */
function stateOf(line: Line): Oversized | null {
  const ageMs = line.at - line.since;
  return ageMs < OVERSIZED_AFTER_MS ? null : { since: line.since, ageMs, unusedMb: Math.round(line.statedMb - line.usedMb) };
}
