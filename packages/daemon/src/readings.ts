/**
 * The readings of the computer for the other hosts: the memory, the memory stalls, the process starts, the drives, the
 * leases and the waits. One pure function (`readingsOf`) makes them from the status of the engine. The metrics
 * (`readingMetrics`) and the procedure `readings.status` give the same values, so the two cannot disagree.
 *
 * - The metrics go to the meter provider of the daemon. With the export of `otel.env`, they go over OTLP to the sink. The
 *   resource of the daemon has the attribute `host.name`, so the sink keeps the readings of each host apart.
 * - The metrics come from the global meter provider, so call `readingMetrics` after the start of the telemetry. With no
 *   meter provider, the API gives a meter that records nothing.
 * - A read that throws gives no observation.
 */
import { metrics, type BatchObservableResult, type Meter } from "@opentelemetry/api";
import { homedir } from "node:os";
import { resolve } from "node:path";
import { BOOK_DIFFERENCE_KINDS, leaseTreeOrder, MB, waitsForRoom, type MemoryPressure, type StartLogLagGate, type StartLogLagState, type Status } from "@headroom/core";
import { createProcedure, zodAdapter, type AnyProcedure } from "@procedures/client";
import { z } from "zod";
import { NO_NODE, type NodeReadings } from "./node-watch.ts";
import { SERVICE_NAME } from "./spans.ts";

/** The memory of the computer, in bytes (unit `By`). The name is from the semantic conventions of OpenTelemetry. */
export const MEMORY_TOTAL_METRIC = "system.memory.limit";
/** The memory that a new process can get at this time, in bytes (unit `By`). The name is from the semantic conventions of OpenTelemetry. */
export const MEMORY_AVAILABLE_METRIC = "system.memory.linux.available";
/** The commit charge, in MiB (unit `MiBy`): the memory that the processes and the kernel reserved. */
export const MEMORY_COMMIT_METRIC = "headroom.memory.commit";
/** The limit of the commit charge, in MiB (unit `MiBy`). */
export const MEMORY_COMMIT_LIMIT_METRIC = "headroom.memory.commit_limit";
/** The memory stalls of Linux (PSI), in percent of the time, with the attributes `headroom.pressure.kind` and `headroom.pressure.window`. */
export const MEMORY_PRESSURE_METRIC = "headroom.memory.pressure";
/** The process starts of the computer in one minute, over the last 10 minutes. */
export const STARTS_METRIC = "headroom.process.starts.rate";
/**
 * The used space of a drive, in bytes (unit `By`). The name is from the semantic conventions of OpenTelemetry. The value
 * of this reading is the free space, with the attribute `system.filesystem.state` set to `free`.
 */
export const DISK_USAGE_METRIC = "system.filesystem.usage";
/** The size of a drive, in bytes (unit `By`), with the attribute `system.filesystem.mountpoint`. The name is from the semantic conventions. */
export const DISK_TOTAL_METRIC = "system.filesystem.limit";
/** The free space that a drive loses in one hour, in MiB (unit `MiBy/h`), with the attribute `system.filesystem.mountpoint`. */
export const DISK_DROP_METRIC = "headroom.disk.drop_rate";
/** The active leases, with the attribute `headroom.lease.state`: `granted`, `waiting` (for room) or `condition` (for a condition). */
export const LEASES_METRIC = "headroom.leases";
/** The longest wait of a lease that waits for room, in seconds. It is 0 when no lease waits for room. */
export const OLDEST_WAIT_METRIC = "headroom.lease.oldest_wait";

/** The attribute of the mount point of a drive, from the semantic conventions of OpenTelemetry. */
export const MOUNTPOINT_ATTRIBUTE = "system.filesystem.mountpoint";
/** The attribute of the state of the space of a drive, from the semantic conventions of OpenTelemetry. */
export const FILESYSTEM_STATE_ATTRIBUTE = "system.filesystem.state";
/** The attribute of the kind of a memory stall: `some` or `full`. */
export const PRESSURE_KIND_ATTRIBUTE = "headroom.pressure.kind";
/** The attribute of the window of a memory stall: `10s` or `60s`. */
export const PRESSURE_WINDOW_ATTRIBUTE = "headroom.pressure.window";
/** The attribute that tells if the rate of the process starts is exact. */
export const STARTS_EXACT_ATTRIBUTE = "headroom.starts.exact";
/** The attribute of the state of the leases: `granted`, `waiting` or `condition`. */
export const LEASE_STATE_ATTRIBUTE = "headroom.lease.state";
/** The label that stands for the home folder of the user in `Readings.disks` and in the mount point of the metrics. */
export const HOME_LABEL = "home";

