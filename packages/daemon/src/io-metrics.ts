/**
 * The metric of the bytes with no owner. A high value tells that the reads or the writes of the computer have no holder,
 * so no session can lower them. The metric comes from the global meter provider, so call `ioMetrics` after the start of
 * the telemetry.
 */
import type { UnownedIo } from "@headroom/core";
import { metrics, type ObservableResult, type Meter } from "@opentelemetry/api";
import { SERVICE_NAME } from "./spans.ts";

/** The part of the bytes of the last hour with no owner, from 0 to 1. */
export const UNOWNED_IO_METRIC = "headroom.io.unowned_ratio";

/** This function starts the metric. `read` gives the parts of the engine. A read that throws gives no observation. */
export function ioMetrics(read: () => UnownedIo, meter: Meter = metrics.getMeter(SERVICE_NAME)): { stop(): void } {
  const gauge = meter.createObservableGauge(UNOWNED_IO_METRIC, { description: "The part of the bytes of the last hour with no owner", unit: "1" });
  const observe = (result: ObservableResult): void => {
    let io: UnownedIo;
    try {
      io = read();
    } catch {
      return;
    }
    if (io.read !== null) result.observe(io.read, { "disk.io.direction": "read" });
    if (io.write !== null) result.observe(io.write, { "disk.io.direction": "write" });
  };
  gauge.addCallback(observe);
  return { stop: () => gauge.removeCallback(observe) };
}

/** This function gives the end of the line of the writes or of the reads in `headroom status`: the part with no owner. */
export function unownedText(share: number | null | undefined): string {
  return share === null || share === undefined || share < 0.005 ? "" : ` No owner: ${Math.round(share * 100)} %.`;
}
