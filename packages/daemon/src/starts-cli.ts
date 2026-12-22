/**
 * The `headroom starts` command (H193): it reads the start log from its file, so it needs no daemon.
 *
 * - `headroom starts <pid> [--at <time>] [--json]`: the starts of a pid, each with its program, its command line, its exit,
 *   its parents and the reuse of the pid before it. A crash dump gives the pid and the time.
 * - `headroom starts --top [--hours <n>] [--json]`: the starters with the most starts, by program and by the command line
 *   of the parent. It also ranks the pairs of a program and its parent program. The span is the last hour or the last
 *   `n` hours. The user cuts the top starters. Each known wasteful pair shows with its cause, its fix and the callers of
 *   its parent.
 * - `headroom starts --slow [--hours <n>] [--json]` (H199): the spread of the lag and of the commit time over the span,
 *   and each slow step of the writer with its cause. The 1-minute samples of the store tell the state of the system in
 *   the minute of each step. `--gate` examines the p99 lag of the span against its limit of 250 ms. The exit code is 0 only
 *   when the limit holds and the histograms cover 90 % of the span.
 * - `headroom starts --daily [--days <n>] [--by program|holder] [--json]`: the starts of each UTC day of the last 7 days
 *   or the last `n` days (`dailyStarts`). `--by program` is the default: it groups them by the program of the parent and
 *   the program. `--by holder` groups them by the owner of `headroom status` and its kind, for example `session:<name>`.
 *   The counts of a day stay after the 24 hours of the log, for 400 days. The text gives the top 15 rows of each day.
 *   `--json` gives all of them.
 * - `headroom starts --owners [--hours <n>] [--budget <n>] [--json]`: the starts of each owner against a budget of starts a
 *   minute (`ownerStartBudget`). It leaves out the starts of the harness. The exit code is 3 when an owner passes the budget,
 *   so a scheduled job can use the command as a gate.
 * - `headroom starts --match <text> [--hours <n>] [--json]`: the count of the starts whose command line holds the text,
 *   and of the node starts among them. The span is the last 24 hours or the last `n` hours (`starts-match.ts`).
 *
 * The daemon also calls `writeStartsBeforeStop` after an unclean stop, for example a bugcheck. It keeps the starts of the
 * last 2 minutes before the stop in a JSON file, so they stay after the 24 hours of the log. The daemon calls it in a worker
 * thread after it binds its port (`starts-before-stop.ts`).
 */

import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import {
  dailyByHolder,
  dailyByProgram,
  dailyStarts,
  DRIVE_SAMPLE_PREFIX,
  lastStartBefore,
  type MissReason,
  openStartLog,
  OWNER_START_BUDGET,
  ownerStartBudget,
  parentsOf,
  rankStarters,
  slowStepCause,
  slowStepsBetween,
  START_LOG_DAILY_KEEP_DAYS,
  START_LOG_SLOW_MS,
  startLogLagGate,
  startLogSpan,
  startLogSpreads,
  startsBetween,
  startsOfPid,
  type DailyHolderStarts,
  type DailyProgramStarts,
  type LoggedStart,
  type OwnerStarter,
  type OwnerStartReport,
  type RankedPair,
  type RankedStarter,
  type ResourceRow,
  type SlowCause,
  type SlowStep,
  type SlowStepContext,
  type StartLogLagGate,
  type StartLogSpread,
  type StartLogSpreads,
  type WasteFinding,
} from "@headroom/core";
import { MATCH_HOURS_DEFAULT, MATCH_HOURS_MAX, MATCH_TEXT_MAX, readStartsMatch, tracedStartsMatch } from "./starts-match.ts";

export const STARTS_USAGE =
  "headroom starts <pid> [--at <time>] [--json] | headroom starts --top|--slow [--hours <n>] [--json] | headroom starts --slow --gate [--hours <n>] [--json] | headroom starts --match <text> [--hours <n>] [--json] | headroom starts --owners [--hours <n>] [--budget <n>] [--json] | headroom starts --daily [--days <n>] [--by program|holder] [--json]";

/** The outputs of the command. The tests replace them. */
export interface StartsOutput {
  readonly out: (text: string) => void;
  readonly err: (text: string) => void;
}

