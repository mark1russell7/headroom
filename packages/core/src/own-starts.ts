/**
 * The process starts that the daemon makes itself, each one with the path of the daemon that made it.
 *
 * Node.js gives an event for each asynchronous start of a child process, on the diagnostics channel `child_process`. The
 * counter listens to that channel, so a start from a library counts too, and new code cannot forget to count. A path of
 * the daemon names its starts with `ownStartPath`. A start with no name has the name of its program. The channel gives no
 * event for a synchronous start, so the code with a synchronous start calls `noteOwnStart`.
 *
 * The daemon has a budget for the starts that no session asked for: 5 a minute, as the mean of 10 minutes. The starts of
 * a helper process are not in this count, because the helper makes them. A helper counts its own starts in the same way,
 * and it writes the count to its record.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { subscribe, unsubscribe } from "node:diagnostics_channel";
import { basename } from "node:path";

/** The most starts a minute that the daemon makes for itself. */
export const OWN_STARTS_BUDGET = 5;

/** The window of the budget: 10 minutes. */
export const OWN_STARTS_WINDOW_MS: number = 10 * 60_000;

/** The time that the counter keeps each start: 1 hour. */
const KEEP_MS = 3_600_000;

/** The most starts that the counter keeps. A daemon with more starts in an hour is far over its budget. */
const KEEP_MAX = 5000;

/** The paths of the daemon that start a process because a session asked for it. Their starts are not in the budget. */
export const ASKED_PATHS = ["detached job", "tool server", "GitHub quota"] as const;

/** The paths of the daemon that start a process with no request. */
export const BACKGROUND_PATHS = ["worktree cleanup", "disk report", "restart", "port range", "Actions minutes"] as const;

/** The name of a path of the daemon that starts a process. */
export type OwnStartPath = (typeof ASKED_PATHS)[number] | (typeof BACKGROUND_PATHS)[number];

/** The starts of one path of the daemon. */
export interface OwnPathStarts {
  /** The path of the daemon, or the name of the program when the code gives no path. */
  readonly path: string;
  /** True when a session asked for the starts. The budget does not count them. */
  readonly asked: boolean;
  /** The starts since the start of the daemon. */
  readonly total: number;
  /** The starts of the last hour. */
  readonly lastHour: number;
}

/** The starts that a helper process made in its last run. */
export interface HelperStarts {
  readonly at: number;
  readonly starts: number;
  /** The trees that the helper examined. */
  readonly trees: number;
}

/** The starts of the daemon itself. */
export interface OwnStarts {
  /** The starts a minute with no request, as the mean of the last 10 minutes. */
  readonly perMinute: number;
  /** The most starts a minute with no request. */
  readonly budget: number;
  /** Each path with a start, the path with the most starts in the last hour first. */
  readonly paths: readonly OwnPathStarts[];
  /** The starts of the last run of the worktree helper, or `null` with no run since the start of the daemon. */
  readonly helper: HelperStarts | null;
}

const pathOf = new AsyncLocalStorage<OwnStartPath>();
const counters = new Set<OwnStartCounter>();

/** This function runs code of the daemon, and gives its path to each process that the code starts. */
export function ownStartPath<T>(path: OwnStartPath, run: () => T): T {
  return pathOf.run(path, run);
}

/** This function counts one synchronous start, because the channel of Node.js gives no event for it. */
export function noteOwnStart(program: string, path: string = pathOf.getStore() ?? programName(program)): void {
  for (const counter of counters) counter.add(path);
}

/** This function gives the name of a program with no folder and no `.exe`. */
function programName(file: string): string {
  return basename(file.replaceAll("\\", "/")).replace(/\.exe$/i, "") || "unknown";
}

/** The counter of the starts of this process. It counts from its construction to `stop()`. */
export class OwnStartCounter {
  readonly #now: () => number;
  readonly #totals = new Map<string, number>();
  #recent: { readonly at: number; readonly path: string }[] = [];
  #helper: HelperStarts | null = null;

