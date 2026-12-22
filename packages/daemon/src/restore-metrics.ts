/**
 * The metric of the starts that a daemon took from the daemon before it. A clean stop leaves no kept start, so each count
 * comes from a stop with no hand-off, for example a crash. The metric comes from the global meter provider, so call `restoreMetrics` after the start
 * of the telemetry.
 */
import { metrics, type Meter } from "@opentelemetry/api";
import type { RestoreOutcome } from "./deferred.ts";
import { SERVICE_NAME } from "./spans.ts";

/** The count of the kept starts of detached jobs, with the attribute `headroom.restore.outcome`. */
export const RESTORE_METRIC = "headroom.deferred.restores";
/** The attribute with the result of one kept start: `restored`, `ended` or `unreadable`. */
export const RESTORE_OUTCOME_ATTRIBUTE = "headroom.restore.outcome";

/** This function makes the counter, and gives the function that records the results of one start of the daemon. */
export function restoreMetrics(meter: Meter = metrics.getMeter(SERVICE_NAME)): (outcomes: readonly RestoreOutcome[]) => void {
  const restores = meter.createCounter(RESTORE_METRIC, { description: "The kept starts of detached jobs that a new daemon found", unit: "{start}" });
  return (outcomes) => {
    for (const outcome of outcomes) restores.add(1, { [RESTORE_OUTCOME_ATTRIBUTE]: outcome });
  };
}

/** This function gives the line of the daemon log for the results, or `null` when no kept start existed. */
export function restoreLine(outcomes: readonly RestoreOutcome[]): string | null {
  if (outcomes.length === 0) return null;
  const count = (outcome: RestoreOutcome): number => outcomes.filter((each) => each === outcome).length;
  return `The daemon before this one left ${outcomes.length} starts of detached jobs: ${count("restored")} wait again, ${count("ended")} have an ended lease or a client, ${count("unreadable")} are not readable.`;
}