/** The sources of `headroom starts` besides the start log. The tests replace them. */
export interface StartsSources {
  /** The clock: the end of the span of `--slow`, and the last day of `--daily`. */
  readonly now?: (() => number) | undefined;
  /** The 1-minute samples of the store from `from` to `to`, or `null` when the store cannot be read. */
  readonly samples?: ((from: number, to: number) => readonly ResourceRow[] | null) | undefined;
}

/** The samples that tell the state of the system in the minute of a slow step. */
export const SLOW_SAMPLE_IDS: readonly string[] = ["memory", "commit", "cpu", "procs:traced", DRIVE_SAMPLE_PREFIX];
/** The farthest sample from a slow step that tells its state: the samples come each minute. */
const SAMPLE_NEAR_MS = 90_000;

const CONSOLE: StartsOutput = { out: (text) => console.log(text), err: (text) => console.error(text) };
const HOUR_MS = 3_600_000;
/** The time around `--at` in which a start of the pid counts. */
const NEAR_MS = 600_000;
/** The most starts of a pid in the text. `--json` gives all of them. */
const SHOWN = 5;
const TOP = 20;
/** The longest text of a command line in a line of the ranking. */
const TEXT_CHARS = 160;
/** The time before an unclean stop that `writeStartsBeforeStop` keeps. */
export const BEFORE_STOP_MS = 120_000;

/** This function writes a time in UTC with ms: "2026-11-16 07:10:16.413 UTC". */
function timeText(ms: number): string {
  return `${new Date(ms).toISOString().replace("T", " ").replace("Z", "")} UTC`;
}

/** This function writes an exit code: in hexadecimal when it is an NTSTATUS, for example 0xC0000142. */
function exitCodeText(code: number | null): string {
  if (code === null) return "an unknown exit code";
  return code >= 0x8000_0000 ? `exit code 0x${code.toString(16).toUpperCase()}` : `exit code ${code}`;
}

/** This function cuts a long text to `chars` characters. */
function cut(text: string | null, chars = TEXT_CHARS): string {
  if (text === null) return "(not read)";
  return text.length <= chars ? text : `${text.slice(0, chars - 1)}…`;
}

/** The text of each reason of a start with no program or no command line. */
const MISS_TEXT: Readonly<Record<MissReason, string>> = {
  gone: "the process ended before the read",
  refused: "Windows did not open the process",
  failed: "a read of the process failed",
};

/** This function writes the lines of one start, with its parents. */
function startLines(start: LoggedStart, parents: readonly LoggedStart[]): string[] {
  const created = start.createdAt === null ? "" : ` (created ${timeText(start.createdAt)})`;
  const end = start.exit === null ? "No exit is in the log." : `It ended ${timeText(start.exit.at)} with ${exitCodeText(start.exit.exitCode)}.`;
  const lines = [`Process ${start.pid}: in the log at ${timeText(start.at)}${created}. ${end}`, `  Program: ${start.image ?? "(not read)"}`, `  Command: ${start.command ?? "(not read)"}`];
  if (start.miss !== null) lines.push(`  Not read, because ${MISS_TEXT[start.miss]}.`);
  if (start.adopted) lines.push("  It ran before the trace put it in a job: it is an adoption, not a start.");
  if (start.reuseMs !== null) lines.push(`  The pid was free for ${start.reuseMs.toLocaleString("en-US")} ms: a traced process with this pid ended before this creation.`);
  let indent = "  ";
  for (const parent of parents) {
    lines.push(`${indent}Parent ${parent.pid}: ${parent.image ?? "(not read)"}`, `${indent}  ${cut(parent.command, 400)}`);
    indent += "  ";
  }
  if (parents.length === 0 && start.ppid !== null) {
    const command = start.parentCommand === null ? "" : ` ${cut(start.parentCommand, 400)}`;
    lines.push(`  Parent ${start.ppid}: not in the log.${command}`);
  }
  return lines;
}

/** This function writes a count of adoptions: "1 process that ran before the trace put it in a job". */
function adoptionText(count: number): string {
  return count === 1 ? "1 process that ran before the trace put it in a job" : `${count.toLocaleString("en-US")} processes that ran before the trace put them in a job`;
}

