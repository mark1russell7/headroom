/**
 * The speed of the drives and the use of their write life.
 *
 * The system gives counters of each drive: the bytes read, the bytes written and the time with a request in work.
 * `DriveSpeeds` makes the use of the last minute from two readings, and it adds the written bytes of each day.
 * `writeLife` compares the written bytes with the rating of the drive, which the maker gives in terabytes written.
 */

import { withErrorKind } from "@mark1russell7/otel-ts/error-kind";

/** The counters of one drive since the start of the computer. */
export interface DriveCounters {
  readonly mount: string;
  /** The device below the mount point. Two mount points of one device have the same counters. */
  readonly device: string;
  readonly readBytes: number;
  readonly writtenBytes: number;
  /** The time in which the drive had one request or more in work. */
  readonly busyMs: number;
}

/** A drive whose system gives no counters, for example a drive with no block device. Its use is not known, and it is not 0. */
export interface UnreadDrive {
  readonly mount: string;
  readonly device: null;
}

/** One reading of a drive: its counters, or the fact that it has none. */
export type DriveReading = DriveCounters | UnreadDrive;

/** The written bytes of the drives by day. The store keeps it, so a restart of the daemon does not lose a day. */
export interface DriveWrites {
  /** The written bytes of each device at the last reading. */
  readonly last: Readonly<Record<string, number>>;
  /** The time of the first reading of each device. */
  readonly since: Readonly<Record<string, number>>;
  /** The written bytes of each device by day in UTC, for example `2026-12-22`. */
  readonly days: Readonly<Record<string, Readonly<Record<string, number>>>>;
}

/** The use of one drive. For a drive with no counters, `device` and each number are `null`. */
export interface DriveSpeed {
  readonly mount: string;
  readonly device: string | null;
  /** The part of the last minute with a request in work, from 0 to 100. `null`: there is no second reading yet. */
  readonly busyPercent: number | null;
  readonly readBytesPerSecond: number | null;
  readonly writtenBytesPerSecond: number | null;
  /** The time of the first reading that counts for the written bytes. */
  readonly since: number | null;
  /** The written bytes from `since`, for at most 30 days. */
  readonly writtenBytes: number | null;
  /** The mean of the written bytes in one day. `null`: the readings cover less than one day. */
  readonly writtenBytesPerDay: number | null;
}

/** The rating of a drive from its maker. */
export interface WriteRating {
  /** The rated terabytes written, for example 600. One terabyte is 10^12 bytes. */
  readonly terabytes: number;
  /** The years of the warranty, for example 5. */
  readonly years: number;
}

/** The ratings of the drives by mount point (the setting `driveRatings`), for example `{ "C:": { terabytes: 600, years: 5 } }`. */
export type DriveRatings = Readonly<Record<string, WriteRating>>;

/** The use of the rated write life. */
export interface WriteLife {
  /** The part of one rated year that one week uses. 1/52 is the rated pace. */
  readonly yearPartPerWeek: number;
  /** The pace as a multiple of the rated pace. A value above 1 uses the drive too fast. */
  readonly pace: number;
  /** The years until the rated terabytes are written, from a new drive. `null`: nothing was written. */
  readonly years: number | null;
}

/** The start of the id of each drive sample in the store, for example `drive:C:`. */
export const DRIVE_SAMPLE_PREFIX = "drive:";

/** This function gives the sample of each drive for the store: its busy time as a percentage of the last minute. */
export function driveSamples(speeds: readonly DriveSpeed[]): { readonly id: string; readonly capacity: number; readonly used: number; readonly free: number }[] {
  return speeds.flatMap(({ mount, busyPercent }) => {
    if (busyPercent === null) return [];
    const used = Math.round(busyPercent * 10) / 10;
    return [{ id: `${DRIVE_SAMPLE_PREFIX}${mount}`, capacity: 100, used, free: Math.round((100 - used) * 10) / 10 }];
  });
}

const DAY_MS = 24 * 60 * 60 * 1000;
/** The days that the written bytes keep. */
export const DRIVE_WRITE_DAYS: number = 30;
/** The window of the speed. */
const WINDOW_MS = 60_000;
/** A longer time between two readings is a sleep or a stop, so it gives no speed. */
const GAP_MS = 5 * 60_000;
const SECTOR_BYTES = 512;

const EMPTY: DriveWrites = { last: {}, since: {}, days: {} };