/** The options of `readingsOf`. */
export interface ReadingsOptions {
  /** The home folder of the user. A drive with this mount gets the label `home`, so the readings carry no user name. The default is the home folder of the process. */
  readonly home?: string;
  /** The gate of the lag of the start log at its last read, or `null` with no start log. */
  readonly startLog?: StartLogLagGate | null;
}

/** The value of `format` in the readings. A change that an old reader cannot read gets a new number. */
export const READINGS_FORMAT = "headroom-readings/1";

/**
 * One active lease in the tree of the readings (h329). It has no job, no holder and no reason, because these texts can hold a
 * command or a name. A reader joins the leases with `parent`.
 */
export interface ReadingLease {
  readonly id: string;
  /** The lease of the outer job, or `null` for a root lease. A parent comes before its inner leases. */
  readonly parent: string | null;
  /** `granted`, `waiting` (for room) or `condition` (for a condition, for example AC power). The words are those of the metric `headroom.leases`. */
  readonly state: "granted" | "waiting" | "condition";
  /** The stated memory of the lease in MiB. It is 0 for a lease that asks for no memory. */
  readonly memoryMb: number;
  readonly requestedAt: number;
  /** The time of the grant, or `null` for a lease that waits. */
  readonly grantedAt: number | null;
}

/** The lag of the start log over the last 24 hours: the time from the creation of a process to its row on the disk (H199). */
export interface ReadingStartLog {
  /** The median, the 99th percentile and the largest lag in ms, or `null` with no measure. */
  readonly p50Ms: number | null;
  readonly p99Ms: number | null;
  readonly maxMs: number | null;
  /** The part of the 24 hours that the measure covers, from 0 to 1. */
  readonly covered: number;
  /** `holds` for a p99 at or below its limit, `above` for a p99 above it. `not-measured` is no pass. */
  readonly state: StartLogLagState;
}

/** The readings of one computer at one time. */
export interface Readings extends NodeReadings {
  /** The format of the readings: `headroom-readings/1`. */
  readonly format: typeof READINGS_FORMAT;
  /** The name of the computer: the attribute `host.name` of the resource of the metrics. */
  readonly host: string;
  /** The time of the status, in milliseconds since the epoch. */
  readonly at: number;
  readonly memory: {
    readonly totalMb: number;
    readonly availableMb: number;
    readonly commitMb: number;
    readonly commitLimitMb: number;
  };
  /** The memory stalls of Linux (PSI), or `null` on a computer with no PSI. */
  readonly pressure: MemoryPressure | null;
  readonly starts: {
    /** The starts of the computer in one minute, as an average over the reads of the last 10 minutes. */
    readonly perMinute: number;
    /** True when the rate is exact. False when it is a lower bound. */
    readonly exact: boolean;
  };
  readonly disks: readonly { readonly mount: string; readonly freeMb: number; readonly totalMb: number; readonly dropMbPerHour: number }[];
  readonly leases: {
    readonly granted: number;
    /** The leases that wait for room. */
    readonly waiting: number;
    /** The leases that wait for a condition, for example AC power. */
    readonly waitingForCondition: number;
  };
  /** Each active lease, in the order of the lease tree. A daemon from before this field gives no `tree`, so a reader accepts its absence. */
  readonly tree: readonly ReadingLease[];
  readonly waits: {
    /** The longest wait of a lease that waits for room, in ms. It is 0 when no lease waits for room. */
    readonly oldestMs: number;
  };
  /**
   * The lag of the start log, or `null` on a computer with no start log and before the first read of the log. A daemon from
   * before this field gives no `startLog`, so a reader accepts its absence.
   */
  readonly startLog: ReadingStartLog | null;
}