/** This function writes the lines of a ranking. */
function rankLines(title: string, starters: readonly RankedStarter[]): string[] {
  const lines = [title];
  starters.forEach((starter, index) => {
    lines.push(`  ${String(index + 1).padStart(2)}. ${starter.perMinute.toFixed(1).padStart(8)} a minute  ${cut(starter.text ?? "(not read)")}`);
  });
  return lines;
}

/** This function writes the lines of the ranking of the pairs of a program and the program of its parent. */
function pairLines(pairs: readonly RankedPair[]): string[] {
  const lines = ["By program and the program of its parent:"];
  pairs.forEach((pair, index) => {
    const what = `${pair.child ?? "(not read)"} under ${pair.parent ?? "(a parent that is not in the log)"}`;
    lines.push(`  ${String(index + 1).padStart(2)}. ${pair.perMinute.toFixed(1).padStart(8)} a minute  ${what}`);
  });
  return lines;
}

/** This function writes the lines of the known wasteful pairs with starts in the span, each with its cause, its fix and its callers. */
export function wasteLines(waste: readonly WasteFinding[]): string[] {
  const found = waste.filter((each) => each.starts > 0);
  if (found.length === 0) return ["Known waste: no start of a known wasteful pair."];
  const lines = ["Known waste:"];
  for (const each of found) {
    const parents = `${each.events.toLocaleString("en-US")} of ${each.parentStarts.toLocaleString("en-US")} starts of ${each.parent}`;
    lines.push(
      `  ${each.child} under ${each.parent}: ${each.perMinute.toFixed(1)} a minute (${each.starts.toLocaleString("en-US")} starts from ${parents}).`,
      `    Cause: ${each.cause}.`,
      `    Fix: ${each.fix}.`,
      `    The callers of those ${each.parent} starts, by their command line:`,
      ...each.callers.map((caller, index) => `    ${String(index + 1).padStart(2)}. ${caller.perMinute.toFixed(1).padStart(8)} a minute  ${cut(caller.text)}`),
    );
  }
  return lines;
}

/**
 * This function runs `headroom starts`. `path` is the file of the start log. It gives a promise only for `--match`, whose
 * read has a span.
 */
