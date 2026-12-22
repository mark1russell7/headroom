import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDatabase } from "@mark1russell7/sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { oomKillsOf } from "./cgroup.ts";
import { Engine } from "./engine.ts";
import { afterLimitStop, limitStopOf, type LimitedEnd } from "./limit-stop.ts";
import { PEAK_RULE, type JobKey } from "./predict.ts";
import { replayLeases } from "./replay.ts";
import type { Sampler } from "./sampler.ts";
import { keyedLeases, Store } from "./store.ts";

const homes: string[] = [];
afterEach(() => {
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true });
});

const KEY: JobKey = { kind: "test", repo: "shop", lock: "0123456789abcdef", filter: ".", warm: true, packages: 400, command: "node --test a.test.ts" };

const sampler: Sampler = {
  memory: () => ({ totalMb: 28_000, availableMb: 20_000, commitMb: 30_000, commitLimitMb: 80_000, kernelPagedMb: 900, kernelNonpagedMb: 1000 }),
  processes: () => [],
  close: () => undefined,
};

/** This function gives an engine and a function that runs a job of the key to its release. */
function shop(memory = sampler, file = ":memory:") {
  let now = 1_000_000;
  const store = new Store(file);
  const engine = new Engine({ sampler: memory, store, sessionsDir: "/nowhere", now: () => now });
  engine.tick();
  const run = (job: string, leaseMb: number, peakMb: number, limitStopMb?: number): string => {
    const lease = engine.request({ holder: "shop", job, amounts: { memory: leaseMb }, ttlMs: 600_000, key: KEY, belowPeak: "a test" });
    now += 10_000;
    engine.release(lease.id, "the job ended", peakMb, { peakMb, ...(limitStopMb === undefined ? {} : { limitStopMb }) }, { code: limitStopMb === undefined ? 0 : 134, signal: null });
    now += 1000;
    return lease.id;
  };
  return { engine, store, run };
}

describe("limitStopOf (H266)", () => {
  const end: LimitedEnd = { limitMb: 940, leaseMb: 832, peakMb: 930, code: 134, oomKills: null };
  it.each([
    ["a failed job at its limit", end, 832],
    ["a job that a signal stopped at its limit", { ...end, code: null }, 832],
    ["a failed job under its limit", { ...end, peakMb: 700 }, null],
    ["a good end at the limit", { ...end, code: 0 }, null],
    ["a job with no limit", { ...end, limitMb: null }, null],
    ["a stop by the kernel", { ...end, code: 0, oomKills: 1 }, 832],
    ["a failed job of Linux with a full file cache and no stop", { ...end, oomKills: 0 }, null],
  ])("examines %s", (_name, given, limit) => {
    expect(limitStopOf(given)).toBe(limit);
  });

  it("reads the count of the kernel", () => {
    expect(oomKillsOf("low 0\nhigh 12\nmax 3\noom 1\noom_kill 2\noom_group_kill 0\n")).toBe(2);
    expect(oomKillsOf(null)).toBeNull();
  });
});

describe("the amount after a limit stop (H266)", () => {
  it("asks for more than the limit, although the other runs are small", () => {
    const home = mkdtempSync(join(tmpdir(), "headroom-limit-stop-"));
    homes.push(home);
    const file = join(home, "limit.db");
    const { engine, store, run } = shop(sampler, file);
    for (let at = 0; at < 8; at++) run(`tests ${at}`, 832, 592);
    const before = engine.suggest("tests new", "shop", KEY);
    expect(before).toMatchObject({ rung: "key", memoryMb: 832 });
    expect(before.limitStopMb).toBeUndefined();
    const stopped = run("tests big", 832, 832, 832);
    expect(store.lease(stopped)).toMatchObject({ peakMb: 832, usage: { peakMb: 832, limitStopMb: 832 } });
    expect(engine.suggest("tests new", "shop", KEY)).toMatchObject({ rung: "key", memoryMb: afterLimitStop(832), limitStopMb: 832, peakMb: 832 });
    // The same job name, and each next stop, raise the amount again.
    expect(engine.suggest("tests big", "shop", KEY)).toMatchObject({ rung: "job", memoryMb: 1280 });
    run("tests big", 1280, 1280, 1280);
    expect(engine.suggest("tests new", "shop", KEY).memoryMb).toBe(1920);
    // The replay of the report reads the same mark.
    const next = run("tests last", 1920, 1200);
    const db = openDatabase(file, { readOnly: true });
    const leases = keyedLeases(db, 0);
    db.close();
    const rows = replayLeases(leases, { rule: PEAK_RULE, ladder: true, defaultMb: 1024, since: 0, keyOf: (lease) => lease.keyed?.key ?? null });
    expect(rows.find((row) => row.id === next)?.requestMb).toBe(1920);
    engine.close();
  });

  it("keeps a normal end as before, and forgets a stop after 20 runs", () => {
    const { engine, run } = shop();
    run("tests big", 832, 832, 832);
    for (let at = 0; at < 19; at++) run(`tests ${at}`, 1280, 500);
    expect(engine.suggest("tests new", "shop", KEY).memoryMb).toBe(1280);
    run("tests 19", 1280, 500);
    expect(engine.suggest("tests new", "shop", KEY).memoryMb).toBe(704);
    engine.close();
  });

  it("asks for at most the memory that a lease can get", () => {
    const { engine, run } = shop({ ...sampler, memory: () => ({ ...sampler.memory(), totalMb: 4096, availableMb: 4000 }) });
    run("tests big", 2500, 2500, 2500);
    const { memoryMb } = engine.suggest("tests big", "shop", KEY);
    expect(memoryMb).toBe(4096 - 1024);
    engine.close();
  });
});
