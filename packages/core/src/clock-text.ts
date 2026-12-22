/**
 * The clock of each text that a person reads. headroom writes each time in UTC, and each time names its zone. Thus a line
 * of the reboot and a line of an alert in one status have the same clock. A command that takes a clock from a person, as
 * `headroom drain --at 02:30`, reads the local clock.
 */

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

const two = (value: number): string => String(value).padStart(2, "0");

/** This function gives the hours and the minutes of a time in UTC, with no zone. Only a table that names the zone in its header uses it. */
export function utcMinutes(at: number): string {
  const date = new Date(at);
  return `${two(date.getUTCHours())}:${two(date.getUTCMinutes())}`;
}

/** This function writes a time for a person, with its zone: "21:09 UTC". */
export function utcClock(at: number): string {
  return `${utcMinutes(at)} UTC`;
}

/** This function writes a time with its seconds and its zone: "21:09:30 UTC". A text about an interval of some seconds uses it. */
export function utcSeconds(at: number): string {
  return `${utcMinutes(at)}:${two(new Date(at).getUTCSeconds())} UTC`;
}

/** This function writes the UTC date of a time before its clock: "22 Oct 21:10 UTC". `clock` writes the clock. */
export function utcDayClock(at: number, clock: (at: number) => string = utcClock): string {
  const date = new Date(at);
  return `${date.getUTCDate()} ${MONTHS[date.getUTCMonth()] ?? ""} ${clock(at)}`;
}

/** This function writes a time with its UTC date when that is not the UTC date of `now`: "21:09 UTC" or "22 Oct 21:10 UTC". */
export function utcNear(at: number, now: number): string {
  return new Date(at).toISOString().slice(0, 10) === new Date(now).toISOString().slice(0, 10) ? utcClock(at) : utcDayClock(at);
}
