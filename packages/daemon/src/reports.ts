/**
 * The reports of the daemon as procedures. `report.pool` is the walk-forward replay of the grant policy of the memory.
 * `report.pace` is the replay of the pace rule of the starts, with its false pauses. `report.head` is the replay of the
 * head wait over each hour.
 *
 * - The replay reads the store read-only in a worker thread, because it can take minutes. The daemon answers during it.
 * - One replay runs at a time. A second call with the same input joins the replay that runs, and a call with another
 *   input waits for it.
 * - Each replay is a child span of the span of the host, and it adds to a counter and to a histogram of its duration.
 */

import { isGrantPolicy, POOLED_LEVEL } from "@headroom/core";
import { localTime } from "@mark1russell7/algebra/clock";
import type { Meter } from "@opentelemetry/api";
import { createProcedure, zodAdapter, type AnyProcedure } from "@procedures/client";
import { z } from "zod";
import type { Connection } from "./client.ts";
import { readHeadReport, type HeadReport } from "./head-report.ts";
import { readPaceReport, type PaceReport } from "./pace-report.ts";
import { readPoolReport, type PoolReport } from "./pool-report.ts";
import { measuredReport } from "./report-run.ts";
import { workerResult } from "./worker-result.ts";

/** The name of the span of one replay of the grant policy. */
export const POOL_REPORT_SPAN = "pool report";
/** The replays of the grant policy, with the attribute `headroom.report.outcome`: `pass`, `fail`, `none` or `error`. */
export const POOL_REPORT_RUNS_METRIC = "headroom.report.pool.runs";
/** The duration of the replays of the grant policy in seconds, with the same attribute. */
export const POOL_REPORT_DURATION_METRIC = "headroom.report.pool.duration";
/** The name of the span of one report of the pace rule. */
export const PACE_REPORT_SPAN = "pace report";
/** The reports of the pace rule, with the attribute `headroom.report.outcome`: `pass`, `fail`, `none` or `error`. */
export const PACE_REPORT_RUNS_METRIC = "headroom.report.pace.runs";
/** The duration of the reports of the pace rule in seconds, with the same attribute. */
export const PACE_REPORT_DURATION_METRIC = "headroom.report.pace.duration";

/** The name of the span of one replay of the head wait. */
export const HEAD_REPORT_SPAN = "head report";
/** The replays of the head wait, with the attribute `headroom.report.outcome`: `pass`, `fail`, `none` or `error`. */
export const HEAD_REPORT_RUNS_METRIC = "headroom.report.head.runs";
/** The duration of the replays of the head wait in seconds, with the same attribute. */
export const HEAD_REPORT_DURATION_METRIC = "headroom.report.head.duration";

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

/** The input of the worker of the report of the pace rule. */
export interface PaceReportWork {
  readonly path: string;
  readonly days: number;
  readonly until: number;
}

/** This function makes the report of the pace rule in a worker thread. */
export function paceReportInWorker(work: PaceReportWork): Promise<PaceReport> {
  return workerResult(new URL("./pace-report-worker.ts", import.meta.url), work, { name: "the pace report", heapMb: REPORT_HEAP_MB });
}

/** The input of the worker of the replay of the head wait. */
export interface HeadReportWork {
  readonly path: string;
  readonly days: number;
  readonly until: number;
}

/** This function replays the head wait in a worker thread. */
export function headReportInWorker(work: HeadReportWork): Promise<HeadReport> {
  return workerResult(new URL("./head-report-worker.ts", import.meta.url), work, { name: "the head report", heapMb: REPORT_HEAP_MB });
}

