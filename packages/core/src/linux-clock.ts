/**
 * The clock of `/proc`. Linux gives the start of a process in clock ticks after the start of the computer. The sampler, the
 * peer lookup and the session files use this one conversion, so their starts agree.
 */

import { readFileSync } from "node:fs";

/** The clock ticks in one second. Linux uses 100 on almost each computer. */
export const CLOCK_TICKS = 100;

/** This function gives the start of the computer in milliseconds since the epoch, from the text of `/proc/stat`. */
export function parseBootTime(text: string): number | undefined {
  const match = /^btime\s+(\d+)/m.exec(text);
  return match?.[1] === undefined ? undefined : Number(match[1]) * 1000;
}

/** This function reads the start of the computer from `/proc/stat`, or gives `undefined` when the read fails. */
export function readBootTime(root = "/proc"): number | undefined {
  try {
    return parseBootTime(readFileSync(`${root}/stat`, "utf8"));
  } catch {
    return undefined;
  }
}

/** This function gives the time of a count of clock ticks after the start of the computer, in milliseconds since the epoch. */
export function ticksToMs(ticks: number, bootAt: number): number {
  return bootAt + (ticks * 1000) / CLOCK_TICKS;
}
