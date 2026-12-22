/**
 * The metric of the gate of long native paths (H203): the count of its checks, by source and result. A rate of the refusals
 * comes from the two results. The session is not an attribute, because each session is a new value. The store keeps the
 * counts of each session.
 */
import { metrics, type Meter } from "@opentelemetry/api";
import { SERVICE_NAME } from "./spans.ts";

/** The checks of the gate of long native paths since the start of the daemon. */
export const NATIVE_CHECKS_METRIC = "headroom.native_paths.checks";
/** The attribute with the source of a check: `hook` or `run`. */
export const NATIVE_SOURCE_ATTRIBUTE = "headroom.native_paths.source";
/** The attribute with the result of a check: `true` for a refusal. */
export const NATIVE_REFUSED_ATTRIBUTE = "headroom.native_paths.refused";

/** This function adds one check to the metric. */
export function countNativeCheck(source: "hook" | "run", refused: boolean, meter: Meter = metrics.getMeter(SERVICE_NAME)): void {
  meter
    .createCounter(NATIVE_CHECKS_METRIC, { description: "The checks of the gate of long native paths", unit: "{check}" })
    .add(1, { [NATIVE_SOURCE_ATTRIBUTE]: source, [NATIVE_REFUSED_ATTRIBUTE]: refused });
}
