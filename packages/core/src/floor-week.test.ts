import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDatabase } from "@mark1russell7/sqlite";
import { describe, expect, it } from "vitest";
import { Engine } from "./engine.ts";
import { floorGrowths, floorMargin, floorWeek, type FloorRefusal } from "./floor-week.ts";
import { signatureOf } from "./peak-floor.ts";
import type { JobKey } from "./predict.ts";
import type { Sampler } from "./sampler.ts";
import { floorRefusals, Store, type KeyedLease } from "./store.ts";

const KEY: JobKey = { kind: "build", repo: "shop", lock: "0123456789abcdef", filter: ".", warm: true, packages: 400, command: "pnpm -s build" };
const LINT: JobKey = { ...KEY, kind: "lint", command: "pnpm -s lint" };

/** A run of a command: its request at `at`, its end 10 later. */
const run = (id: string, at: number, memoryMb: number, peakMb: number | null, fields: { key?: JobKey; floorMb?: number; belowPeak?: string } = {}): KeyedLease => ({
  id, holder: "shop", job: `job ${id}`, state: "released", memoryMb, peakMb, requestedAt: at, grantedAt: at + 1, endedAt: at + 10, exitCode: 0,
  keyed: { key: fields.key ?? KEY, floorMb: fields.floorMb ?? null, belowPeak: fields.belowPeak ?? null } as KeyedLease["keyed"],
});
const refusal = (at: number, statedMb: number, key: JobKey = KEY): FloorRefusal => ({ at, holder: "shop", job: "retry", signature: signatureOf(key), statedMb, floorMb: 884, peakMb: 803 });

describe("floorWeek (H218)", () => {
  const leases = [run("a", 100, 900, 803), run("b", 200, 500, 700, { floorMb: 884, belowPeak: "a half input" }), run("lint", 250, 300, 100, { key: LINT }), run("c", 400, 884, 600), run("d", 600, 884, null)];

  it("counts the starts below the floor in the window, with their reason, amount and peak", () => {
    const week = floorWeek(leases, [], 150, 1000);
    expect(week.starts).toEqual([{ job: "job b", holder: "shop", at: 200, memoryMb: 500, floorMb: 884, peakMb: 700, reason: "a half input" }]);
    expect(floorWeek(leases, [], 300, 1000).starts).toEqual([]);
  });

  it("joins each refusal with the next run of the same command, and no run of another command", () => {
    const { refusals } = floorWeek(leases, [refusal(50, 1), refusal(210, 500), refusal(500, 400), refusal(700, 300), refusal(210, 90, LINT)], 100, 1000);
    expect(refusals.map((row) => [row.at, row.next?.job ?? null, row.next?.memoryMb ?? null, row.next?.peakMb ?? null])).toEqual([
      [210, "job c", 884, 600],
      [500, "job d", 884, null],
      [700, null, null, null],
      [210, "job lint", 300, 100],
    ]);
  });

  it("gives the growth of each pair of consecutive runs of one command", () => {
    expect(floorGrowths(leases).map((pair) => pair.growth)).toEqual([700 / 803, 600 / 700]);
    expect(floorMargin([])).toMatchObject({ current: 1.1, pairs: 0, proposed: null, low: null, high: null, coveredNow: null });
  });

  it("proposes the 90th percentile of the growths, with no upper end while the pairs are few", () => {
    // Peaks that turn between 100 and 130: half of the pairs grow by 1.3.
    const turns = (count: number): KeyedLease[] => Array.from({ length: count }, (_, at) => run(`r${at}`, at * 20, 200, at % 2 === 0 ? 100 : 130));
    const few = floorMargin(turns(11));
    expect(few).toMatchObject({ pairs: 10, commands: 1, coveredNow: 0.5, high: null });
    expect(few.proposed).toBeCloseTo(1.3, 9);
    const many = floorMargin(turns(201));
    expect(many.proposed).toBeCloseTo(1.3, 9);
    expect(many.low).toBeCloseTo(1.3, 9);
    expect(many.high).toBeCloseTo(1.3, 9);
  });
});

describe("the store of the refusals (H218)", () => {
  it("keeps each refusal of the engine with no lease, and gives none for a database with no table", () => {
    const sampler: Sampler = {
      memory: () => ({ totalMb: 28_000, availableMb: 20_000, commitMb: 30_000, commitLimitMb: 80_000, kernelPagedMb: 900, kernelNonpagedMb: 1000 }),
      processes: () => [],
      close: () => undefined,
    };
    const file = join(mkdtempSync(join(tmpdir(), "headroom-floor-week-")), "floor.db");
    const store = new Store(file);
    let now = 1_000_000;
    const engine = new Engine({ sampler, store, sessionsDir: "/nowhere", now: () => now });
    const first = engine.request({ holder: "shop", job: "bundle", amounts: { memory: 900 }, ttlMs: 600_000, key: KEY });
    now += 10_000;
    engine.release(first.id, "the job ended", 803, undefined, { code: 0, signal: null });
    now += 1000;
    expect(() => engine.request({ holder: "shop", job: "retry", amounts: { memory: 500 }, ttlMs: 600_000, key: KEY })).toThrow(/floor/);
    const kept: FloorRefusal = { at: now, holder: "shop", job: "retry", signature: signatureOf(KEY), statedMb: 500, floorMb: 884, peakMb: 803 };
    expect(store.floorRefusals(0)).toEqual([kept]);
    expect(store.floorRefusals(now + 1)).toEqual([]);
    store.prune(now, now + 1, now);
    expect(store.floorRefusals(0)).toEqual([]);
    engine.close();
    expect(floorRefusals(openDatabase(":memory:"), 0)).toEqual([]);
  });
});
