import { mulberry32 } from "@mark1russell7/rigor-generators";
import { describe, expect, it } from "vitest";
import type { Capacity, Lease } from "./broker.ts";
import { comparePicks, replayPicks } from "./pick-replay.ts";
import { HOLDS_POLICY } from "./pool.ts";
import { poolReplay, type PoolLease, type PoolMemorySample, type PoolReplayOptions, type PoolReplayRun } from "./pool-replay.ts";
import { SchedulerQueue, schedulerState, type SchedulerCore, type SchedulerJob } from "./scheduler-queue.ts";
import { MEMORY } from "./types.ts";

const MINUTE = 60_000;
const START = Date.UTC(2026, 0, 5, 8);
const STOP = START + 120 * MINUTE;

/**
 * A small core with the form of the scheduler: strict priority with aging, and an inner job in the needs of its parent
 * first. The released package has no safe order, so the test has this stand-in.
 */
const core: SchedulerCore = (state, policy, now) => {
  const running = state.running.map((run) => run.job);
  const inside = (id: string, jobs: readonly SchedulerJob[], resource: string): number => jobs.filter((job) => job.parent === id).reduce((sum, job) => sum + holds(job, jobs, resource), 0);
  const holds = (job: SchedulerJob, jobs: readonly SchedulerJob[], resource: string): number => Math.max(job.needs[resource] ?? 0, inside(job.id, jobs, resource));
  const fits = (job: SchedulerJob): boolean => {
    const jobs = [...running, job];
    const ids = new Set(jobs.map((each) => each.id));
    return state.resources.every(({ id, capacity }) => jobs.filter((each) => each.parent === undefined || !ids.has(each.parent)).reduce((sum, each) => sum + holds(each, jobs, id), 0) <= capacity);
  };
  const rank = (job: SchedulerJob): number => job.priority - (now - job.since) / (policy.params?.["agingMs"] ?? 1);
  const [first] = state.waiting.filter(fits).sort((a, b) => rank(a) - rank(b) || a.since - b.since);
  return { picks: first === undefined ? [] : [{ job: first.id }] };
};

const lease = (id: string, requested: number, run: number, more: Partial<PoolLease> = {}): PoolLease => ({
  id,
  job: id,
  kind: null,
  amountMb: 3000,
  peakMb: 2900,
  priority: 0,
  loanMs: null,
  requestedAt: START + requested * MINUTE,
  grantedAt: START + requested * MINUTE,
  endedAt: START + (requested + run) * MINUTE,
  ...more,
});

const memory: PoolMemorySample[] = Array.from({ length: 120 }, (_, minute) => ({ at: START + minute * MINUTE, totalMb: 8192, availableMb: 8192 }));

const replay = (leases: readonly PoolLease[], options: Partial<PoolReplayOptions> = {}): PoolReplayRun =>
  poolReplay(leases, memory, { policy: HOLDS_POLICY, ramp: 0, reserveMb: 1024, folds: [START, STOP], drainMs: 600 * MINUTE, ...options });

const onCore = (leases: readonly PoolLease[]): PoolReplayRun => replay(leases, { makeBroker: (options) => new SchedulerQueue(core, options) });

const row = (id: string, more: Partial<Lease> = {}): Lease => ({
  id,
  holder: "test",
  job: id,
  amounts: { [MEMORY]: 1000 },
  priority: 0,
  pid: null,
  ttlMs: 1000,
  state: "waiting",
  requestedAt: START,
  grantedAt: null,
  endedAt: null,
  heartbeatAt: START,
  reason: null,
  peakMb: null,
  ...more,
});

describe("the leases as the state of a scheduler core", () => {
  const capacity: Capacity = { totalMb: 8000, availableMb: 5000, pools: { gpu: 2 } };
  const options = { now: START, reserveMb: 1000, used: (each: Lease): number | null => (each.state === "granted" ? 1500 : null) };

  it("keeps the memory of the other processes and the reserve out of the capacity", () => {
    const state = schedulerState([row("a", { state: "granted", grantedAt: START }), row("b", { amounts: { gpu: 1, lock: 1 } })], capacity, options);
    // The other processes use 8000 - 5000 - 1500 MB.
    expect(state.resources).toEqual([
      { id: MEMORY, capacity: 5500 },
      { id: "gpu", capacity: 2 },
      { id: "lock", capacity: 1 },
    ]);
    // The job uses more than its amount, so it needs its use.
    expect(state.running[0]?.job.needs).toEqual({ [MEMORY]: 1500 });
    expect(state.waiting.map((job) => job.id)).toEqual(["b"]);
  });

  it("raises the need to the claim, and leaves an ended lease out", () => {
    const state = schedulerState([row("a", { claim: 2500 }), row("b", { state: "released", endedAt: START })], capacity, options);
    expect(state.waiting.map((job) => [job.id, job.needs[MEMORY], job.claim[MEMORY]])).toEqual([["a", 2500, 2500]]);
  });

  it("orders an inner lease first, then a lease of a person, then the priority", () => {
    const outer = row("outer", { state: "granted", grantedAt: START });
    const leases = [outer, row("low"), row("high", { priority: 99 }), row("person", { priority: 100 }), row("inner", { parent: "outer" }), row("apart", { parent: "outer", detached: true })];
    const jobs = [...schedulerState(leases, capacity, options).waiting].sort((a, b) => a.priority - b.priority);
    expect(jobs.map((job) => job.id)).toEqual(["inner", "person", "high", "low", "apart"]);
    expect(jobs.map((job) => job.parent)).toEqual(["outer", undefined, undefined, undefined, undefined]);
  });
});

