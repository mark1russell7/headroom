/**
 * The budgets outside the computer in the daemon (H10). This module reads the npm publishes of the day and the GitHub
 * Actions minutes of the month. It has their telemetry, the procedure `resources.outside` and the texts of `headroom config`.
 *
 * - The npm registry gives the packages of a user with the date of the last version of each. The daemon then reads only the
 *   documents of the packages with a version in the window. It keeps each count until the package changes again.
 * - The Actions minutes come from the usage report of the account, with `gh`, so the daemon sees no token.
 * - A read starts for a job with the condition, for `headroom status` and for a call of the procedure. The least time
 *   between two reads of a budget is 10 minutes. A budget with no setting makes no call.
 */
import { withErrorKind } from "@mark1russell7/otel-ts/error-kind";
import { budgetWindow, OUTSIDE_BUDGETS, OutsideBudgetReader, outsideStatus, outsideWords, parseActionsMinutes, parseNpmPackages, parseNpmPublishes, type BudgetWindow, type Config, type OutsideBudgetName, type OutsideBudgetSetting, type OutsideBudgetSettings, type OutsideBudgetStatus, type OutsideLoad, type OutsideUse } from "@headroom/core";
import { metrics, type BatchObservableResult, type Meter } from "@opentelemetry/api";
import { createProcedure, zodAdapter, type AnyProcedure } from "@procedures/client";
import { z } from "zod";
import { ghApi, tracedRead } from "./github-quota.ts";
import type { ReadFailureReport } from "./read-failures.ts";
import { SERVICE_NAME } from "./spans.ts";

/** The name of the span of one read of a budget. */
export const OUTSIDE_READ_SPAN = "outside budget read";
/** The budget of a span or of a value: `npm-publishes` or `actions-minutes`. */
export const OUTSIDE_BUDGET_ATTRIBUTE = "headroom.outside.budget";
/** The use of each budget in its window, from the last read. */
export const OUTSIDE_USED_METRIC = "headroom.outside.used";
/** The room that each budget has left, from the last read. */
export const OUTSIDE_LEFT_METRIC = "headroom.outside.left";

/** The registry of npm. */
const NPM_REGISTRY = "https://registry.npmjs.org";
/** The most packages that npm gives in one page of its search. */
const NPM_PAGE = 250;
/** The time limit of one call of npm. */
const CALL_TIMEOUT_MS = 20_000;

/** This function gives the text of the answer of a server. */
export type TextFetch = (url: string) => Promise<string>;
/** This function gives the text of `gh api` with some arguments. */
export type GhApi = (args: readonly string[]) => Promise<string>;

/** This function fetches a JSON text of npm. An answer that is not 2xx rejects with its status. */
export const fetchText: TextFetch = async (url) => {
  const answer = await fetch(url, { headers: { accept: "application/json" }, signal: AbortSignal.timeout(CALL_TIMEOUT_MS) });
  if (!answer.ok) {
    await answer.body?.cancel();
    throw withErrorKind(new Error(`npm answered with the status ${answer.status}`), "unavailable");
  }
  return answer.text();
};

/** This function gives the URL of one page of the packages of an npm user. */
export function npmPackagesUrl(account: string, from: number): string {
  return `${NPM_REGISTRY}/-/v1/search?text=${encodeURIComponent(`maintainer:${account}`)}&size=${NPM_PAGE}&from=${from}`;
}

/** This function gives the URL of the document of a package. */
export function npmPackageUrl(name: string): string {
  return `${NPM_REGISTRY}/${encodeURIComponent(name).replaceAll("%40", "@")}`;
}

