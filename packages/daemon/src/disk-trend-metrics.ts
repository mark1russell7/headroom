/**
 * The metrics of the trend of each drive: the slope of the free space with its interval, the time to full and the bursts.
 * The metrics come from the global meter provider, so call `diskTrendMetrics` after the start of the telemetry.
 */
import type { DiskTrend } from "@headroom/core";
import { metrics, type BatchObservableResult, type Meter } from "@opentelemetry/api";
import { SERVICE_NAME } from "./spans.ts";

/** The change of the free space in one hour, in bytes. A loss is negative. */
export const DISK_TREND_METRIC = "headroom.disk.trend";
/** The time until the drive is full, in seconds. It has a value only when the whole interval of the slope is below 0. */
export const DISK_FULL_METRIC = "headroom.disk.time_to_full";
/** The bursts of temporary files in the window of the trend. */
export const DISK_BURSTS_METRIC = "headroom.disk.bursts";
/** The mount point of the drive. It is the name of the OpenTelemetry semantic conventions. */
export const MOUNT_ATTRIBUTE = "system.filesystem.mountpoint";
/** The part of the trend: `slope`, or the ends of its interval `low` and `high`. */
export const TREND_PART_ATTRIBUTE = "headroom.disk.trend_part";

const MB = 1024 * 1024;

/** This function starts the metrics. `read` gives the trends of the engine by mount point. A read that throws gives no observation. */
export function diskTrendMetrics(read: () => ReadonlyMap<string, DiskTrend>, meter: Meter = metrics.getMeter(SERVICE_NAME)): { stop(): void } {
  const slope = meter.createObservableGauge(DISK_TREND_METRIC, { description: "The change of the free space of a drive in one hour", unit: "By/h" });
  const full = meter.createObservableGauge(DISK_FULL_METRIC, { description: "The time until a drive is full", unit: "s" });
  const bursts = meter.createObservableGauge(DISK_BURSTS_METRIC, { description: "The bursts of temporary files on a drive in the last 6 hours", unit: "{burst}" });
  const observables = [slope, full, bursts];
  const observe = (result: BatchObservableResult): void => {
    let trends: ReadonlyMap<string, DiskTrend>;
    try {
      trends = read();
    } catch {
      return;
    }
    for (const [mount, trend] of trends) {
      const drive = { [MOUNT_ATTRIBUTE]: mount };
      for (const [part, value] of [["slope", trend.mbPerHour], ["low", trend.lowPerHour], ["high", trend.highPerHour]] as const) {
        result.observe(slope, Math.round(value * MB), { ...drive, [TREND_PART_ATTRIBUTE]: part });
      }
      if (trend.minutesToFull !== null) result.observe(full, trend.minutesToFull * 60, drive);
      result.observe(bursts, trend.bursts?.count ?? 0, drive);
    }
  };
  meter.addBatchObservableCallback(observe, observables);
  return { stop: () => meter.removeBatchObservableCallback(observe, observables) };
}
