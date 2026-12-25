/**
 * The quota of the GitHub API in the daemon (H40): the read, its telemetry, the procedure `resources.github` and the
 * command `headroom github`.
 *
 * - The read is `gh api rate_limit`. GitHub does not count it, and `gh` keeps the login, so the daemon sees no token.
 * - The daemon starts it only for a lease with `--when "github>=N"` or for a call of the procedure, at most each minute.
 * - Who uses the quota: GitHub gives no user of a call, because all the sessions have one login. The start log has the
 *   starts of `gh` by their owner. One start can make many calls, so the counts are a sign and not a measure.
 */
import { withErrorKind } from "@mark1russell7/otel-ts/error-kind";
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { parseArgs } from "node:util";
import { COMMAND_FAILED, NOT_SUPPORTED, budgetLeft, countText, GITHUB_BUDGETS, githubBudgetText, GithubQuotaReader, githubRoom, openStartLog, ownStartPath, programStarts, utcClock, type GithubBudgetName, type GithubFacts, type OwnStartPath, type ProgramOwnerStarts } from "@headroom/core";
import type { Printer } from "@mark1russell7/text/print";
import { metrics, SpanKind, SpanStatusCode, trace, type Attributes, type Meter, type ObservableResult } from "@opentelemetry/api";
import { createProcedure, zodAdapter, type AnyProcedure } from "@procedures/client";
import { z } from "zod";
import type { Connection } from "./client.ts";
import { printer } from "./print.ts";
import { readFailures, type ReadFailureReport } from "./read-failures.ts";
import { SERVICE_NAME } from "./spans.ts";

/** The name of the span of one read of the quota. */
export const GITHUB_READ_SPAN = "github quota read";
/** The calls that each budget has left, from the last read. */
export const GITHUB_LEFT_METRIC = "headroom.github.quota.left";
/** The budget of a value: `core` for the REST calls, or `graphql`. */
export const GITHUB_BUDGET_ATTRIBUTE = "headroom.github.budget";

/** The time limit of one read. */
const READ_TIMEOUT_MS = 20_000;
/** The largest answer of one read. A usage report has one item for each day, product and repository. */
const ANSWER_MAX_BYTES = 32 * 1024 * 1024;
/** The window of a budget of GitHub. */
const WINDOW_MS = 3_600_000;
/** The most owners that the command shows. */
const OWNERS_SHOWN = 10;

/** This function gives the text of `gh api` with some arguments. A failed run rejects with the first line of its error output. */
export function ghApi(args: readonly string[], path: OwnStartPath, env: NodeJS.ProcessEnv = process.env): Promise<string> {
  return new Promise((resolve, reject) => {
    ownStartPath(path, () =>
      execFile("gh", ["api", ...args], { env: { ...env, GH_PROMPT_DISABLED: "1" }, timeout: READ_TIMEOUT_MS, maxBuffer: ANSWER_MAX_BYTES, windowsHide: true }, (error, stdout, stderr) => {
        if (error === null) return resolve(stdout);
        if (error.code === "ENOENT") return reject(withErrorKind(new Error("the daemon does not find the program gh", { cause: error }), NOT_SUPPORTED));
        reject(withErrorKind(new Error(stderr.trim().split("\n", 1)[0] || `gh stopped with ${error.code ?? error.signal ?? "an error"}`, { cause: error }), COMMAND_FAILED));
      }),
    );
  });
}

/** This function gives the text of `gh api rate_limit`. */
export function ghRateLimit(env: NodeJS.ProcessEnv = process.env): Promise<string> {
  return ghApi(["rate_limit"], "GitHub quota", env);
}

/** The span and the source of the reads of one budget outside the computer. */
export interface ReadSource {
  /** The name of the source in the count of the failed reads, for example `github quota`. */
  readonly source: string;
  /** The name of the span of one read. */
  readonly span: string;
  readonly attributes: Attributes;
}

/** This function puts a read in a span. A failed read adds 1 to the count of the failed reads of its source. */
export function tracedRead<A extends readonly unknown[], T>(load: (...args: A) => Promise<T>, read: ReadSource, report?: ReadFailureReport): (...args: A) => Promise<T> {
  let failed: ((error: unknown) => void) | undefined;
  return (...args) =>
    trace.getTracer(SERVICE_NAME).startActiveSpan(read.span, { kind: SpanKind.CLIENT, attributes: read.attributes }, async (span) => {
      try {
        return await load(...args);
      } catch (error) {
        span.setStatus({ code: SpanStatusCode.ERROR, message: error instanceof Error ? error.message : String(error) });
        // The meter provider starts after the engine, so the counter comes at the first failure.
        failed ??= readFailures(read.source, metrics.getMeter(SERVICE_NAME), report);
        failed(error);
        throw error;
      } finally {
        span.end();
      }
    });
}

/** This function makes the reader of the quota for the daemon. */
export function githubReader(report?: ReadFailureReport, load: () => Promise<string> = ghRateLimit, now: () => number = Date.now): GithubQuotaReader {
  return new GithubQuotaReader(tracedRead(load, { source: "github quota", span: GITHUB_READ_SPAN, attributes: { "server.address": "api.github.com" } }, report), now);
}