/** This function reads the text of `/sys/block/<device>/stat`. It gives `null` for a text that is not a line of counters. */
export function parseBlockStat(text: string): Omit<DriveCounters, "mount" | "device"> | null {
  const fields = text.trim().split(/\s+/).map(Number);
  const [read, written, busyMs] = [fields[2], fields[6], fields[9]];
  if (read === undefined || written === undefined || busyMs === undefined || ![read, written, busyMs].every(Number.isFinite)) return null;
  return { readBytes: read * SECTOR_BYTES, writtenBytes: written * SECTOR_BYTES, busyMs };
}

/** The size of the struct `DISK_PERFORMANCE` of Windows. */
export const DISK_PERFORMANCE_SIZE: number = 88;

/** This function reads the struct `DISK_PERFORMANCE` of Windows. Its times are in units of 100 ns. */
export function parseDiskPerformance(buffer: Uint8Array): Omit<DriveCounters, "mount" | "device"> | null {
  if (buffer.byteLength < DISK_PERFORMANCE_SIZE) return null;
  const view = new DataView(buffer.buffer, buffer.byteOffset, buffer.byteLength);
  const at = (offset: number): number => Number(view.getBigInt64(offset, true));
  // BytesRead 0, BytesWritten 8, IdleTime 32, QueryTime 56. The busy time is the time of the query less the idle time.
  return { readBytes: at(0), writtenBytes: at(8), busyMs: (at(56) - at(32)) / 10_000 };
}

/** This function gives the major and the minor number of a Linux device number. */
export function deviceNumbers(dev: bigint): { major: number; minor: number } {
  return { major: Number(((dev >> 8n) & 0xfffn) | ((dev >> 32n) & ~0xfffn)), minor: Number((dev & 0xffn) | ((dev >> 12n) & 0xffffff00n)) };
}

/** This function reads the text that the store keeps. A text that it cannot read gives an empty record. */
export function parseDriveWrites(text: string | null): DriveWrites {
  if (text === null) return EMPTY;
  try {
    const value = JSON.parse(text) as Partial<DriveWrites> | null;
    return { last: value?.last ?? {}, since: value?.since ?? {}, days: value?.days ?? {} };
  } catch {
    return EMPTY;
  }
}

interface Reading {
  readonly at: number;
  readonly drives: ReadonlyMap<string, DriveCounters>;
  /** The mount points of the reading in their order, also of the drives with no counters. */
  readonly mounts: readonly string[];
}

/** The speeds of the drives and their written bytes, from the readings of the engine. */
export class DriveSpeeds {
  #readings: Reading[] = [];
  #writes: { last: Record<string, number>; since: Record<string, number>; days: Record<string, Record<string, number>> };

