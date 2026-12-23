import { spawnSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { STORE_CHECK_SCRIPT } from "./deploy.ts";

/**
 * The source folders of the packages. Output for a person goes through `printer` of `print.ts`, and a diagnostic goes to
 * a log record. So no source file has a raw `console` call.
 */
const FOLDERS = [new URL("./", import.meta.url), new URL("../../core/src/", import.meta.url)];

/** This function counts the calls of `console` in the code of a source text. A call in a comment line does not count. */
function consoleCalls(source: string): number {
  return source
    .split("\n")
    .filter((line) => !/^\s*(\/\/|\*|\/\*)/.test(line))
    .reduce((count, line) => count + (line.match(/\bconsole\s*(\.|\[|\?\.)/g)?.length ?? 0), 0);
}

/** This function gives each source file of a folder with its count of raw `console` calls. The tests are not sources. */
function counts(folder: URL): Array<{ file: string; count: number }> {
  return readdirSync(folder)
    .filter((file) => file.endsWith(".ts") && !file.endsWith(".test.ts"))
    .map((file) => ({ file, count: consoleCalls(readFileSync(new URL(file, folder), "utf8")) }));
}

describe("the raw console calls of the sources", () => {
  it.each(FOLDERS.map((folder) => [folder.pathname.split("/").slice(-4, -1).join("/"), folder] as const))("%s has none", (_name, folder) => {
    const found = counts(folder);
    expect(found.length).toBeGreaterThan(10);
    expect(
      found.filter(({ count }) => count > 0),
      "use printer of print.ts for a person, and diagnostics() of otel-ts for a log record",
    ).toEqual([]);
  });

  it("counts a new call, and does not count a comment", () => {
    expect(consoleCalls('console.log("a"); console.error("b");\n// console.log("c")\n * console.log\nprinter.line("d");\nconsole["warn"]("e");')).toBe(3);
  });
});

describe("the writers of the commands", () => {
  /** This function runs a script against `print.ts` in a fresh process, so the real streams of the process are the target. */
  function run(script: string): { out: string; err: string; code: number | null } {
    const source = `const { printer, printerOutput } = await import(${JSON.stringify(new URL("print.ts", import.meta.url).href)});\n${script}`;
    const done = spawnSync(process.execPath, ["--no-warnings", "--input-type=module", "-e", source], { encoding: "utf8", windowsHide: true });
    return { out: done.stdout, err: done.stderr, code: done.status };
  }

  it("write the text of a command with no change, to the correct stream", () => {
    const sha = "2643046f0c1e2d3b4a5968778695a4b3c2d1e0ff";
    const lease = "3f2a9c1e-8b1d-4b56-9f0e-123456789abc";
    const done = run(
      `printerOutput.out(${JSON.stringify(sha)}); printerOutput.err(${JSON.stringify(`lease ${lease}`)}); printer.line(); printer.json({ commit: ${JSON.stringify(sha)} });`,
    );
    expect(done).toEqual({ out: `${sha}\n\n${JSON.stringify({ commit: sha }, null, 2)}\n`, err: `lease ${lease}\n`, code: 0 });
  });

  it("hide a token that a text holds", () => {
    const token = `ghp_${"a".repeat(36)}`;
    const done = run(`printerOutput.out("one ghp_" + "a".repeat(36)); printerOutput.err("two ghp_" + "a".repeat(36));`);
    expect(done.code).toBe(0);
    expect(done.out).toMatch(/^one /);
    expect(done.err).toMatch(/^two /);
    expect(done.out + done.err).not.toContain(token);
  });

  it("let the store check of a deploy write one line of JSON", () => {
    const core = `data:text/javascript,${encodeURIComponent("export class Store { close() {} } export class StartLogWriter { close() {} }")}`;
    const done = spawnSync(process.execPath, ["--no-warnings", "--input-type=module", "-e", STORE_CHECK_SCRIPT, core, "[]"], { encoding: "utf8", windowsHide: true });
    expect({ out: done.stdout, code: done.status }).toEqual({ out: "{}\n", code: 0 });
  });
});