  constructor(now: () => number = Date.now) {
    this.#now = now;
    counters.add(this);
    subscribe("child_process", this.#onStart);
  }

  /** The event comes before the start, in the context of the caller. The name of the program comes after it. */
  readonly #onStart = (message: unknown): void => {
    const path = pathOf.getStore();
    if (path !== undefined) return this.add(path);
    const child = (message as { readonly process?: { readonly spawnfile?: string } }).process;
    queueMicrotask(() => this.add(programName(child?.spawnfile ?? "")));
  };

  /** This function adds one start of a path. */
  add(path: string): void {
    const now = this.#now();
    this.#totals.set(path, (this.#totals.get(path) ?? 0) + 1);
    this.#recent.push({ at: now, path });
    if (this.#recent.length > KEEP_MAX || (this.#recent[0]?.at ?? now) < now - KEEP_MS) this.#recent = this.#recent.slice(-KEEP_MAX).filter((each) => each.at >= now - KEEP_MS);
  }

  /** This function keeps the starts of the last run of the worktree helper. */
  helperRan(run: { readonly starts: number; readonly trees: number }): void {
    this.#helper = { at: this.#now(), ...run };
  }

  /** The count of all the starts. */
  get total(): number {
    let sum = 0;
    for (const count of this.#totals.values()) sum += count;
    return sum;
  }

  /** This function gives the starts of each path and the rate against the budget. */
  read(): OwnStarts {
    const now = this.#now();
    const hour = new Map<string, number>();
    let own = 0;
    for (const each of this.#recent) {
      if (each.at < now - KEEP_MS) continue;
      hour.set(each.path, (hour.get(each.path) ?? 0) + 1);
      if (each.at > now - OWN_STARTS_WINDOW_MS && !isAsked(each.path)) own += 1;
    }
    const paths = [...this.#totals]
      .map(([path, total]) => ({ path, asked: isAsked(path), total, lastHour: hour.get(path) ?? 0 }))
      .sort((a, b) => b.lastHour - a.lastHour || b.total - a.total || a.path.localeCompare(b.path));
    return { perMinute: (own * 60_000) / OWN_STARTS_WINDOW_MS, budget: OWN_STARTS_BUDGET, paths, helper: this.#helper };
  }

  /** This function stops the count. */
  stop(): void {
    counters.delete(this);
    unsubscribe("child_process", this.#onStart);
  }
}

/** This function gives a rate with one decimal at most, because a good rate is under 5. */
function rateText(perMinute: number): string {
  return String(Math.round(perMinute * 10) / 10);
}

function isAsked(path: string): boolean {
  return (ASKED_PATHS as readonly string[]).includes(path);
}

/** This function gives the paths with starts in the last hour as text, for example `worktree cleanup 1, detached job 4`. */
function pathsText(starts: OwnStarts): string {
  return starts.paths
    .filter((each) => each.lastHour > 0)
    .map((each) => `${each.path} ${each.lastHour}`)
    .join(", ");
}

/** This function gives the line of `headroom status`: the rate, the budget, the paths and the last run of the helper. */
export function ownStartsLine(starts: OwnStarts): string {
  const paths = pathsText(starts);
  const { helper } = starts;
  const run = helper === null ? "" : ` The last worktree helper made ${helper.starts} starts for ${helper.trees} trees.`;
  return `Starts of the daemon itself: ${rateText(starts.perMinute)} a minute, budget ${starts.budget}. Last hour: ${paths === "" ? "none" : paths}.${run}`;
}

/** This function gives the message of a daemon over its budget, or `null` under the budget. */
export function overOwnBudget(starts: OwnStarts): string | null {
  if (starts.perMinute <= starts.budget) return null;
  return `The daemon starts ${rateText(starts.perMinute)} processes a minute for itself, over its budget of ${starts.budget}. The starts of the last hour: ${pathsText(starts)}.`;
}
