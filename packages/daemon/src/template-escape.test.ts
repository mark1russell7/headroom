/**
 * The probe of escaped placeholders (h298). In a template, a single backslash before `${` escapes the dollar sign. The
 * text then has the literal placeholder, not its value. On 2026-12-12, the task user of the Windows service had the
 * literal text of the name placeholder for that reason. This probe reads each source file of the repository and fails at
 * each odd run of backslashes before `${`. Write two backslashes for a backslash before a value. A line that must keep
 * a literal placeholder names `literal-dollar-brace` in a comment.
 */
import { readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { findFiles, toPosix } from "@mark1russell7/files";
import { describe, expect, it } from "vitest";

/** The mark of a line that keeps a literal placeholder on purpose. */
const ALLOW = "literal-dollar-brace";

/** An escaped placeholder in a text. The line and the column start at 1. */
interface EscapedPlaceholder {
  readonly line: number;
  readonly column: number;
  readonly text: string;
}

/** An odd run of backslashes before a dollar sign and an open brace. */
const ESCAPED = /(?<!\\)(?:\\\\)*\\\$\{/g;

/** This function gives each escaped placeholder of a text, with no line that has the mark `ALLOW`. */
function escapedPlaceholders(text: string): EscapedPlaceholder[] {
  return text.split("\n").flatMap((line, index) =>
    line.includes(ALLOW) ? [] : [...line.matchAll(ESCAPED)].map((match) => ({ line: index + 1, column: match.index + 1, text: line.trim() })),
  );
}

describe("escapedPlaceholders", () => {
  it("finds one backslash before a placeholder", () => {
    expect(escapedPlaceholders("const user = `${domain}\\${name}`;")).toEqual([{ line: 1, column: 24, text: "const user = `${domain}\\${name}`;" }]);
  });

  it("finds each odd run of backslashes, on each line", () => {
    expect(escapedPlaceholders("a\n`\\\\\\${x}`\n`\\${y}` `\\${z}`").map((found) => [found.line, found.column])).toEqual([
      [2, 2],
      [3, 2],
      [3, 10],
    ]);
  });

  it("keeps an even run of backslashes and a plain placeholder", () => {
    expect(escapedPlaceholders("`${domain}\\\\${name}` `\\\\\\\\${x}` `${y}` /\\$\\{/")).toEqual([]);
  });

  it("keeps a line with the mark", () => {
    expect(escapedPlaceholders("`\\${HOME}`")).toHaveLength(1);
    expect(escapedPlaceholders("`\\${HOME}` // " + ALLOW + ": a shell variable")).toEqual([]);
  });
});

describe("the sources of the repository (h298)", () => {
  const root = join(import.meta.dirname, "..", "..", "..");
  const files = findFiles({
    root,
    include: ["**/*.ts", "**/*.mts", "**/*.cts", "**/*.tsx", "**/*.js", "**/*.mjs", "**/*.cjs", "**/*.html"],
    ignore: ["**/build/**", "**/dist/**", "**/coverage/**"],
  });

  it("reads the sources", () => expect(files.length).toBeGreaterThan(100));

  it("have no escaped placeholder", () => {
    const found = files.flatMap((file) =>
      escapedPlaceholders(readFileSync(file, "utf8")).map((each) => `${toPosix(relative(root, file))}:${each.line}:${each.column}: ${each.text}`),
    );
    expect(found).toEqual([]);
  });
});