/** This function gives the readings of the status `status` of the computer `host`. `node` has the guests and the book of a hypervisor. A drive that is the home folder has the mount `home`. */
export function readingsOf(
  status: Pick<Status, "at" | "memory" | "starts" | "disks" | "leases">,
  host: string,
  node: NodeReadings = NO_NODE,
  options: ReadingsOptions = {},
): Readings {
  const home = resolve(options.home ?? homedir());
  let granted = 0;
  let waiting = 0;
  let waitingForCondition = 0;
  let oldestMs = 0;
  for (const lease of status.leases) {
    if (lease.state === "granted") granted++;
    else if (waitsForRoom(lease)) {
      waiting++;
      oldestMs = Math.max(oldestMs, status.at - lease.requestedAt);
    } else if (lease.state === "waiting") waitingForCondition++;
  }
  const active = status.leases.filter((lease) => lease.state === "granted" || lease.state === "waiting");
  const seen = new Set<string>();
  const tree = leaseTreeOrder(active).map(({ lease }): ReadingLease => {
    // An ended outer lease is not in the tree, so its inner lease is a root.
    const parent = lease.parent !== undefined && seen.has(lease.parent) ? lease.parent : null;
    seen.add(lease.id);
    return {
      id: lease.id,
      parent,
      state: lease.state === "granted" ? "granted" : waitsForRoom(lease) ? "waiting" : "condition",
      memoryMb: lease.amounts["memory"] ?? 0,
      requestedAt: lease.requestedAt,
      grantedAt: lease.grantedAt,
    };
  });
  const { memory } = status;
  const lag = options.startLog ?? null;
  return {
    format: READINGS_FORMAT,
    host,
    at: status.at,
    memory: { totalMb: memory.totalMb, availableMb: memory.availableMb, commitMb: memory.commitMb, commitLimitMb: memory.commitLimitMb },
    pressure: memory.pressure ?? null,
    starts: { perMinute: status.starts.perMinute, exact: status.starts.exact },
    disks: status.disks.map((disk) => ({ mount: resolve(disk.mount) === home ? HOME_LABEL : disk.mount, freeMb: disk.freeMb, totalMb: disk.totalMb, dropMbPerHour: disk.dropMbPerHour })),
    leases: { granted, waiting, waitingForCondition },
    tree,
    waits: { oldestMs },
    startLog: lag === null ? null : { p50Ms: lag.p50Ms, p99Ms: lag.p99Ms, maxMs: lag.maxMs, covered: lag.covered, state: lag.state },
    guests: node.guests,
    guestsAt: node.guestsAt,
    book: node.book,
  };
}

/** The metrics of the readings: the stop of the observations. */
export interface ReadingMetrics {
  stop(): void;
}

/** This function starts the metrics of the readings. `read` gives the readings at each collection of the meter. */
export function readingMetrics(read: () => Readings, meter: Meter = metrics.getMeter(SERVICE_NAME)): ReadingMetrics {
  const total = meter.createObservableGauge(MEMORY_TOTAL_METRIC, { description: "The memory of the computer", unit: "By" });
  const available = meter.createObservableGauge(MEMORY_AVAILABLE_METRIC, { description: "The memory that a new process can get", unit: "By" });
  const commit = meter.createObservableGauge(MEMORY_COMMIT_METRIC, { description: "The commit charge", unit: "MiBy" });
  const commitLimit = meter.createObservableGauge(MEMORY_COMMIT_LIMIT_METRIC, { description: "The limit of the commit charge", unit: "MiBy" });
  const pressure = meter.createObservableGauge(MEMORY_PRESSURE_METRIC, { description: "The part of the time in which tasks waited for memory", unit: "%" });
  const starts = meter.createObservableGauge(STARTS_METRIC, { description: "The process starts of the computer in one minute", unit: "{process}/min" });
  const diskUsage = meter.createObservableGauge(DISK_USAGE_METRIC, { description: "The free space of a drive (the state is free)", unit: "By" });
  const diskTotal = meter.createObservableGauge(DISK_TOTAL_METRIC, { description: "The size of a drive", unit: "By" });
  const diskDrop = meter.createObservableGauge(DISK_DROP_METRIC, { description: "The free space that a drive loses in one hour", unit: "MiBy/h" });
  const leases = meter.createObservableGauge(LEASES_METRIC, { description: "The active leases", unit: "{lease}" });
  const oldest = meter.createObservableGauge(OLDEST_WAIT_METRIC, { description: "The longest wait of a lease that waits for room", unit: "s" });
  const observables = [total, available, commit, commitLimit, pressure, starts, diskUsage, diskTotal, diskDrop, leases, oldest];
  const observe = (result: BatchObservableResult): void => {
    let readings: Readings;
    try {
      readings = read();
    } catch {
      return;
    }
    result.observe(total, readings.memory.totalMb * MB);
    result.observe(available, readings.memory.availableMb * MB);
    result.observe(commit, readings.memory.commitMb);
    result.observe(commitLimit, readings.memory.commitLimitMb);
    if (readings.pressure !== null) {
      const stalls = readings.pressure;
      for (const [kind, window, value] of [
        ["some", "10s", stalls.someAvg10],
        ["some", "60s", stalls.someAvg60],
        ["full", "10s", stalls.fullAvg10],
        ["full", "60s", stalls.fullAvg60],
      ] as const) {
        result.observe(pressure, value, { [PRESSURE_KIND_ATTRIBUTE]: kind, [PRESSURE_WINDOW_ATTRIBUTE]: window });
      }
    }
    result.observe(starts, readings.starts.perMinute, { [STARTS_EXACT_ATTRIBUTE]: readings.starts.exact });
    for (const disk of readings.disks) {
      const attributes = { [MOUNTPOINT_ATTRIBUTE]: disk.mount };
      result.observe(diskUsage, disk.freeMb * MB, { ...attributes, [FILESYSTEM_STATE_ATTRIBUTE]: "free" });
      result.observe(diskTotal, disk.totalMb * MB, attributes);
      result.observe(diskDrop, disk.dropMbPerHour, attributes);
    }
    result.observe(leases, readings.leases.granted, { [LEASE_STATE_ATTRIBUTE]: "granted" });
    result.observe(leases, readings.leases.waiting, { [LEASE_STATE_ATTRIBUTE]: "waiting" });
    result.observe(leases, readings.leases.waitingForCondition, { [LEASE_STATE_ATTRIBUTE]: "condition" });
    result.observe(oldest, readings.waits.oldestMs / 1000);
  };
  meter.addBatchObservableCallback(observe, observables);
  return { stop: () => meter.removeBatchObservableCallback(observe, observables) };
}

