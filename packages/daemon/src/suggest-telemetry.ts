/**
 * The telemetry of `--mem auto` (`resources.suggest`). Each suggestion has a child span with the kind of the job, the
 * rung of the ladder, the count of its runs and the amount. A counter gives the suggestions by kind and rung. Thus a
 * reader sees the share of the pushes with a lease from their own peaks. The span and the counter have no repository
 * and no command: a command can hold a token, and a repository is not a small set.
 */
import type { JobKey, Suggestion } from "@headroom/core";
import { metrics } from "@opentelemetry/api";
import { inChildSpan, SERVICE_NAME } from "./spans.ts";

/** The name of the span of a suggestion. */
export const SUGGEST_SPAN = "memory suggestion";
/** The count of the suggestions since the start of the daemon, with the attributes `headroom.job.kind` and `headroom.memory.rung`. */
export const SUGGESTIONS_METRIC = "headroom.memory.suggestions";
/** The kind of the job of a suggestion, or `none` for a request with no key. */
export const JOB_KIND_ATTRIBUTE = "headroom.job.kind";
/** The rung of the ladder that gave the amount. */
export const RUNG_ATTRIBUTE = "headroom.memory.rung";
/** The count of the runs that gave the amount. */
export const RUNS_ATTRIBUTE = "headroom.memory.runs";
/** The amount in MB. A suggestion at the rung `none` has no amount. */
export const AMOUNT_ATTRIBUTE = "headroom.memory.suggested_mb";

/**
 * This function makes a suggestion in a child span, and counts it. The counter comes from the global meter provider at
 * the call, so it records after the start of the telemetry. With no meter provider, the API records nothing.
 */
export function tracedSuggestion(key: JobKey | null, suggest: () => Suggestion): Suggestion {
  const kind = { [JOB_KIND_ATTRIBUTE]: key?.kind ?? "none" };
  return inChildSpan(SUGGEST_SPAN, kind, (span) => {
    const suggestion = suggest();
    const rung = { [RUNG_ATTRIBUTE]: suggestion.rung ?? "none" };
    span?.setAttributes({ ...rung, [RUNS_ATTRIBUTE]: suggestion.runs, ...(suggestion.memoryMb === null ? {} : { [AMOUNT_ATTRIBUTE]: suggestion.memoryMb }) });
    metrics
      .getMeter(SERVICE_NAME)
      .createCounter(SUGGESTIONS_METRIC, { description: "The memory suggestions of --mem auto", unit: "{suggestion}" })
      .add(1, { ...kind, ...rung });
    return suggestion;
  });
}
