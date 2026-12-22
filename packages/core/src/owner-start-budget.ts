/**
 * The budget of process starts for each owner, from the start log. An owner is an owner of `headroom status`, for example
 * `session:<name>`.
 *
 * - The harness starts processes that the session did not ask for: `git` for its own checks, and the shell of the status
 *   line. A session cannot cut them, so the budget leaves them out. They have their own count.
 * - The budget leaves out the whole tree under such a process. A `git` has a console host, and a status line has a `node` and
 *   a console host. A rule for one pair only keeps the children in the count.
 * - The span has windows of 10 minutes. An owner passes its budget when the mean of one window is over it. Thus a short
 *   burst gives no finding, and a long loop gives one.
 * - A finding names the programs and the callers with the most starts of the windows over the budget.
 */
import { commandProgram, imageName, type PairStart } from "./start-pairs.ts";

/** The most starts a minute of one owner, as the mean of one window. The harness starts are not in it. */
export const OWNER_START_BUDGET = 60;

/** The window of the budget: 10 minutes. */
export const OWNER_START_WINDOW_MS: number = 10 * 60_000;

/** The program of the harness: the name with no `.exe`. */
export const HARNESS_PROGRAM = "claude";

/** The most programs and the most callers of one finding. */
const FINDING_TOP = 5;

/** One start with its time, its owner and its command line. */
export interface OwnerStart<K> extends PairStart<K> {
  readonly at: number;
  /** The key of the owner, or `null` when the row has none. */
  readonly owner: K | null;
  /** The key of the command line, or `null` when the trace did not read it. */
  readonly command: K | null;
}

/** A program or a caller with its starts. */
export interface OwnerStarter {
  /** The file name of the program or the command line of the caller, or `null` when the trace did not read it. */
  readonly text: string | null;
  readonly starts: number;
}

/** The starts of one owner in the span. */
export interface OwnerStartRow {
  readonly owner: string;
  /** The starts that count: all the starts of the owner less the harness starts. */
  readonly starts: number;
  /** The harness starts, which the budget leaves out. */
  readonly harness: number;
  /** The starts a minute of the window with the most starts that count. */
  readonly peakPerMinute: number;
  /** The start of that window, in ms since the Unix epoch. */
  readonly peakAt: number;
}

/** An owner over its budget. */
export interface OwnerStartFinding extends OwnerStartRow {
  /** The windows over the budget. */
  readonly windows: number;
  /** The programs with the most starts in those windows. */
  readonly programs: readonly OwnerStarter[];
  /** The command lines of the parents with the most starts in those windows. */
  readonly callers: readonly OwnerStarter[];
}

/** The starts of each owner against the budget. */
export interface OwnerStartReport {
  readonly from: number;
  readonly to: number;
  readonly budget: number;
  /** The owners, the highest peak first. */
  readonly owners: readonly OwnerStartRow[];
  /** The starts with no owner. They have no budget. */
  readonly unowned: number;
  /** The owners over the budget, the highest peak first. */
  readonly findings: readonly OwnerStartFinding[];
}

/**
 * This function tells if a shell of the harness is the shell of a status line. The command line of such a shell names the
 * status line. The shell of a tool call reads a snapshot of the shell first. Thus a tool call that names a status line
 * file is no status line.
 */
export function isStatusLineShell(program: string | null, command: string | null): boolean {
  return (program === "bash" || program === "sh") && command !== null && /status-?line/i.test(command) && !/shell-snapshots/i.test(command);
}

/** This function gives the file name of a program in lower case, with no `.exe`. */
function programOf(image: string | null, command: string | null): string | null {
  return imageName(image)?.replace(/\.exe$/, "") ?? commandProgram(command);
}

interface LiveProcess {
  readonly program: string | null;
  readonly created: string | null;
  readonly harness: boolean;
}

interface WindowCount<K> {
  starts: number;
  readonly programs: Map<string | null, number>;
  readonly callers: Map<K | null, number>;
}

interface OwnerCount<K> {
  starts: number;
  harness: number;
  readonly windows: Map<number, WindowCount<K>>;
}

function addOne<K>(counts: Map<K, number>, key: K): void {
  counts.set(key, (counts.get(key) ?? 0) + 1);
}

