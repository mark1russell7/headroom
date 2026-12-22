import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

/**
 * The count of the raw `console` calls of the two largest files of the command. New output goes through `printer`, so a
 * count can only fall. When you move a call to the printer, lower the count in the same change. At 0, the file is done.
 */
const BASELINE: Readonly<Record<string, number>> = { "cli.ts": 205, "service.ts": 0 };

/** This function counts the calls of `console` in the code of a source text. A call in a comment line does not count. */
function consoleCalls(source: string): number {
  return source
    .split("\n")
    .filter((line) => !/^\s*(\/\/|\*|\/\*)/.test(line))
    .reduce((count, line) => count + (line.match(/\bconsole\s*(\.|\[|\?\.)/g)?.length ?? 0), 0);
}

describe("the raw console calls of the command", () => {
  it.each(Object.entries(BASELINE))("%s has exactly the count of its baseline", (file, limit) => {
    const count = consoleCalls(readFileSync(new URL(file, import.meta.url), "utf8"));
    expect(count, count > limit ? `${file} has a new console call: use printer of print.ts` : `${file} has fewer calls: lower its baseline to ${count}`).toBe(limit);
  });

  it("counts a new call, and does not count a comment", () => {
    expect(consoleCalls('console.log("a"); console.error("b");\n// console.log("c")\n * console.log\nprinter.line("d");\nconsole["warn"]("e");')).toBe(3);
  });
});
