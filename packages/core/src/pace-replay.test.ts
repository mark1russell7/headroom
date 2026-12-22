import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { Broker } from "./broker.ts";
import { holdsPaceGate, paceMeasures, pauseMinutes, replayPace, startRuns, type StartRun } from "./pace-replay.ts";
import type { JobKey } from "./predict.ts";
import { Store } from "./store.ts";

/** A run of a job of one minute, with its starts. */
function run(id: string, at: number, starts: number, more: Partial<StartRun> = {}): StartRun {
  return { id, holder: "shop", job: "pnpm test", state: "released", memoryMb: 512, peakMb: 100, requestedAt: at, grantedAt: at, endedAt: at + 60_000, exitCode: 0, keyed: null, starts, peakPerMinute: starts, stated: false, ...more };
}

const MINUTE = 60_000;
const options = { since: 0, stormPerMinute: 600, keyOf: () => null };

describe("the replay of the pace rule", () => {
  it("gives each lease the budget of the runs that ended before it", () => {
    // b asks before a ends, so it has no past run.
    const rows = replayPace([run("a", 0, 100), run("b", 30_000, 200), run("c", 5 * MINUTE, 300)], options);
    expect(rows.map((row) => [row.id, row.budget.rung, row.budget.budget])).toEqual([["a", "none", null], ["b", "none", null], ["c", "own", 250]]);
  });

  it("leaves out a lease that states its budget, but counts its starts for the next budget", () => {
    const rows = replayPace([run("a", 0, 400, { stated: true }), run("b", 5 * MINUTE, 10)], options);
    expect(rows.map((row) => [row.id, row.budget.budget])).toEqual([["b", 500]]);
  });

  it("leaves out the runs of another repository, as the store does", () => {
    const key = (repo: string): JobKey => ({ kind: "test", repo, lock: null, filter: null, warm: null, packages: null, command: "pnpm test" });
    const keys: Record<string, JobKey> = { a: key("vex"), b: key("shop") };
    const rows = replayPace([run("a", 0, 1000), run("b", 5 * MINUTE, 10)], { ...options, keyOf: (lease) => keys[lease.id] ?? null });
    // Only the kind has a run: the job of the other repository does not count for the rungs own and job.
    expect(rows[1]?.budget).toMatchObject({ rung: "kind", runs: 1 });
  });

  it("tells a false pause from the pause of a storm", () => {
    const past = [run("p1", 0, 40), run("p2", 2 * MINUTE, 40), run("p3", 4 * MINUTE, 40)];
    const rows = replayPace([...past, run("ok", 10 * MINUTE, 90), run("slow", 12 * MINUTE, 300), run("storm", 14 * MINUTE, 5082)], { ...options, since: 10 * MINUTE });
    // The budget of `ok` is 50, the budget of `slow` is 113, and the budget of `storm` is 375.
    expect(paceMeasures(rows, 2)).toMatchObject({ leases: 3, budgeted: 3, paused: 2, storms: 1, stormsPaused: 1, falsePauses: 1, byRung: { own: 1 } });
    expect(paceMeasures(rows, 1)).toMatchObject({ paused: 3, falsePauses: 2 });
    expect(paceMeasures(rows, 3)).toMatchObject({ paused: 1, stormsPaused: 1, falsePauses: 0, addedMinutesMedian: null });
  });

  it("gives the added time of a pause", () => {
    // 150 starts in 1 minute with a limit of 90: 60 starts at 60 a minute take 1 minute, and they took 0.4 minutes.
    expect(pauseMinutes({ starts: 150, minutes: 1 }, 90)).toBeCloseTo(0.6);
    expect(pauseMinutes({ starts: 80, minutes: 1 }, 90)).toBe(0);
    // A job that starts fewer than 60 a minute loses no time.
    expect(pauseMinutes({ starts: 150, minutes: 10 }, 90)).toBe(0);
  });

  it("holds the gate with few false pauses only, and gives no read with no budget", () => {
    const rows = (wrong: number) =>
      Array.from({ length: 1000 }, (_, at) => ({ id: `${at}`, job: "j", holder: "h", kind: null, starts: at < wrong ? 500 : 10, minutes: 1, storm: false, budget: { budget: 50, rung: "own" as const, runs: 3, most: 40 } }));
    expect(holdsPaceGate(paceMeasures(rows(2), 2))).toBe(true);
    expect(holdsPaceGate(paceMeasures(rows(30), 2))).toBe(false);
    expect(holdsPaceGate(paceMeasures([], 2))).toBeNull();
  });

  it("reads the same budgets as the store", () => {
    const folder = mkdtempSync(join(tmpdir(), "headroom-pace-"));
    const path = join(folder, "headroom.db");
    const store = new Store(path);
    try {
      const starts = [70, 90, 80, 300, 1];
      starts.forEach((processes, at) => {
        const time = at * 10 * MINUTE;
        const lease = new Broker({ now: () => time, newId: () => `l${at}` }).request({ holder: "shop", job: "pnpm test", amounts: { memory: 500 } });
        // The last run failed before its first child process, so no budget counts it.
        store.saveLease({ ...lease, state: "released", grantedAt: time, endedAt: time + MINUTE, processes, exitCode: processes === 1 ? 1 : 0 });
      });
      const db = new DatabaseSync(path, { readOnly: true });
      const runs = startRuns(db);
      db.close();
      expect(runs.map((each) => [each.starts, each.peakPerMinute])).toEqual([[70, 70], [90, 90], [80, 80], [300, 300]]);
      const rows = replayPace([...runs, run("next", 100 * MINUTE, 5)], options);
      expect(rows.at(-1)?.budget.most).toBe(Math.max(...store.startTotalsOf("pnpm test", "shop")));
    } finally {
      store.close();
      rmSync(folder, { recursive: true, force: true });
    }
  });
});