/** This function starts the gauge of the calls left, and gives its stop. The gauge starts no read, and shows only a fresh one. */
export function githubMetrics(last: () => GithubFacts, now: () => number = Date.now, meter: Meter = metrics.getMeter(SERVICE_NAME)): { stop(): void } {
  const gauge = meter.createObservableGauge(GITHUB_LEFT_METRIC, { description: "The calls that each budget of the GitHub API has left", unit: "{call}" });
  const observe = (result: ObservableResult): void => {
    const facts = last();
    if (facts.state !== "ok") return;
    for (const name of GITHUB_BUDGETS) result.observe(budgetLeft(facts.budgets[name], now()), { [GITHUB_BUDGET_ATTRIBUTE]: name });
  };
  gauge.addCallback(observe);
  return { stop: () => gauge.removeCallback(observe) };
}

/** One budget in the answer of `resources.github`. */
export interface GithubBudgetView {
  readonly name: GithubBudgetName;
  readonly limit: number;
  readonly left: number;
  readonly resetsAt: number;
}

/** The answer of `resources.github`. */
export interface GithubView {
  /** The time of the read, or `null` with no read. */
  readonly at: number | null;
  /** The reason that there is no quota, or `null`. */
  readonly error: string | null;
  readonly budgets: readonly GithubBudgetView[];
  /** The start of the window of `ghStarts`: the window of the budget with the least room, or the last hour. */
  readonly from: number;
  /** The starts of the program `gh` since `from`, by the owner of `headroom status`. It is `null` with no start log. */
  readonly ghStarts: readonly ProgramOwnerStarts[] | null;
}

/** This function gives the starts of `gh` from a time out of the start log, or `null` when the log is not there. */
export function ghStartsOf(path: string, from: number): ProgramOwnerStarts[] | null {
  if (!existsSync(path)) return null;
  const db = openStartLog(path);
  try {
    return programStarts(db, "gh", from);
  } finally {
    db.close();
  }
}

/** This function joins the facts of the quota with the starts of `gh` in the same window. */
export function githubView(facts: GithubFacts, starts: (from: number) => readonly ProgramOwnerStarts[] | null, now: number): GithubView {
  if (facts.state !== "ok") {
    const from = now - WINDOW_MS;
    return { at: facts.state === "failed" ? facts.at : null, error: facts.state === "failed" ? facts.error : "no read of the quota", budgets: [], from, ghStarts: starts(from) };
  }
  const room = githubRoom(facts.budgets, now);
  const from = now >= room.resetsAt ? room.resetsAt : room.resetsAt - WINDOW_MS;
  return {
    at: facts.at,
    error: null,
    budgets: GITHUB_BUDGETS.map((name) => ({ name, limit: facts.budgets[name].limit, left: budgetLeft(facts.budgets[name], now), resetsAt: facts.budgets[name].resetsAt })),
    from,
    ghStarts: starts(from),
  };
}

const Empty = z.object({});
type Empty = z.infer<typeof Empty>;

/** This function gives the procedure `resources.github`. */
export function githubProcedures(reader: Pick<GithubQuotaReader, "fresh">, starts: (from: number) => readonly ProgramOwnerStarts[] | null, now: () => number = Date.now): AnyProcedure[] {
  return [
    createProcedure()
      .path(["resources", "github"])
      .input(zodAdapter<Empty>(Empty))
      .output(zodAdapter<GithubView>(z.custom<GithubView>(() => true)))
      .meta({
        description: "Give the quota of the GitHub API that all the sessions share: the calls left of each budget, the time of its reset, and the starts of gh by owner in the window. A read is at most one minute old.",
        args: [],
        output: "json",
        effects: { reads: ["headroom", "github"], writes: [], destructive: false },
      })
      .handler(async (): Promise<GithubView> => githubView(await reader.fresh(), starts, now()))
      .build() as AnyProcedure,
  ];
}

export const GITHUB_USAGE = "headroom github [--json]";

/** This function gives the lines of `headroom github`. */
export function githubLines(view: GithubView): string[] {
  const lines = view.error === null ? [] : [`The GitHub quota is not known: ${view.error}.`];
  for (const budget of view.budgets) {
    lines.push(`${githubBudgetText(budget.name).padEnd(15)} ${countText(budget.left).padStart(6)} of ${countText(budget.limit).padEnd(6)} left, all at ${utcClock(budget.resetsAt)}`);
  }
  if (view.ghStarts === null) return [...lines, "The start log is not there, so the users of gh are not known."];
  if (view.ghStarts.length === 0) return [...lines, `No start of gh since ${utcClock(view.from)}.`];
  lines.push(`Starts of gh since ${utcClock(view.from)}, by owner (one start can make many calls):`);
  for (const each of view.ghStarts.slice(0, OWNERS_SHOWN)) lines.push(`  ${countText(each.starts).padStart(6)}  ${each.holder ?? "(no owner)"}`);
  if (view.ghStarts.length > OWNERS_SHOWN) lines.push(`  ${view.ghStarts.length - OWNERS_SHOWN} more owners: headroom github --json`);
  return lines;
}

/** This function runs `headroom github [--json]`. The exit code is 1 when the quota is not known. */
export async function githubCommand(argv: readonly string[], connection: Connection | null, output: Pick<Printer, "line" | "error"> = printer): Promise<number> {
  const { values } = parseArgs({ args: [...argv], options: { json: { type: "boolean" } } });
  if (connection === null) {
    output.error("headroom does not run. Start it with: headroom service install");
    return 1;
  }
  const view = await connection.call<GithubView>(["resources", "github"], {});
  for (const line of values.json === true ? [JSON.stringify(view, null, 2)] : githubLines(view)) output.line(line);
  return view.error === null ? 0 : 1;
}
