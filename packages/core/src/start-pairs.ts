/**
 * The pairs of a child program and its parent program in the start log. Some parents start a child that they do not
 * need. On Windows, `gh` with no `TZ` starts `tzutil.exe` two times, so each call of `gh` costs 3 process starts.
 *
 * - `PairCounter` reads the starts and the exits in the order of time. It keeps the program of each live pid, so the
 *   parent of a start is the live process with its parent pid.
 * - `KNOWN_WASTE_PAIRS` is the table of the known wasteful pairs, as data. Each entry has its cause and its fix.
 * - For each known pair, the counter gives the top callers: the command lines of the processes that started the parents.
 *   Thus a new caller of the parent with no fix shows by name.
 */

/** A pair of a child program and a parent program that starts the child with no need. */
export interface WastePair {
  /** The file name of the child program, in lower case, for example `tzutil.exe`. */
  readonly child: string;
  /** The file name of the parent program, in lower case, for example `gh.exe`. */
  readonly parent: string;
  /** The cause of the starts of the child. */
  readonly cause: string;
  /** The change that stops the starts of the child. */
  readonly fix: string;
}

/** The known wasteful pairs. Add an entry when the start log shows a new pair with a known cause. */
export const KNOWN_WASTE_PAIRS: readonly WastePair[] = [
  {
    child: "tzutil.exe",
    parent: "gh.exe",
    cause: "gh with no TZ starts tzutil two times",
    fix: "give the gh child TZ (ghChildEnv of @procedures/gh/time-zone)",
  },
];

/** One start, as the counter reads it. `K` is the key of the command line of the parent: a text, or the id of a text. */
export interface PairStart<K> {
  readonly pid: number;
  readonly ppid: number | null;
  /** The creation time, as text, or `null`. An exit with a different creation time is of a different process. */
  readonly created: string | null;
  /** The full path of the program, or `null` when the trace did not read it. */
  readonly image: string | null;
  /** The key of the command line of the parent, or `null` when the trace did not read it. */
  readonly parentCommand: K | null;
  /** True for an adoption: the process started before the trace put it in a job, so its row is no start. */
  readonly adopted: boolean;
}

/** One pair of the ranking: a child program, its parent program and the starts of the child. */
export interface RankedPair {
  /** The file name of the child, or `null` when the trace did not read its program. */
  readonly child: string | null;
  /** The file name of the parent, or `null` when the log does not have the parent. */
  readonly parent: string | null;
  readonly starts: number;
  readonly perMinute: number;
}

/** A caller of the parent of a wasteful pair: the command line of the process that started the parent. */
export interface WasteCaller {
  /** The command line of the caller, or `null` when the trace did not read it. */
  readonly text: string | null;
  /** The starts of the parent from this caller that started the child. */
  readonly events: number;
  /** The starts of the child under those parents. */
  readonly starts: number;
  readonly perMinute: number;
}

/** The starts of one known wasteful pair in a time. */
export interface WasteFinding extends WastePair {
  /** The starts of the child under the parent. */
  readonly starts: number;
  readonly perMinute: number;
  /** The starts of the parent that started the child one or more times. */
  readonly events: number;
  /** All the starts of the parent in the time, also those with no child of the pair. */
  readonly parentStarts: number;
  /** The top callers of the parents that started the child, the most starts of the child first. */
  readonly callers: readonly WasteCaller[];
}

/** This function gives the file name of a program in lower case: `C:\Program Files\GitHub CLI\gh.exe` gives `gh.exe`. */
export function imageName(image: string | null): string | null {
  if (image === null) return null;
  const name = image.split(/[\\/]/).at(-1) ?? "";
  return name === "" ? null : name.toLowerCase();
}

/**
 * This function gives the program of a command line: its file name in lower case, with no `.exe`. It gives `null` for no
 * command line.
 *
 * - A quoted program ends at the next quote: `"C:\Program Files\nodejs\node.exe" a.js` gives `node`.
 * - An unquoted program ends at the first space: `bash -c 'node a.js'` gives `bash`.
 * - Windows also starts an unquoted path with spaces. When the first word is a path with no extension, the program ends
 *   at the first `.exe`: `C:\Program Files\Git\bin\bash.exe --login` gives `bash`.
 */