export function startsCommand(args: readonly string[], path: string, output: StartsOutput = CONSOLE, sources: StartsSources = {}): number | Promise<number> {
  let parsed;
  try {
    parsed = parseArgs({
      args: [...args],
      allowPositionals: true,
      options: {
        top: { type: "boolean" },
        slow: { type: "boolean" },
        gate: { type: "boolean" },
        daily: { type: "boolean" },
        owners: { type: "boolean" },
        budget: { type: "string" },
        match: { type: "string" },
        hours: { type: "string" },
        days: { type: "string" },
        by: { type: "string" },
        at: { type: "string" },
        json: { type: "boolean" },
      },
    });
  } catch (error) {
    output.err(`${error instanceof Error ? error.message : String(error)}\nUsage: ${STARTS_USAGE}`);
    return 2;
  }
  const { values, positionals } = parsed;
  if (values.match !== undefined) return matchCommand(values, positionals, path, output, sources);
  if (values.daily === true || values.days !== undefined || values.by !== undefined) return dailyCommand(values, positionals, path, output, sources);
  if (values.owners === true || values.budget !== undefined) return ownersCommand(values, positionals, path, output);
  const top = values.top === true;
  const slow = values.slow === true;
  // The limit of the gate is for a day.
  const hours = values.hours === undefined ? (values.gate === true ? 24 : 1) : Number(values.hours);
  const pid = positionals.length === 1 ? Number(positionals[0]) : Number.NaN;
  const at = values.at === undefined ? null : Date.parse(values.at);
  const spanned = top || slow;
  const gate = values.gate === true;
  const usable = (top && slow) || (gate && !slow) ? false : spanned ? positionals.length === 0 && hours > 0 && hours <= 24 && values.at === undefined : Number.isInteger(pid) && pid > 0 && values.hours === undefined && (at === null || !Number.isNaN(at));
  if (!usable) {
    output.err(`Usage: ${STARTS_USAGE}`);
    return 2;
  }
  if (!existsSync(path)) {
    output.err(`The start log is not there: ${path}. The daemon writes it while the start trace runs (headroom config start-trace).`);
    return 1;
  }
  const db = openStartLog(path);
  try {
    if (slow) return slowCommand(db, hours, values.json === true, gate, output, sources);
    if (top) {
      const ranking = rankStarters(db, hours * HOUR_MS, TOP);
      if (values.json === true) {
        output.out(JSON.stringify(ranking, null, 2));
        return 0;
      }
      if (ranking === null) {
        output.out(`The start log has no start: ${path}.`);
        return 0;
      }
      const span = `${timeText(ranking.from).slice(0, 16)} to ${timeText(ranking.to).slice(11)}`;
      const reused = ranking.starts > 0 ? Math.round((ranking.reusedUnder60s / ranking.starts) * 1000) / 10 : 0;
      const fast = ranking.starts > 0 ? Math.round((ranking.reusedUnder1s / ranking.starts) * 1000) / 10 : 0;
      output.out(
        [
          `The starters of the last ${hours} h (${span}): ${ranking.starts.toLocaleString("en-US")} starts in the log, ${ranking.perMinute.toFixed(1)} a minute.`,
          ...rankLines("By program:", ranking.images),
          ...rankLines("By the command line of the parent:", ranking.parents),
          ...pairLines(ranking.pairs),
          ...wasteLines(ranking.waste),
          `Pid reuse: ${reused} % of the starts got a pid that a traced process left less than 60 s before, ${fast} % less than 1 s before.`,
          ...(ranking.adopted > 0 ? [`The ranking does not count ${adoptionText(ranking.adopted)}.`] : []),
          "The log has only the processes of the start trace. headroom status gives the part of all the starts that the trace covers.",
        ].join("\n"),
      );
      return 0;
    }
    let starts = startsOfPid(db, pid, 50);
    if (at !== null) {
      const distance = (start: LoggedStart): number => Math.abs((start.createdAt ?? start.at) - at);
      starts = starts.filter((start) => distance(start) <= NEAR_MS).sort((a, b) => distance(a) - distance(b));
    }
    const found = starts.map((start) => ({ ...start, parents: parentsOf(db, start) }));
    if (values.json === true) {
      output.out(JSON.stringify(found, null, 2));
      return 0;
    }
    if (found.length === 0) {
      const span = startLogSpan(db);
      const range = span.from === null || span.to === null ? "no rows" : `${timeText(span.from)} to ${timeText(span.to)}`;
      output.out(`No start of process ${pid}${at === null ? "" : ` near ${timeText(at)}`} is in the start log (${range}). The log has only the processes of the start trace.`);
      return 0;
    }
    const lines = found.slice(0, SHOWN).flatMap((start) => startLines(start, start.parents));
    if (found.length > SHOWN) lines.push(`${found.length - SHOWN} older starts of the pid are in the log. --json gives all of them.`);
    output.out(lines.join("\n"));
    return 0;
  } finally {
    db.close();
  }
}

type StartLogDb = ReturnType<typeof openStartLog>;

/** The options of `headroom starts`, as `parseArgs` gives them. */
interface StartsValues {
  readonly top?: boolean | undefined;
  readonly slow?: boolean | undefined;
  readonly gate?: boolean | undefined;
  readonly daily?: boolean | undefined;
  readonly owners?: boolean | undefined;
  readonly budget?: string | undefined;
  readonly match?: string | undefined;
  readonly hours?: string | undefined;
  readonly days?: string | undefined;
  readonly by?: string | undefined;
  readonly at?: string | undefined;
  readonly json?: boolean | undefined;
}

/** The exit code of `--owners` when an owner passes the budget. */
export const OWNERS_OVER_EXIT = 3;
/** The most owners in the text of `--owners`. `--json` gives all of them. */
const OWNERS_SHOWN = 15;