/** This function makes the read of the npm publishes. It keeps the count of each package until the package gets a new version. */
export function npmPublishesRead(get: TextFetch = fetchText): (setting: OutsideBudgetSetting, window: BudgetWindow) => Promise<number> {
  let kept: { readonly from: number; readonly counts: ReadonlyMap<string, number> } = { from: Number.NaN, counts: new Map() };
  const changedFrom = async (account: string, since: number, from: number): Promise<readonly { readonly name: string; readonly at: number }[]> => {
    const page = parseNpmPackages(await get(npmPackagesUrl(account, from)), since);
    const next = from + page.count;
    return page.count === 0 || next >= page.total ? page.changed : [...page.changed, ...(await changedFrom(account, since, next))];
  };
  return async (setting, window) => {
    const before = kept.from === window.from ? kept.counts : new Map<string, number>();
    const counts = new Map<string, number>();
    for (const { name, at } of await changedFrom(setting.account, window.from, 0)) {
      const key = `${name} ${at}`;
      counts.set(key, before.get(key) ?? parseNpmPublishes(await get(npmPackageUrl(name)), window));
    }
    kept = { from: window.from, counts };
    return [...counts.values()].reduce((sum, each) => sum + each, 0);
  };
}

/** This function reads the Actions minutes of the private repositories of an account in the month of a window. */
export async function actionsMinutesRead(setting: OutsideBudgetSetting, window: BudgetWindow, gh: GhApi = (args) => ghApi(args, "Actions minutes")): Promise<number> {
  const organization = setting.organization === true;
  const month = new Date(window.from);
  const owner = organization ? `organizations/${setting.account}` : `users/${setting.account}`;
  const usage = await gh([`${owner}/settings/billing/usage?year=${month.getUTCFullYear()}&month=${month.getUTCMonth() + 1}`]);
  const list = organization ? `orgs/${setting.account}/repos?type=private&per_page=100` : "user/repos?visibility=private&affiliation=owner&per_page=100";
  const names = await gh(["--paginate", list, "--jq", ".[].full_name"]);
  return parseActionsMinutes(usage, names.split("\n").map((name) => name.trim()).filter((name) => name !== ""));
}

/** This function makes the load of the two budgets, each read in a span. */
export function outsideLoad(report?: ReadFailureReport, get?: TextFetch, gh?: GhApi): OutsideLoad {
  const publishes = npmPublishesRead(get);
  const reads: Readonly<Record<OutsideBudgetName, (setting: OutsideBudgetSetting, window: BudgetWindow) => Promise<number>>> = {
    "npm-publishes": publishes,
    "actions-minutes": (setting, window) => actionsMinutesRead(setting, window, gh),
  };
  const traced = (name: OutsideBudgetName, address: string): ((setting: OutsideBudgetSetting, now: number) => Promise<OutsideUse>) =>
    tracedRead(
      async (setting: OutsideBudgetSetting, now: number): Promise<OutsideUse> => {
        const window = budgetWindow(name, now);
        return { used: await reads[name](setting, window), window };
      },
      { source: outsideWords(name), span: OUTSIDE_READ_SPAN, attributes: { "server.address": address, [OUTSIDE_BUDGET_ATTRIBUTE]: name } },
      report,
    );
  const loads = { "npm-publishes": traced("npm-publishes", "registry.npmjs.org"), "actions-minutes": traced("actions-minutes", "api.github.com") };
  return (name, setting, now) => loads[name](setting, now);
}

/** This function makes the reader of the budgets for the daemon. The settings are the ones at the time of each read. */
export function outsideReader(settings: () => OutsideBudgetSettings, report?: ReadFailureReport, load: OutsideLoad = outsideLoad(report), now: () => number = Date.now): OutsideBudgetReader {
  return new OutsideBudgetReader(settings, load, now);
}

/** This function starts the gauges of the budgets, and gives their stop. The gauges start no read, and a budget with no read gives no value. */
export function outsideMetrics(statuses: () => readonly OutsideBudgetStatus[], meter: Meter = metrics.getMeter(SERVICE_NAME)): { stop(): void } {
  const used = meter.createObservableGauge(OUTSIDE_USED_METRIC, { description: "The use of each budget outside the computer in its window", unit: "1" });
  const left = meter.createObservableGauge(OUTSIDE_LEFT_METRIC, { description: "The room that each budget outside the computer has left", unit: "1" });
  const observables = [used, left];
  const observe = (result: BatchObservableResult): void => {
    for (const each of statuses()) {
      const attributes = { [OUTSIDE_BUDGET_ATTRIBUTE]: each.name };
      if (each.used !== null) result.observe(used, each.used, attributes);
      if (each.left !== null) result.observe(left, each.left, attributes);
    }
  };
  meter.addBatchObservableCallback(observe, observables);
  return { stop: () => meter.removeBatchObservableCallback(observe, observables) };
}

