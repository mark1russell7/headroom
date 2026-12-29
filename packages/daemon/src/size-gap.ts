/**
 * The difference between a typed size and the prediction of its job. The typed size stays: this file only tells the
 * difference. The daemon compares the two at each request with a key, and the client writes one line.
 *
 * The prediction is the amount that `--mem auto` gives: the ladder, or the floor of the command when it is larger.
 */

import type { Engine, JobKey, Lease, PeakInterval, Rung } from "@headroom/core";
import { logs, metrics, SeverityNumber, trace, type Attributes } from "@opentelemetry/api";
import { intervalText } from "./job-key.ts";
import { SERVICE_NAME } from "./spans.ts";

/** The count of the requests whose typed size is far from the prediction. */
export const SIZE_GAPS_METRIC = "headroom.lease.size.gaps";
/** The direction of the difference: `over` or `under` the prediction. */
export const SIZE_GAP_ATTRIBUTE = "headroom.lease.size.gap";
/** The name of the log record of a difference. */
export const SIZE_GAP_EVENT = "headroom.lease.size_gap";
/** The peak of a job over its prediction, when its client releases the lease. */
export const PEAK_RATIO_METRIC = "headroom.lease.peak.ratio";
/** A typed size and a prediction are far apart above this factor. */
export const SIZE_GAP_FACTOR = 2;

/** The buckets of the peak over the prediction. An amount that fits is at 1 or less. */
const RATIO_BUCKETS = [0.1, 0.25, 0.5, 0.75, 0.9, 1, 1.1, 1.5, 2, 4];

/** A typed size that is far from the prediction. */
export interface SizeGap {
  readonly direction: "over" | "under";
  readonly statedMb: number;
  readonly predictedMb: number;
  /** The larger amount over the smaller amount. */
  readonly factor: number;
  readonly rung: Rung;
  readonly runs: number;
  readonly interval?: PeakInterval | undefined;
}

/** This function compares a typed size with a prediction. It gives `null` when the factor is `SIZE_GAP_FACTOR` or less. */
export function sizeGapOf(statedMb: number, predictedMb: number): Pick<SizeGap, "direction" | "statedMb" | "predictedMb" | "factor"> | null {
  if (!(statedMb > 0) || !(predictedMb > 0)) return null;
  const factor = Math.max(statedMb / predictedMb, predictedMb / statedMb);
  return factor > SIZE_GAP_FACTOR ? { direction: statedMb > predictedMb ? "over" : "under", statedMb, predictedMb, factor } : null;
}

/** This function gives the amount that `--mem auto` gives: the ladder, or the floor when it is larger. */
const predictionOf = (ladderMb: number, floorMb: number | null | undefined): number => Math.max(ladderMb, floorMb ?? 0);

/** The request of a lease, as this file reads it. */
export interface SizedRequest {
  readonly job: string;
  readonly holder: string;
  readonly amounts: Readonly<Record<string, number>>;
  readonly key?: JobKey | null | undefined;
  /** True when nobody typed the memory: it comes from `--mem auto` or from the door. */
  readonly memoryAuto?: boolean | undefined;
}

/**
 * This function gives the difference of a new lease, and records it on the span, in a counter and in the log. It gives
 * `null` with no typed size, no key or no prediction. A failure of a read gives `null` too, because the note stops no run.
 */
export function noteSizeGap(engine: Pick<Engine, "leaseKeyRow" | "suggest">, request: SizedRequest, lease: Pick<Lease, "id">): SizeGap | null {
  const statedMb = request.amounts["memory"];
  if (statedMb === undefined || request.memoryAuto === true || request.key === undefined || request.key === null) return null;
  try {
    const row = engine.leaseKeyRow(lease.id);
    if (row === null || row.predictedMb === null) return null;
    const found = sizeGapOf(statedMb, predictionOf(row.predictedMb, row.floorMb));
    if (found === null) return null;
    const { interval } = engine.suggest(request.job, request.holder, request.key);
    const gap: SizeGap = { ...found, rung: row.rung, runs: row.runs, ...(interval === undefined ? {} : { interval }) };
    record(gap, lease.id, row.key.kind);
    return gap;
  } catch (error) {
    trace.getActiveSpan()?.recordException(error instanceof Error ? error : String(error));
    return null;
  }
}

function record(gap: SizeGap, id: string, kind: JobKey["kind"]): void {
  const point: Attributes = { [SIZE_GAP_ATTRIBUTE]: gap.direction, "headroom.job.kind": kind };
  const attributes: Attributes = { ...point, "headroom.lease.stated_mb": gap.statedMb, "headroom.memory.suggested_mb": gap.predictedMb, "headroom.memory.rung": gap.rung, "headroom.memory.runs": gap.runs };
  trace.getActiveSpan()?.setAttributes(attributes);
  metrics.getMeter(SERVICE_NAME).createCounter(SIZE_GAPS_METRIC, { description: "The requests whose typed size is more than two times over or under the prediction", unit: "{request}" }).add(1, point);
  logs.getLogger(SERVICE_NAME).emit({
    eventName: SIZE_GAP_EVENT,
    severityNumber: SeverityNumber.INFO,
    severityText: "INFO",
    body: `The typed size of ${gap.statedMb} MB is ${gap.factor.toFixed(1)} times ${gap.direction} the prediction of ${gap.predictedMb} MB.`,
    attributes: { ...attributes, "headroom.lease.id": id },
  });
}

/** This function gives the line of the client for a typed size that is far from the prediction. */
export function sizeGapLine(gap: SizeGap, mb: (value: number) => string): string {
  const runs = `${gap.runs} ${gap.runs === 1 ? "run" : "runs"}`;
  return `headroom: the typed size of ${mb(gap.statedMb)} is ${gap.factor.toFixed(1)} times ${gap.direction} the prediction of ${mb(gap.predictedMb)} (rung ${gap.rung}, ${runs}). The typed size stays.${intervalText(gap.interval, mb)}`;
}

/**
 * This function records the peak of a released lease over its prediction. A lease with no peak or no prediction gives no
 * point. A failure of the read gives no point too, because the release must write its other records.
 */
export function recordPeakRatio(engine: Pick<Engine, "leaseKeyRow">, lease: Pick<Lease, "id" | "peakMb">): void {
  const peakMb = lease.peakMb ?? null;
  if (peakMb === null) return;
  let row: ReturnType<Engine["leaseKeyRow"]>;
  try {
    row = engine.leaseKeyRow(lease.id);
  } catch (error) {
    trace.getActiveSpan()?.recordException(error instanceof Error ? error : String(error));
    return;
  }
  if (row === null || row.predictedMb === null) return;
  const predictedMb = predictionOf(row.predictedMb, row.floorMb);
  const ratio = peakMb / predictedMb;
  trace.getActiveSpan()?.setAttributes({ "headroom.memory.suggested_mb": predictedMb, "headroom.lease.peak_mb": peakMb });
  metrics
    .getMeter(SERVICE_NAME)
    .createHistogram(PEAK_RATIO_METRIC, { description: "The peak memory of each job over the prediction at its request, when its client releases the lease", unit: "1", advice: { explicitBucketBoundaries: RATIO_BUCKETS } })
    .record(ratio, { "headroom.job.kind": row.key.kind, "headroom.memory.rung": row.rung });
}
