/**
 * The telemetry of the share of the recent samples in which a waiting job fitted. Each line for an owner adds 1 to a
 * count, and the active span gets the size and the share. The metric comes from the global meter provider at each call.
 */
import type { FitShare } from "@headroom/core";
import { metrics, trace, type Meter } from "@opentelemetry/api";
import { SERVICE_NAME } from "./spans.ts";

/** The count of the answers that told the owner of a waiting job that its size fitted in few of the recent samples. */
export const LOW_SHARE_METRIC = "headroom.lease.low_shares";
/** The attribute of the span with the share, from 0 to 1. */
export const FIT_SHARE_ATTRIBUTE = "headroom.lease.fit_share";

/** This function records one answer with a low share. */
export function recordLowShare(share: FitShare, meter: Meter = metrics.getMeter(SERVICE_NAME)): void {
  meter
    .createCounter(LOW_SHARE_METRIC, { description: "The answers that told a waiting job that its size fitted in few of the recent samples", unit: "{answer}" })
    .add(1);
  trace.getActiveSpan()?.setAttributes({ [FIT_SHARE_ATTRIBUTE]: share.share, "headroom.lease.fit_samples": share.samples, "headroom.lease.memory_mb": share.memoryMb });
}
