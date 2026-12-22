import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { seedOf } from "@mark1russell7/rigor-generators";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import type { Lease } from "./broker.ts";
import type { JobKey, MemoryPrediction, RunEstimate } from "./predict.ts";
import { rebootBudget, rebootLines, startBudgetLines, type PoolBudget } from "./reboot.ts";
import {
  jobOverBudgetText,
  jobsOverBudget,
  machineStartRate,
  machineStartRateText,
  NO_START_BUDGET,
  START_BUDGET_MIN,
  START_BUDGET_NEW_TESTS,
  START_RUNS_MIN,
  startBudget,
  startBudgetAlertText,
  startPaceOf,
  startSlowOf,
  startStateOf,
  statedStartBudget,
  type StartBudget,
  type StartReads,
  forecastCap,
} from "./start-budget.ts";
import { Engine } from "./engine.ts";
import type { Sampler } from "./sampler.ts";
import { startCost } from "./starts.ts";
import { Store } from "./store.ts";
import type { ProcessInfo } from "./types.ts";

/** This function gives the reads of a ladder, and records each rung that the ladder read. */
function reads(runs: Partial<Record<keyof StartReads, number[]>>, read: string[] = []): StartReads {
  const rung = (name: keyof StartReads) => () => {
    read.push(name);
    return runs[name] ?? [];
  };
  return { own: rung("own"), job: rung("job"), key: rung("key"), repo: rung("repo"), kind: rung("kind") };
}

function pool(id: PoolBudget["id"], usedMb: number, alertMb: number, growthMbPerHour: number | null): PoolBudget {
  return { id, usedMb, alertMb, growthMbPerHour, growthLimitMb: 500, forecast: null };
}

function lease(fields: Partial<Lease> = {}): Lease {
  return {
    id: "l1",
    holder: "session-b",
    job: "git push",
    amounts: { memory: 320 },
    priority: 0,
    pid: null,
    ttlMs: 60_000,
    state: "granted",
    requestedAt: 0,
    grantedAt: 0,
    endedAt: null,
    peakMb: null,
    heartbeatAt: 0,
    reason: null,
    ...fields,
  };
}

const budget = (value: number | null, rung: StartBudget["rung"] = "key", runs = 12): StartBudget => ({ budget: value, rung, runs, most: value });

describe("startBudget (H233)", () => {
  it("takes the first rung with a run, and reads no rung after it", () => {
    const read: string[] = [];
    const result = startBudget(reads({ job: [80, 120, 100], key: [900] }, read));
    expect(result).toEqual({ budget: 150, rung: "job", runs: 3, most: 120 });
    expect(read).toEqual(["own", "job"]);
  });

  it("lets no rung with 1 or 2 runs decide alone", () => {
    const key = Array.from({ length: 20 }, () => 296);
    // The run of the holder is also a run of the job, so the ladder goes on to the key.
    expect(startBudget(reads({ own: [1], job: [1], key }))).toEqual({ budget: 370, rung: "key", runs: 20, most: 296 });
    expect(startBudget(reads({ own: [40, 40, 40], job: [40, 40, 40], key }))).toEqual({ budget: START_BUDGET_MIN, rung: "own", runs: 3, most: 40 });
    // The larger one stays: a holder with 1 large run keeps it over the smaller runs of the key.
    expect(startBudget(reads({ own: [800], key }))).toEqual({ budget: 1000, rung: "own", runs: 1, most: 800 });
    // The rungs after the first one with 3 runs do not count.
    const read: string[] = [];
    expect(startBudget(reads({ own: [5], job: [60, 60, 60], key }, read))).toEqual({ budget: 75, rung: "job", runs: 3, most: 60 });
    expect(read).toEqual(["own", "job"]);
  });

  it("goes down to the key when the job has a new name", () => {
    expect(startBudget(reads({ key: [300, 400] }))).toEqual({ budget: 500, rung: "key", runs: 2, most: 400 });
  });

  it("gives the 90th percentile at the rung kind, so one outlier of another repo does not set the budget", () => {
    const kind = [...Array.from({ length: 19 }, (_, index) => 100 + index), 5000];
    const result = startBudget(reads({ kind }));
    expect(result.rung).toBe("kind");
    expect(result.most).toBe(117);
    expect(result.budget).toBe(147);
  });

  it("keeps a light job at the lowest budget", () => {
    expect(startBudget(reads({ own: [3, 5] })).budget).toBe(START_BUDGET_MIN);
  });

  it("gives no budget with no past run, and leaves out a count that is not a number", () => {
    expect(startBudget(reads({ own: [Number.NaN, -1] }))).toEqual({ budget: null, rung: "none", runs: 0, most: null });
  });
});

