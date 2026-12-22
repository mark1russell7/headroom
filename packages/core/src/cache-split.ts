/**
 * The split of the rises of the system file cache, from a counter file of `typeperf`.
 *
 * - The size of the cache does not tell what fills it. The counters of the object `Cache` tell which path of Windows
 *   works at that time. The paths are reads of file data, reads of metadata, mapped pages and lazy writes.
 * - `typeperf` needs no administrator rights.
 * - The span has windows of 10 minutes. The top windows are the tenth of the windows with the largest rise of the cache.
 * - A counter is high in a top window when its mean is above the 0.9 quantile of its means in the other windows. Thus a
 *   counter with no relation to the rises is high in approximately one tenth of the top windows.
 * - A counter is the cause only when the lower end of the Wilson interval of its share is above one half. With 3 top
 *   windows or fewer, no counter can pass this limit.
 * - The split is a relation in time, and not a proof. A name here tells where to look next.
 */
import { mean, pearson, quantile, wilson } from "@mark1russell7/rigor-statistics";

/** The window of the split: 10 minutes. */
export const CACHE_SPLIT_WINDOW_MS: number = 10 * 60_000;

/** The part of the windows that counts as the top. */
export const CACHE_SPLIT_TOP = 0.1;

/** The end of the path of the counter that gives the size of the cache. */
const CACHE_SIZE = "\\memory\\system cache resident bytes";

const MB = 1024 * 1024;
const MINUTE_MS = 60_000;

/** The samples of a counter file. Each row has one value for each counter, or `null` when Windows gave none. */
export interface CounterFile {
  /** The path of each counter with no computer name, for example `\Cache\Copy Reads/sec`. */
  readonly counters: readonly string[];
  /** The rows in the order of time. `at` is the time in milliseconds of the epoch. */
  readonly rows: readonly { readonly at: number; readonly values: readonly (number | null)[] }[];
}

/** One counter in the top windows. */
export interface CacheSplitCounter {
  readonly counter: string;
  /** The count of the top windows in which the counter is high. */
  readonly high: number;
  /** The share of the top windows in which the counter is high, with its Wilson interval. */
  readonly share: number;
  readonly low: number;
  readonly highEnd: number;
  /** The mean over the top windows, and the mean over the other windows. */
  readonly topMean: number;
  readonly otherMean: number;
  /** The correlation of the counter with the rise of the cache, over all the windows. */
  readonly correlation: number;
}

/** The split of a counter file. */
export interface CacheSplit {
  readonly windows: number;
  /** The top windows, with the largest rise first. */
  readonly top: readonly { readonly at: number; readonly riseMb: number }[];
  /** The counters, with the largest share first. A tie goes to the larger correlation. */
  readonly counters: readonly CacheSplitCounter[];
  /** The first counter when its share passes the limit, or `null` when the file names no cause. */
  readonly cause: string | null;
}

/** This function gives the fields of a line of `typeperf`. It puts each field in quotation marks, and no field has one inside. */
function fieldsOf(line: string): string[] {
  return [...line.matchAll(/"([^"]*)"/g)].map((match) => match[1] ?? "");
}

/** This function gives the time of a row, `MM/DD/YYYY HH:MM:SS.mmm` in local time. The bias is the minutes from it to UTC. */
function timeOf(text: string, biasMinutes: number): number | null {
  const parts = /^(\d{2})\/(\d{2})\/(\d{4}) (\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,3}))?$/.exec(text);
  if (parts === null) return null;
  const [month = 0, day = 0, year = 0, hour = 0, minute = 0, second = 0] = parts.slice(1, 7).map(Number);
  return Date.UTC(year, month - 1, day, hour, minute, second, Number((parts[7] ?? "0").padEnd(3, "0"))) + biasMinutes * MINUTE_MS;
}

/**
 * This function reads the CSV text of `typeperf`. The header gives the time zone and the counters. A row with fewer or more
 * fields than the header is a line that `typeperf` did not finish, or a message at the end, so the function leaves it out.
 * It gives `null` when the text has no header of `typeperf`.
 */
