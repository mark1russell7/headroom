/**
 * The starts of each UTC day of the last days: `headroom starts --daily` and the procedure `starts.daily`.
 *
 * - The answer has one entry for each day of the span, also for a day with no start in the log.
 * - The command reads the start log from its file, so it needs no daemon.
 * - The procedure reads the log in a worker thread (`readStartsDailyInWorker`). A read adds up the start rows of
 *   the log. Thus the event loop of the daemon must not do it.
 * - Each read is a span `starts daily` with the counts as attributes. The names of the programs and of the holders are not
 *   attributes. The metrics count the reads by their outcome and measure their time.
 */

import { existsSync } from "node:fs";
import { dailyByHolder, dailyByProgram, dailyStarts, firstDailyDay, openStartLog, type DailyHolderStarts, type DailyProgramStarts } from "@headroom/core";
import type { Meter } from "@opentelemetry/api";
import { measuredReport } from "./report-run.ts";
import { workerResult } from "./worker-result.ts";

/** The days of `--daily` with no `--days`. */
export const DAILY_DAYS_DEFAULT = 7;
/** The groups of the rows of a day: the program of the parent and the program, or the owner of `headroom status`. */
export const DAILY_GROUPS = ["program", "holder"] as const;
/** One of `DAILY_GROUPS`. */
export type DailyGroup = (typeof DAILY_GROUPS)[number];

/** The name of the span of one read of the daily starts. */
export const STARTS_DAILY_SPAN = "starts daily";
/** The reads of the daily starts, with the attribute `headroom.report.outcome`: `pass`, `none` (no start log) or `error`. */
export const STARTS_DAILY_READS_METRIC = "headroom.starts.daily.reads";
/** The time of a read of the daily starts, in seconds. */
export const STARTS_DAILY_DURATION_METRIC = "headroom.starts.daily.duration";

const DAY_MS = 86_400_000;

/** The starts of one UTC day. */
export interface StartsOfDay {
  /** The UTC day, for example "2026-12-05". */
  readonly day: string;
  /** All the starts of the day in the log. */
  readonly starts: number;
  /** The groups of the day, the most starts first. A day with no start in the log has none. */
  readonly rows: readonly (DailyProgramStarts | DailyHolderStarts)[];
}

/** The answer of the procedure `starts.daily`. */
export interface StartsDailyAnswer {
  readonly by: DailyGroup;
  /** The first UTC day with a count in the log, or `null` for an empty log. The log did not measure a day before it. */
  readonly firstDay: string | null;
  /** One entry for each day of the span, the oldest day first. */
  readonly days: readonly StartsOfDay[];
}

/** The input of a read. */
export interface StartsDailyInput {
  /** The file of the start log. */
  readonly path: string;
  /** The count of the UTC days. The last one is the day of `now`. */
  readonly days: number;
  readonly by: DailyGroup;
  /** The time of the read in ms since the epoch. */
  readonly now: number;
}

/** This function gives the starts of each of the last `days` UTC days. It gives `null` when the file of the log is not there. */
export function readStartsDaily(input: StartsDailyInput): StartsDailyAnswer | null {
  if (!existsSync(input.path)) return null;
  const db = openStartLog(input.path);
  try {
    const all = dailyStarts(db, input.days, input.now);
    const rows: readonly (DailyProgramStarts | DailyHolderStarts)[] = input.by === "holder" ? dailyByHolder(all) : dailyByProgram(all);
    const days = Array.from({ length: input.days }, (_, index) => {
      const day = new Date(input.now - (input.days - 1 - index) * DAY_MS).toISOString().slice(0, 10);
      const own = rows.filter((row) => row.day === day);
      return { day, starts: own.reduce((sum, row) => sum + row.starts, 0), rows: own };
    });
    return { by: input.by, firstDay: firstDailyDay(db), days };
  } finally {
    db.close();
  }
}

/** This function runs `readStartsDaily` in a worker thread, so the event loop of the caller stays free during the read. */
export function readStartsDailyInWorker(input: StartsDailyInput): Promise<StartsDailyAnswer | null> {
  return workerResult(new URL("./starts-daily-worker.ts", import.meta.url), input, { name: "the starts of each day" });
}

/**
 * This function does a read in a span `starts daily`, and records its outcome and its time (`measuredReport`). With no
 * `meter`, the meter comes from the global provider at the time of the call.
 */
export function tracedStartsDaily(
  input: StartsDailyInput,
  read: (input: StartsDailyInput) => Promise<StartsDailyAnswer | null> | StartsDailyAnswer | null,
  meter?: Meter,
): Promise<StartsDailyAnswer | null> {
  return measuredReport(
    { span: STARTS_DAILY_SPAN, runs: STARTS_DAILY_READS_METRIC, duration: STARTS_DAILY_DURATION_METRIC, what: "the reads of the starts of each day" },
    { "headroom.starts.daily.days": input.days, "headroom.starts.daily.by": input.by },
    meter,
    async () => read(input),
    (answer) =>
      answer === null
        ? { outcome: "none", attributes: {} }
        : {
            outcome: "pass",
            attributes: {
              "headroom.starts.daily.days_with_starts": answer.days.filter((day) => day.starts > 0).length,
              "headroom.starts.daily.starts": answer.days.reduce((sum, day) => sum + day.starts, 0),
            },
          },
  );
}
