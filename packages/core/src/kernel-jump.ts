/**
 * The jump of the kernel memory in RAM within one minute. The kernel can take gigabytes of RAM back in one minute. A part
 * of the paged pool that was in the page file comes back into RAM. The size of the pools then changes a little, and the
 * available memory falls by the whole amount. No process shows this memory, so the owners do not explain the fall.
 *
 * `KernelJumps` keeps the readings of the last minute and finds the largest rise in them. The engine gives one reading
 * for each tick. The alert names the rise, its parts and the jobs that started in that minute.
 */
import { utcSeconds } from "./clock-text.ts";
import type { Lease } from "./broker.ts";
import type { SystemMemory } from "./types.ts";
import { gb } from "./units.ts";

/** The window of a jump, in ms. */
export const KERNEL_JUMP_WINDOW_MS = 60_000;

/** A tick can come a little late, so a reading just outside the window is still a start of a rise. */
const LATE_MS = 5000;

/** The most jobs that the message names. The message gives the count of the others. */
const MAX_JOBS = 5;

/** The id of the alert of a jump. */
export const KERNEL_JUMP_ID = "pool:jump";

/** One jump of the kernel memory in RAM. Each amount is in MB. */
export interface KernelJump {
  /** The time of the reading before the rise, and the time of the reading after it. */
  readonly from: number;
  readonly to: number;
  /** The rise of the kernel memory in RAM: the non-paged pool and the part of the paged pool in RAM. */
  readonly mb: number;
  /** The kernel memory in RAM after the rise. */
  readonly nowMb: number;
  /** The change of the size of the two pools. It is smaller than `mb` when a part of the paged pool came back into RAM. */
  readonly sizeMb: number;
  /** The change of the paged pool in RAM. It is `null` on a platform that does not give it. */
  readonly pagedInRamMb: number | null;
  /** The change of the available memory. A negative number is a fall. */
  readonly availableMb: number;
}

/** The count of the jumps since the start of the daemon, and the last one. */
export interface KernelJumpCount {
  readonly jumps: number;
  readonly last: KernelJump | null;
}

/** One reading of the memory at a time. */
interface Reading {
  readonly at: number;
  readonly memory: SystemMemory;
}

/** This function gives the kernel memory in RAM, in MB. Without the part of the paged pool in RAM, the paged pool counts whole. */
export function kernelInRamMb(memory: SystemMemory): number {
  return memory.kernelNonpagedMb + (memory.kernelPagedResidentMb ?? memory.kernelPagedMb);
}

/** The readings of the last minute, with the search for a jump. */
export class KernelJumps {
  #readings: Reading[] = [];

  /**
   * This function adds a reading and gives the jump that ends at it, or `null`. A jump is a rise of `limitMb` or more
   * within one minute. After a jump, the readings start again at this one, so one rise gives one jump.
   */
  observe(at: number, memory: SystemMemory, limitMb: number): KernelJump | null {
    // The clock went back, so the old readings have no place on the new time.
    if ((this.#readings.at(-1)?.at ?? at) > at) this.#readings = [];
    this.#readings = this.#readings.filter((reading) => at - reading.at <= KERNEL_JUMP_WINDOW_MS + LATE_MS);
    let low: Reading | null = null;
    // The last of the lowest readings is nearest to the rise.
    for (const reading of this.#readings) if (low === null || kernelInRamMb(reading.memory) <= kernelInRamMb(low.memory)) low = reading;
    const reading: Reading = { at, memory };
    this.#readings.push(reading);
    if (low === null || limitMb <= 0) return null;
    const mb = kernelInRamMb(memory) - kernelInRamMb(low.memory);
    if (mb < limitMb) return null;
    this.#readings = [reading];
    const before = low.memory;
    const resident = memory.kernelPagedResidentMb === undefined || before.kernelPagedResidentMb === undefined ? null : memory.kernelPagedResidentMb - before.kernelPagedResidentMb;
    return {
      from: low.at,
      to: at,
      mb,
      nowMb: kernelInRamMb(memory),
      sizeMb: memory.kernelNonpagedMb + memory.kernelPagedMb - before.kernelNonpagedMb - before.kernelPagedMb,
      pagedInRamMb: resident,
      availableMb: memory.availableMb - before.availableMb,
    };
  }

  /** This function forgets the readings, for example after a sleep of the computer. */
  clear(): void {
    this.#readings = [];
  }
}

/** This function gives the leases that started in the minute before the end of a jump, the newest first. */
export function startedInJump(jump: KernelJump, leases: readonly Lease[]): Lease[] {
  return leases
    .filter((lease) => lease.grantedAt !== null && lease.grantedAt >= jump.to - KERNEL_JUMP_WINDOW_MS && lease.grantedAt <= jump.to)
    .sort((a, b) => (b.grantedAt ?? 0) - (a.grantedAt ?? 0));
}

/** This function gives a change with its sign, for example "+365 MB" or "-1.7 GB". */
function change(mb: number): string {
  const size = Math.abs(mb);
  const text = size < 1024 ? `${Math.round(size)} MB` : gb(size);
  return `${mb < 0 ? "-" : "+"}${text}`;
}

/** This function gives the message of a jump: the rise, its parts, and the jobs that started in that minute. */
export function kernelJumpMessage(jump: KernelJump, started: readonly Lease[]): string {
  const seconds = Math.max(1, Math.round((jump.to - jump.from) / 1000));
  const parts = [
    `The kernel memory in RAM rose ${gb(jump.mb)} in ${seconds} s, to ${gb(jump.nowMb)}, at ${utcSeconds(jump.to)}.`,
    `The available memory changed ${change(jump.availableMb)}, and the size of the pools changed ${change(jump.sizeMb)}.`,
  ];
  // The part of the rise that the size does not explain was in the page file before.
  const back = jump.pagedInRamMb === null ? 0 : Math.min(jump.pagedInRamMb, jump.mb - jump.sizeMb);
  if (back >= 1) parts.push(`About ${change(back).slice(1)} of the paged pool came back into RAM from the page file.`);
  const named = started.slice(0, MAX_JOBS).map((lease) => `${lease.job} (${lease.holder})`);
  const rest = started.length - named.length;
  parts.push(started.length === 0 ? "No job with a lease started in that minute." : `Jobs that started in that minute: ${named.join(", ")}${rest > 0 ? ` and ${rest} more` : ""}.`);
  return parts.join(" ");
}
