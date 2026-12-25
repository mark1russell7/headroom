/**
 * The quiet hours (H42). The owner of the computer picks the hours, so headroom has no default. The hours have two uses:
 *
 * - The condition `night`: a big test suite waits for the hours, for example with `--when night,ac,away`.
 * - The CPU limit of the night: the leases get fewer cores, and their jobs run in efficiency mode, so the fans stay quiet.
 */

import { withErrorKind } from "@mark1russell7/otel-ts/error-kind";
import { inWindow, nextBoundary, windowProblems, type TimeWindow } from "@mark1russell7/algebra/clock";

/** The quiet hours at one time. */
export interface NightState {
  /** The hours as text, for example `22:00-07:00`, or `null` with no setting. */
  readonly hours: string | null;
  /** True in the quiet hours. */
  readonly active: boolean;
  /** The next start or end of the hours in ms since the epoch, or `null` with no setting. */
  readonly nextAt: number | null;
}

/** The state with no setting. */
export const NO_NIGHT: NightState = { hours: null, active: false, nextAt: null };

/** The reason of a lease that waits for `night` with no hours. It gives the command that sets them. */
export const NO_NIGHT_WAIT = "waits until the quiet hours start: no hours are set. Set them with: headroom config night <HH:MM-HH:MM>";

/** This function gives the time zone of the computer. */
export function localZone(): string {
  return Intl.DateTimeFormat().resolvedOptions().timeZone;
}

/** This function reads the quiet hours, for example `22:00-07:00`, or gives `null` for a wrong text. The start and the end must differ. */
export function parseNight(text: string, zone: string = localZone()): TimeWindow | null {
  const [start, end, ...rest] = text.trim().split("-").map((each) => each.trim().padStart(5, "0"));
  if (start === undefined || end === undefined || rest.length > 0 || start === end) return null;
  const window: TimeWindow = { zone, start, end };
  return windowProblems(window).length === 0 ? window : null;
}

/** This function gives the text of the quiet hours that the store keeps, or throws a `RangeError` for a wrong text. */
export function checkNight(text: string): string {
  const window = parseNight(text);
  if (window === null) throw withErrorKind(new RangeError(`The quiet hours must be two different local times, for example 22:00-07:00: ${text}`), "invalid");
  return `${window.start}-${window.end}`;
}

/** This function gives the state of the quiet hours at a time. */
export function nightState(hours: string | null, now: number, zone: string = localZone()): NightState {
  const window = hours === null ? null : parseNight(hours, zone);
  if (window === null) return NO_NIGHT;
  return { hours, active: inWindow(now, window), nextAt: nextBoundary(now, window)?.at ?? null };
}

/** This function gives the CPU reserve in the quiet hours: the leases get at most `cores` together. `null` changes nothing. */
export function nightReserve(base: number, night: NightState, cores: number | null, processors: number): number {
  return !night.active || cores === null ? base : Math.max(base, processors - cores);
}

/** The quiet hours of `headroom status`, with the cores of the leases. */
export interface NightStatus extends NightState {
  /** The cores that the leases get together in the hours, or `null` for no limit. */
  readonly cores: number | null;
}

/** This function gives the line of `headroom status` in the quiet hours, or `null` outside them. `clock` writes a time. */
export function nightLine(night: NightStatus | null | undefined, clock: (at: number) => string): string | null {
  if (night == null || !night.active) return null;
  const end = night.nextAt === null ? "" : ` until ${clock(night.nextAt)}`;
  const limit = night.cores === null ? "" : ` The jobs share ${night.cores} core${night.cores === 1 ? "" : "s"} and run in efficiency mode.`;
  return `Quiet hours: on${end}.${limit}`;
}
