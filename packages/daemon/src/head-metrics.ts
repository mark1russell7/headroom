/**
 * The metrics of the hold of the first request (H178, h316). A reader sees the head wait in force and the first request
 * that keeps its place. A reader also sees the count of the backfill starts: the grants ahead of the first request while
 * it keeps its place. The end of each hold adds its length to a histogram, and its overruns past a reservation to a counter
 * (h318). The metrics come from the global meter provider, so call `headMetrics` after the start of the
 * telemetry. With no meter provider, the API gives a meter that records nothing.
 */
import { metrics, type BatchObservableResult, type Meter } from "@opentelemetry/api";
import type { HeadHold, HeadView } from "@headroom/core";
import { SERVICE_NAME } from "./spans.ts";

/** The head wait in force, in seconds: the wait of the first request before it keeps its place. */
export const HEAD_WAIT_METRIC = "headroom.queue.head_wait";
/** 1 when a first request keeps its place at this time, else 0. */
export const HEAD_HELD_METRIC = "headroom.queue.head_held";
/** The grants ahead of the first request while it keeps its place, since the start of the daemon. */
export const BACKFILLS_METRIC = "headroom.queue.backfills";
/** The backfill starts by the rule `pass` of a guessed start, since the start of the daemon. */
export const GUESSED_PASSES_METRIC = "headroom.queue.guessed_passes";
/** 1, with the attribute `GUESSED_START_ATTRIBUTE`: the rule in force when the start of the first request is a guess. */
export const GUESSED_START_METRIC = "headroom.queue.guessed_start";
/** The attribute with the rule of a guessed start: `pass` or `hold`. The lease decision span has it too. */
export const GUESSED_START_ATTRIBUTE = "headroom.queue.guessed_start.rule";
/** The length of each ended hold of the first request, in seconds, with the attribute `HEAD_HOLD_END_ATTRIBUTE`. */
export const HEAD_HOLD_METRIC = "headroom.queue.head_hold.duration";
/** The reserved starts of a first request that passed while the request still waited. */
export const HEAD_OVERRUNS_METRIC = "headroom.queue.head_hold.overruns";
/** The attribute with the end of a hold: `granted`, `gone` or `displaced`. */
export const HEAD_HOLD_END_ATTRIBUTE = "headroom.queue.head_hold.end";
/** The attribute of the grant span with the head wait in force, in ms. */
export const HEAD_WAIT_ATTRIBUTE = "headroom.queue.head_wait_ms";

/** The metrics of the hold of the first request: the record of an ended hold, and the stop of the observations. */
export interface HeadMetrics {
  /** This function records one ended hold: its length and its overruns past a reservation. */
  ended(hold: HeadHold): void;
  stop(): void;
}

/** This function starts the metrics of the hold of the first request. `read` gives the head view of the engine. A read that throws gives no observation. */
export function headMetrics(read: () => HeadView, meter: Meter = metrics.getMeter(SERVICE_NAME)): HeadMetrics {
  const wait = meter.createObservableGauge(HEAD_WAIT_METRIC, { description: "The head wait in force", unit: "s" });
  const held = meter.createObservableGauge(HEAD_HELD_METRIC, { description: "A first request keeps its place", unit: "{lease}" });
  const backfills = meter.createObservableCounter(BACKFILLS_METRIC, { description: "The grants ahead of the first request while it keeps its place", unit: "{lease}" });
  const passes = meter.createObservableCounter(GUESSED_PASSES_METRIC, { description: "The grants ahead of a first request with a guessed start, by the rule pass", unit: "{lease}" });
  const rule = meter.createObservableGauge(GUESSED_START_METRIC, { description: "The rule of a later request when the start of the first request is a guess", unit: "1" });
  const holds = meter.createHistogram(HEAD_HOLD_METRIC, { description: "The time in which a first request kept its place", unit: "s" });
  const overruns = meter.createCounter(HEAD_OVERRUNS_METRIC, { description: "The reserved starts of a first request that passed while it waited", unit: "{overrun}" });
  const observables = [wait, held, backfills, passes, rule];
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
    result.observe(passes, view.guessedPasses);
    result.observe(rule, 1, { [GUESSED_START_ATTRIBUTE]: view.guessedStart });
  };
  meter.addBatchObservableCallback(observe, observables);
  return {
    ended: (hold) => {
      holds.record(hold.ms / 1000, { [HEAD_HOLD_END_ATTRIBUTE]: hold.end });
      if (hold.overruns > 0) overruns.add(hold.overruns);
    },
    stop: () => meter.removeBatchObservableCallback(observe, observables),
  };
}

/** This function gives the line of `headroom config guessed-start`: the rule in force, and the counts since the start of the daemon. */
export function guessedStartLine(view: HeadView): string {
  return `guessed-start: ${view.guessedStart}. Starts before a first request that kept its place, since the start of the daemon: ${view.backfills}. Starts by the rule pass: ${view.guessedPasses}.`;
}