describe("the start budget of a set of tests", () => {
  it("lets 3 runs of the set decide, as for each other job", () => {
    expect(startBudget(reads({ own: [388, 390, 400], kind: [68, 60, 50] }), true)).toEqual({ budget: 500, rung: "own", runs: 3, most: 400 });
    expect(startBudget(reads({ repo: [20, 20, 20] }), true)).toEqual({ budget: START_BUDGET_MIN, rung: "repo", runs: 3, most: 20 });
  });

  it("gives the lowest budget of a new set while the set has fewer than 3 runs", () => {
    expect(startBudget(reads({ kind: [68, 60, 50] }), true)).toEqual({ budget: START_BUDGET_NEW_TESTS, rung: "new-tests", runs: 3, most: 68 });
    expect(startBudget(reads({ own: [388], job: [388] }), true).budget).toBe(START_BUDGET_NEW_TESTS);
    // A larger run of the set, or of the kind, keeps its budget.
    expect(startBudget(reads({ own: [1600] }), true)).toEqual({ budget: 2000, rung: "own", runs: 1, most: 1600 });
    // No past run at all gives no budget, as for each other job.
    expect(startBudget(reads({}), true)).toBe(NO_START_BUDGET);
    expect(startPaceOf(startBudget(reads({ kind: [68] }), true))?.from).toBe("2 times its start budget of 1,000 (from the lowest budget of a set of tests with fewer than 3 runs)");
  });

  it("gives no budget below the lowest one without 3 runs of the set, for each count of starts (property)", () => {
    const few = fc.array(fc.integer({ min: 0, max: 5000 }), { maxLength: START_RUNS_MIN - 1 });
    const kind = fc.array(fc.integer({ min: 0, max: 5000 }), { maxLength: 50 });
    fc.assert(
      fc.property(few, few, few, few, kind, (own, job, key, repo, kinds) => {
        const { budget: value, most } = startBudget(reads({ own, job, key, repo, kind: kinds }), true);
        if (value === null) expect([own, job, key, repo, kinds].every((runs) => runs.length === 0)).toBe(true);
        else expect(value).toBeGreaterThanOrEqual(Math.max(START_BUDGET_NEW_TESTS, most ?? 0));
      }),
      { seed: seedOf("start budget of a set of tests"), numRuns: 300 },
    );
  });
});

describe("jobsOverBudget (H233)", () => {
  it("lists only the granted leases over their budget, the most over first", () => {
    const leases = [
      lease({ id: "push", processes: 421 }),
      lease({ id: "print", job: "print", processes: 900 }),
      lease({ id: "small", job: "lint", processes: 40 }),
      lease({ id: "waiting", job: "test", state: "waiting", processes: 999 }),
      lease({ id: "no-count", job: "test" }),
    ];
    const budgets: Record<string, StartBudget> = { push: budget(60), print: budget(600), small: budget(50), waiting: budget(50), "no-count": budget(50) };
    const over = jobsOverBudget(leases, (each) => budgets[each.id] ?? budget(null));
    expect(over.map((each) => each.id)).toEqual(["push", "print"]);
    expect(jobOverBudgetText(over[0]!)).toBe("git push of session-b: 421 starts, budget 60 (from 12 of the runs of its key)");
  });

  it("leaves out a lease with no budget", () => {
    expect(jobsOverBudget([lease({ processes: 5000 })], () => budget(null, "none", 0))).toEqual([]);
  });
});

