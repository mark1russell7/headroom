import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { cacheSplitCommand } from "./cache-split-cli.ts";

const HEADER = '"(PDH-CSV 4.0) (Coordinated Universal Time)(0)","\\\\PC\\Memory\\System Cache Resident Bytes","\\\\PC\\Cache\\Pin Reads/sec"';

/** 40 windows of one sample. The cache rises by 100 MB, and the pin reads are high, in each tenth window. */
function csv(): string {
  let size = 0;
  const rows = Array.from({ length: 40 }, (_, n) => {
    const top = n % 10 === 5;
    if (top) size += 100 * 1024 * 1024;
    const time = `12/04/2026 ${String(Math.floor(n / 6)).padStart(2, "0")}:${n % 6}0:00.000`;
    return `"${time}","${size}","${top ? 900 : n % 3}"`;
  });
  return [HEADER, ...rows].join("\r\n");
}

let folder = "";
let lines: string[] = [];
let errors: string[] = [];
const output = { out: (text: string) => void lines.push(text), err: (text: string) => void errors.push(text) };
beforeEach(() => {
  folder = mkdtempSync(join(tmpdir(), "headroom-cache-split-"));
  lines = [];
  errors = [];
});
afterEach(() => rmSync(folder, { recursive: true, force: true }));

function write(text: string): string {
  const path = join(folder, "sample.csv");
  writeFileSync(path, text);
  return path;
}

describe("headroom cache-split", () => {
  it("shows the top windows, the share of each counter and the cause", () => {
    expect(cacheSplitCommand([write(csv())], output)).toBe(0);
    const text = lines.join("\n");
    expect(text).toContain("4 top windows of 39");
    expect(text).toContain("2026-12-04 00:50 UTC: +100 MB");
    expect(text).toContain("\\Cache\\Pin Reads/sec: high in 100% (51% to 100%) of the top windows, mean 900 against");
    expect(text).toContain("The cause to examine: \\Cache\\Pin Reads/sec.");
  });

  it("gives the split as JSON", () => {
    expect(cacheSplitCommand([write(csv()), "--json"], output)).toBe(0);
    expect(JSON.parse(lines[0] ?? "")).toMatchObject({ windows: 39, cause: "\\Cache\\Pin Reads/sec" });
  });

  it("gives exit code 1 for no file, a file of another format and a file with no size counter", () => {
    expect(cacheSplitCommand([], output)).toBe(1);
    expect(cacheSplitCommand([join(folder, "none.csv")], output)).toBe(1);
    expect(cacheSplitCommand([write("a,b\n1,2\n")], output)).toBe(1);
    expect(cacheSplitCommand([write('"(PDH-CSV 4.0) (UTC)(0)","\\\\PC\\Cache\\Pin Reads/sec"\n')], output)).toBe(1);
    expect(errors).toHaveLength(4);
    expect(lines).toEqual([]);
  });
});