/** This function writes the lines of the starts of each owner against the budget. */
function ownerLines(report: OwnerStartReport, hours: number): string[] {
  const list = (starters: readonly OwnerStarter[]): string[] => starters.map((each) => `    ${each.starts.toLocaleString("en-US").padStart(8)}  ${cut(each.text)}`);
  const lines = [`The process starts of each owner in the last ${hours} h, budget ${report.budget} a minute in each 10 minutes:`];
  for (const row of report.owners.slice(0, OWNERS_SHOWN)) {
    const counts = `${row.starts.toLocaleString("en-US")} starts, ${row.harness.toLocaleString("en-US")} more of the harness`;
    lines.push(`  ${row.peakPerMinute.toFixed(1).padStart(8)} a minute at the peak  ${row.owner}  (${counts})`);
  }
  if (report.owners.length > OWNERS_SHOWN) lines.push(`  ${report.owners.length - OWNERS_SHOWN} more owners. --json gives all of them.`);
  for (const finding of report.findings) {
    lines.push(
      `Over the budget: ${finding.owner}, ${finding.peakPerMinute.toFixed(1)} a minute from ${timeText(finding.peakAt).slice(0, 16)} UTC. Windows over the budget: ${finding.windows}.`,
      "  The programs with the most starts:",
      ...list(finding.programs),
      "  The callers with the most starts, by their command line:",
      ...list(finding.callers),
    );
  }
  if (report.findings.length === 0) lines.push("No owner is over the budget.");
  if (report.unowned > 0) lines.push(`${report.unowned.toLocaleString("en-US")} starts have no owner in the log, so no budget counts them.`);
  lines.push("The budget does not count the starts of the harness: its git calls and its status line, each with its children.");
  return lines;
}

/**
 * This function runs `headroom starts --owners [--hours <n>] [--budget <n>]`: the starts of each owner against the budget. The
 * exit code is 3 when an owner passes the budget.
 */
function ownersCommand(
  values: StartsValues,
  positionals: readonly string[],
  path: string,
  output: StartsOutput,
): number {
  const hours = values.hours === undefined ? 1 : Number(values.hours);
  const budget = values.budget === undefined ? OWNER_START_BUDGET : Number(values.budget);
  const alone = values.owners === true && values.top !== true && values.slow !== true && values.gate !== true && values.at === undefined && positionals.length === 0;
  if (!alone || !(hours > 0 && hours <= 24) || !(budget > 0 && Number.isFinite(budget))) {
    output.err(`Usage: ${STARTS_USAGE}\n--hours is more than 0 and at most 24. --budget is more than 0.`);
    return 2;
  }
  if (!existsSync(path)) {
    output.err(`The start log is not there: ${path}. The daemon writes it while the start trace runs (headroom config start-trace).`);
    return 1;
  }
  const db = openStartLog(path);
  let report: OwnerStartReport | null;
  try {
    report = ownerStartBudget(db, hours * HOUR_MS, budget);
  } finally {
    db.close();
  }
  if (values.json === true) output.out(JSON.stringify(report, null, 2));
  else output.out(report === null ? `The start log has no start: ${path}.` : ownerLines(report, hours).join("\n"));
  return report !== null && report.findings.length > 0 ? OWNERS_OVER_EXIT : 0;
}

/**
 * This function runs `headroom starts --match <text> [--hours <n>]`: the count of the starts whose command line holds the
 * text, and of the node starts among them. The match is case-sensitive. An adoption is no start.
 */
async function matchCommand(values: StartsValues, positionals: readonly string[], path: string, output: StartsOutput, sources: StartsSources): Promise<number> {
  const text = values.match ?? "";
  const hours = values.hours === undefined ? MATCH_HOURS_DEFAULT : Number(values.hours);
  const usable =
    values.top !== true && values.slow !== true && values.daily !== true && values.owners !== true && values.budget === undefined && values.days === undefined && values.by === undefined && values.at === undefined && positionals.length === 0;
  if (!usable || text === "" || text.length > MATCH_TEXT_MAX || !(hours > 0 && hours <= MATCH_HOURS_MAX)) {
    output.err(`Usage: ${STARTS_USAGE}\n--match is a text of 1 to ${MATCH_TEXT_MAX} characters. --hours is a number above 0, at most ${MATCH_HOURS_MAX}.`);
    return 2;
  }
  const answer = await tracedStartsMatch({ path, text, hours, now: (sources.now ?? Date.now)() }, readStartsMatch);
  if (answer === null) {
    output.err(`The start log is not there: ${path}. The daemon writes it while the start trace runs (headroom config start-trace).`);
    return 1;
  }
  if (values.json === true) {
    output.out(JSON.stringify(answer, null, 2));
    return 0;
  }
  const span = `${timeText(Date.parse(answer.span.from)).slice(0, 16)} to ${timeText(Date.parse(answer.span.to)).slice(0, 16)} UTC`;
  const starts = answer.all === 1 ? "1 start" : `${answer.all.toLocaleString("en-US")} starts`;
  output.out(
    [
      `The starts whose command line holds ${JSON.stringify(text)}, over the last ${hours} h (${span}): ${starts}, ${answer.node.toLocaleString("en-US")} of them node starts.`,
      "The log has only the processes of the start trace. An adoption is no start. The match is case-sensitive.",
    ].join("\n"),
  );
  return 0;
}