describe("machineStartRate (H233, H278)", () => {
  // 60 minutes, 66,000 starts, 473 MB of growth: the readings of 11-28 at 22:36 UTC.
  const cost = startCost(60, 473, 66_000);

  it("gives the start rate that keeps the two pools under the level of the automatic drain for 24 h", () => {
    const rate = machineStartRate({ levelMb: 6144, poolsMb: 4300 }, cost);
    expect(rate).not.toBeNull();
    // 1,844 MB of room, at 473 MB for 66,000 starts, gives approximately 257,300 starts in 1,440 minutes.
    expect(rate!.levelMb).toBe(6144);
    expect(rate!.perMinute).toBe(178);
    expect(rate!.nowPerMinute).toBe(1100);
    expect(machineStartRateText(rate!)).toBe(
      "Start budget: at most 178 starts a minute keep the kernel pools under the level of the automatic drain (6.0 GB) for 24 h. The last 60 minutes had 1,100 a minute, 6.2 times the budget.",
    );
  });

  it("gives a budget for the case of 2026-12-08: one pool above its warning level, the pools far under the level", () => {
    // Before H278 the paged pool at 4.4 GB, above its warning level of 4.0 GB, gave a budget of 0. Now the room is 13 GB less 7.4 GB.
    const rate = machineStartRate({ levelMb: 13 * 1024, poolsMb: 7560 }, cost);
    expect(rate!.perMinute).toBeGreaterThan(0);
    expect(rate!.perMinute).toBe(557);
    expect(machineStartRateText(rate!)).toBe(
      "Start budget: at most 557 starts a minute keep the kernel pools under the level of the automatic drain (13.0 GB) for 24 h. The last 60 minutes had 1,100 a minute, 2.0 times the budget.",
    );
  });

  it("gives 0 at the level of the automatic drain", () => {
    const rate = machineStartRate({ levelMb: 6144, poolsMb: 6300 }, cost);
    expect(rate!.perMinute).toBe(0);
    expect(machineStartRateText(rate!)).toBe("Start budget: 0. The kernel pools are at the level of the automatic drain (6.0 GB). The last 60 minutes had 1,100 a minute.");
  });

  it("gives no rate with no limit, the rule off, no cost or no growth", () => {
    const limit = { levelMb: 6144, poolsMb: 4300 };
    expect(machineStartRate(null, cost)).toBeNull();
    expect(machineStartRate({ ...limit, levelMb: 0 }, cost)).toBeNull();
    expect(machineStartRate(limit, null)).toBeNull();
    expect(machineStartRate(limit, startCost(60, 0, 1000))).toBeNull();
    expect(machineStartRate(limit, startCost(60, -20, 1000))).toBeNull();
  });
});

describe("the start budget on the reboot budget (H233)", () => {
  const base = { at: 0, windows: null, bootedAt: null, drain: null, resumePlan: null };

  it("writes the rate and the jobs over their budget on the lines of the status and of reboot-plan", () => {
    const over = jobsOverBudget([lease({ processes: 421 })], () => budget(60));
    const autoDrain = { levelMb: 6144, poolsMb: 4300, forecast: null };
    const result = rebootBudget({ ...base, pools: [pool("pool:nonpaged", 2200, 3072, 473)], autoDrain, startCost: startCost(60, 473, 66_000), overBudget: over });
    const lines = startBudgetLines(result);
    expect(lines).toHaveLength(2);
    expect(lines[1]).toBe("Jobs over their start budget: git push of session-b: 421 starts, budget 60 (from 12 of the runs of its key).");
    for (const line of lines) expect(rebootLines(result, () => "00:00")).toContain(line);
  });

  it("writes no line with no cost and no job over its budget", () => {
    expect(startBudgetLines(rebootBudget({ ...base, pools: [pool("pool:nonpaged", 2200, 3072, 473)] }))).toEqual([]);
  });
});