/** This function adds the counts of the windows, and gives the keys with the most starts. */
function topOf<K>(counts: readonly ReadonlyMap<K, number>[], text: (key: K) => string | null): OwnerStarter[] {
  const sums = new Map<K, number>();
  for (const count of counts) for (const [key, starts] of count) sums.set(key, (sums.get(key) ?? 0) + starts);
  return [...sums]
    .map(([key, starts]) => ({ text: text(key), starts }))
    .sort((a, b) => b.starts - a.starts || (a.text ?? "").localeCompare(b.text ?? ""))
    .slice(0, FINDING_TOP);
}

/**
 * The counter of the starts of each owner. Give it each start and each exit in the order of time. At the same time, give
 * the starts first. A start before `from` only keeps its process, so the tree of a harness process stays known.
 */
export class OwnerStartCounter<K> {
  readonly #from: number;
  readonly #text: (key: K) => string | null;
  readonly #live = new Map<number, LiveProcess>();
  readonly #owners = new Map<K, OwnerCount<K>>();
  #unowned = 0;

  constructor(from: number, text: (key: K) => string | null) {
    this.#from = from;
    this.#text = text;
  }

  #textOf(key: K | null): string | null {
    return key === null ? null : this.#text(key);
  }

  /** This function counts one start. */
  start(row: OwnerStart<K>): void {
    const program = programOf(row.image, this.#textOf(row.command));
    const parent = row.ppid === null || row.ppid === 0 ? undefined : this.#live.get(row.ppid);
    // The harness can be older than the log. Then the command line of the parent on the row tells its program.
    const parentProgram = parent?.program ?? commandProgram(this.#textOf(row.parentCommand));
    const root = parentProgram === HARNESS_PROGRAM && (program === "git" || isStatusLineShell(program, this.#textOf(row.command)));
    const harness = parent?.harness === true || root;
    this.#live.set(row.pid, { program, created: row.created, harness });
    if (row.adopted || row.at < this.#from) return;
    if (row.owner === null) {
      this.#unowned += 1;
      return;
    }
    let owner = this.#owners.get(row.owner);
    if (owner === undefined) this.#owners.set(row.owner, (owner = { starts: 0, harness: 0, windows: new Map() }));
    if (harness) {
      owner.harness += 1;
      return;
    }
    owner.starts += 1;
    const index = Math.floor((row.at - this.#from) / OWNER_START_WINDOW_MS);
    let window = owner.windows.get(index);
    if (window === undefined) owner.windows.set(index, (window = { starts: 0, programs: new Map(), callers: new Map() }));
    window.starts += 1;
    addOne(window.programs, program);
    addOne(window.callers, row.parentCommand);
  }

  /** This function ends a process, so a later process with its pid is not a parent of its tree. */
  exit(pid: number, created: string | null): void {
    const live = this.#live.get(pid);
    if (live !== undefined && (created === null || live.created === null || live.created === created)) this.#live.delete(pid);
  }

  /** This function gives the owners and the findings over the budget. */
  result(to: number, budget: number = OWNER_START_BUDGET): OwnerStartReport {
    const minutes = OWNER_START_WINDOW_MS / 60_000;
    const rows = [...this.#owners].map(([key, count]) => {
      const [index, peak] = [...count.windows].reduce<readonly [number, number]>((top, [at, window]) => (window.starts > top[1] ? [at, window.starts] : top), [0, 0]);
      const over = [...count.windows.values()].filter((window) => window.starts / minutes > budget);
      const row: OwnerStartRow = {
        owner: this.#text(key) ?? "",
        starts: count.starts,
        harness: count.harness,
        peakPerMinute: Math.round((peak / minutes) * 10) / 10,
        peakAt: this.#from + index * OWNER_START_WINDOW_MS,
      };
      return { row, over };
    });
    rows.sort((a, b) => b.row.peakPerMinute - a.row.peakPerMinute || b.row.starts - a.row.starts || a.row.owner.localeCompare(b.row.owner));
    return {
      from: this.#from,
      to,
      budget,
      owners: rows.map(({ row }) => row),
      unowned: this.#unowned,
      findings: rows
        .filter(({ over }) => over.length > 0)
        .map(({ row, over }) => ({
          ...row,
          windows: over.length,
          programs: topOf(over.map((window) => window.programs), (name) => name),
          callers: topOf(over.map((window) => window.callers), (key) => this.#textOf(key)),
        })),
    };
  }
}
