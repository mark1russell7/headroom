/**
 * The lines of `headroom status` and `headroom config` for the settings with no default (H57). These functions are in this
 * file because `cli.ts` starts its command at each import, so a test cannot import it.
 */

import { conditionsText, diskSize, driveNotes, driveSize, elapsedText, NO_GRID_WAIT, NO_NIGHT_WAIT, NO_USAGE_FILE_WAIT, spreadText, unmetText, type DiskStatus, type Lease, type LeaseDraw, type Leaseless, type LeaseUse, type MemoryPressure, type SystemMemory } from "@headroom/core";
import { loanText } from "./loan.ts";

/** The command that sets the registry of the roles, as an instruction. */
export const SET_ROLES_FILE = "Set it with: headroom config roles-file <path>";

/** The reasons of the leases that wait for a setting: the usage file, the quiet hours and the grid file. */
const SETTING_WAITS: ReadonlySet<string | null> = new Set([NO_USAGE_FILE_WAIT, NO_NIGHT_WAIT, NO_GRID_WAIT]);

/**
 * This function gives one `Problem:` line for each job that waits for a setting with no value. No change of the computer
 * starts such a job. Only the setting starts it.
 */
export function problemLines(leases: readonly Lease[]): string[] {
  return leases.flatMap((lease) => (lease.state === "waiting" && SETTING_WAITS.has(lease.reason) ? [`Problem: ${lease.job} ${lease.reason}`] : []));
}

/** A smaller loss of a drive than this, in MB or in MB an hour, has no text in `headroom status`. */
const DROP_SHOWN_MB = 1024;

/**
 * This function gives the loss of a drive for `headroom status`, or "" for a small loss. A rate appears only when each part
 * of the last hour lost space, and it has its spread. Else the text gives only the amount and its time. Thus a reader does
 * not calculate a time to full from space that comes back. A daemon of an older version gives no spread and no amount.
 */
export function diskDropText(disk: DropFacts): string {
  const text = dropText(disk);
  return text === null ? "" : ` (${text})`;
}

/** The fields of a drive that the text of its loss reads. */
type DropFacts = Pick<DiskStatus, "dropMbPerHour"> & Partial<Pick<DiskStatus, "dropSpread" | "droppedMb" | "windowMinutes">>;

/** This function gives the text of `diskDropText` with no brackets, or `null` for a small loss. */
function dropText(disk: DropFacts): string | null {
  const spread = disk.dropSpread ?? null;
  if (spread !== null && spread.low > 0 && disk.dropMbPerHour >= DROP_SHOWN_MB) {
    return `${driveSize(disk.dropMbPerHour)} less each hour, ${spreadText(spread.low, spread.high, driveSize)} over the parts of the last hour`;
  }
  const lost = disk.droppedMb ?? 0;
  return lost >= DROP_SHOWN_MB ? `${driveSize(lost)} less than ${disk.windowMinutes ?? 0} minutes ago` : null;
}

/**
 * This function gives the row of one lease in `headroom status`. It shows the conditions of the lease (H31), and the reason of
 * a wait. A granted lease that runs without one of its conditions says so. A granted lease shows its memory use (H62), and
 * its loan with the time to the end of the loan (H219).
 */
export function leaseRow(lease: Lease, amounts: string, gpu: string | null, use: string | null = null, now: number = Date.now()): string {
  const conditions = conditionsText(lease.conditions);
  const note = (lease.unmet?.until === null ? unmetText(lease.unmet) : null) ?? lease.reason;
  const loan = loanText(lease, now);
  return `  ${lease.state.padEnd(8)} ${lease.holder.padEnd(14)} ${lease.job.slice(0, 40).padEnd(40)} ${amounts}${use === null ? "" : `  ${use}`}${loan === null ? "" : `  ${loan}`}${conditions === null ? "" : `  [${conditions}]`}${lease.item === undefined ? "" : `  {${lease.item}}`}${gpu === null ? "" : `  ${gpu}`}${note ? `  (${note})` : ""}`;
}

/**
 * This function gives the parts of the grant of an inner lease for its row (h321), for example "draws 900 MB: 600 MB
 * from its outer leases, 300 MB free, 0 MB lent". It gives `null` for a lease with no grant inside a tree.
 */
export function drawText(draw: LeaseDraw | null): string | null {
  if (draw === null) return null;
  const total = draw.chainMb + draw.freeMb + draw.lentMb;
  return `draws ${diskSize(total)}: ${diskSize(draw.chainMb)} from its outer leases, ${diskSize(draw.freeMb)} free, ${diskSize(draw.lentMb)} lent`;
}

/** The most jobs that the line of the processes with no lease names. */
const LEASELESS_JOBS_SHOWN = 3;

/**
 * This function gives the line of the job processes that run after the end of their lease, for example "No lease: 4 job
 * processes use 540 MB after the end of the lease: vitest related of worker-24 (4a4fb407, 4 processes, 540 MB)". It
 * gives `null` with no such process, and for a daemon of an older version.
 */
export function leaselessLine(leaseless: Leaseless | undefined): string | null {
  if (leaseless === undefined || leaseless.processes === 0) return null;
  const count = (processes: number): string => (processes === 1 ? "1 process" : `${processes} processes`);
  const jobs = leaseless.jobs.slice(0, LEASELESS_JOBS_SHOWN).map((job) => `${job.job.slice(0, 40)} of ${job.holder} (${job.lease.slice(0, 8)}, ${count(job.processes)}, ${diskSize(job.mb)})`);
  const more = leaseless.jobs.length - jobs.length;
  const rest = more <= 0 ? "" : `, and ${more} more`;
  const verb = leaseless.processes === 1 ? "1 job process uses" : `${leaseless.processes} job processes use`;
  return `No lease: ${verb} ${diskSize(leaseless.mb)} after the end of ${leaseless.jobs.length === 1 ? "the lease" : "their leases"}: ${jobs.join(", ")}${rest}.`;
}

