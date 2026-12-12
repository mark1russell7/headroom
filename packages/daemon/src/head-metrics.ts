/**
 * The metrics of the hold of the first request (H178, h316). A reader sees the head wait in force and the first request
 * that keeps its place. A reader also sees the count of the backfill starts: the grants ahead of the first request while
 * it keeps its place. The metrics come from the global meter provider, so call `headMetrics` after the start of the
 * telemetry. With no meter provider, the API gives a meter that records nothing.
 */
import { metrics, type BatchObservableResult, type Meter } from "@opentelemetry/api";
import type { HeadView } from "@headroom/core";
import { SERVICE_NAME } from "./spans.ts";

/** The head wait in force, in seconds: the wait of the first request before it keeps its place. */
export const HEAD_WAIT_METRIC = "headroom.queue.head_wait";
/** 1 when a first request keeps its place at this time, else 0. */
export const HEAD_HELD_METRIC = "headroom.queue.head_held";
/** The grants ahead of the first request while it keeps its place, since the start of the daemon. */
export const BACKFILLS_METRIC = "headroom.queue.backfills";
/** The attribute of the grant span with the head wait in force, in ms. */
export const HEAD_WAIT_ATTRIBUTE = "headroom.queue.head_wait_ms";

/** The metrics of the hold of the first request: the stop of the observations. */
export interface HeadMetrics {
  stop(): void;
}

/** This function starts the metrics of the hold of the first request. `read` gives the head view of the engine. A read that throws gives no observation. */
export function headMetrics(read: () => HeadView, meter: Meter = metrics.getMeter(SERVICE_NAME)): HeadMetrics {
  const wait = meter.createObservableGauge(HEAD_WAIT_METRIC, { description: "The head wait in force", unit: "s" });
  const held = meter.createObservableGauge(HEAD_HELD_METRIC, { description: "A first request keeps its place", unit: "{lease}" });
  const backfills = meter.createObservableCounter(BACKFILLS_METRIC, { description: "The grants ahead of the first request while it keeps its place", unit: "{lease}" });
  const observables = [wait, held, backfills];
  const observe = (result: BatchObservableResult): void => {
    let view: HeadView;
    try {
      view = read();
    } catch {
      return;
    }
    result.observe(wait, view.headWaitMs / 1000);
    result.observe(held, view.held === null ? 0 : 1);
    result.observe(backfills, view.backfills);
  };
  meter.addBatchObservableCallback(observe, observables);
  return { stop: () => meter.removeBatchObservableCallback(observe, observables) };
}
