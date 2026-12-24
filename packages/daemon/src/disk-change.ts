/**
 * The change of a drive between two disk reports (H72).
 *
 * A drive that loses space needs the name of its writer. A daily walk of a whole drive costs memory of the kernel, and the
 * counters of the processes do not name a folder. Thus this module makes no walk of its own. It compares the report that a
 * run saves with the report before it. It gives the loss of each drive, the growth of each place, and the rest that no
 * place explains.
 *
 * - The growth uses the size of a place, where a file with more links counts one time over all the places. The sum of the
 *   places is then the space that the files of the places use.
 * - A place that is partial in one of the reports has a lower limit and no size, so it has no growth.
 * - A place that only one of the reports has counts with a size of 0 in the other one.
 */
import { metrics, type BatchObservableResult, type Meter } from "@opentelemetry/api";
import { diskSize } from "@headroom/core";
import type { DiskReport, ReportSummary } from "./disk-report.ts";
import { readFailures, type ReadFailureReport } from "./read-failures.ts";
import { SERVICE_NAME } from "./spans.ts";

/** The space that a delete of a place gives back, and the space that stays because its files have a link outside. */
export const DISK_PLACE_METRIC = "headroom.disk.place.size";
/** The change of each drive between the last two reports. */
export const DISK_CHANGE_METRIC = "headroom.disk.report.change";
/** The size of the new files and of the older files that grew on each drive between the last two reports. */
export const DISK_WRITTEN_METRIC = "headroom.disk.report.written";
/** The part of the growth of each drive that the places of the last report name, from 0 to 1. */
export const DISK_NAMED_METRIC = "headroom.disk.report.named_ratio";
/** The least part of the growth of a drive that the report names (H72). */
export const NAMED_TARGET = 0.9;
export const DISK_PLACE_ATTRIBUTE = "headroom.disk.place";
export const DISK_LINKS_ATTRIBUTE = "headroom.disk.links";
export const DISK_CHANGE_ATTRIBUTE = "headroom.disk.change";
export const DISK_FILES_ATTRIBUTE = "headroom.disk.files";
export const DISK_DRIVE_ATTRIBUTE = "headroom.drive";

/** The growth of one place between two reports. A negative size is space that the place gave back. */
export interface PlaceChange {
  readonly id: string;
  readonly label: string;
  readonly mb: number;
}

/** The change of one drive between two reports. */
export interface DriveChange {
  readonly mount: string;
  /** The free space that the drive lost. A negative size is a gain. */
  readonly lostMb: number;
  /** The places that changed by 1 MB or more, the largest growth first. */
  readonly places: readonly PlaceChange[];
  /** The loss that the growth of the places does not explain. */
  readonly unexplainedMb: number;
  /** The places with no size in one of the reports, because their time ran out. */
  readonly unread: number;
}

/** The change between two reports. */
export interface ReportChange {
  /** The time of the earlier report. */
  readonly since: string;
  readonly drives: readonly DriveChange[];
}

/** A change below this size is not in the list of places. */
const CHANGE_SHOWN_MB = 1;

/** The most places that a line of the report names for one drive. */
const PLACES_NAMED = 5;

/** The parts of a report that a comparison reads. */
export type ComparedReport = Pick<DiskReport, "at" | "drive" | "drives" | "items">;

/**
 * This function gives the mount of a place. On Windows it is the drive of the place. On another system it is the longest
 * mount that holds the path. Two mounts of one file system have the same free space and size, so the first one counts.
 */
function mountOf(item: { readonly drive: string | null; readonly paths: readonly string[] }, drives: DiskReport["drives"]): string | null {
  if (item.drive !== null) return item.drive;
  const path = item.paths[0] ?? "";
  const holds = drives.filter((each) => path === each.mount || path.startsWith(each.mount.endsWith("/") ? each.mount : `${each.mount}/`));
  const nearest = holds.reduce<(typeof holds)[number] | null>((best, each) => (best === null || each.mount.length > best.mount.length ? each : best), null);
  return nearest === null ? null : (oneFileSystem(drives).find((each) => each.freeMb === nearest.freeMb && each.totalMb === nearest.totalMb)?.mount ?? nearest.mount);
}

/** This function keeps the first mount of each file system. */
function oneFileSystem(drives: DiskReport["drives"]): DiskReport["drives"] {
  return drives.filter((each, index) => drives.findIndex((other) => other.freeMb === each.freeMb && other.totalMb === each.totalMb) === index);
}

/**
 * This function compares two reports. It gives `null` when they cannot be compared: no earlier report, another drive filter,
 * or an earlier report that is not earlier.
 */
export function changeOf(before: ComparedReport | null, after: ComparedReport): ReportChange | null {
  if (before === null || before.drive !== after.drive || Date.parse(before.at) >= Date.parse(after.at)) return null;
  const old = new Map(before.items.map((item) => [item.id, item]));
  const fresh = new Map(after.items.map((item) => [item.id, item]));
  const ids = [...new Set([...fresh.keys(), ...old.keys()])];
  const drives: DriveChange[] = [];
  for (const drive of oneFileSystem(after.drives)) {
    const earlier = before.drives.find((each) => each.mount === drive.mount);
    if (earlier === undefined) continue;
    const places: PlaceChange[] = [];
    let unread = 0;
    for (const id of ids) {
      const was = old.get(id);
      const is = fresh.get(id);
      const item = is ?? was;
      if (item === undefined || mountOf(item, after.drives) !== drive.mount) continue;
      if (was?.partial === true || is?.partial === true) unread += 1;
      else places.push({ id, label: item.label, mb: (is?.mb ?? 0) - (was?.mb ?? 0) });
    }
    const lostMb = earlier.freeMb - drive.freeMb;
    const grown = places.reduce((sum, place) => sum + place.mb, 0);
    drives.push({
      mount: drive.mount,
      lostMb,
      places: places.filter((place) => Math.abs(place.mb) >= CHANGE_SHOWN_MB).sort((a, b) => b.mb - a.mb),
      unexplainedMb: lostMb - grown,
      unread,
    });
  }
  return { since: before.at, drives };
}

