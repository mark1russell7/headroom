import { readFileSync, readdirSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

// The full test set runs on Linux and on Windows (H271). A test that needs one platform says so in its own condition, so a
// skip in a report always has a reason that a reader can check. The script test:windows runs each test file of its package.
// Before, it named 20 files by hand, and 4 blocks that need Windows ran in no job.

const PACKAGES = fileURLToPath(new URL("../../", import.meta.url));

/** The conditions of skipIf and runIf that a text has: the text between the parentheses. */
function conditionsOf(text: string): string[] {
  const found: string[] = [];
  for (const match of text.matchAll(/\.(?:skipIf|runIf)\(/g)) {
    let depth = 1;
    let end = match.index + match[0].length;
    const start = end;
    while (depth > 0 && end < text.length) {
      const char = text[end++];
      if (char === "(") depth += 1;
      else if (char === ")") depth -= 1;
    }
    found.push(text.slice(start, end - 1));
  }
  return found;
}

/** The faults of a test file: a condition that names no platform and no missing program, and a skip with no condition. */
function skipFaults(text: string): string[] {
  const faults: string[] = [];
  for (const condition of conditionsOf(text)) {
    const names: readonly string[] = condition.match(/\b[A-Za-z_]\w*\b/g) ?? [];
    const constants = names.map((name) => new RegExp(`^const ${name} = (.*)$`, "m").exec(text)?.[1] ?? "");
    const platform = [condition, ...constants].some((each) => each.includes("process.platform"));
    if (!platform && !names.includes("hasGit")) faults.push(`the condition "${condition}" names no platform`);
  }
  if (/\b(?:it|test|describe)\.(?:skip|todo)\(/.test(text)) faults.push("a skip has no condition");
  if (/^\s*if \([^)]*(?:process\.platform|\bwindows\b)[^)]*\) return;/m.test(text)) faults.push("a test ends early on a platform and passes with no check");
  return faults;
}

/** The test files that a test script of a package leaves out: an excluded file that no other run of the script names. */
function leftOut(script: string, files: string[]): string[] {
  const runs: { excluded: string[]; named: readonly string[] }[] = script.split("&&").map((run) => ({
    excluded: [...run.matchAll(/--exclude (\S+)/g)].map((match) => match[1] ?? ""),
    named: run.replace(/--exclude \S+/g, "").match(/\S+\.test\.tsx?/g) ?? [],
  }));
  return files.filter((file) => !runs.some((run) => (run.named.length === 0 ? !run.excluded.includes(file) : run.named.includes(file))));
}

function testFiles(folder: string): string[] {
  return readdirSync(join(folder, "src"), { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile() && /\.(?:test|spec)\.tsx?$/.test(entry.name))
    .map((entry) => relative(folder, join(entry.parentPath, entry.name)).replaceAll("\\", "/"));
}

const packages = readdirSync(PACKAGES).filter((name) => testsOf(name) !== undefined);
function testsOf(name: string): { test?: string; "test:windows"?: string } | undefined {
  const { scripts } = JSON.parse(readFileSync(join(PACKAGES, name, "package.json"), "utf8")) as { scripts?: { test?: string; "test:windows"?: string } };
  return scripts?.test === undefined ? undefined : scripts;
}

describe("the tests of each platform (H271)", () => {
  it("finds a skip with no platform, and accepts one that names it", () => {
    expect(skipFaults(`it.skipIf(slow)("x", () => {});`)).toEqual([`the condition "slow" names no platform`]);
    expect(skipFaults(`describe.skip("x", () => {});`)).toEqual(["a skip has no condition"]);
    expect(skipFaults(`  if (process.platform !== "win32") return;`)).toHaveLength(1);
    expect(skipFaults(`const windows = process.platform === "win32";\ndescribe.runIf(windows)("x", () => {});`)).toEqual([]);
    expect(skipFaults(`it.runIf(process.platform === "linux" && on("a"))("x", () => {});`)).toEqual([]);
  });

  it("finds the files that a script leaves out", () => {
    expect(leftOut("vitest run src/a.test.ts", ["src/a.test.ts", "src/b.test.ts"])).toEqual(["src/b.test.ts"]);
    expect(leftOut("vitest run --exclude src/a.test.ts", ["src/a.test.ts", "src/b.test.ts"])).toEqual(["src/a.test.ts"]);
    expect(leftOut("vitest run --exclude src/a.test.ts && vitest run src/a.test.ts", ["src/a.test.ts", "src/b.test.ts"])).toEqual([]);
  });

  it.each(packages)("says in %s which platform a skipped test needs", (name) => {
    const folder = join(PACKAGES, name);
    const faults = testFiles(folder)
      .filter((file) => !file.endsWith("platform-tests.test.ts"))
      .flatMap((file) => skipFaults(readFileSync(join(folder, file), "utf8")).map((fault) => `${file}: ${fault}`));
    expect(faults).toEqual([]);
  });

  it.each(packages)("runs each test file of %s on Windows and on Linux", (name) => {
    const files = testFiles(join(PACKAGES, name));
    expect(files.length).toBeGreaterThan(0);
    expect(leftOut(testsOf(name)?.test ?? "", files)).toEqual([]);
    expect(leftOut(testsOf(name)?.["test:windows"] ?? "vitest run none.test.ts", files)).toEqual([]);
  });
});
