/**
 * The budgets outside the computer with a limit for a day or a month (H10). They are the npm publishes of the day and the
 * GitHub Actions minutes of the month. All the sessions share one account, so one session can take the room of each other one.
 *
 * - The setting `outsideBudgets` gives the account and the limit of each budget. There is no default limit. The registry of npm
 *   does not publish its limit, and the minutes of GitHub depend on the plan.
 * - Each budget is a condition: `--when "npm-publishes>=5"` waits until 5 publishes or more are left. With no setting, no
 *   read or an old read, the condition does not hold.
 * - A window is a day or a month in UTC. After its end, the full limit is left.
 */

import { withErrorKind } from "@mark1russell7/otel-ts/error-kind";
import { BAD_ANSWER } from "./error-kinds.ts";
import { fieldOf, numberOf, readTime, recordOf } from "@mark1russell7/optional/read";
import { utcClock } from "./clock-text.ts";
import { KeptRead, type KeptFacts } from "./kept-read.ts";
import { countText } from "./starts.ts";

/** The names of the budgets. Each name is also the name of its condition. */
export const OUTSIDE_BUDGETS = ["npm-publishes", "actions-minutes"] as const;
/** The name of a budget. */
export type OutsideBudgetName = (typeof OUTSIDE_BUDGETS)[number];

/** The account and the limit of one budget. */
export interface OutsideBudgetSetting {
  /** The npm user, or the login of GitHub. */
  readonly account: string;
  /** The publishes for each day, or the minutes for each month. */
  readonly limit: number;
  /** True for a login of an organization of GitHub. */
  readonly organization?: boolean | undefined;
}

/** The setting `outsideBudgets`: the budgets that headroom reads. */
export type OutsideBudgetSettings = { readonly [K in OutsideBudgetName]?: OutsideBudgetSetting | undefined };

/** One window of a budget, in ms since the epoch. `to` is the first moment after it. */
export interface BudgetWindow {
  readonly from: number;
  readonly to: number;
}

/** The use of a budget at one read, with its window. */
export interface OutsideUse {
  readonly used: number;
  readonly window: BudgetWindow;
}

/** The facts of one budget: its last read with its limit, or the reason that there is none. */
export type OutsideFacts =
  | { readonly state: "ok"; readonly at: number; readonly used: number; readonly limit: number; readonly window: BudgetWindow }
  | { readonly state: "unset" }
  | { readonly state: "none" }
  | { readonly state: "failed"; readonly at: number; readonly error: string };

/** One budget in the answer of `headroom status` and of the procedure `resources.outside`. */
export interface OutsideBudgetStatus {
  readonly name: OutsideBudgetName;
  readonly limit: number;
  /** The use in the window at this time, or `null` with no read. After the end of the window of the read, it is 0. */
  readonly used: number | null;
  readonly left: number | null;
  /** The time of the read, or `null` with no read. */
  readonly at: number | null;
  /** The time when the full limit is free again, or `null` with no read. */
  readonly resetsAt: number | null;
  /** The reason that there is no use, or `null`. */
  readonly error: string | null;
}

/** The least time between two reads of one budget. A read makes some calls to a server of others. */
export const OUTSIDE_READ_EVERY_MS: number = 10 * 60_000;
/** A read older than this does not count, because the other sessions can use the room in that time. */
export const OUTSIDE_FRESH_MS: number = 30 * 60_000;
/** The largest limit of a budget. */
export const OUTSIDE_LIMIT_MAX = 10_000_000;

/** The words of each budget: the unit, the time of its window, and the example of its command. */
const WORDS: Readonly<Record<OutsideBudgetName, { readonly unit: string; readonly period: string; readonly usage: string }>> = {
  "npm-publishes": { unit: "npm publishes", period: "today", usage: "headroom config npm-publishes <npm user> <limit a day>" },
  "actions-minutes": { unit: "Actions minutes", period: "this month", usage: "headroom config actions-minutes <login> <limit a month>" },
};

/** An account starts with a letter or a digit, so it cannot be a path or an option of a command. */
const ACCOUNT = /^[a-z\d][a-z\d._-]{0,99}$/i;

