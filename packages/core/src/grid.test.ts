import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { utcClock } from "./clock-text.ts";
import { isConditionWait } from "./conditions.ts";
import { Engine } from "./engine.ts";
import { gridAt, gridProblem, nextClean, NO_GRID_WAIT, parseGrid, readGrid, type GridPoint } from "./grid.ts";
import type { Sampler } from "./sampler.ts";
import { Store } from "./store.ts";

const HOUR = 3_600_000;
const START = Date.parse("2026-12-22T00:00:00Z");
/** One day: 300 g/kWh, and 200 g/kWh from 10:00 to 14:00 with the sun. */
const DAY: GridPoint[] = Array.from({ length: 24 }, (_, hour) => ({ at: START + hour * HOUR, gramsPerKwh: hour >= 10 && hour < 14 ? 200 : 300 + hour }));
const text = (points: readonly GridPoint[]): string => JSON.stringify({ points: points.map((each) => ({ at: new Date(each.at).toISOString(), gramsPerKwh: each.gramsPerKwh })) });

describe("the file of the electric grid (H43)", () => {
  it("reads the points in the order of time", () => {
    expect(parseGrid(text([...DAY].reverse()), "/g.json")).toEqual({ state: "ok", path: "/g.json", points: DAY });
  });

  it("refuses a wrong file with its error", () => {
    expect(parseGrid("{", "/g.json")).toEqual({ state: "unreadable", path: "/g.json", error: "is not valid JSON" });
    expect(parseGrid("null", "/g.json")).toMatchObject({ error: "has no list points" });
    for (const point of [null, { at: "x", gramsPerKwh: 1 }, { at: "2026-12-22T00:00:00Z" }, { at: "2026-12-22T00:00:00Z", gramsPerKwh: -1 }]) {
      expect(parseGrid(JSON.stringify({ points: [point] }), "/g.json")).toMatchObject({ error: "has a point with no time at or no number gramsPerKwh" });
    }
    expect(readGrid(join(tmpdir(), "headroom-no-grid.json"))).toMatchObject({ state: "unreadable", error: "is missing" });
  });

  it("gives the rank of this time, and no rank for old data or few points", () => {
    expect(gridAt(DAY, START + 11.5 * HOUR)).toEqual({ gramsPerKwh: 200, rank: 0 });
    expect(gridAt(DAY, START + 5 * HOUR)).toEqual({ gramsPerKwh: 305, rank: 9 / 24 });
    expect(gridAt(DAY, START - 1)).toBeNull();
    // The last point counts for 90 minutes.
    expect(gridAt(DAY, START + 24.5 * HOUR)?.gramsPerKwh).toBe(323);
    expect(gridAt(DAY, START + 25 * HOUR)).toBeNull();
    expect(gridAt(DAY.slice(0, 11), START + HOUR)).toBeNull();
    expect(gridProblem({ state: "ok", path: "/g.json", points: [] }, START)).toMatch(/has no point for this time/);
  });

  it("finds the next clean time", () => {
    expect(nextClean(DAY, START + 5 * HOUR, 0.3)).toBe(START + 10 * HOUR);
    expect(nextClean(DAY, START + 20 * HOUR, 0.1)).toBeNull();
  });
});

describe("the condition grid<N (H43)", () => {
  function setup() {
    let now = START + 8 * HOUR;
    const sampler: Sampler = {
      memory: () => ({ totalMb: 28_000, availableMb: 20_000, commitMb: 30_000, commitLimitMb: 80_000, kernelPagedMb: 900, kernelNonpagedMb: 1000 }),
      processes: () => [],
      close: () => undefined,
    };
    const engine = new Engine({ sampler, store: new Store(":memory:"), now: () => now, sessionsDir: "/nowhere" });
    engine.tick();
    return { engine, to: (at: number): void => { now = at; engine.tick(); } };
  }
  const job = { holder: "shop", job: "pnpm backup", amounts: { memory: 512 }, ttlMs: 86_400_000, when: ["grid<30"] };

  it("waits for the clean hours, names the next one, and starts in it", () => {
    const { engine, to } = setup();
    const file = join(mkdtempSync(join(tmpdir(), "headroom-grid-")), "grid.json");
    writeFileSync(file, text(DAY));
    engine.setConfig({ gridFile: file });
    const lease = engine.request(job);
    expect(lease).toMatchObject({ state: "waiting", reason: `waits until the electric grid is in its cleanest 30% (now 308 g/kWh, 50% of the hours are cleaner, next at ${utcClock(START + 10 * HOUR)})` });
    expect(engine.gridNow()?.gramsPerKwh).toBe(308);
    to(START + 10 * HOUR);
    expect(engine.get(lease.id)?.state).toBe("granted");
    to(START + 15 * HOUR);
    expect(engine.get(lease.id)?.unmet).toMatchObject({ condition: "grid<30", state: "the electric grid at 315 g/kWh" });
  });

  it("fails closed with no file, with the command that sets it, and refuses a relative path", () => {
    const { engine } = setup();
    const lease = engine.request(job);
    expect(lease).toMatchObject({ state: "waiting", reason: NO_GRID_WAIT });
    expect(isConditionWait(lease.reason)).toBe(true);
    expect(engine.gridNow()).toBeNull();
    expect(() => engine.setConfig({ gridFile: "grid.json" })).toThrow(/absolute path/);
  });
});
