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
import { waitsForRoom, type MemoryPressure, type Status } from "@headroom/core";
import { createProcedure, zodAdapter, type AnyProcedure } from "@procedures/client";
import { z } from "zod";
import { NO_NODE, type NodeReadings } from "./node-watch.ts";
import { SERVICE_NAME } from "./spans.ts";

/** The memory of the computer, in MB. */
export const MEMORY_TOTAL_METRIC = "headroom.memory.total";
/** The memory that a new process can get at this time, in MB. */
export const MEMORY_AVAILABLE_METRIC = "headroom.memory.available";
/** The commit charge, in MB: the memory that the processes and the kernel reserved. */
export const MEMORY_COMMIT_METRIC = "headroom.memory.commit";
/** The limit of the commit charge, in MB. */
export const MEMORY_COMMIT_LIMIT_METRIC = "headroom.memory.commit_limit";
/** The memory stalls of Linux (PSI), in percent of the time, with the attributes `headroom.pressure.kind` and `headroom.pressure.window`. */
export const MEMORY_PRESSURE_METRIC = "headroom.memory.pressure";
/** The process starts of the computer in one minute, over the last 10 minutes. */
export const STARTS_METRIC = "headroom.process.starts.rate";
/** The free space of a drive, in MB, with the attribute `system.filesystem.mountpoint`. */
export const DISK_FREE_METRIC = "headroom.disk.free";
/** The size of a drive, in MB, with the attribute `system.filesystem.mountpoint`. */
export const DISK_TOTAL_METRIC = "headroom.disk.total";
/** The free space that a drive loses in one hour, in MB, with the attribute `system.filesystem.mountpoint`. */
export const DISK_DROP_METRIC = "headroom.disk.drop_rate";
/** The active leases, with the attribute `headroom.lease.state`: `granted`, `waiting` (for room) or `condition` (for a condition). */
export const LEASES_METRIC = "headroom.leases";
/** The longest wait of a lease that waits for room, in seconds. It is 0 when no lease waits for room. */
export const OLDEST_WAIT_METRIC = "headroom.lease.oldest_wait";

/** The attribute of the mount point of a drive, from the semantic conventions of OpenTelemetry. */
export const MOUNTPOINT_ATTRIBUTE = "system.filesystem.mountpoint";

/** The readings of one computer at one time. */
export interface Readings extends NodeReadings {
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
  readonly waits: {
    /** The longest wait of a lease that waits for room, in ms. It is 0 when no lease waits for room. */
    readonly oldestMs: number;
  };
}

/** This function gives the readings of the status `status` of the computer `host`. `node` has the guests and the book of a hypervisor. */
export function readingsOf(status: Pick<Status, "at" | "memory" | "starts" | "disks" | "leases">, host: string, node: NodeReadings = NO_NODE): Readings {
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
  const { memory } = status;
  return {
    host,
    at: status.at,
    memory: { totalMb: memory.totalMb, availableMb: memory.availableMb, commitMb: memory.commitMb, commitLimitMb: memory.commitLimitMb },
    pressure: memory.pressure ?? null,
    starts: { perMinute: status.starts.perMinute, exact: status.starts.exact },
    disks: status.disks.map((disk) => ({ mount: disk.mount, freeMb: disk.freeMb, totalMb: disk.totalMb, dropMbPerHour: disk.dropMbPerHour })),
    leases: { granted, waiting, waitingForCondition },
    waits: { oldestMs },
    guests: node.guests,
    book: node.book,
  };
}

/** The metrics of the readings: the stop of the observations. */
export interface ReadingMetrics {
  stop(): void;
}

/** This function starts the metrics of the readings. `read` gives the readings at each collection of the meter. */
export function readingMetrics(read: () => Readings, meter: Meter = metrics.getMeter(SERVICE_NAME)): ReadingMetrics {
  const total = meter.createObservableGauge(MEMORY_TOTAL_METRIC, { description: "The memory of the computer", unit: "MB" });
  const available = meter.createObservableGauge(MEMORY_AVAILABLE_METRIC, { description: "The memory that a new process can get", unit: "MB" });
  const commit = meter.createObservableGauge(MEMORY_COMMIT_METRIC, { description: "The commit charge", unit: "MB" });
  const commitLimit = meter.createObservableGauge(MEMORY_COMMIT_LIMIT_METRIC, { description: "The limit of the commit charge", unit: "MB" });
  const pressure = meter.createObservableGauge(MEMORY_PRESSURE_METRIC, { description: "The part of the time in which tasks waited for memory", unit: "%" });
  const starts = meter.createObservableGauge(STARTS_METRIC, { description: "The process starts of the computer in one minute", unit: "{process}/min" });
  const diskFree = meter.createObservableGauge(DISK_FREE_METRIC, { description: "The free space of a drive", unit: "MB" });
  const diskTotal = meter.createObservableGauge(DISK_TOTAL_METRIC, { description: "The size of a drive", unit: "MB" });
  const diskDrop = meter.createObservableGauge(DISK_DROP_METRIC, { description: "The free space that a drive loses in one hour", unit: "MB/h" });
  const leases = meter.createObservableGauge(LEASES_METRIC, { description: "The active leases", unit: "{lease}" });
  const oldest = meter.createObservableGauge(OLDEST_WAIT_METRIC, { description: "The longest wait of a lease that waits for room", unit: "s" });
  const observables = [total, available, commit, commitLimit, pressure, starts, diskFree, diskTotal, diskDrop, leases, oldest];
  const observe = (result: BatchObservableResult): void => {
    let readings: Readings;
    try {
      readings = read();
    } catch {
      return;
    }
    result.observe(total, readings.memory.totalMb);
    result.observe(available, readings.memory.availableMb);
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
        result.observe(pressure, value, { "headroom.pressure.kind": kind, "headroom.pressure.window": window });
      }
    }
    result.observe(starts, readings.starts.perMinute, { "headroom.starts.exact": readings.starts.exact });
    for (const disk of readings.disks) {
      const attributes = { [MOUNTPOINT_ATTRIBUTE]: disk.mount };
      result.observe(diskFree, disk.freeMb, attributes);
      result.observe(diskTotal, disk.totalMb, attributes);
      result.observe(diskDrop, disk.dropMbPerHour, attributes);
    }
    result.observe(leases, readings.leases.granted, { "headroom.lease.state": "granted" });
    result.observe(leases, readings.leases.waiting, { "headroom.lease.state": "waiting" });
    result.observe(leases, readings.leases.waitingForCondition, { "headroom.lease.state": "condition" });
    result.observe(oldest, readings.waits.oldestMs / 1000);
  };
  meter.addBatchObservableCallback(observe, observables);
  return { stop: () => meter.removeBatchObservableCallback(observe, observables) };
}

/** The path of the procedure of the readings. The face of the tailnet serves only this procedure. */
export const READINGS_PATH = ["readings", "status"] as const;

/** This function gives the procedure `readings.status`: the readings of this computer at this time. */
export function readingsProcedure(read: () => Readings | Promise<Readings>): AnyProcedure {
  return createProcedure()
    .path([...READINGS_PATH])
    .input(zodAdapter<Record<string, never>>(z.object({}).strict()))
    .output(zodAdapter<Readings>(z.custom<Readings>(() => true)))
    .meta({
      description: "Give the memory, the memory stalls, the process starts, the drives, the leases, the waits and the guests of this computer",
      args: [],
      output: "json",
      effects: { reads: ["headroom"], writes: [], destructive: false },
    })
    .handler(async (): Promise<Readings> => await read())
    .build() as AnyProcedure;
}
