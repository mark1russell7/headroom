/**
 * The quota of the GitHub API that all the sessions of a computer share (H40). The sessions use one login, so one session
 * with a loop takes the calls of each other session. The quota is a budget outside the computer. It has no amount for a
 * lease, because a job does not know its calls. Thus it is a condition: `--when "github>=500"` waits for room.
 *
 * - The read is `gh api rate_limit`. GitHub does not count this call. `gh` keeps the login, so headroom reads no token.
 * - GitHub has two budgets that count: the REST calls (`core`) and the points of GraphQL. A job has room when both have it.
 * - The reader makes no read of its own. A test of the condition or a call of a person starts one, at most one in a minute.
 */

import { withErrorKind } from "@mark1russell7/otel-ts/error-kind";
import { BAD_ANSWER } from "./error-kinds.ts";
import { numberOf, recordOf } from "@mark1russell7/optional/read";
import { utcClock } from "./clock-text.ts";
import { KeptRead, type KeptFacts } from "./kept-read.ts";
import { countText } from "./starts.ts";

/** The budgets of GitHub that the reader gives. */
export const GITHUB_BUDGETS = ["core", "graphql"] as const;
/** The name of a budget of GitHub. */
export type GithubBudgetName = (typeof GITHUB_BUDGETS)[number];

/** One budget of GitHub in its window of one hour. */
export interface GithubBudget {
  readonly limit: number;
  readonly left: number;
  /** The end of the window, in ms since the epoch. After it, the full limit is free. */
  readonly resetsAt: number;
}

/** The budgets at one read. */
export type GithubBudgets = Readonly<Record<GithubBudgetName, GithubBudget>>;

/** The facts of the quota: the last read, or the reason that there is none. */
export type GithubFacts =
  | { readonly state: "ok"; readonly at: number; readonly budgets: GithubBudgets }
  | { readonly state: "none" }
  | { readonly state: "failed"; readonly at: number; readonly error: string };

/** The facts before the first read. */
export const GITHUB_NONE: GithubFacts = { state: "none" };

/** The least time between two reads. A read starts one process. */
export const GITHUB_READ_EVERY_MS = 60_000;

/** A read older than this does not count, because other sessions can use the full quota in that time. */
export const GITHUB_FRESH_MS: number = 5 * 60_000;

/** This function reads the answer of `gh api rate_limit`. It throws an error with the name of the missing field. */
export function parseRateLimit(text: string): GithubBudgets {
  const answer: unknown = JSON.parse(text);
  const resources = recordOf(answer, "resources");
  const budget = (name: GithubBudgetName): GithubBudget => {
    const record = recordOf(resources, name);
    const field = (key: string): number => {
      const value = numberOf(record, key);
      if (value === undefined || !Number.isFinite(value)) throw withErrorKind(new TypeError(`The answer of GitHub has no resources.${name}.${key}`), BAD_ANSWER);
      return value;
    };
    return { limit: field("limit"), left: field("remaining"), resetsAt: field("reset") * 1000 };
  };
  return { core: budget("core"), graphql: budget("graphql") };
}

/** This function gives the calls that a budget has left at a time. After the end of its window, the full limit is left. */
export function budgetLeft(budget: GithubBudget, now: number): number {
  return now >= budget.resetsAt ? budget.limit : budget.left;
}

/** The budget with the least room at a time. */
export interface GithubRoom extends GithubBudget {
  readonly name: GithubBudgetName;
}

/** This function gives the budget with the least room at a time, with its calls left. */
export function githubRoom(budgets: GithubBudgets, now: number): GithubRoom {
  return GITHUB_BUDGETS.map((name): GithubRoom => ({ ...budgets[name], name, left: budgetLeft(budgets[name], now) })).reduce((least, each) => (each.left < least.left ? each : least));
}

/** This function writes the name of a budget for a person. */
export function githubBudgetText(name: GithubBudgetName): string {
  return name === "core" ? "REST calls" : "GraphQL points";
}

/** This function tells why the facts do not give the room, or gives `null` for a fresh read. */
export function githubProblem(facts: GithubFacts | undefined, now: number): string | null {
  if (facts === undefined || facts.state === "none") return "waits until the GitHub quota is known";
  if (facts.state === "failed") return `waits until the GitHub quota is known (${facts.error})`;
  const age = now - facts.at;
  return age > GITHUB_FRESH_MS ? `waits until the GitHub quota is known (the last read is ${Math.round(age / 60_000)} minutes old)` : null;
}

/** This function writes the room for a waiting reason: "120 of 5,000 REST calls left, all at 10:05 UTC". */
export function githubRoomText(budgets: GithubBudgets, now: number): string {
  const room = githubRoom(budgets, now);
  return `${countText(room.left)} of ${countText(room.limit)} ${githubBudgetText(room.name)} left${now >= room.resetsAt ? "" : `, all at ${utcClock(room.resetsAt)}`}`;
}

/** This function gives the facts of the quota from the facts of a kept read. */
function githubFactsOf(kept: KeptFacts<GithubBudgets>): GithubFacts {
  if (kept.state === "none") return GITHUB_NONE;
  return kept.state === "ok" ? { state: "ok", at: kept.at, budgets: kept.value } : kept;
}

/** The reader of the quota: a kept read (`KeptRead`) that starts at most one read in a minute. */
export class GithubQuotaReader {
  readonly #kept: KeptRead<GithubBudgets>;

  constructor(load: () => Promise<string>, now: () => number = Date.now) {
    this.#kept = new KeptRead(async () => parseRateLimit(await load()), { everyMs: GITHUB_READ_EVERY_MS, freshMs: GITHUB_FRESH_MS }, now);
  }

  /** The facts of the last read. This field starts no read. */
  get last(): GithubFacts {
    return githubFactsOf(this.#kept.last);
  }

  /** This function gives the facts, and starts a read when the last one is older than one minute. */
  read(): GithubFacts {
    return githubFactsOf(this.#kept.read());
  }

  /** This function gives the facts after a read. It makes no new read when the last one is younger than one minute. */
  async fresh(): Promise<GithubFacts> {
    return githubFactsOf(await this.#kept.fresh());
  }
}