/** The days of `--daily` with no `--days`. */
export const DAILY_DAYS_DEFAULT = 7;
/** The most rows of each day in the text of `--daily`. `--json` gives all of them. */
const DAILY_SHOWN = 15;

/**
 * This function runs `headroom starts --daily [--days <n>] [--by program|holder]`: the starts of each UTC day by the program
 * of the parent and the program, or by the owner of `headroom status`. Each day of the span gets a line, also a day with
 * no start in the log.
 */
function dailyCommand(
  values: StartsValues,
  positionals: readonly string[],
  path: string,
  output: StartsOutput,
  sources: StartsSources,
): number {
  const days = values.days === undefined ? DAILY_DAYS_DEFAULT : Number(values.days);
  const by = values.by ?? "program";
  const usable =
    values.daily === true && values.top !== true && values.slow !== true && values.owners !== true && values.budget === undefined && values.hours === undefined && values.at === undefined && positionals.length === 0;
  if (!usable || !Number.isInteger(days) || days < 1 || days > START_LOG_DAILY_KEEP_DAYS || (by !== "program" && by !== "holder")) {
    output.err(`Usage: ${STARTS_USAGE}\n--days is a whole number from 1 to ${START_LOG_DAILY_KEEP_DAYS}. --by is program or holder.`);
    return 2;
  }
  if (!existsSync(path)) {
    output.err(`The start log is not there: ${path}. The daemon writes it while the start trace runs (headroom config start-trace).`);
    return 1;
  }
  const now = (sources.now ?? Date.now)();
  const db = openStartLog(path);
  let rows: readonly (DailyProgramStarts | DailyHolderStarts)[];
  try {
    const all = dailyStarts(db, days, now);
    rows = by === "holder" ? dailyByHolder(all) : dailyByProgram(all);
  } finally {
    db.close();
  }
  if (values.json === true) {
    output.out(JSON.stringify(rows, null, 2));
    return 0;
  }
  const byDay = new Map<string, (DailyProgramStarts | DailyHolderStarts)[]>();
  for (const row of rows) byDay.set(row.day, [...(byDay.get(row.day) ?? []), row]);
  const what = by === "holder" ? "the owner of headroom status" : "the program of the parent and the program";
  const lines = [`The process starts of each UTC day of the last ${days === 1 ? "day" : `${days} days`}, by ${what}:`];
  for (let index = days - 1; index >= 0; index--) {
    const day = new Date(now - index * 86_400_000).toISOString().slice(0, 10);
    const list = byDay.get(day) ?? [];
    if (list.length === 0) {
      lines.push(`${day}: no start in the log.`);
      continue;
    }
    const total = list.reduce((sum, row) => sum + row.starts, 0);
    lines.push(`${day}: ${total.toLocaleString("en-US")} starts.`);
    for (const row of list.slice(0, DAILY_SHOWN)) {
      const count = row.starts.toLocaleString("en-US").padStart(9);
      if ("holder" in row) lines.push(`  ${count}  ${(row.holder ?? "(not known)").padEnd(32)}  ${row.holderKind ?? ""}`.trimEnd());
      else lines.push(`  ${count}  ${(row.owner ?? "(not read)").padEnd(16)}  ${cut(row.image)}`);
    }
    if (list.length > DAILY_SHOWN) lines.push(`  ${(list.length - DAILY_SHOWN).toLocaleString("en-US")} more rows. --json gives all of them.`);
  }
  lines.push("The log has only the processes of the start trace. An adoption is no start.");
  if (by === "holder") lines.push("(not known) is a start with no owner: a row of an older version, or a start that the daemon did not give an owner.");
  output.out(lines.join("\n"));
  return 0;
}