/** This function checks the setting `outsideBudgets`, and gives a copy. It throws a `RangeError` for a wrong value. */
export function checkOutsideBudgets(settings: OutsideBudgetSettings): OutsideBudgetSettings {
  const checked: Partial<Record<OutsideBudgetName, OutsideBudgetSetting>> = {};
  for (const name of Object.keys(settings)) {
    const known = OUTSIDE_BUDGETS.find((each) => each === name);
    if (known === undefined) throw withErrorKind(new RangeError(`"${name}" is not a budget. The budgets are ${OUTSIDE_BUDGETS.join(" and ")}`), "invalid");
    const setting = settings[known];
    if (setting === undefined) continue;
    if (!ACCOUNT.test(setting.account)) throw withErrorKind(new RangeError(`The account of ${known} must be a user name with letters, digits, dots and hyphens`), "invalid");
    if (!(Number.isInteger(setting.limit) && setting.limit >= 1 && setting.limit <= OUTSIDE_LIMIT_MAX)) {
      throw withErrorKind(new RangeError(`The limit of ${known} must be a whole number from 1 to ${OUTSIDE_LIMIT_MAX}`), "invalid");
    }
    if (setting.organization === true && known !== "actions-minutes") throw withErrorKind(new RangeError(`${known} has no organization`), "invalid");
    checked[known] = { account: setting.account, limit: setting.limit, ...(setting.organization === true ? { organization: true } : {}) };
  }
  return checked;
}

/** This function reads the setting from its JSON text. A text that is not correct gives no budget. */
export function outsideBudgetsOf(text: string | undefined): OutsideBudgetSettings {
  if (text === undefined) return {};
  try {
    return checkOutsideBudgets(JSON.parse(text) as OutsideBudgetSettings);
  } catch {
    return {};
  }
}

/** This function gives the window of a budget at a time. It is the day in UTC for the publishes, and the month in UTC for the minutes. */
export function budgetWindow(name: OutsideBudgetName, now: number): BudgetWindow {
  const day = new Date(now);
  const [year, month, date] = [day.getUTCFullYear(), day.getUTCMonth(), day.getUTCDate()];
  return name === "npm-publishes" ? { from: Date.UTC(year, month, date), to: Date.UTC(year, month, date + 1) } : { from: Date.UTC(year, month), to: Date.UTC(year, month + 1) };
}

/** The room of a budget at a time. */
export interface OutsideRoom {
  readonly used: number;
  readonly left: number;
  readonly resetsAt: number;
}

/** This function gives the room of a budget at a time. After the end of the window of the read, the full limit is left. */
export function outsideRoom(name: OutsideBudgetName, facts: Extract<OutsideFacts, { state: "ok" }>, now: number): OutsideRoom {
  if (now >= facts.window.to) return { used: 0, left: facts.limit, resetsAt: budgetWindow(name, now).to };
  return { used: facts.used, left: Math.max(0, facts.limit - facts.used), resetsAt: facts.window.to };
}

/** This function tells why the facts do not give the room, or gives `null` for a fresh read. */
export function outsideProblem(name: OutsideBudgetName, facts: OutsideFacts | undefined, now: number): string | null {
  const unknown = `waits until the ${WORDS[name].unit} of ${WORDS[name].period} are known`;
  if (facts === undefined || facts.state === "none") return unknown;
  if (facts.state === "unset") return `${unknown}: no account and no limit are set. Set them with: ${WORDS[name].usage}`;
  if (facts.state === "failed") return `${unknown} (${facts.error})`;
  const age = now - facts.at;
  return age > OUTSIDE_FRESH_MS ? `${unknown} (the last read is ${Math.round(age / 60_000)} minutes old)` : null;
}

/** This function writes the end of a window: a time for a day, and a date for a month. */
function resetText(name: OutsideBudgetName, resetsAt: number): string {
  return name === "npm-publishes" ? utcClock(resetsAt) : new Date(resetsAt).toISOString().slice(0, 10);
}

