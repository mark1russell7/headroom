import { readdirSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

/** The rows of the metric table of the README: the name of each instrument and its attributes. */
const rows = readFileSync(new URL("../README.md", import.meta.url), "utf8")
  .split("\n")
  .flatMap((line) => {
    const cells = line.split("|").map((cell) => cell.trim());
    const name = /^`((?:headroom|system)\.[\w.]+)`$/.exec(cells[1] ?? "")?.[1];
    return name === undefined ? [] : [{ name, attributes: cells[4] ?? "" }];
  });

const folder = new URL("./", import.meta.url);
/** The texts of the source files of the daemon, without its tests. */
const source = readdirSync(folder)
  .filter((file) => file.endsWith(".ts") && !file.endsWith(".test.ts"))
  .map((file) => readFileSync(new URL(file, folder), "utf8"))
  .join("\n");

describe("the metric table of the README", () => {
  it("has a row for each metric of the reports", () => {
    // The rule metric-plan cannot read these names, because report-run.ts gets them as parameters.
    const names = [...source.matchAll(/_REPORT_(?:RUNS|DURATION)_METRIC = "([^"]+)"/g)].map((match) => match[1]);
    expect(names).toHaveLength(7);
    expect(rows.map((row) => row.name)).toEqual(expect.arrayContaining(names));
  });

  it("names only attributes that the source has", () => {
    const missing = rows.flatMap(({ name, attributes }) => {
      const named = [...attributes.matchAll(/`([^`]+)`/g)].map((match) => match[1] as string);
      if (named.length === 0) return attributes === "none" ? [] : [`${name}: ${attributes}`];
      return named.filter((attribute) => !source.includes(`"${attribute}"`)).map((attribute) => `${name}: ${attribute}`);
    });
    expect(rows.length).toBeGreaterThan(150);
    expect(missing).toEqual([]);
  });
});
