/**
 * The `headroom cache-split` command: it reads a counter file of `typeperf` and tells which counter is high while the system
 * file cache rises (`splitCacheRises`). It reads only the file, so it needs no daemon and no administrator rights.
 *
 * The exit code is 0 for a split, also when the split names no cause, and 1 for a file that it cannot read.
 */
import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { CACHE_SPLIT_WINDOW_MS, parseTypeperf, splitCacheRises, type CacheSplit, type CacheSplitCounter } from "@headroom/core";
import { errorMessage } from "@mark1russell7/text";
import type { StartsOutput } from "./starts-cli.ts";

export const CACHE_SPLIT_USAGE = "headroom cache-split <file.csv> [--json]";

const CONSOLE: StartsOutput = { out: (text) => console.log(text), err: (text) => console.error(text) };

const percent = (part: number): string => `${Math.round(part * 100)}%`;
const amount = (value: number): string => value.toLocaleString("en-US", { maximumFractionDigits: 1 });

function counterLine(row: CacheSplitCounter): string {
  const share = `${percent(row.share)} (${percent(row.low)} to ${percent(row.highEnd)})`;
  return `  ${row.counter}: high in ${share} of the top windows, mean ${amount(row.topMean)} against ${amount(row.otherMean)}, r ${row.correlation.toFixed(2)}`;
}

/** This function gives the lines of a split for a person. */
function splitLines(split: CacheSplit): string[] {
  if (split.top.length === 0) return [`The cache did not rise in the ${split.windows} windows of the file.`];
  return [
    `${split.top.length} top windows of ${split.windows} (${CACHE_SPLIT_WINDOW_MS / 60_000} minutes each), by the rise of the system file cache:`,
    ...split.top.map((window) => `  ${new Date(window.at).toISOString().slice(0, 16).replace("T", " ")} UTC: +${amount(window.riseMb)} MB`),
    "The counters, with their share of the top windows (10% is the share of a counter with no relation):",
    ...split.counters.map(counterLine),
    split.cause === null
      ? "The file names no cause: no counter has a share with a lower end above 50%. Take a longer sample, or a file trace as administrator."
      : `The cause to examine: ${split.cause}.`,
  ];
}

/** This function runs `headroom cache-split`. */
export function cacheSplitCommand(args: readonly string[], output: StartsOutput = CONSOLE): number {
  const { values, positionals } = parseArgs({ args: [...args], allowPositionals: true, options: { json: { type: "boolean" } } });
  const [path] = positionals;
  if (path === undefined || positionals.length > 1) {
    output.err(`Usage: ${CACHE_SPLIT_USAGE}`);
    return 1;
  }
  let text = "";
  try {
    text = readFileSync(path, "utf8");
  } catch (error) {
    output.err(`headroom cannot read the file: ${errorMessage(error)}`);
    return 1;
  }
  const file = parseTypeperf(text);
  if (file === null) {
    output.err("The file is not a CSV file of typeperf.");
    return 1;
  }
  const split = splitCacheRises(file);
  if (split === null) {
    output.err("The file has no counter \\Memory\\System Cache Resident Bytes.");
    return 1;
  }
  output.out(values.json === true ? JSON.stringify(split, null, 2) : splitLines(split).join("\n"));
  return 0;
}