/** This function writes the room for a waiting reason: "3 of 50 npm publishes of today left, all at 00:00 UTC". */
export function outsideRoomText(name: OutsideBudgetName, facts: Extract<OutsideFacts, { state: "ok" }>, now: number): string {
  const room = outsideRoom(name, facts, now);
  return `${countText(room.left)} of ${countText(facts.limit)} ${WORDS[name].unit} of ${WORDS[name].period} left, all at ${resetText(name, room.resetsAt)}`;
}

/** This function writes the words of a budget for the list of the conditions: "npm publishes of today". */
export function outsideWords(name: OutsideBudgetName): string {
  return `${WORDS[name].unit} of ${WORDS[name].period}`;
}

/** This function gives the status of a budget from its facts. It gives `null` for a budget with no setting. */
export function outsideStatus(name: OutsideBudgetName, facts: OutsideFacts, limit: number | undefined, now: number): OutsideBudgetStatus | null {
  if (limit === undefined || facts.state === "unset") return null;
  if (facts.state !== "ok") {
    return { name, limit, used: null, left: null, at: facts.state === "failed" ? facts.at : null, resetsAt: null, error: facts.state === "failed" ? facts.error : "no read yet" };
  }
  const room = outsideRoom(name, facts, now);
  return { name, limit, used: room.used, left: room.left, at: facts.at, resetsAt: room.resetsAt, error: null };
}

/** This function writes the line of a budget for `headroom status`: "npm publishes of today: 12 of 50 (read 3 minutes ago, all free at 00:00 UTC)". */
export function outsideLine(status: OutsideBudgetStatus, now: number): string {
  const head = `${WORDS[status.name].unit} of ${WORDS[status.name].period}`;
  if (status.used === null || status.at === null || status.resetsAt === null) return `${head}: not known, limit ${countText(status.limit)} (${status.error ?? "no read yet"})`;
  const minutes = Math.max(0, Math.round((now - status.at) / 60_000));
  const age = minutes === 0 ? "read less than a minute ago" : `read ${minutes} minute${minutes === 1 ? "" : "s"} ago`;
  return `${head}: ${countText(status.used)} of ${countText(status.limit)} (${age}, all free at ${resetText(status.name, status.resetsAt)})`;
}

/** This function gives a list of an answer, or throws an error with the name of the missing field. */
function listOf(answer: unknown, key: string, source: string): readonly unknown[] {
  const list = fieldOf(answer, key);
  if (!Array.isArray(list)) throw withErrorKind(new TypeError(`The answer of ${source} has no list ${key}`), BAD_ANSWER);
  return list as readonly unknown[];
}

/** One page of the packages of an npm user. */
export interface NpmPackagePage {
  /** The packages of the user, on all pages. */
  readonly total: number;
  readonly count: number;
  /** The packages of this page whose last version came at or after the start of the window, with the time of that version. */
  readonly changed: readonly { readonly name: string; readonly at: number }[];
}

/** This function reads one page of the search of the npm registry. It throws an error for an answer with a different form. */
export function parseNpmPackages(text: string, since: number): NpmPackagePage {
  const answer: unknown = JSON.parse(text);
  const objects = listOf(answer, "objects", "npm");
  const total = numberOf(answer, "total");
  if (total === undefined) throw withErrorKind(new TypeError("The answer of npm has no number total"), BAD_ANSWER);
  const changed = objects.flatMap((each) => {
    const found = recordOf(each, "package");
    const name = fieldOf(found, "name");
    const at = readTime(fieldOf(found, "date"));
    if (typeof name !== "string" || at === undefined) throw withErrorKind(new TypeError("The answer of npm has a package with no name or no date"), BAD_ANSWER);
    return at >= since ? [{ name, at }] : [];
  });
  return { total, count: objects.length, changed };
}

/** This function counts the versions of a package that npm got in a window, from the field `time` of its document. */
export function parseNpmPublishes(text: string, window: BudgetWindow): number {
  const time = recordOf(JSON.parse(text), "time");
  if (time === undefined) throw withErrorKind(new TypeError("The document of a package of npm has no field time"), BAD_ANSWER);
  return Object.entries(time).filter(([version, value]) => {
    const at = version === "created" || version === "modified" ? undefined : readTime(value);
    return at !== undefined && at >= window.from && at < window.to;
  }).length;
}

