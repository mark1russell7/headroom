import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDatabase } from "@mark1russell7/sqlite";
import fc from "fast-check";
import { afterEach, describe, expect, it } from "vitest";
import { Engine } from "./engine.ts";
import { countedRuns, EARLY_DIVISOR, usualRunMs, type PastRun } from "./past-runs.ts";
import { amountOf, PEAK_RULE, PEAK_RUNS, type JobKey } from "./predict.ts";
import { replayLeases } from "./replay.ts";
import type { Sampler } from "./sampler.ts";
import { keyedLeases, Store } from "./store.ts";

const run = (peakMb: number, ranMs: number | null, failed = false, stopMb = 0): PastRun => ({ peakMb, ranMs, failed, stopMb });
const peaks = (runs: readonly PastRun[]): number[] => runs.map((each) => each.peakMb);

describe("the past runs that count", () => {
  it("leaves out a run that failed in less than a tenth of the usual time", () => {
    const runs = [run(40, 900, true), run(310, 10_000), run(45, 1000, true), run(300, 9000), run(305, 11_000)];
    expect(usualRunMs(runs)).toBe(10_000);
    // The run of 1000 ms has a tenth of the usual time, so it is not early.
    expect(peaks(countedRuns(runs, 20))).toEqual([310, 45, 300, 305]);
  });

  it("keeps a short good run, an early failure with a high peak, and a run that its limit stopped", () => {
    const good = [run(300, 10_000), run(300, 10_000), run(300, 10_000)];
    expect(peaks(countedRuns([run(40, 100), ...good], 20))).toEqual([40, 300, 300, 300]);
    expect(peaks(countedRuns([run(900, 100, true), ...good], 20))).toEqual([900, 300, 300, 300]);
    expect(peaks(countedRuns([run(200, 100, true, 256), ...good], 20))).toEqual([200, 300, 300, 300]);
    expect(peaks(countedRuns([run(40, null, true), ...good], 20))).toEqual([40, 300, 300, 300]);
  });

  it("takes the usual time of the wider runs only when no run of the list ended well", () => {
    let asked = 0;
    const wider = (): number => ((asked += 1), 10_000);
    expect(countedRuns([run(40, 500, true), run(45, 600, true)], 20, wider)).toEqual([]);
    expect(asked).toBe(1);
    expect(peaks(countedRuns([run(40, 500, true), run(300, 600)], 20, wider))).toEqual([40, 300]);
    expect(peaks(countedRuns([run(40, 500), run(300, 600)], 20, wider))).toEqual([40, 300]);
    expect(asked).toBe(1);
    // With no usual time at all, the median of the failures takes its place.
    expect(peaks(countedRuns([run(40, 500, true), run(45, 600, true), run(50, 20, true)], 20))).toEqual([40, 45, 50]);
  });

  it("does not fill a rung with a series of early failures", () => {
    const failures = Array.from({ length: PEAK_RUNS + 5 }, () => run(40, 100, true));
    expect(peaks(countedRuns([...failures, run(310, 10_000), run(300, 9000)], PEAK_RUNS))).toEqual([310, 300]);
  });

  it("does not lower an amount, for each list of runs", () => {
    const one = fc.record({ peakMb: fc.integer({ min: 1, max: 8000 }), ranMs: fc.integer({ min: 1, max: 1_000_000 }), failed: fc.boolean(), stopMb: fc.constantFrom(0, 0, 0, 512) });
    fc.assert(
      fc.property(fc.array(one, { minLength: 1, maxLength: PEAK_RUNS * 3 }), (runs) => {
        const counted = countedRuns(runs, PEAK_RUNS);
        expect(counted.length).toBeLessThanOrEqual(PEAK_RUNS);
        // The runs of the amount before: the newest 20 of the runs that are not early, and the early ones between them.
        const usual = usualRunMs(runs);
        const early = new Set(runs.filter((each) => usual !== null && each.failed && each.stopMb === 0 && each.ranMs * EARLY_DIVISOR < usual));
        const window = counted.length === 0 ? [] : runs.slice(0, runs.indexOf(counted.at(-1) as (typeof runs)[number]) + 1);
        const before = window.filter((each) => early.has(each) || counted.includes(each));
        if (usual !== null) expect(amountOf(peaks(counted), PEAK_RULE) ?? 0).toBeGreaterThanOrEqual(amountOf(peaks(before), PEAK_RULE) ?? 0);
      }),
      { numRuns: 500, seed: 339 },
    );
  });
});