export function commandProgram(command: string | null): string | null {
  if (command === null) return null;
  const text = command.trimStart();
  let program: string;
  if (text.startsWith('"')) {
    const end = text.indexOf('"', 1);
    program = end < 0 ? text.slice(1) : text.slice(1, end);
  } else {
    const first = text.split(/\s/, 1)[0] ?? "";
    const spaced = /[\\/]/.test(first) && !/\.\w+$/.test(first) ? /^.*?\.exe(?=\s|$)/i.exec(text)?.[0] : undefined;
    program = spaced ?? first;
  }
  return imageName(program)?.replace(/\.exe$/, "") ?? null;
}

/** A live process: its program, the key of the command line of its parent and the known pairs that it started. */
interface LiveProcess<K> {
  readonly name: string | null;
  readonly created: string | null;
  readonly caller: K | null;
  /** The indexes of the known pairs for which this process started a child in the time. */
  wasted: Set<number> | null;
}

interface WasteCount<K> {
  starts: number;
  events: number;
  parentStarts: number;
  readonly callers: Map<K | null, { events: number; starts: number }>;
}

/** This function rounds to one decimal. */
const round = (value: number): number => Math.round(value * 10) / 10;

/**
 * The counter of the pairs. Give it each start and each exit in the order of time. At the same time, give the starts
 * first. A start with `counted` false only keeps its process, so a parent from before the time stays known.
 */
export class PairCounter<K> {
  readonly #known: readonly WastePair[];
  readonly #live = new Map<number, LiveProcess<K>>();
  readonly #pairs = new Map<string, { child: string | null; parent: string | null; starts: number }>();
  readonly #waste: WasteCount<K>[];

  constructor(known: readonly WastePair[] = KNOWN_WASTE_PAIRS) {
    this.#known = known;
    this.#waste = known.map(() => ({ starts: 0, events: 0, parentStarts: 0, callers: new Map() }));
  }

  /** This function adds one start. An adoption is no start, but it can be the parent of a start. */
  start(record: PairStart<K>, counted = true): void {
    const name = imageName(record.image);
    const parent = record.ppid === null || record.ppid === 0 ? undefined : this.#live.get(record.ppid);
    if (counted && !record.adopted) {
      const parentName = parent?.name ?? null;
      const key = `${name ?? ""}\n${parentName ?? ""}`;
      const pair = this.#pairs.get(key);
      if (pair === undefined) this.#pairs.set(key, { child: name, parent: parentName, starts: 1 });
      else pair.starts++;
      this.#known.forEach((known, index) => {
        const count = this.#waste[index] as WasteCount<K>;
        if (name === known.parent) count.parentStarts++;
        if (parent === undefined || name !== known.child || parentName !== known.parent) return;
        count.starts++;
        const first = parent.wasted?.has(index) !== true;
        if (first) {
          parent.wasted ??= new Set();
          parent.wasted.add(index);
          count.events++;
        }
        const caller = count.callers.get(parent.caller) ?? { events: 0, starts: 0 };
        caller.starts++;
        if (first) caller.events++;
        count.callers.set(parent.caller, caller);
      });
    }
    this.#live.set(record.pid, { name, created: record.created, caller: record.parentCommand, wasted: null });
  }

  /** This function adds one exit. An exit with a different creation time is of a different process with the pid. */
  exit(pid: number, created: string | null): void {
    const live = this.#live.get(pid);
    if (live !== undefined && (created === null || live.created === null || live.created === created)) this.#live.delete(pid);
  }

  /**
   * This function gives the top `top` pairs and each known pair with its top `callers` callers. `minutes` is the length
   * of the time. `textOf` gives the command line of a key.
   */
  result(minutes: number, top: number, textOf: (key: K) => string | null, callers: number = top): { readonly pairs: RankedPair[]; readonly waste: WasteFinding[] } {
    const rate = (count: number): number => round(count / minutes);
    const pairs = [...this.#pairs.values()]
      .sort((a, b) => b.starts - a.starts)
      .slice(0, top)
      .map((pair) => ({ ...pair, perMinute: rate(pair.starts) }));
    const waste = this.#known.map((known, index) => {
      const count = this.#waste[index] as WasteCount<K>;
      const top = [...count.callers]
        .sort((a, b) => b[1].starts - a[1].starts)
        .slice(0, callers)
        .map(([key, each]) => ({ text: key === null ? null : textOf(key), events: each.events, starts: each.starts, perMinute: rate(each.starts) }));
      return { ...known, starts: count.starts, perMinute: rate(count.starts), events: count.events, parentStarts: count.parentStarts, callers: top };
    });
    return { pairs, waste };
  }
}