/** A slow step of the writer with its cause, and the state of the system in its minute (H199). */
export interface ExplainedSlowStep extends SlowStep {
  readonly cause: SlowCause;
  readonly context: SlowStepContext | null;
}

/** The most slow steps in the text of `--slow`. `--json` gives all of them. */
const SLOW_SHOWN = 50;

/**
 * This function gives the state of the system at a time: the nearest sample of each instance, at most 90 s away. It
 * gives `null` when no sample is near.
 */
export function contextAt(samples: readonly ResourceRow[], at: number): SlowStepContext | null {
  const nearest = new Map<string, ResourceRow>();
  for (const row of samples) {
    const distance = Math.abs(row.at - at);
    if (distance > SAMPLE_NEAR_MS) continue;
    const before = nearest.get(row.id);
    if (before === undefined || distance < Math.abs(before.at - at)) nearest.set(row.id, row);
  }
  if (nearest.size === 0) return null;
  const cpu = nearest.get("cpu");
  let busiestDrive: { readonly mount: string; readonly busyPercent: number } | null = null;
  for (const { id, used } of nearest.values()) {
    if (!id.startsWith(DRIVE_SAMPLE_PREFIX) || used === null || used <= (busiestDrive?.busyPercent ?? -1)) continue;
    busiestDrive = { mount: id.slice(DRIVE_SAMPLE_PREFIX.length), busyPercent: used };
  }
  return {
    memoryFreeMb: nearest.get("memory")?.free ?? null,
    commitFreeMb: nearest.get("commit")?.free ?? null,
    coresUsed: cpu?.used ?? null,
    cores: cpu?.capacity ?? null,
    tracedPerMinute: nearest.get("procs:traced")?.used ?? null,
    busiestDrive,
  };
}

/** This function writes a time in ms: with one decimal under 10 ms, else with the separators of thousands. */
function spreadMs(ms: number): string {
  return ms < 10 ? `${ms.toFixed(1)} ms` : `${Math.round(ms).toLocaleString("en-US")} ms`;
}

/** This function writes a spread: "61 ms at the median, 240 ms at p99 and 2,327 ms at most (12,400 starts)". */
function spreadText(spread: StartLogSpread, unit: string): string {
  return `${spreadMs(spread.p50)} at the median, ${spreadMs(spread.p99)} at p99 and ${spreadMs(spread.max)} at most (${spread.count.toLocaleString("en-US")} ${unit})`;
}

/** This function writes the lines of the spreads of a span. */
function spreadLines(spreads: StartLogSpreads, from: number): string[] {
  if (spreads.lag === null && spreads.write === null) return ["  The log has no histogram of this span. The writer writes the histograms of each 10 minutes."];
  const lines: string[] = [];
  if (spreads.lag !== null) lines.push(`  The time from the creation of a new process to its row on the disk: ${spreadText(spreads.lag, "starts")}.`);
  if (spreads.write !== null) lines.push(`  The time of a commit: ${spreadText(spreads.write, "commits")}.`);
  if (spreads.from !== null && spreads.from > from + 600_000) lines.push(`  The histograms start at ${timeText(spreads.from)}: the log has no older histogram.`);
  return lines;
}

/** This function writes the line of the lag gate. */
export function gateLine(gate: StartLogLagGate): string {
  const cover = `The histograms cover ${Math.round(gate.covered * 100)} % of the span.`;
  if (gate.state === "not-measured") return `The gate of the lag is not measured. ${cover}`;
  const p99 = spreadMs(gate.p99Ms ?? 0);
  return gate.state === "holds"
    ? `The gate of the lag holds: the p99 is ${p99}, and the limit is ${gate.limitMs} ms. ${cover}`
    : `The gate of the lag fails: the p99 is ${p99}, above the limit of ${gate.limitMs} ms. ${cover}`;
}

/** This function writes the line of a slow step. */
export function slowLine(step: ExplainedSlowStep): string {
  const lag = step.lagMs === null ? "" : `, lag ${step.lagMs.toLocaleString("en-US")} ms`;
  return `  ${timeText(step.at)}  ${step.kind} ${spreadMs(step.ms)}${lag}: ${step.cause.text}`;
}