const homes: string[] = [];
afterEach(() => {
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true });
});

const sampler: Sampler = {
  memory: () => ({ totalMb: 28_000, availableMb: 20_000, commitMb: 30_000, commitLimitMb: 80_000, kernelPagedMb: 900, kernelNonpagedMb: 1000 }),
  processes: () => [],
  close: () => undefined,
};
const CHECK: JobKey = { kind: "typecheck", repo: "shop", lock: "0123456789abcdef", filter: ".", warm: true, packages: 400, command: "tsc -p tsconfig.json" };

/** This function gives an engine on a file and a function that runs a job to its end. */
function shop() {
  const home = mkdtempSync(join(tmpdir(), "headroom-past-runs-"));
  homes.push(home);
  const file = join(home, "past.db");
  let now = 1_000_000;
  const engine = new Engine({ sampler, store: new Store(file), sessionsDir: "/nowhere", now: () => now });
  engine.tick();
  const end = (job: string, peakMb: number, ms: number, code: number, key: JobKey = CHECK): string => {
    const lease = engine.request({ holder: "shop", job, amounts: { memory: 1024 }, ttlMs: 600_000, key, belowPeak: "a test" });
    now += ms;
    engine.release(lease.id, "the job ended", peakMb, { peakMb }, { code, signal: null });
    now += 1000;
    return lease.id;
  };
  return { engine, file, end };
}

describe("the amount after an early failure", () => {
  it("does not go down after a type check that stops at once, and the replay gives the same amounts", () => {
    const { engine, file, end } = shop();
    for (let at = 0; at < 3; at++) end("tsc", 500, 20_000, 0);
    const before = engine.suggest("tsc", "shop", CHECK);
    expect(before).toMatchObject({ rung: "job", memoryMb: 704, runs: 3 });
    for (let at = 0; at < 30; at++) end("tsc", 60, 800, 2);
    expect(engine.suggest("tsc", "shop", CHECK)).toMatchObject({ rung: "job", memoryMb: 704, runs: 3 });
    // A new job name whose only run failed early takes the amount of the runs of its key.
    end("tsc again", 60, 800, 2);
    expect(engine.suggest("tsc again", "shop", CHECK)).toMatchObject({ rung: "key", memoryMb: 704 });

    const last = end("tsc", 500, 20_000, 0);
    engine.close();
    const db = openDatabase(file, { readOnly: true });
    const leases = keyedLeases(db, 0);
    db.close();
    const amount = (plain: boolean): number | undefined => replayLeases(leases, { rule: PEAK_RULE, ladder: true, plain, defaultMb: 1024, since: 0, keyOf: (lease) => lease.keyed?.key ?? null }).find((row) => row.id === last)?.requestMb;
    expect(amount(false)).toBe(704);
    // When each run counts, the amount is below the peak of 500 MB.
    expect(amount(true)).toBe(256);
  });

  it("reads the runs of the same command before the other runs of the key, but not for a push", () => {
    const { engine, end } = shop();
    const big = { ...CHECK, command: "tsc -p big.json" };
    for (let at = 0; at < 5; at++) end(`big ${at}`, 2000, 20_000, 0, big);
    end("small 0", 300, 5000, 0);
    expect(engine.suggest("small 1", "shop", CHECK)).toMatchObject({ rung: "key", memoryMb: 512, runs: 1 });
    expect(engine.suggest("other", "shop", { ...CHECK, command: "tsc -p other.json" })).toMatchObject({ rung: "key", runs: 6 });
    const push: JobKey = { ...CHECK, kind: "push", command: "git push" };
    end("push big", 2000, 20_000, 0, { ...push, command: "git push --all" });
    end("push small", 300, 5000, 0, push);
    expect(engine.suggest("push new", "shop", push).runs).toBe(2);
    engine.close();
  });
});