const count: z.ZodNumber = z.number().finite().nonnegative();
const lagMs = z.number().finite().nullable();
const leaseSchema = z
  .object({
    id: z.string().min(1),
    parent: z.string().min(1).nullable(),
    state: z.enum(["granted", "waiting", "condition"]),
    memoryMb: count,
    requestedAt: z.number().finite(),
    grantedAt: z.number().finite().nullable(),
  })
  .strict();
const guestSchema = z
  .object({
    id: z.number().int(),
    kind: z.enum(["vm", "container"]),
    name: z.string(),
    memoryMb: count,
    running: z.boolean(),
    usedMb: count.nullable(),
  })
  .strict();
const differenceSchema = z
  .object({
    kind: z.enum(BOOK_DIFFERENCE_KINDS),
    subject: z.string(),
    book: z.number().finite().nullable(),
    actual: z.number().finite().nullable(),
    text: z.string(),
    since: z.number().finite(),
  })
  .strict();

/** The schema of the output of `readings.status`. It is strict: an unknown field is an error. */
export const readingsSchema: z.ZodType<Readings> = z
  .object({
    format: z.literal(READINGS_FORMAT),
    host: z.string().min(1),
    at: z.number().finite(),
    memory: z.object({ totalMb: count, availableMb: count, commitMb: count, commitLimitMb: count }).strict(),
    pressure: z.object({ someAvg10: count, someAvg60: count, fullAvg10: count, fullAvg60: count }).strict().nullable(),
    starts: z.object({ perMinute: count, exact: z.boolean() }).strict(),
    disks: z.array(z.object({ mount: z.string(), freeMb: count, totalMb: count, dropMbPerHour: z.number().finite() }).strict()),
    leases: z.object({ granted: count, waiting: count, waitingForCondition: count }).strict(),
    tree: z.array(leaseSchema),
    waits: z.object({ oldestMs: count }).strict(),
    // A clock that goes back can give a lag below 0, so the lag is each finite number.
    startLog: z
      .object({ p50Ms: lagMs, p99Ms: lagMs, maxMs: lagMs, covered: z.number().min(0).max(1), state: z.enum(["holds", "above", "not-measured"]) })
      .strict()
      .nullable(),
    guests: z.array(guestSchema).nullable(),
    guestsAt: z.number().finite().nullable(),
    book: z.object({ checkedAt: z.number().finite(), differences: z.array(differenceSchema) }).strict().nullable(),
  })
  .strict();

/** The path of the procedure of the readings. The face of the tailnet serves only this procedure. */
export const READINGS_PATH = ["readings", "status"] as const;

/** This function gives the procedure `readings.status`: the readings of this computer at this time. */
export function readingsProcedure(read: () => Readings | Promise<Readings>): AnyProcedure {
  return createProcedure()
    .path([...READINGS_PATH])
    .input(zodAdapter<Record<string, never>>(z.object({}).strict()))
    .output(zodAdapter<Readings>(readingsSchema))
    .meta({
      description: "Give the memory, the memory stalls, the process starts, the drives, the lease tree, the waits, the lag of the start log and the guests of this computer",
      args: [],
      output: "json",
      effects: { reads: ["headroom"], writes: [], destructive: false },
    })
    .handler(async (): Promise<Readings> => await read())
    .build() as AnyProcedure;
}