describe("the queue of the leases on a scheduler core", () => {
  it("gives the same picks as the broker for leases with no inner lease", () => {
    const leases = [lease("a", 0, 10), lease("b", 1, 10), lease("c", 2, 10), lease("d", 3, 10, { priority: 50 }), lease("e", 4, 5)];
    const compared = comparePicks(replayPicks(leases, replay(leases)), replayPicks(leases, onCore(leases)));
    expect(compared).toMatchObject({ leases: 5, same: 5, lost: 0, passed: true });
    expect(compared.waited).toBeGreaterThan(0);
  });

  it("starts an inner lease in the room of its outer lease", () => {
    const leases = [lease("outer", 0, 20, { amountMb: 6000, peakMb: 500 }), lease("inner", 2, 5, { parent: "outer" }), lease("other", 1, 5)];
    const waits = new Map(onCore(leases).waits.map((wait) => [wait.id, wait.waitMs]));
    expect(waits.get("inner")).toBe(0);
    expect(waits.get("other")).toBe(19 * MINUTE);
  });

  it("starts each lease of a seeded history, and holds no more than the memory", () => {
    for (let seed = 1; seed <= 20; seed += 1) {
      const random = mulberry32(seed);
      const leases = Array.from({ length: 40 }, (_, index) => {
        const amountMb = 500 + Math.floor(random() * 6000);
        return lease(`l${index}`, Math.floor(random() * 100), 1 + Math.floor(random() * 10), { amountMb, peakMb: amountMb, priority: Math.floor(random() * 100) });
      });
      const run = onCore(leases);
      expect(comparePicks(replayPicks(leases, replay(leases)), replayPicks(leases, run)).lost, `seed ${seed}`).toBe(0);
      expect(run.leastAvailableMb, `seed ${seed}`).toBeGreaterThanOrEqual(1024);
    }
  });

  it("obeys a conflict of the host, and tells it as the reason of the wait", () => {
    let id = 0;
    const queue = new SchedulerQueue(core, { now: () => START, newId: () => `l${(id += 1)}`, groupConflict: (_, granted) => (granted.length > 0 ? "waits for the host" : null) });
    for (const job of ["a", "b"]) queue.request({ holder: "test", job, amounts: { [MEMORY]: 100 } });
    const changed = queue.tick({ totalMb: 8192, availableMb: 8192, pools: {} });
    expect(changed.map((each) => [each.id, each.state, each.reason])).toEqual([
      ["l1", "granted", null],
      ["l2", "waiting", "waits for the host"],
    ]);
  });

  it("cancels a lease above the capacity, and ends an inner lease with its outer lease", () => {
    let id = 0;
    const queue = new SchedulerQueue(core, { now: () => START, newId: () => `l${(id += 1)}` });
    const room: Capacity = { totalMb: 8192, availableMb: 8192, pools: {} };
    queue.request({ holder: "test", job: "large", amounts: { [MEMORY]: 9000 } });
    queue.request({ holder: "test", job: "outer", amounts: { [MEMORY]: 1000 } });
    queue.request({ holder: "test", job: "inner", amounts: { [MEMORY]: 1000 }, parent: "l2" });
    expect(queue.tick(room).map((each) => [each.id, each.state])).toEqual([
      ["l1", "cancelled"],
      ["l2", "granted"],
      ["l3", "granted"],
    ]);
    expect(queue.release("l2")?.state).toBe("released");
    expect(queue.tick(room).map((each) => [each.id, each.state])).toEqual([["l3", "expired"]]);
    queue.forget(START + 1);
    expect(queue.release("l3")).toBeUndefined();
    expect(queue.head()).toMatchObject({ held: null, backfills: 0 });
  });
});
