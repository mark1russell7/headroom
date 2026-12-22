/** The telemetry of one report of the daemon: a child span of the span of the host, a counter and a histogram of the duration. */

import { metrics, type Attributes, type Meter } from "@opentelemetry/api";
import { inChildSpanAsync, SERVICE_NAME } from "./spans.ts";

/** The attribute of the outcome of a report: `pass`, `fail`, `none` (no read) or `error`. */
export const REPORT_OUTCOME_ATTRIBUTE = "headroom.report.outcome";

/** The names of the telemetry of one kind of report. */
export interface ReportNames {
  readonly span: string;
  readonly runs: string;
  readonly duration: string;
  /** The report in words, for the descriptions of the metrics. */
  readonly what: string;
}

/** The outcome of a report, and the attributes of its span. */
export interface ReportOutcome {
  readonly outcome: "pass" | "fail" | "none";
  readonly attributes: Attributes;
}

/** This function runs one report with its span and its metrics. An error of the report has the outcome `error`, and it goes to the caller. */
export function measuredReport<T>(names: ReportNames, attributes: Attributes, meter: Meter | undefined, work: () => Promise<T>, outcomeOf: (report: T) => ReportOutcome): Promise<T> {
  return inChildSpanAsync(names.span, attributes, async (span) => {
    const used = meter ?? metrics.getMeter(SERVICE_NAME);
    const runs = used.createCounter(names.runs, { description: `The runs of ${names.what}`, unit: "{report}" });
    const duration = used.createHistogram(names.duration, { description: `The duration of ${names.what}`, unit: "s" });
    const from = performance.now();
    let outcome: string = "error";
    try {
      const report = await work();
      const end = outcomeOf(report);
      outcome = end.outcome;
      span?.setAttributes(end.attributes);
      return report;
    } finally {
      span?.setAttribute(REPORT_OUTCOME_ATTRIBUTE, outcome);
      runs.add(1, { [REPORT_OUTCOME_ATTRIBUTE]: outcome });
      duration.record((performance.now() - from) / 1000, { [REPORT_OUTCOME_ATTRIBUTE]: outcome });
    }
  });
}