export function parseTypeperf(text: string): CounterFile | null {
  const lines = text.split(/\r?\n/);
  const start = lines.findIndex((line) => /^\uFEFF?"\(PDH-CSV /.test(line));
  if (start < 0) return null;
  const [zone = "", ...paths] = fieldsOf(lines[start] ?? "");
  const bias = Number(/\((-?\d+)\)$/.exec(zone)?.[1] ?? 0);
  const rows = lines.slice(start + 1).flatMap((line) => {
    const [time = "", ...fields] = fieldsOf(line);
    const at = timeOf(time, bias);
    if (at === null || fields.length !== paths.length) return [];
    return [{ at, values: fields.map((field) => (field.trim() === "" || !Number.isFinite(Number(field)) ? null : Number(field))) }];
  });
  return { counters: paths.map((path) => path.replace(/^\\\\[^\\]+/, "")), rows: rows.sort((a, b) => a.at - b.at) };
}

/** One window: the rise of the cache, and the mean of each counter or `null`. */
interface Window {
  readonly at: number;
  readonly riseMb: number;
  readonly means: readonly (number | null)[];
}

/**
 * This function gives the windows of the file. The rise of a window starts at the last sample of the window before it, so a
 * step between two windows counts. A gap of the samples has no rise.
 */
function windowsOf(file: CounterFile, size: number, windowMs: number): Window[] {
  const groups = new Map<number, CounterFile["rows"][number][]>();
  for (const row of file.rows) {
    const key = Math.floor(row.at / windowMs);
    const group = groups.get(key);
    if (group === undefined) groups.set(key, [row]);
    else group.push(row);
  }
  return [...groups].flatMap(([key, rows]) => {
    const before = groups.get(key - 1)?.at(-1);
    const sizes = [...(before === undefined ? [] : [before]), ...rows].flatMap((row) => row.values[size] ?? []);
    const [first] = sizes;
    if (first === undefined || sizes.length < 2) return [];
    const means = file.counters.map((_, index) => {
      const values = rows.flatMap((row) => row.values[index] ?? []);
      return values.length === 0 ? null : mean(values);
    });
    return [{ at: key * windowMs, riseMb: (Math.max(...sizes) - first) / MB, means }];
  });
}

/** This function gives the numbers of one counter, or no entry when it has no value in the top windows or in the other windows. */
function counterOf(counter: string, index: number, top: readonly Window[], others: readonly Window[]): CacheSplitCounter[] {
  const valuesOf = (windows: readonly Window[]): number[] => windows.flatMap((window) => window.means[index] ?? []);
  const topValues = valuesOf(top);
  const otherValues = valuesOf(others);
  if (topValues.length === 0 || otherValues.length === 0) return [];
  const limit = quantile(otherValues, 0.9);
  const high = topValues.filter((value) => value > limit).length;
  const interval = wilson(high, topValues.length);
  const known = [...top, ...others].filter((window) => window.means[index] !== null);
  const correlation = pearson(known.map((window) => window.riseMb), known.map((window) => window.means[index] ?? 0));
  return [
    {
      counter,
      high,
      share: high / topValues.length,
      low: interval.low,
      highEnd: interval.high,
      topMean: mean(topValues),
      otherMean: mean(otherValues),
      correlation,
    },
  ];
}

/**
 * This function splits the rises of the cache by the counters of the file. It gives `null` when the file has no counter
 * `\Memory\System Cache Resident Bytes`. The counters of the object `Memory` are sizes and not causes, so they are not in
 * the list.
 */
export function splitCacheRises(file: CounterFile, windowMs: number = CACHE_SPLIT_WINDOW_MS): CacheSplit | null {
  const size = file.counters.findIndex((counter) => counter.toLowerCase() === CACHE_SIZE);
  if (size < 0) return null;
  const windows = windowsOf(file, size, windowMs).sort((a, b) => b.riseMb - a.riseMb || a.at - b.at);
  const count = Math.ceil(windows.length * CACHE_SPLIT_TOP);
  const top = windows.slice(0, count).filter((window) => window.riseMb > 0);
  const others = windows.slice(top.length);
  const counters = file.counters
    .flatMap((counter, index) => (counter.toLowerCase().startsWith("\\memory\\") ? [] : counterOf(counter, index, top, others)))
    .sort((a, b) => b.share - a.share || b.correlation - a.correlation);
  const [first] = counters;
  return {
    windows: windows.length,
    top: top.map(({ at, riseMb }) => ({ at, riseMb })),
    counters,
    cause: first !== undefined && first.low > 0.5 ? first.counter : null,
  };
}