/** The options of `reportProcedures`. */
export interface ReportOptions {
  /** The path of the store. The function reads it at each call. */
  readonly path: () => string;
  /** The function that runs the replay. The default runs it in a worker thread. */
  readonly run?: ((work: PoolReportWork) => Promise<PoolReport>) | undefined;
  /** The function that makes the report of the pace rule. The default makes it in a worker thread. */
  readonly runPace?: ((work: PaceReportWork) => Promise<PaceReport>) | undefined;
  /** The function that replays the head wait. The default runs it in a worker thread. */
  readonly runHead?: ((work: HeadReportWork) => Promise<HeadReport>) | undefined;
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

const PaceInput = z.object({
  days: z.number().int().min(1).max(366).default(7).describe("The count of the days of the window, from 1 to 366. Default: 7."),
});
type PaceInput = z.infer<typeof PaceInput>;

const HeadInput = z.object({
  days: z.number().int().min(1).max(31).default(7).describe("The count of the days of the window, from 1 to 31. Default: 7."),
});
type HeadInput = z.infer<typeof HeadInput>;

/** This function makes the procedures of the reports. */
export function reportProcedures(options: ReportOptions): AnyProcedure[] {
  const now = options.now ?? Date.now;
  const run = options.run ?? poolReportInWorker;
  /** The replay that runs, with the key of its input. */
  let running: { readonly key: string; readonly report: Promise<PoolReport> } | null = null;

  /** This function runs one replay, with its span and its metrics. */
  const replay = (input: PoolReportInput): Promise<PoolReport> =>
    measuredReport(
      { span: POOL_REPORT_SPAN, runs: POOL_REPORT_RUNS_METRIC, duration: POOL_REPORT_DURATION_METRIC, what: "the replays of the grant policy of the memory" },
      { "headroom.report.days": input.days, "headroom.report.level": input.level },
      options.meter,
      () => run({ path: options.path(), days: input.days, level: input.level, zone: input.zone ?? computerZone(), until: now() }),
      (report) => ({ outcome: report.passed === null ? "none" : report.passed ? "pass" : "fail", attributes: { "headroom.report.leases": report.leases, "headroom.report.samples": report.samples } }),
    );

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

  const runPace = options.runPace ?? paceReportInWorker;
  const pace = createProcedure()
    .path(["report", "pace"])
    .input(zodAdapter<PaceInput>(PaceInput))
    .output(zodAdapter<PaceReport>(z.custom<PaceReport>(() => true)))
    .meta({
      description: "Measure the pace rule of the starts on the leases of the last days: the false pauses, the storms that it pauses, and the time that a false pause adds.",
      args: [],
      output: "json",
      effects: { reads: ["headroom"], writes: [], destructive: false },
    })
    .handler((input: PaceInput): Promise<PaceReport> =>
      measuredReport(
        { span: PACE_REPORT_SPAN, runs: PACE_REPORT_RUNS_METRIC, duration: PACE_REPORT_DURATION_METRIC, what: "the reports of the pace rule of the starts" },
        { "headroom.report.days": input.days },
        options.meter,
        () => runPace({ path: options.path(), days: input.days, until: now() }),
        (report) => ({
          outcome: report.passed === null ? "none" : report.passed ? "pass" : "fail",
          attributes: { "headroom.report.leases": report.current.leases, "headroom.report.false_pauses": report.current.falsePauses },
        }),
      ),
    )
    .build() as AnyProcedure;

  const runHead = options.runHead ?? headReportInWorker;
  /** The replay of the head wait that runs, with its days. A call with the same days joins it. */
  let replaying: { readonly days: number; readonly report: Promise<HeadReport> } | null = null;
  const replayHead = (days: number): Promise<HeadReport> =>
    measuredReport(
      { span: HEAD_REPORT_SPAN, runs: HEAD_REPORT_RUNS_METRIC, duration: HEAD_REPORT_DURATION_METRIC, what: "the replays of the head wait of the queue" },
      { "headroom.report.days": days },
      options.meter,
      () => runHead({ path: options.path(), days, until: now() }),
      (report) => ({
        outcome: report.passed === null ? "none" : report.passed ? "pass" : "fail",
        attributes: { "headroom.report.leases": report.leases, "headroom.report.hours": report.hours },
      }),
    );
  const head = createProcedure()
    .path(["report", "head"])
    .input(zodAdapter<HeadInput>(HeadInput))
    .output(zodAdapter<HeadReport>(z.custom<HeadReport>(() => true)))
    .meta({
      description: "Replay each hour of the last days with head waits of 0, 1, 2, 5 and 10 minutes. The report has the waits of each hour and the verdict of the gate of the head wait in force.",
      args: [],
      output: "json",
      effects: { reads: ["headroom"], writes: [], destructive: false },
    })
    .handler(async (input: HeadInput): Promise<HeadReport> => {
      while (replaying !== null) {
        if (replaying.days === input.days) return replaying.report;
        await replaying.report.catch(() => undefined);
      }
      const own = { days: input.days, report: replayHead(input.days) };
      replaying = own;
      try {
        return await own.report;
      } finally {
        if (replaying === own) replaying = null;
      }
    })
    .build() as AnyProcedure;

  return [pool, pace, head];
}

/** The codes of an answer that tells that the daemon has no procedure of a report: a daemon of an older version. */
const NO_PROCEDURE_CODES: ReadonlySet<unknown> = new Set(["NOT_FOUND", "PROCEDURE_NOT_FOUND"]);

/**
 * This function gives a report for the command line. It calls the procedure of the daemon. With no daemon, or with a daemon of
 * an older version that has no such procedure, it reads the store in this process. Each other error goes to the caller.
 */
async function callReport<T>(connection: Connection | null, name: string, input: object, read: () => T): Promise<T> {
  if (connection !== null) {
    try {
      return await connection.call<T>(["report", name], input);
    } catch (error) {
      if (!NO_PROCEDURE_CODES.has((error as { code?: unknown } | null)?.code)) throw error;
    }
  }
  return read();
}

/** This function gives the pool report for the command line, from the daemon or from the store. */
export function callPoolReport(connection: Connection | null, input: PoolReportInput, store: { readonly path: string; readonly now: number }): Promise<PoolReport> {
  return callReport(connection, "pool", input, () => readPoolReport(store.path, input.days, store.now, input.zone ?? computerZone(), input.level));
}

/** This function gives the report of the pace rule for the command line, from the daemon or from the store. */
export function callPaceReport(connection: Connection | null, input: { readonly days: number }, store: { readonly path: string; readonly now: number }): Promise<PaceReport> {
  return callReport(connection, "pace", input, () => readPaceReport(store.path, input.days, store.now));
}

/** This function gives the replay of the head wait for the command line, from the daemon or from the store. */
export function callHeadReport(connection: Connection | null, input: { readonly days: number }, store: { readonly path: string; readonly now: number }): Promise<HeadReport> {
  return callReport(connection, "head", input, () => readHeadReport(store.path, input.days, store.now));
}
