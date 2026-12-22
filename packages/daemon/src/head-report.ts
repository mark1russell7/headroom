/**
 * `headroom report head [--days 7] [--json]` (h318): the replay of the head wait over each hour of the last days.
 *
 * The report reads the store read-only. It replays each hour on the real broker with head waits of 0, 1, 2, 5 and 10
 * minutes. It then gives the gate of the wait in force against the old wait of 10 minutes (`head-backtest.ts` of the core).
 * The procedure `report.head` of the daemon makes the report in a worker thread. With no daemon, the CLI process makes it.
 *
 * - The flip is the same gate with the two waits in the other order. When it fails too, no wait is best in each hour.
 * - The real waits of an hour are next to its replay. A large difference tells that the replay does not have the cause of
 *   the waits, for example the start cap.
 */
import { HEAD_BACKTEST_BASE_MS, HEAD_BACKTEST_WAITS_MS, HEAD_WAIT_DEFAULT_MS, headBacktest, headGate, headHours, headValues, MEMORY_RESERVE_DEFAULT_MB, readPoolHistory, type HeadGate, type HeadMeasure, type HeadRise, type PoolHistory } from "@headroom/core";
import { quantile } from "@mark1russell7/rigor-statistics";

/** The usage of the report. */
export const HEAD_REPORT_USAGE = "headroom report head [--days 7] [--json]";

const DAY_MS = 86_400_000;
const MINUTE_MS = 60_000;

/** The least sum of the waits of an hour, in the replay, that gives the hour a row in the report. */
const ROW_SUM_MS = MINUTE_MS;

/** The measures of one hour at one head wait: the median over the grids of ticks. */
export interface HeadReportCell {
  readonly headWaitMs: number;
  readonly sumMs: number;
  readonly p95Ms: number;
  readonly largestMs: number;
  readonly longestMs: number;
}

/** One hour of the report. */
export interface HeadReportHour {
  readonly start: number;
  readonly leases: number;
  readonly realSumMs: number;
  readonly cells: readonly HeadReportCell[];
}

/** The report of the replay of the head wait. */
export interface HeadReport {
  readonly since: number;
  readonly until: number;
  readonly reserveMb: number;
  /** The hours with a request, and the leases of these hours. */
  readonly hours: number;
  readonly leases: number;
  /** The hours whose waits in the replay are 1 minute in sum or more. Only these hours can change the gate. */
  readonly rows: readonly HeadReportHour[];
  /** The gate of each head wait against the old wait of 10 minutes. */
  readonly gates: readonly HeadGate[];
  /** The head wait in force: the default of the broker. */
  readonly headWaitMs: number;
  /** The gate of the old wait against the wait in force. */
  readonly flip: HeadGate;
  /** The verdict of the wait in force. `null` tells that no hour had a wait. */
  readonly passed: boolean | null;
}

/** This function makes the report of a history. */
export function headReport(history: PoolHistory, since: number, until: number, reserveMb: number): HeadReport {
  const hours = headHours(history.leases, history.memory, since, until);
  const counts = new Map(hours.map((hour) => [hour.start, hour.leases.length]));
  const all = headBacktest(hours, reserveMb);
  const rows = all.filter((row) => row.measures.some((each) => each.sumMs >= ROW_SUM_MS));
  const median = (row: (typeof rows)[number], headWaitMs: number, measure: HeadMeasure): number => quantile(headValues(row, headWaitMs, measure), 0.5);
  const gates = HEAD_BACKTEST_WAITS_MS.filter((wait) => wait !== HEAD_BACKTEST_BASE_MS).map((wait) => headGate(rows, wait));
  const inForce = headGate(rows, HEAD_WAIT_DEFAULT_MS);
  return {
    since,
    until,
    reserveMb,
    hours: hours.length,
    leases: hours.reduce((sum, hour) => sum + hour.leases.length, 0),
    rows: rows.map((row) => ({
      start: row.start,
      leases: counts.get(row.start) ?? 0,
      realSumMs: row.realSumMs,
      cells: HEAD_BACKTEST_WAITS_MS.map((headWaitMs) => ({
        headWaitMs,
        sumMs: median(row, headWaitMs, "sumMs"),
        p95Ms: median(row, headWaitMs, "p95Ms"),
        largestMs: median(row, headWaitMs, "largestMs"),
        longestMs: median(row, headWaitMs, "longestMs"),
      })),
    })),
    gates,
    headWaitMs: HEAD_WAIT_DEFAULT_MS,
    flip: headGate(rows, HEAD_BACKTEST_BASE_MS, { baseMs: HEAD_WAIT_DEFAULT_MS }),
    passed: rows.length === 0 ? null : inForce.passed,
  };
}

/** This function reads the report from a store file. It opens the file read-only. */
export function readHeadReport(path: string, days: number, until: number): HeadReport {
  const { history, reserveMb } = readPoolHistory(path, until, { queue: true });
  return headReport(history, until - days * DAY_MS, until, reserveMb ?? MEMORY_RESERVE_DEFAULT_MB);
}

const minutes = (ms: number): string => (ms / MINUTE_MS).toFixed(1);
const hourText = (at: number): string => `${new Date(at).toISOString().slice(0, 13).replace("T", " ")}:00`;
const NAMES: Readonly<Record<HeadMeasure, string>> = { sumMs: "the sum of the waits", p95Ms: "the p95 wait", largestMs: "the longest wait of the largest leases", longestMs: "the longest wait" };

/** This function gives the line of one rise. */
function riseLine(rise: HeadRise): string {
  return `  ${hourText(rise.start)} UTC: ${NAMES[rise.measure]} goes from ${minutes(rise.baseMs)} or less to ${minutes(rise.testMs)} min or more.`;
}

/** This function gives the lines of the report. */
export function headReportLines(report: HeadReport): string[] {
  const waits = HEAD_BACKTEST_WAITS_MS.map((wait) => `${wait / MINUTE_MS} min`).join(", ");
  const lines = [
    `headroom report head: ${hourText(report.since)} to ${hourText(report.until)} UTC, ${report.hours} hours with ${report.leases} leases, reserve ${report.reserveMb} MB.`,
    `Each hour with its real waits, then its replay with a head wait of ${waits}: the sum of the waits / p95 / longest wait of the largest leases / longest wait, in min.`,
    ...report.rows.map((row) => `  ${hourText(row.start)}  ${row.leases} leases, real ${minutes(row.realSumMs)}: ${row.cells.map((cell) => [cell.sumMs, cell.p95Ms, cell.largestMs, cell.longestMs].map(minutes).join("/")).join("  ")}`),
  ];
  if (report.passed === null) return [...lines, "Gate: no read. No hour had a wait of 1 minute in sum in the replay."];
  for (const gate of report.gates) {
    lines.push(`Head wait ${minutes(gate.headWaitMs)} min against ${minutes(HEAD_BACKTEST_BASE_MS)}: ${gate.passed ? "pass" : "fail"}, all waits ${minutes(gate.sumMs)} min against ${minutes(gate.baseSumMs)}.`);
    lines.push(...[...gate.waitRises, ...gate.starvationRises].map(riseLine));
  }
  lines.push(`Flip, the old wait against the wait in force: ${report.flip.passed ? "pass, so the hours do not tell the two waits apart in this direction" : "fail, so the gate can fail"}.`);
  lines.push(...[...report.flip.waitRises, ...report.flip.starvationRises].map(riseLine));
  lines.push(`Gate: ${report.passed ? "PASS" : "FAIL"} for the head wait in force, ${minutes(report.headWaitMs)} min.`);
  return lines;
}