/** The writer of the start log over a span: the spreads, the gate of the lag, and each slow step with its cause. */
export interface SlowReport {
  readonly from: number;
  readonly to: number;
  readonly spreads: StartLogSpreads;
  readonly gate: StartLogLagGate;
  readonly steps: readonly ExplainedSlowStep[];
  /** False when the samples of the store were not read. The causes then have no state of the system. */
  readonly sampled: boolean;
}

/** This function reads the slow report of a span (H199). `headroom starts --slow` and the check of the daemon use it. */
export function slowReport(db: StartLogDb, from: number, to: number, readSamples?: StartsSources["samples"]): SlowReport {
  const spreads = startLogSpreads(db, from, to);
  const found = slowStepsBetween(db, from, to);
  const samples = found.length === 0 ? [] : (readSamples?.(from - SAMPLE_NEAR_MS, to + SAMPLE_NEAR_MS) ?? null);
  const steps = found.map((step): ExplainedSlowStep => {
    const context = samples === null ? null : contextAt(samples, step.at);
    return { ...step, cause: slowStepCause(step, context), context };
  });
  return { from, to, spreads, gate: startLogLagGate(spreads, to - from), steps, sampled: samples !== null };
}

/** This function runs `headroom starts --slow` (H199): the spreads of the span, and each slow step with its cause. */
function slowCommand(db: StartLogDb, hours: number, json: boolean, gated: boolean, output: StartsOutput, sources: StartsSources): number {
  const to = (sources.now ?? Date.now)();
  const from = to - hours * HOUR_MS;
  const { spreads, gate, steps: explained, sampled } = slowReport(db, from, to, sources.samples);
  const code = gated && gate.state !== "holds" ? 1 : 0;
  if (json) {
    output.out(JSON.stringify({ from, to, spreads, gate, steps: explained }, null, 2));
    return code;
  }
  const span = `${timeText(from).slice(0, 16)} to ${timeText(to).slice(11, 16)} UTC`;
  const lines = [`The start log over the last ${hours} h (${span}):`, ...spreadLines(spreads, from), ...(gated ? [gateLine(gate)] : [])];
  if (explained.length === 0) lines.push(`No step of the writer was slow (above ${START_LOG_SLOW_MS} ms).`);
  else {
    const what = explained.length === 1 ? "1 step of the writer was slow" : `${explained.length.toLocaleString("en-US")} steps of the writer were slow`;
    lines.push(`${what} (above ${START_LOG_SLOW_MS} ms, or a commit with a lag above it):`, ...explained.slice(-SLOW_SHOWN).map(slowLine));
    if (explained.length > SLOW_SHOWN) lines.push(`  ${explained.length - SLOW_SHOWN} older slow steps are in the span. --json gives all of them.`);
    if (!sampled) lines.push("The samples of the store were not read, so the state of the system in each minute is not known.");
  }
  output.out(lines.join("\n"));
  return code;
}

/**
 * This function keeps the starts of the last 2 minutes before an unclean stop in a JSON file of `folder`. The log
 * deletes them after 24 hours. `before` is the start of the new daemon: each older row is from the daemon that
 * stopped. It gives the file and the count of starts, or `null` when the log has no start.
 *
 * - The newest start before `before` is a binary search on the rowid. Before H206 it was a scan of the log (4.5 s).
 * - The search of the exits reads no row after the stop. The rows after it are of the next boot, with new processes.
 */
export function writeStartsBeforeStop(path: string, folder: string, before: number): { readonly file: string; readonly starts: number } | null {
  if (!existsSync(path)) return null;
  const db = openStartLog(path);
  try {
    const last = lastStartBefore(db, before);
    if (last === null) return null;
    const starts = startsBetween(db, last - BEFORE_STOP_MS, last, undefined, last);
    const file = join(folder, `starts-before-${new Date(last).toISOString().replace(/[:.]/g, "-")}.json`);
    writeFileSync(file, `${JSON.stringify({ from: last - BEFORE_STOP_MS, to: last, starts }, null, 2)}\n`);
    return { file, starts: starts.length };
  } finally {
    db.close();
  }
}