describe("Store start totals (H233)", () => {
  const key: JobKey = { kind: "other", repo: "tools", lock: null, filter: null, warm: null, packages: null, command: "git push" };
  const memory: MemoryPrediction = { mb: 320, rung: "kind", runs: 3, peakMb: 300 };
  const run: RunEstimate = { ms: 30_000, from: "all", runs: 2 };

  it("reads the starts of the ended runs of a job and of a key, the newest first", () => {
    const store = new Store(join(mkdtempSync(join(tmpdir(), "headroom-starts-")), "h.db"));
    const save = (id: string, job: string, processes: number | undefined, endedAt: number | null) => {
      store.saveLease(lease({ id, job, state: endedAt === null ? "granted" : "released", grantedAt: 1, endedAt, ...(processes === undefined ? {} : { processes }) }));
      store.saveLeaseKey(id, key, memory, run);
    };
    save("a", "push-1", 300, 1000);
    save("b", "push-2", 420, 2000);
    save("c", "push-2", undefined, 3000);
    save("d", "push-2", 999, null);
    expect(store.startTotalsOf("push-2")).toEqual([420]);
    expect(store.startTotalsOf("push-2", "someone-else")).toEqual([]);
    expect(store.keyedStarts(key, "key")).toEqual([420, 300]);
    store.close();
  });

  it("reads only the runs of the set of tests of a key, and each run of its kind", () => {
    const store = new Store(":memory:");
    const [small, large] = ["a".repeat(16), "b".repeat(16)];
    const tests = (testSet?: string): JobKey => ({ ...key, kind: "test", command: "vitest run", ...(testSet === undefined ? {} : { testSet }) });
    [[small, 68], [large, 388], [undefined, 90]].forEach(([testSet, processes], index) => {
      const id = `run-${index}`;
      store.saveLease(lease({ id, job: "vitest run", state: "released", grantedAt: 1, endedAt: 1000 + index, exitCode: 0, processes: Number(processes) }));
      store.saveLeaseKey(id, tests(testSet as string | undefined), memory, run);
    });
    expect(store.leaseKey("run-1")).toEqual(tests(large));
    expect(store.leaseKey("run-2")).toEqual(tests());
    for (const scope of ["key", "repo"] as const) expect(store.keyedStarts(tests(large), scope)).toEqual([388]);
    expect(store.keyedStarts(tests(large), "kind")).toEqual([90, 388, 68]);
    expect(store.keyedStarts(tests(), "key")).toEqual([90, 388, 68]);
    expect(store.startTotalsOf("vitest run", undefined, 20, "tools", small)).toEqual([68]);
    expect(store.startTotalsOf("vitest run", "session-b", 20, null, large)).toEqual([388]);
    expect(store.startTotalsOf("vitest run")).toEqual([90, 388, 68]);
    store.close();
  });

  it("gives a run that failed or stopped before its first child no count, and keeps a small run that passed", () => {
    const store = new Store(":memory:");
    const ends: [string, Partial<Lease>][] = [
      ["wrong-path", { processes: 1, exitCode: 1 }],
      ["no-count", { processes: 0, exitCode: 127 }],
      ["stopped", { processes: 1, signal: "SIGTERM" }],
      ["light", { processes: 1, exitCode: 0 }],
      ["red-test", { processes: 240, exitCode: 1 }],
    ];
    ends.forEach(([id, end], index) => {
      store.saveLease(lease({ id, job: "tests", state: "released", grantedAt: 1, endedAt: 1000 + index, ...end }));
      store.saveLeaseKey(id, key, memory, run);
    });
    expect(store.startTotalsOf("tests")).toEqual([240, 1]);
    expect(store.keyedStarts(key, "key")).toEqual([240, 1]);
    store.close();
  });
});

describe("the start budget alert of the engine (H233 step 2)", () => {
  const process = (pid: number, ppid: number, name: string, startedAt: number): ProcessInfo => ({ pid, ppid, name, privateMb: 1, workingMb: 1, startedAt });

  function engineAt(): { engine: Engine; step: (ms: number, starts: number) => void } {
    let now = 1_000_000;
    let sequence = 5000;
    let list: ProcessInfo[] = [process(4, 0, "System", 0)];
    const sampler: Sampler = {
      memory: () => ({ totalMb: 28_000, availableMb: 9000, commitMb: 30_000, commitLimitMb: 80_000, kernelPagedMb: 900, kernelNonpagedMb: 1000 }),
      processes: () => list,
      processSequence: () => sequence,
      close: () => undefined,
    };
    const engine = new Engine({ sampler, store: new Store(":memory:"), now: () => now, sessionsDir: "/nowhere" });
    engine.tick();
    return {
      engine,
      step: (ms, starts) => {
        now += ms;
        sequence += starts;
        list = [...list, process(100 + list.length, 4, "bash.exe", now - 1000)];
        engine.tick();
      },
    };
  }

  const startAlert = (engine: Engine) => engine.alerts().active.find((alert) => alert.id.includes("start-budget"));

  it("warns when a job with --starts starts more processes than its stated budget", () => {
    const { engine, step } = engineAt();
    const lease = engine.request({ holder: "session-b", job: "git push", amounts: {}, ttlMs: 600_000, startBudget: 100 });
    // The engine checks the alerts at each read of the processes, so each count comes before the next step.
    engine.renew(lease.id, 90);
    step(10_000, 90);
    expect(startAlert(engine)).toBeUndefined();
    engine.renew(lease.id, 150);
    step(10_000, 60);
    expect(startAlert(engine)?.message).toContain("git push of session-b: 150 starts, budget 100 (from --starts)");
    expect(engine.status().reboot?.overBudget?.map((each) => each.id)).toEqual([lease.id]);
    engine.release(lease.id, "the job ended with code 0", null, undefined, { code: 0, signal: null }, 150);
    step(10_000, 0);
    expect(startAlert(engine)).toBeUndefined();
    engine.close();
  });

  it("learns the budget from the past runs of the job when the run states none", () => {
    const { engine, step } = engineAt();
    const first = engine.request({ holder: "session-b", job: "git push", amounts: {}, ttlMs: 600_000 });
    step(10_000, 80);
    engine.release(first.id, "the job ended with code 0", null, undefined, { code: 0, signal: null }, 80);
    const second = engine.request({ holder: "session-b", job: "git push", amounts: {}, ttlMs: 600_000 });
    engine.renew(second.id, 200);
    step(10_000, 200);
    // 1.25 times the 80 starts of the first run.
    expect(startAlert(engine)?.message).toContain("git push of session-b: 200 starts, budget 100 (from 1 of its runs by this holder)");
    engine.close();
  });

  it("gives no alert to a job with no budget: no --starts and no past run", () => {
    const { engine, step } = engineAt();
    const lease = engine.request({ holder: "session-b", job: "new job", amounts: {}, ttlMs: 600_000 });
    engine.renew(lease.id, 5000);
    step(10_000, 5000);
    expect(startAlert(engine)).toBeUndefined();
    engine.close();
  });
});