/**
 * This function gives the part of the growth of a drive that the report names, from 0 to 1. The growth is the sum of the
 * places that grew and the loss that no place explains. It gives `null` for a drive that did not grow.
 */
export function namedRatio(drive: Pick<DriveChange, "places" | "unexplainedMb">): number | null {
  const named = drive.places.reduce((sum, place) => sum + Math.max(0, place.mb), 0);
  const growth = named + Math.max(0, drive.unexplainedMb);
  return growth < CHANGE_SHOWN_MB ? null : named / growth;
}

/** This function gives a size with its sign, for example `+1.2 GB`. */
const signed = (mb: number): string => `${mb < 0 ? "-" : "+"}${diskSize(Math.abs(mb))}`;

/** This function gives the lines of the change for the text report. */
export function changeLines(change: ReportChange): string[] {
  return change.drives.map((drive) => {
    const head = `Since the report of ${change.since.slice(0, 16).replace("T", " ")} UTC, drive ${drive.mount} ${drive.lostMb < 0 ? "gained" : "lost"} ${diskSize(Math.abs(drive.lostMb))}.`;
    const named = drive.places.slice(0, PLACES_NAMED).map((place) => `${place.label} ${signed(place.mb)}`);
    const more = drive.places.length - named.length;
    const places = named.length === 0 ? " No place changed." : ` The places: ${named.join(", ")}${more > 0 ? `, and ${more} more` : ""}.`;
    const unread = drive.unread === 0 ? "" : ` ${drive.unread} places have no full size in one of the reports.`;
    const ratio = namedRatio(drive);
    const share = ratio === null ? "" : ` The places name ${Math.floor(ratio * 100)} % of the growth${ratio < NAMED_TARGET ? `, under the target of ${NAMED_TARGET * 100} %` : ""}.`;
    return `${head}${places} No place explains ${signed(drive.unexplainedMb)}.${share}${unread}`;
  });
}

/**
 * This function starts the gauges of the last saved report, and gives their stop. The daemon reads the file at each export.
 * A failed read gives no value, and it goes to `report`.
 */
export function diskReportMetrics(summary: () => ReportSummary | null, meter: Meter = metrics.getMeter(SERVICE_NAME), report?: ReadFailureReport): { stop(): void } {
  const size = meter.createObservableGauge(DISK_PLACE_METRIC, { description: "The size of the largest places of the last disk report", unit: "MBy" });
  const change = meter.createObservableGauge(DISK_CHANGE_METRIC, { description: "The space that each drive lost between the last two disk reports", unit: "MBy" });
  const written = meter.createObservableGauge(DISK_WRITTEN_METRIC, { description: "The size of the files that programs wrote on each drive between the last two disk reports", unit: "MBy" });
  const named = meter.createObservableGauge(DISK_NAMED_METRIC, { description: "The part of the growth of each drive that the places of the last report name", unit: "1" });
  const observables = [size, change, written, named];
  const failed = readFailures("disk-report", meter, report);
  const observe = (result: BatchObservableResult): void => {
    let last: ReportSummary | null;
    try {
      last = summary();
    } catch (error) {
      failed(error);
      return;
    }
    for (const item of last?.top ?? []) {
      const place = { [DISK_PLACE_ATTRIBUTE]: item.label, ...(item.drive === null ? {} : { [DISK_DRIVE_ATTRIBUTE]: item.drive }) };
      result.observe(size, item.mb, { ...place, [DISK_LINKS_ATTRIBUTE]: "one" });
      if (item.linkedMb !== undefined) result.observe(size, item.linkedMb, { ...place, [DISK_LINKS_ATTRIBUTE]: "more" });
    }
    for (const drive of last?.change?.drives ?? []) {
      const attributes = { [DISK_DRIVE_ATTRIBUTE]: drive.mount };
      result.observe(change, drive.lostMb, { ...attributes, [DISK_CHANGE_ATTRIBUTE]: "lost" });
      result.observe(change, drive.unexplainedMb, { ...attributes, [DISK_CHANGE_ATTRIBUTE]: "unexplained" });
      const ratio = namedRatio(drive);
      if (ratio !== null) result.observe(named, ratio, attributes);
    }
    for (const drive of last?.writes ?? []) {
      result.observe(written, drive.newMb, { [DISK_DRIVE_ATTRIBUTE]: drive.mount, [DISK_FILES_ATTRIBUTE]: "new" });
      result.observe(written, drive.grownMb, { [DISK_DRIVE_ATTRIBUTE]: drive.mount, [DISK_FILES_ATTRIBUTE]: "grown" });
    }
  };
  meter.addBatchObservableCallback(observe, observables);
  return { stop: () => meter.removeBatchObservableCallback(observe, observables) };
}
