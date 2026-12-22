import { describe, expect, it } from "vitest";
import { CACHE_SPLIT_WINDOW_MS, parseTypeperf, splitCacheRises } from "./cache-split.ts";

const MB = 1024 * 1024;
const SIZE = "\\Memory\\System Cache Resident Bytes";
const PINS = "\\Cache\\Pin Reads/sec";
const COPIES = "\\Cache\\Copy Reads/sec";
const T0 = Math.floor(Date.UTC(2026, 11, 4, 14) / CACHE_SPLIT_WINDOW_MS) * CACHE_SPLIT_WINDOW_MS;

/** Windows of 2 samples. The cache rises in each window of `rises`, and `pins` and `copies` give the counters of a window. */
function file(windows: number, rises: ReadonlySet<number>, pins: (n: number) => number, copies: (n: number) => number) {
  let size = 1000 * MB;
  const rows = Array.from({ length: windows }, (_, n) => {
    const start = size;
    if (rises.has(n)) size += (500 + n) * MB;
    return [
      { at: T0 + n * CACHE_SPLIT_WINDOW_MS, values: [start, pins(n), copies(n)] },
      { at: T0 + n * CACHE_SPLIT_WINDOW_MS + 60_000, values: [size, pins(n), copies(n)] },
    ];
  }).flat();
  return { counters: [SIZE, PINS, COPIES], rows };
}

describe("parseTypeperf", () => {
  const header = `"(PDH-CSV 4.0) (Eastern Standard Time)(300)","\\\\PC-1${SIZE}","\\\\PC-1${PINS}"`;

  it("reads the time zone of the header, and removes the computer name from the counters", () => {
    const read = parseTypeperf(`\r\n${header}\r\n"12/04/2026 09:15:30.250","1048576.000000","12.5"\r\n`);
    expect(read).toEqual({ counters: [SIZE, PINS], rows: [{ at: Date.UTC(2026, 11, 4, 14, 15, 30, 250), values: [1048576, 12.5] }] });
  });

  it("gives null for a value that Windows did not give, and leaves out a cut line and the end message", () => {
    const read = parseTypeperf(`${header}\n"12/04/2026 09:15:30.250"," ","-1"\n"12/04/2026 09:16:00.250","10\nExiting, please wait...\n`);
    expect(read?.rows.map((row) => row.values)).toEqual([[null, -1]]);
  });

  it("gives null for a text with no header of typeperf", () => {
    expect(parseTypeperf("time,value\n1,2\n")).toBeNull();
    expect(parseTypeperf("")).toBeNull();
  });
});

describe("splitCacheRises", () => {
  const rises = new Set([5, 14, 23, 32]);

  it("names the counter that is high in the top windows, and not a counter that is busy all the time", () => {
    const split = splitCacheRises(file(40, rises, (n) => (rises.has(n) ? 900 : n % 7), (n) => 5000 + (n % 11)));
    expect(split?.windows).toBe(40);
    expect(split?.top.map((window) => (window.at - T0) / CACHE_SPLIT_WINDOW_MS)).toEqual([32, 23, 14, 5]);
    expect(split?.top[0]?.riseMb).toBe(532);
    expect(split?.cause).toBe(PINS);
    expect(split?.counters[0]).toMatchObject({ counter: PINS, high: 4, share: 1, topMean: 900 });
    expect(split?.counters[0]?.low).toBeGreaterThan(0.5);
    expect(split?.counters[1]?.counter).toBe(COPIES);
    expect(split?.counters[1]?.share).toBeLessThan(0.5);
  });

  it("names no cause when no counter goes with the rises", () => {
    const split = splitCacheRises(file(40, rises, (n) => n % 7, (n) => n % 11));
    expect(split?.cause).toBeNull();
  });

  it("names no cause from 3 top windows, because the interval is too wide", () => {
    const few = new Set([5, 14, 23]);
    const split = splitCacheRises(file(30, few, (n) => (few.has(n) ? 900 : 1), () => 1));
    expect(split?.counters[0]?.share).toBe(1);
    expect(split?.cause).toBeNull();
  });

  it("counts a step of the cache between two windows", () => {
    const rows = [
      { at: T0, values: [100 * MB, 1, 1] },
      { at: T0 + CACHE_SPLIT_WINDOW_MS, values: [300 * MB, 1, 1] },
    ];
    expect(splitCacheRises({ counters: [SIZE, PINS, COPIES], rows })?.top).toEqual([{ at: T0 + CACHE_SPLIT_WINDOW_MS, riseMb: 200 }]);
  });

  it("has no top window when the cache does not rise, and no result with no size counter", () => {
    expect(splitCacheRises(file(20, new Set(), () => 1, () => 1))).toMatchObject({ top: [], counters: [], cause: null });
    expect(splitCacheRises({ counters: [PINS], rows: [] })).toBeNull();
  });
});