describe("the stated start budget of a lease (H233 step 2)", () => {
  it("keeps --starts on the lease and in the store, and refuses a wrong value", () => {
    const store = new Store(":memory:");
    const engine = new Engine({
      sampler: { memory: () => ({ totalMb: 28_000, availableMb: 9000, commitMb: 30_000, commitLimitMb: 80_000, kernelPagedMb: 900, kernelNonpagedMb: 1000 }), processes: () => [], close: () => undefined },
      store,
      sessionsDir: "/nowhere",
    });
    const lease = engine.request({ holder: "h", job: "j", amounts: {}, ttlMs: 600_000, startBudget: 250 });
    expect(lease.startBudget).toBe(250);
    engine.release(lease.id, "done", null, undefined, { code: 0, signal: null }, 10);
    expect(store.endedLeases(0).find((each) => each.id === lease.id)?.startBudget).toBe(250);
    expect(() => engine.request({ holder: "h", job: "j", amounts: {}, startBudget: 0 })).toThrow(/start budget/);
    expect(() => engine.request({ holder: "h", job: "j", amounts: {}, startBudget: 2.5 })).toThrow(/start budget/);
    engine.close();
  });

  it("writes the stated rung and the alert text", () => {
    const over = jobsOverBudget([lease({ processes: 300 })], () => statedStartBudget(200));
    expect(startBudgetAlertText(over)).toBe(
      "1 job started more processes than its start budget: git push of session-b: 300 starts, budget 200 (from --starts). Each start leaks kernel memory. Batch the work of the job into fewer processes, or give it --starts N.",
    );
    expect(NO_START_BUDGET.budget).toBeNull();
  });
});

describe("the states of a job against its start budget (H233 step 3)", () => {
  it("gives under, then over past the budget, then slow past 2 times the budget", () => {
    const stated = statedStartBudget(100);
    expect(startStateOf(undefined, stated)).toBe("under");
    expect(startStateOf(100, stated)).toBe("under");
    expect(startStateOf(101, stated)).toBe("over");
    expect(startStateOf(200, stated)).toBe("over");
    expect(startStateOf(201, stated)).toBe("slow");
    expect(startStateOf(5000, NO_START_BUDGET)).toBe("under");
    expect(startSlowOf(200, stated)).toBeNull();
    expect(startSlowOf(201, stated)).toEqual({ cores: 1, reason: "the job started 201 processes, more than 2 times its start budget of 100" });
  });
});

