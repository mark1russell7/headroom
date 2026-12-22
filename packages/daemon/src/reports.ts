/**
 * The reports of the daemon as procedures. `report.pool` is the walk-forward replay of the grant policy of the memory.
 *
 * - The replay reads the store read-only in a worker thread, because it can take minutes. The daemon answers during it.
 * - One replay runs at a time. A second call with the same input joins the replay that runs, and a call with another
 *   input waits for it.
 * - Each replay is a child span of the span of the host, and it adds to a counter and to a histogram of its duration.
 */

import { isGrantPolicy, POOLED_LEVEL } from "@headroom/core";
import { localTime } from "@mark1russell7/algebra/clock";
import { metrics, type Meter } from "@opentelemetry/api";
import { createProcedure, zodAdapter, type AnyProcedure } from "@procedures/client";
import { z } from "zod";
import type { Connection } from "./client.ts";
import { readPoolReport, type PoolReport } from "./pool-report.ts";
import { inChildSpanAsync, SERVICE_NAME } from "./spans.ts";
import { workerResult } from "./worker-result.ts";

/** The name of the span of one replay of the grant policy. */
export const POOL_REPORT_SPAN = "pool report";
/** The replays of the grant policy, with the attribute `headroom.report.outcome`: `pass`, `fail` or `error`. */
export const POOL_REPORT_RUNS_METRIC = "headroom.report.pool.runs";
/** The duration of the replays of the grant policy in seconds, with the same attribute. */
export const POOL_REPORT_DURATION_METRIC = "headroom.report.pool.duration";
/** The attribute of the outcome of a replay. */
export const REPORT_OUTCOME_ATTRIBUTE = "headroom.report.outcome";

/** The limit of the heap of the replay in MB. */
const REPORT_HEAP_MB = 1024;

/** The input of a replay of the grant policy. */
export interface PoolReportInput {
  readonly days: number;
  readonly level: number;
  /** The time zone of the days of the window. The default is the time zone of the computer. */
  readonly zone?: string | undefined;
}

/** The input of the worker of the replay. */
export interface PoolReportWork extends PoolReportInput {
  readonly path: string;
  readonly until: number;
  readonly zone: string;
}

/** This function gives the time zone of the computer. */
function computerZone(): string {
  return Intl.DateTimeFormat().resolvedOptions().timeZone;
}

/** This function runs the replay of a store in a worker thread. */
export function poolReportInWorker(work: PoolReportWork): Promise<PoolReport> {
  return workerResult(new URL("./reports-worker.ts", import.meta.url), work, { name: "the pool report", heapMb: REPORT_HEAP_MB });
}

/** The options of `reportProcedures`. */
export interface ReportOptions {
  /** The path of the store. The function reads it at each call. */
  readonly path: () => string;
  /** The function that runs the replay. The default runs it in a worker thread. */
  readonly run?: ((work: PoolReportWork) => Promise<PoolReport>) | undefined;
  readonly now?: (() => number) | undefined;
  /** The meter of the metrics. The default is the meter of the global provider at the time of the call. */
  readonly meter?: Meter | undefined;
}

const PoolInput = z.object({
  days: z.number().int().min(2).max(366).default(7).describe("The count of the days of the window, from 2 to 366. Default: 7."),
  level: z
    .number()
    .default(POOLED_LEVEL)
    .refine((level) => isGrantPolicy({ mode: "pooled", level }), "The level is not a level of the pooled policy.")
    .describe(`The level of the pooled policy, for example 0.99. Default: ${POOLED_LEVEL}.`),
  zone: z
    .string()
    .refine((zone) => localTime(0, zone) !== undefined, "The zone is not a time zone.")
    .optional()
    .describe("The time zone of the days of the window, for example Europe/Zurich. Default: the time zone of the computer."),
});
type PoolInput = z.infer<typeof PoolInput>;

/** This function makes the procedures of the reports. */
export function reportProcedures(options: ReportOptions): AnyProcedure[] {
  const now = options.now ?? Date.now;
  const run = options.run ?? poolReportInWorker;
  /** The replay that runs, with the key of its input. */
  let running: { readonly key: string; readonly report: Promise<PoolReport> } | null = null;

  /** This function runs one replay, with its span and its metrics. */
  const replay = (input: PoolReportInput): Promise<PoolReport> =>
    inChildSpanAsync(POOL_REPORT_SPAN, { "headroom.report.days": input.days, "headroom.report.level": input.level }, async (span) => {
      const meter = options.meter ?? metrics.getMeter(SERVICE_NAME);
      const runs = meter.createCounter(POOL_REPORT_RUNS_METRIC, { description: "The replays of the grant policy of the memory", unit: "{report}" });
      const duration = meter.createHistogram(POOL_REPORT_DURATION_METRIC, { description: "The duration of the replays of the grant policy", unit: "s" });
      const from = performance.now();
      let outcome = "error";
      try {
        const report = await run({ path: options.path(), days: input.days, level: input.level, zone: input.zone ?? computerZone(), until: now() });
        outcome = report.passed ? "pass" : "fail";
        span?.setAttributes({ "headroom.report.leases": report.leases, "headroom.report.samples": report.samples });
        return report;
      } finally {
        span?.setAttribute(REPORT_OUTCOME_ATTRIBUTE, outcome);
        runs.add(1, { [REPORT_OUTCOME_ATTRIBUTE]: outcome });
        duration.record((performance.now() - from) / 1000, { [REPORT_OUTCOME_ATTRIBUTE]: outcome });
      }
    });

  const pool = createProcedure()
    .path(["report", "pool"])
    .input(zodAdapter<PoolInput>(PoolInput))
    .output(zodAdapter<PoolReport>(z.custom<PoolReport>(() => true)))
    .meta({
      description: "Replay the leases of the last days under the rule of the holds and under the pooled policy. The report has the waits, the risk and the verdict of each gate.",
      args: [],
      output: "json",
      effects: { reads: ["headroom"], writes: [], destructive: false },
    })
    .handler(async (input: PoolInput): Promise<PoolReport> => {
      const key = `${input.days}/${input.level}/${input.zone ?? computerZone()}`;
      while (running !== null) {
        if (running.key === key) return running.report;
        await running.report.catch(() => undefined);
      }
      const own = { key, report: replay(input) };
      running = own;
      try {
        return await own.report;
      } finally {
        if (running === own) running = null;
      }
    })
    .build() as AnyProcedure;

  return [pool];
}

/** The codes of an answer that tells that the daemon has no procedure `report.pool`: a daemon of an older version. */
const NO_PROCEDURE_CODES: ReadonlySet<unknown> = new Set(["NOT_FOUND", "PROCEDURE_NOT_FOUND"]);

/**
 * This function gives the pool report for the command line. It calls the procedure of the daemon. With no daemon, or with a
 * daemon of an older version that has no such procedure, it reads the store in this process. Each other error goes to the caller.
 */
export async function callPoolReport(connection: Connection | null, input: PoolReportInput, store: { readonly path: string; readonly now: number }): Promise<PoolReport> {
  if (connection !== null) {
    try {
      return await connection.call<PoolReport>(["report", "pool"], input);
    } catch (error) {
      if (!NO_PROCEDURE_CODES.has((error as { code?: unknown } | null)?.code)) throw error;
    }
  }
  return readPoolReport(store.path, input.days, store.now, input.zone ?? computerZone(), input.level);
}