/** This function puts the row of a lease at its depth in the tree of leases (h321). The row of an inner lease starts with "└". */
export function treeRow(row: string, depth: number): string {
  if (depth <= 0) return row;
  const indent = /^ */.exec(row)?.[0] ?? "";
  return `${indent}${"  ".repeat(depth - 1)}└ ${row.slice(indent.length)}`;
}

/**
 * This function gives the memory use of a granted lease for its row (H62), for example "uses 1.2 GB, peak 3.0 GB, over:
 * 6.1 times its amount". A long lease with a hold below its stated memory also gives its hold (h308), for example "holds
 * 764 MB of 2.3 GB". A lease that uses far less than it states for a long time gives that state and its age. It gives `null` with no use, for example from a daemon of an older version.
 */
export function leaseUseText(use: LeaseUse | undefined): string | null {
  if (use === undefined || (use.usedMb === null && use.peakMb === null)) return null;
  const count = use.containers?.length ?? 0;
  const counted = count === 0 ? "" : ` with ${count} ${count === 1 ? "container" : "containers"}`;
  const parts = [use.usedMb === null ? "no measure now" : `uses ${diskSize(use.usedMb)}${counted}`];
  if (use.peakMb !== null) parts.push(`peak ${diskSize(use.peakMb)}`);
  if (use.heldMb !== undefined && use.heldMb < use.statedMb) parts.push(`holds ${diskSize(use.heldMb)} of ${diskSize(use.statedMb)}`);
  if (use.oversized !== undefined) parts.push(`oversized for ${elapsedText(use.oversized.ageMs)}: ${diskSize(use.oversized.unusedMb)} with no use`);
  const text = parts.join(", ");
  return use.over ? `${text}, over: ${use.times ?? "many"} times its amount` : text;
}

/** This function gives the line of the setting `usageFile` for `headroom config`. */
export function usageFileLine(file: string | null): string {
  return file === null ? "usage-file: not set. A job with the condition usage<N waits. Set it with: headroom config usage-file <path>" : `usage-file: ${file}. The condition usage<N reads it.`;
}

/** This function tells that a cgroup gives the memory, for example in a container, or gives an empty text. */
export function memoryLimitText(limitedBy: string | undefined): string {
  return limitedBy === undefined ? "" : ` The limit is of the cgroup ${limitedBy}, not of the computer.`;
}

/**
 * This function gives the memory stalls of Linux (PSI, H268) as the end of the `Memory:` line, or an empty text with no
 * reading. A stall is an effect of a shortage. A level of free memory is not an effect (H279).
 */
export function memoryStallsText(pressure: MemoryPressure | undefined): string {
  if (pressure === undefined) return "";
  return (
    ` Stalls: ${pressure.someAvg10} % of the last 10 s (all tasks ${pressure.fullAvg10} %),` +
    ` ${pressure.someAvg60} % of the last minute (all tasks ${pressure.fullAvg60} %).`
  );
}

/**
 * This function gives the `Kernel pools:` line of `headroom status`. The kernel cache of Linux (`SReclaimable`) is
 * information only. The kernel frees it when memory is low, so it is not a pool.
 */
export function kernelPoolsLine(memory: Pick<SystemMemory, "kernelNonpagedMb" | "kernelPagedMb" | "kernelCacheMb">, mb: (value: number) => string): string {
  const pools = `Kernel pools: ${mb(memory.kernelNonpagedMb)} non-paged, ${mb(memory.kernelPagedMb)} paged.`;
  if (memory.kernelCacheMb === undefined) return pools;
  return `${pools} Kernel cache: ${mb(memory.kernelCacheMb)}, which the kernel frees when memory is low (information only).`;
}

/** This function gives the line of the setting `itemsFile` for `headroom config`. */
export function itemsFileLine(file: string | null): string {
  return file === null
    ? "items-file: not set. The queue has no order by work items. Set it with: headroom config items-file <path>"
    : `items-file: ${file}. It orders the waiting leases by their work items.`;
}

/** This function gives the line of the setting `rolesFile` for `headroom config`. */
export function rolesFileLine(file: string | null): string {
  return file === null ? `roles-file: not set. The roles are unknown. ${SET_ROLES_FILE}` : `roles-file: ${file}. The owners of Docker projects and of peers come from it.`;
}

/**
 * This function gives the change of the free space of a drive for `headroom status`. A clear trend comes first, for example
 * " (400 MiB less each hour over 6 hours)". With no clear trend, the text comes from the last hour (`diskDropText()`). A
 * difference is no rate, because one build can move it. The step and the bursts of the drive come last (`driveNotes()`). A
 * daemon of an older version gives none of these.
 */
export function driveChange(disk: Partial<Pick<DiskStatus, "trend" | "dropMbPerHour" | "dropSpread" | "droppedMb" | "windowMinutes" | "fit" | "step">>): string {
  const trend = disk.trend ?? null;
  const clear = trend !== null && trend.clear ? `${driveSize(Math.abs(trend.perHour))} ${trend.perHour > 0 ? "less" : "more"} each hour over ${trend.hours} hours` : null;
  const parts = [clear ?? dropText({ dropMbPerHour: 0, ...disk }), driveNotes(disk)].filter((part) => part !== null);
  return parts.length === 0 ? "" : ` (${parts.join(", ")})`;
}
