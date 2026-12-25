/**
 * The starts whose command line holds a text, over the last hours: `headroom starts --match <text>` and the procedure
 * `starts.match`.
 *
 * - The command reads the start log from its file, so it needs no daemon.
 * - The procedure reads the log in a worker thread (`readStartsMatchInWorker`). A read of 24 hours scans each start row
 *   of the span, so the event loop of the daemon must not do it.
 * - Each read is a span `starts match` with the counts as attributes. The text is not an attribute: it can be a part of a
 *   secret in a command line. The metrics count the reads by their outcome and measure their time.
 */

import { withErrorKind } from "@mark1russell7/otel-ts/error-kind";
import { existsSync } from "node:fs";
import { Worker } from "node:worker_threads";
import { matchStarts, openStartLog } from "@headroom/core";
import { metrics, type Meter } from "@opentelemetry/api";
import { inChildSpanAsync, SERVICE_NAME } from "./spans.ts";

/** The hours of `--match` with no `--hours`. */
export const MATCH_HOURS_DEFAULT = 24;
/** The most hours of `--match`: the log keeps its rows 24 hours. */
export const MATCH_HOURS_MAX = 24;
/** The longest text of `--match`. */
export const MATCH_TEXT_MAX = 1000;

/** The name of the span of one read of the starts that match a text. */
export const STARTS_MATCH_SPAN = "starts match";
/** The reads of the starts that match a text, with the attribute `headroom.starts.match.outcome`: `read`, `no_log` or `error`. */
export const STARTS_MATCH_READS_METRIC = "headroom.starts.match.reads";
/** The time of a read of the starts that match a text, in seconds. */
export const STARTS_MATCH_DURATION_METRIC = "headroom.starts.match.duration";

const HOUR_MS = 3_600_000;

/** The answer of `headroom starts --match --json` and of the procedure `starts.match`. */
export interface StartsMatchAnswer {
  /** The text that each counted command line holds. */
  readonly text: string;
  readonly hours: number;
  /** The starts of `node` or `node.exe` whose command line holds the text. */
  readonly node: number;
  /** All the starts whose command line holds the text. */
  readonly all: number;
  /** The time that the count covers, as ISO times. It starts later than `hours` before `to` when the log is younger. */
  readonly span: { readonly from: string; readonly to: string };
}

/** The input of a read. */
export interface StartsMatchInput {
  /** The file of the start log. */
  readonly path: string;
  readonly text: string;
  readonly hours: number;
  /** The end of the span in ms since the epoch. */
  readonly now: number;
}

/**
 * This function counts the starts of the last `hours` before `now` whose command line holds `text`. It gives `null` when
 * the file of the log is not there.
 */
export function readStartsMatch(input: StartsMatchInput): StartsMatchAnswer | null {
  if (!existsSync(input.path)) return null;
  const db = openStartLog(input.path);
  try {
    const match = matchStarts(db, input.text, input.now - input.hours * HOUR_MS, input.now);
    return { text: input.text, hours: input.hours, node: match.node, all: match.all, span: { from: new Date(match.from).toISOString(), to: new Date(match.to).toISOString() } };
  } finally {
    db.close();
  }
}

/** The message of the worker: the answer, or the text of the error. */
export type StartsMatchMessage = { readonly answer: StartsMatchAnswer | null } | { readonly error: string };

/** This function runs `readStartsMatch` in a worker thread, so the event loop of the caller stays free during the scan. */
export function readStartsMatchInWorker(input: StartsMatchInput): Promise<StartsMatchAnswer | null> {
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL("./starts-match-worker.ts", import.meta.url), { workerData: input });
    let settled = false;
    worker.once("message", (message: StartsMatchMessage) => {
      settled = true;
      if ("error" in message) reject(withErrorKind(new Error(message.error), "bug"));
      else resolve(message.answer);
    });
    worker.once("error", (error) => {
      settled = true;
      reject(error);
    });
    worker.once("exit", (code) => {
      if (!settled) reject(withErrorKind(new Error(`The worker of the starts that match a text ended with the code ${code} and no result.`), "bug"));
    });
  });
}

/**
 * This function does a read in a span `starts match`, and records its outcome and its time. With no `meter`, the meter
 * comes from the global provider at the time of the call. Thus a read after the start of the telemetry records its metrics.
 */
export async function tracedStartsMatch(
  input: StartsMatchInput,
  read: (input: StartsMatchInput) => Promise<StartsMatchAnswer | null> | StartsMatchAnswer | null,
  meter: Meter = metrics.getMeter(SERVICE_NAME),
): Promise<StartsMatchAnswer | null> {
  const reads = meter.createCounter(STARTS_MATCH_READS_METRIC, { description: "The reads of the starts whose command line holds a text", unit: "{read}" });
  const duration = meter.createHistogram(STARTS_MATCH_DURATION_METRIC, { description: "The time of a read of the starts whose command line holds a text", unit: "s" });
  const started = performance.now();
  let outcome = "error";
  try {
    return await inChildSpanAsync(STARTS_MATCH_SPAN, { "headroom.starts.match.hours": input.hours }, async (span) => {
      const answer = await read(input);
      outcome = answer === null ? "no_log" : "read";
      span?.setAttribute("headroom.starts.match.outcome", outcome);
      if (answer !== null) span?.setAttributes({ "headroom.starts.match.node": answer.node, "headroom.starts.match.all": answer.all });
      return answer;
    });
  } finally {
    reads.add(1, { "headroom.starts.match.outcome": outcome });
    duration.record((performance.now() - started) / 1000, { "headroom.starts.match.outcome": outcome });
  }
}