  constructor(writes: DriveWrites = EMPTY) {
    this.#writes = {
      last: { ...writes.last },
      since: { ...writes.since },
      days: Object.fromEntries(Object.entries(writes.days).map(([device, days]) => [device, { ...days }])),
    };
  }

  /** This function adds one reading of the drives. */
  add(now: number, readings: readonly DriveReading[]): void {
    const drives = readings.filter((each): each is DriveCounters => each.device !== null);
    const before = this.#readings.at(-1);
    const reset = before !== undefined && drives.some((drive) => (before.drives.get(drive.mount)?.writtenBytes ?? 0) > drive.writtenBytes);
    if (before === undefined || reset || now < before.at || now - before.at > GAP_MS) this.#readings = [];
    this.#readings.push({ at: now, drives: new Map(drives.map((drive) => [drive.mount, drive])), mounts: readings.map((each) => each.mount) });
    // The oldest reading that stays is the last one at the start of the window or before it.
    while ((this.#readings[1]?.at ?? now) <= now - WINDOW_MS) this.#readings.shift();
    for (const drive of new Map(drives.map((each) => [each.device, each])).values()) this.#count(now, drive);
  }

  #count(now: number, { device, writtenBytes }: DriveCounters): void {
    const last = this.#writes.last[device];
    this.#writes.last[device] = writtenBytes;
    if (last === undefined) {
      this.#writes.since[device] = now;
      return;
    }
    // A lower counter is a start of the computer: the counter began again at 0.
    const written = writtenBytes >= last ? writtenBytes - last : writtenBytes;
    const days = (this.#writes.days[device] ??= {});
    const day = new Date(now).toISOString().slice(0, 10);
    days[day] = (days[day] ?? 0) + written;
    const first = new Date(now - (DRIVE_WRITE_DAYS - 1) * DAY_MS).toISOString().slice(0, 10);
    for (const key of Object.keys(days)) if (key < first) delete days[key];
    this.#writes.since[device] = Math.max(this.#writes.since[device] ?? now, Date.parse(first));
  }

  /** This function gives the record that the store keeps. */
  writes(): DriveWrites {
    return this.#writes;
  }

  /** This function gives the counters of the last reading. */
  counters(): readonly DriveCounters[] {
    return [...(this.#readings.at(-1)?.drives.values() ?? [])];
  }

  /** This function gives the use of each drive. A drive with no counters in the last reading has `null` for each number. */
  speeds(): DriveSpeed[] {
    const newest = this.#readings.at(-1);
    if (newest === undefined) return [];
    const oldest = this.#readings[0] ?? newest;
    const span = newest.at - oldest.at;
    return newest.mounts.map((mount) => {
      const drive = newest.drives.get(mount);
      if (drive === undefined) return { mount, device: null, busyPercent: null, readBytesPerSecond: null, writtenBytesPerSecond: null, since: null, writtenBytes: null, writtenBytesPerDay: null };
      const before = oldest.drives.get(drive.mount);
      const rate = (key: "readBytes" | "writtenBytes" | "busyMs"): number | null => (before === undefined || span <= 0 ? null : Math.max(0, (drive[key] - before[key]) / span) * 1000);
      const busy = rate("busyMs");
      const since = this.#writes.since[drive.device] ?? newest.at;
      const writtenBytes = Object.values(this.#writes.days[drive.device] ?? {}).reduce((sum, bytes) => sum + bytes, 0);
      const days = (newest.at - since) / DAY_MS;
      return {
        mount: drive.mount,
        device: drive.device,
        busyPercent: busy === null ? null : Math.min(100, busy / 10),
        readBytesPerSecond: rate("readBytes"),
        writtenBytesPerSecond: rate("writtenBytes"),
        since,
        writtenBytes,
        writtenBytesPerDay: days < 1 ? null : writtenBytes / days,
      };
    });
  }
}

/** This function gives the use of the rated write life at a count of written bytes in one day. */
export function writeLife(writtenBytesPerDay: number, rating: WriteRating): WriteLife {
  const rated = rating.terabytes * 1e12;
  const yearPartPerWeek = (writtenBytesPerDay * 7) / (rated / rating.years);
  const years = writtenBytesPerDay > 0 ? rated / (writtenBytesPerDay * 365) : null;
  return { yearPartPerWeek, pace: years === null ? 0 : rating.years / years, years };
}

/** The largest rating that the setting takes, in terabytes written. */
export const RATED_TERABYTES_MAX = 1_000_000;
/** The longest warranty that the setting takes, in years. */
export const RATED_YEARS_MAX = 100;
/** The years of the warranty of a rating with no years. */
export const RATED_YEARS_DEFAULT = 5;

/** This function gives the checked setting `driveRatings`. A rating that is not correct stops the change. */
export function checkDriveRatings(ratings: DriveRatings): DriveRatings {
  const checked: Record<string, WriteRating> = {};
  for (const [mount, rating] of Object.entries(ratings)) {
    if (mount.trim() === "") throw withErrorKind(new RangeError("A rating needs the mount point of its drive, for example C: or /"), "invalid");
    const { terabytes, years } = rating;
    if (!(terabytes > 0 && terabytes <= RATED_TERABYTES_MAX)) throw withErrorKind(new RangeError(`The rated terabytes of ${mount} must be a number above 0 and up to ${RATED_TERABYTES_MAX}`), "invalid");
    if (!(years > 0 && years <= RATED_YEARS_MAX)) throw withErrorKind(new RangeError(`The years of the warranty of ${mount} must be a number above 0 and up to ${RATED_YEARS_MAX}`), "invalid");
    checked[mount] = { terabytes, years };
  }
  return checked;
}

/** This function reads the setting from its JSON text. A text that is not correct gives no rating. */
export function driveRatingsOf(text: string | undefined): DriveRatings {
  if (text === undefined) return {};
  try {
    return checkDriveRatings(JSON.parse(text) as DriveRatings);
  } catch {
    return {};
  }
}