describe("the gate of H233 step 3: a job over its budget is warned, then slowed", () => {
  const process = (pid: number, ppid: number, name: string, startedAt: number): ProcessInfo => ({ pid, ppid, name, privateMb: 1, workingMb: 1, startedAt });

  /** An engine whose non-paged pool and process count the test sets at each step. */
  function engineAt(nonpagedStartMb = 1000): { engine: Engine; step: (ms: number, starts: number, nonpagedMb?: number) => void } {
    let now = 1_000_000;
    let sequence = 5000;
    let nonpaged = nonpagedStartMb;
    let list: ProcessInfo[] = [process(4, 0, "System", 0)];
    const sampler: Sampler = {
      memory: () => ({ totalMb: 28_000, availableMb: 9000, commitMb: 30_000, commitLimitMb: 80_000, kernelPagedMb: 900, kernelNonpagedMb: nonpaged }),
      processes: () => list,
      processSequence: () => sequence,
      close: () => undefined,
    };
    const engine = new Engine({ sampler, store: new Store(":memory:"), now: () => now, sessionsDir: "/nowhere" });
    engine.tick();
    return {
      engine,
      step: (ms, starts, nonpagedMb) => {
        now += ms;
        sequence += starts;
        if (nonpagedMb !== undefined) nonpaged = nonpagedMb;
        list = [...list, process(100 + list.length, 4, "bash.exe", now - 1000)];
        engine.tick();
      },
    };
  }

  const startAlert = (engine: Engine) => engine.alerts().active.find((alert) => alert.id.includes("start-budget"));

  it("runs at full speed under the budget, warns over it, and slows the job past 2 times the budget", () => {
    const { engine, step } = engineAt();
    const lease = engine.request({ holder: "session-b", job: "git push", amounts: {}, ttlMs: 600_000, startBudget: 100 });
    const under = engine.renew(lease.id, 90)!;
    step(10_000, 90);
    expect(startAlert(engine)).toBeUndefined();
    expect(engine.startSlowOf(under)).toBeNull();
    expect(engine.ecoOf(under).on).toBe(false);

    const over = engine.renew(lease.id, 150)!;
    step(10_000, 60);
    expect(startAlert(engine)?.message).toContain("150 starts, budget 100");
    expect(engine.startSlowOf(over)).toBeNull();
    expect(engine.ecoOf(over).on).toBe(false);

    const slow = engine.renew(lease.id, 250)!;
    step(10_000, 100);
    expect(startAlert(engine)?.message).toContain("250 starts, budget 100");
    expect(engine.startSlowOf(slow)).toEqual({ cores: 1, reason: "the job started 250 processes, more than 2 times its start budget of 100" });
    expect(engine.ecoOf(slow)).toEqual({ on: true, reason: "the job started 250 processes, more than 2 times its start budget of 100" });

    engine.release(lease.id, "the job ended with code 0", null, undefined, { code: 0, signal: null }, 250);
    expect(engine.startSlowOf(engine.status().leases.find((each) => each.id === lease.id) ?? slow)).toBeNull();
    engine.close();
  });

  it("moves the start cap of the computer with the forecast of the kernel pools", () => {
    // H278: the limit is the level of the automatic drain (6 GB). The pools start at 4.3 GB, 1.8 GB under it.
    const { engine, step } = engineAt(3444);
    // One hour of 1,000 starts a minute while the non-paged pool grows 0.5 MB a minute: the cost of a start is known.
    for (let minute = 1; minute <= 61; minute++) step(60_000, 1000, 3444 + minute / 2);
    const first = engine.status().startCap;
    expect(first?.forecast).not.toBeNull();
    expect(first?.cap).toBe(forecastCap(3500, first?.forecast ?? null));
    expect(first?.cap).toBeLessThan(3500);
    // The pool jumps nearer the level of the automatic drain: less room gives a lower forecast and a lower cap.
    step(60_000, 1000, 4600);
    const second = engine.status().startCap;
    expect(second?.forecast ?? Infinity).toBeLessThan(first?.forecast ?? 0);
    expect(second?.cap ?? Infinity).toBeLessThan(first?.cap ?? 0);
    engine.close();
  });
});

describe("startPaceOf (tracker related-tests-start-storm)", () => {
  it("paces a job past 2 times its budget from past runs, and names the source", () => {
    expect(startPaceOf({ budget: 50, rung: "own", runs: 1, most: 5 })).toEqual({
      budget: 100,
      perMinute: 60,
      from: "2 times its start budget of 50 (from 1 of its runs by this holder)",
    });
    expect(startPaceOf({ budget: 1500, rung: "key", runs: 12, most: 1200 })?.from).toBe("2 times its start budget of 1,500 (from 12 of the runs of its key)");
  });

  it("gives no rule for a stated budget, which paces itself, or for a job with no past runs", () => {
    expect(startPaceOf({ budget: 100, rung: "stated", runs: 0, most: null })).toBeNull();
    expect(startPaceOf(NO_START_BUDGET)).toBeNull();
  });
});