/** This function gives the name of a repository with no owner, in lowercase. */
function bareName(repository: string): string {
  return repository.slice(repository.lastIndexOf("/") + 1).toLowerCase();
}

/**
 * This function adds the Actions minutes of the usage report of GitHub. `privateRepositories` has the private repositories
 * of the account. GitHub gives the minutes of a public repository at no cost, so they do not count. An item that names no
 * repository counts.
 */
export function parseActionsMinutes(text: string, privateRepositories: readonly string[]): number {
  const counted = new Set(privateRepositories.map(bareName));
  let minutes = 0;
  for (const each of listOf(JSON.parse(text), "usageItems", "GitHub")) {
    const [product, unit, repository] = [fieldOf(each, "product"), fieldOf(each, "unitType"), fieldOf(each, "repositoryName")];
    if (typeof product !== "string" || typeof unit !== "string") throw withErrorKind(new TypeError("The usage report of GitHub has an item with no product or no unitType"), BAD_ANSWER);
    if (product.toLowerCase() !== "actions" || unit.toLowerCase() !== "minutes") continue;
    const quantity = numberOf(each, "quantity");
    if (quantity === undefined || !(quantity >= 0)) throw withErrorKind(new TypeError("The usage report of GitHub has an item with no quantity"), BAD_ANSWER);
    if (typeof repository !== "string" || repository === "" || counted.has(bareName(repository))) minutes += quantity;
  }
  return Math.ceil(minutes);
}

/** This function reads the use of one budget of an account. */
export type OutsideLoad = (name: OutsideBudgetName, setting: OutsideBudgetSetting, now: number) => Promise<OutsideUse>;

/**
 * The reader of the budgets: a kept read (`KeptRead`) for each budget. A new account starts a new read, and a new limit
 * uses the same read.
 */
export class OutsideBudgetReader {
  readonly #settings: () => OutsideBudgetSettings;
  readonly #load: OutsideLoad;
  readonly #now: () => number;
  readonly #kept = new Map<OutsideBudgetName, { readonly account: string; readonly read: KeptRead<OutsideUse> }>();

  constructor(settings: () => OutsideBudgetSettings, load: OutsideLoad, now: () => number = Date.now) {
    this.#settings = settings;
    this.#load = load;
    this.#now = now;
  }

  #facts(name: OutsideBudgetName, take: (read: KeptRead<OutsideUse>) => KeptFacts<OutsideUse>): OutsideFacts {
    const setting = this.#settings()[name];
    if (setting === undefined) {
      this.#kept.delete(name);
      return { state: "unset" };
    }
    const facts = take(this.#readOf(name, setting));
    return facts.state === "ok" ? { state: "ok", at: facts.at, used: facts.value.used, limit: setting.limit, window: facts.value.window } : facts;
  }

  #readOf(name: OutsideBudgetName, setting: OutsideBudgetSetting): KeptRead<OutsideUse> {
    const account = `${setting.organization === true ? "organization" : "user"} ${setting.account}`;
    const kept = this.#kept.get(name);
    if (kept?.account === account) return kept.read;
    const read = new KeptRead(() => this.#load(name, setting, this.#now()), { everyMs: OUTSIDE_READ_EVERY_MS, freshMs: OUTSIDE_FRESH_MS }, this.#now);
    this.#kept.set(name, { account, read });
    return read;
  }

  /** This function gives the facts of the last read of a budget. It starts no read. */
  last(name: OutsideBudgetName): OutsideFacts {
    return this.#facts(name, (read) => read.last);
  }

  /** This function gives the facts of a budget, and starts a read when the last one is older than 10 minutes. */
  read(name: OutsideBudgetName): OutsideFacts {
    return this.#facts(name, (read) => read.read());
  }

  /** This function gives the facts of a budget after a read. It makes no new read when the last one is younger than 10 minutes. */
  async fresh(name: OutsideBudgetName): Promise<OutsideFacts> {
    const setting = this.#settings()[name];
    if (setting !== undefined) await this.#readOf(name, setting).fresh();
    return this.last(name);
  }
}
