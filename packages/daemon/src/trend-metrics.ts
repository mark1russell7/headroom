/**
 * The telemetry of the trends of the drives and the kernel pools. Each value comes from the lowest use of each hour, so the
 * temporary files of a build do not move it. The metrics come from the global provider.
 */
import type { HourLow, RobustTrend } from "@headroom/core";
import { metrics, type BatchObservableResult, type Meter } from "@opentelemetry/api";
import { SERVICE_NAME } from "./spans.ts";

/** The free space that a drive loses in one hour. A negative value is a gain. */
export const DRIVE_LOSS_METRIC = "headroom.drive.loss";
/** The mount point of the drive, for example `C:`. It is the name of the OpenTelemetry semantic conventions. */
export const DRIVE_ATTRIBUTE = "system.filesystem.mountpoint";
/** The part of the trend: `slope`, or the ends of its interval `low` and `high`. */
export const BOUND_ATTRIBUTE = "headroom.trend.bound";
/** The lowest size of a kernel pool in the last hour. */
export const POOL_LOW_METRIC = "headroom.pool.low";
/** The kernel pool: `nonpaged` or `paged`. */
export const POOL_ATTRIBUTE = "headroom.pool";

/** The read of the metrics. The engine has the function. */
export interface TrendReads {
  trendReadings(): { readonly drives: ReadonlyMap<string, RobustTrend>; readonly pools: ReadonlyMap<string, HourLow> };
}

/** This function starts the metrics of the trends. A read that throws gives no observation. */
export function trendMetrics(reads: TrendReads, meter: Meter = metrics.getMeter(SERVICE_NAME)): { stop(): void } {
  const loss = meter.createObservableGauge(DRIVE_LOSS_METRIC, { description: "The free space that a drive loses in one hour", unit: "MBy/h" });
  const low = meter.createObservableGauge(POOL_LOW_METRIC, { description: "The lowest size of a kernel pool in the last hour", unit: "MBy" });
  const observe = (result: BatchObservableResult): void => {
    try {
      const { drives, pools } = reads.trendReadings();
      for (const [mount, trend] of drives) {
        for (const [bound, value] of [["slope", trend.perHour], ["low", trend.low], ["high", trend.high]] as const) {
          result.observe(loss, value, { [DRIVE_ATTRIBUTE]: mount, [BOUND_ATTRIBUTE]: bound });
        }
      }
      for (const [pool, each] of pools) result.observe(low, each.lowMb, { [POOL_ATTRIBUTE]: pool });
    } catch {
      // The engine closes: this read gives no more observations.
    }
  };
  meter.addBatchObservableCallback(observe, [loss, low]);
  return { stop: () => meter.removeBatchObservableCallback(observe, [loss, low]) };
}