/** This function gives the status of each budget with a setting, from the last reads. It starts no read. */
export function lastStatuses(reader: Pick<OutsideBudgetReader, "last">, settings: () => OutsideBudgetSettings, now: () => number = Date.now): OutsideBudgetStatus[] {
  const limits = settings();
  return OUTSIDE_BUDGETS.flatMap((name) => outsideStatus(name, reader.last(name), limits[name]?.limit, now()) ?? []);
}

const Empty = z.object({});
type Empty = z.infer<typeof Empty>;

/** This function gives the procedure `resources.outside`. */
export function outsideProcedures(reader: Pick<OutsideBudgetReader, "fresh" | "last">, settings: () => OutsideBudgetSettings, now: () => number = Date.now): AnyProcedure[] {
  return [
    createProcedure()
      .path(["resources", "outside"])
      .input(zodAdapter<Empty>(Empty))
      .output(zodAdapter<readonly OutsideBudgetStatus[]>(z.custom<readonly OutsideBudgetStatus[]>(() => true)))
      .meta({
        description: "Give the budgets outside the computer that have a setting: the npm publishes of today and the GitHub Actions minutes of this month, each with its use, its limit, the time of the read and the time of the reset. A read is at most 10 minutes old.",
        args: [],
        output: "json",
        effects: { reads: ["headroom", "npm", "github"], writes: [], destructive: false },
      })
      .handler(async (): Promise<readonly OutsideBudgetStatus[]> => {
        await Promise.all(OUTSIDE_BUDGETS.map((name) => reader.fresh(name)));
        return lastStatuses(reader, settings, now);
      })
      .build() as AnyProcedure,
  ];
}

/** The use of the two settings in `headroom config`. */
export const OUTSIDE_CONFIG_USAGE = "headroom config npm-publishes <npm user> <limit a day>|--clear, or headroom config actions-minutes <login> <limit a month> [--org]|--clear";

/** This function tells if a name of `headroom config` is a budget. */
export function isOutsideBudget(name: string): name is OutsideBudgetName {
  return OUTSIDE_BUDGETS.some((each) => each === name);
}

/** This function gives the new setting for `headroom config <budget> <account> <limit>`, or `undefined` for a wrong use. The other budget stays. */
export function outsideChange(current: OutsideBudgetSettings, name: OutsideBudgetName, values: readonly string[], options: { readonly clear: boolean; readonly organization: boolean }): OutsideBudgetSettings | null | undefined {
  const { [name]: _old, ...others } = current;
  if (options.clear) return values.length > 0 || options.organization ? undefined : Object.keys(others).length === 0 ? null : others;
  const [account, limit] = values;
  if (values.length !== 2 || account === undefined || limit === undefined || !/^\d+$/.test(limit)) return undefined;
  if (options.organization && name !== "actions-minutes") return undefined;
  return { ...others, [name]: { account, limit: Number(limit), ...(options.organization ? { organization: true } : {}) } };
}

/** This function gives the lines of the two settings for `headroom config`. A daemon of an older version gives no line. */
export function outsideConfigLines(config: Partial<Pick<Config, "outsideBudgets">>): string[] {
  const settings = config.outsideBudgets;
  if (settings === undefined) return [];
  return OUTSIDE_BUDGETS.map((name) => {
    const setting = settings[name];
    if (setting === undefined) return `${name}: not set. A job with the condition ${name}>=N waits.`;
    return `${name}: ${setting.limit} for the ${setting.organization === true ? "organization" : "user"} ${setting.account}. The condition ${name}>=N compares the room of ${name === "npm-publishes" ? "today" : "this month"}.`;
  });
}
