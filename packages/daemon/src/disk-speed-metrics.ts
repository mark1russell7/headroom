/**
 * The metrics of the speed of the drives: the bytes and the busy time, with the names of the OpenTelemetry semantic conventions.
 * The metrics come from the global meter provider, so call `diskSpeedMetrics` after the start of the telemetry.
 */
import type { DriveCounters } from "@headroom/core";
import { metrics, type BatchObservableResult, type Meter } from "@opentelemetry/api";
import { SERVICE_NAME } from "./spans.ts";

/** The bytes that a device read and wrote, from the start of the computer. */
export const DISK_IO_METRIC = "system.disk.io";
/** The time that a device had a request in work, from the start of the computer. */
export const DISK_IO_TIME_METRIC = "system.disk.io_time";
export const DEVICE_ATTRIBUTE = "system.device";
export const DIRECTION_ATTRIBUTE = "disk.io.direction";

/** This function starts the metrics. `read` gives the last counters of the engine. A read that throws gives no observation. */
export function diskSpeedMetrics(read: () => readonly DriveCounters[], meter: Meter = metrics.getMeter(SERVICE_NAME)): { stop(): void } {
  const io = meter.createObservableCounter(DISK_IO_METRIC, { description: "The bytes that a device read or wrote", unit: "By" });
  const time = meter.createObservableCounter(DISK_IO_TIME_METRIC, { description: "The time that a device had a request in work", unit: "s" });
  const observables = [io, time];
  const observe = (result: BatchObservableResult): void => {
    let drives: readonly DriveCounters[];
    try {
      drives = read();
    } catch {
      return;
    }
    // Two mount points of one device have the same counters, so the device counts one time.
    for (const drive of new Map(drives.map((each) => [each.device, each])).values()) {
      const device = { [DEVICE_ATTRIBUTE]: drive.device };
      result.observe(io, drive.readBytes, { ...device, [DIRECTION_ATTRIBUTE]: "read" });
      result.observe(io, drive.writtenBytes, { ...device, [DIRECTION_ATTRIBUTE]: "write" });
      result.observe(time, drive.busyMs / 1000, device);
    }
  };
  meter.addBatchObservableCallback(observe, observables);
  return { stop: () => meter.removeBatchObservableCallback(observe, observables) };
}
