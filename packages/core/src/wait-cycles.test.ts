import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { Broker, cycleText, DEADLOCK_REASON_START, LOCK_CYCLE_REASON_START, turnId, WAITED_MAX_MS, type BrokerOptions, type Capacity, type CycleBreak, type Lease } from "./broker.ts";

// A job holds no memory while it waits for another resource. One request takes the turn and the memory together, a lease
// gives back its memory in an outside wait, and the broker ends each cycle of waits that has a lock in it at one tick.

const MINUTE = 60_000;

function broker(options: Partial<BrokerOptions> & { readonly use?: Record<string, number> } = {}) {
  let now = 1_000_000;
  let next = 0;
  const { use, ...rest } = options;
  const b = new Broker({ reserveMb: 0, now: () => now, isAlive: () => true, newId: () => `l${++next}`, usedMb: (lease) => use?.[lease.id] ?? 0, ...rest });
  return { b, use, advance: (ms: number) => void (now += ms), now: () => now };
}

const cap = (availableMb: number, pools: Record<string, number> = {}): Capacity => ({ totalMb: 32_000, availableMb, pools });
const LIVE = { pid: 1 } as const;

describe("a turn: one ordered slot", () => {
  const turn = turnId("Owner/Repo");

  it("starts the jobs of one turn one at a time, in the order of the queue, and a waiting job holds no memory", () => {
    const { b, advance } = broker();
    b.request({ holder: "a", job: "merge 1", amounts: { [turn]: 1, memory: 600 }, ...LIVE });
    b.tick(cap(1000));
    advance(1000);
    b.request({ holder: "b", job: "merge 2", amounts: { [turn]: 1, memory: 900 }, ...LIVE });
    advance(1000);
    // A smaller job of the same turn does not pass the job before it.
    b.request({ holder: "c", job: "merge 3", amounts: { [turn]: 1, memory: 100 }, ...LIVE });
    // A job with no turn takes the memory that the two waiting jobs do not hold.
    b.request({ holder: "d", job: "test", amounts: { memory: 400 }, ...LIVE });
    b.tick(cap(1000));
    expect(b.leases().map((lease) => lease.state)).toEqual(["granted", "waiting", "waiting", "granted"]);
    b.release("l1", "done", null);
    b.tick(cap(1000));
    // The turn is free, and the first job of the turn waits for memory. The third job keeps its place after it.
    expect(b.get("l2")?.state).toBe("waiting");
    expect(b.get("l3")).toMatchObject({ state: "waiting", reason: "waits for turn:owner/repo: the job merge 2 asked first" });
    b.release("l4", "done", null);
    b.tick(cap(1000));
    expect([b.get("l2")?.state, b.get("l3")?.state]).toEqual(["granted", "waiting"]);
  });

  it("counts the age of the wait before the request in the order of the queue", () => {
    const { b, advance } = broker();
    b.request({ holder: "a", job: "first", amounts: { memory: 1000 }, ...LIVE });
    b.tick(cap(1000));
    advance(MINUTE);
    b.request({ holder: "b", job: "new", amounts: { memory: 1000 }, ...LIVE });
    advance(1000);
    b.request({ holder: "c", job: "waited for CI", amounts: { memory: 1000 }, waitedMs: 20 * MINUTE, ...LIVE });
    b.tick(cap(1000));
    b.release("l1", "done", null);
    b.tick(cap(1000));
    expect([b.get("l2")?.state, b.get("l3")?.state]).toEqual(["waiting", "granted"]);
  });

  it("limits the age of a wait, and refuses an age that is not a time", () => {
    const { b } = broker();
    expect(b.request({ holder: "a", job: "old", amounts: { memory: 1 }, waitedMs: 1e12, ...LIVE }).waitedMs).toBe(WAITED_MAX_MS);
    expect(b.request({ holder: "a", job: "none", amounts: { memory: 1 }, waitedMs: 0, ...LIVE })).not.toHaveProperty("waitedMs");
    expect(() => b.request({ holder: "a", job: "wrong", amounts: { memory: 1 }, waitedMs: -1, ...LIVE })).toThrow("The time that the job waited");
  });
});

describe("an outside wait of a granted job", () => {
  it("gives the memory to another job, keeps the slot, and takes the memory back at the end", () => {
    const { b } = broker();
    b.request({ holder: "a", job: "merge", amounts: { memory: 800, browser: 1 }, ...LIVE });
    b.request({ holder: "b", job: "test", amounts: { memory: 600 }, ...LIVE });
    b.request({ holder: "c", job: "e2e", amounts: { memory: 10, browser: 1 }, ...LIVE });
    b.tick(cap(1000));
    expect(b.leases().map((lease) => lease.state)).toEqual(["granted", "waiting", "waiting"]);
    b.startOutsideWait("l1", "the CI run", cap(1000));
    b.tick(cap(1000));
    expect(b.get("l1")).toMatchObject({ state: "granted", gaveBack: { ids: ["memory"], why: "wait", reason: "the CI run" } });
    // The slot is a lock of the job, so it does not go to the job c.
    expect([b.get("l2")?.state, b.get("l3")?.state]).toEqual(["granted", "waiting"]);
    expect(b.leaseTree().gaveBack).toBe(1);
    // The wait ends while the job b holds the memory. The lease keeps the free room, so a new job does not take it.
    b.endOutsideWait("l1");
    b.request({ holder: "d", job: "small", amounts: { memory: 300 }, ...LIVE });
    b.tick(cap(1000));
    expect(b.get("l1")?.gaveBack).toMatchObject({ ended: true });
    expect(b.get("l4")).toMatchObject({ state: "waiting", reason: "waits for the job (merge) that asks for its amounts again after its wait" });
    b.release("l2", "done", null);
    b.tick(cap(1000));
    expect(b.get("l1")).not.toHaveProperty("gaveBack");
    expect(b.get("l4")).toMatchObject({ state: "waiting", reason: expect.stringContaining("waits for memory") });
  });

  it("changes no waiting lease, and a second call keeps the first wait", () => {
    const { b, advance } = broker();
    b.request({ holder: "a", job: "merge", amounts: { memory: 800 }, ...LIVE });
    expect(b.startOutsideWait("l1", "CI", cap(1000))?.gaveBack).toBeUndefined();
    b.tick(cap(1000));
    const first = b.startOutsideWait("l1", "CI", cap(1000));
    advance(1000);
    expect(b.startOutsideWait("l1", "other", cap(1000))).toBe(first);
    expect(b.startOutsideWait("none", "CI", cap(1000))).toBeUndefined();
    expect(b.endOutsideWait("none")).toBeUndefined();
  });
});

describe("a cycle of waits with a lock", () => {
  it("ends at one tick: the job with the memory gives back its claim, and the alert text names the jobs", () => {
    const { b, advance } = broker();
    // The idle hold of a lease with no claim can lend to an inner job. A claim lends nothing, so its cycle needs the break.
    b.request({ holder: "a", job: "merge gate", amounts: { memory: 100 }, claim: 800, ...LIVE });
    b.request({ holder: "b", job: "queue", amounts: { lock: 1 }, ...LIVE });
    b.tick(cap(1000));
    advance(1000);
    // The gate waits for the lock with its 800 MB. The queue has the lock and waits for memory.
    b.request({ holder: "a", job: "take the lock", amounts: { lock: 1 }, parent: "l1", ...LIVE });
    b.tick(cap(1000));
    expect(b.takeCycles()).toEqual([]);
    b.request({ holder: "b", job: "merge test", amounts: { memory: 900 }, parent: "l2", ...LIVE });
    b.tick(cap(1000));
    const [cycle] = b.takeCycles();
    expect(cycle).toMatchObject({ victim: "l1", action: "gave-back", short: expect.arrayContaining(["lock", "memory"]) });
    expect(cycleText(cycle as CycleBreak)).toContain("merge gate (a)");
    expect(b.get("l1")).toMatchObject({ state: "granted", gaveBack: { ids: ["memory"], why: "cycle" } });
    b.tick(cap(1000));
    expect(b.get("l4")?.state).toBe("granted");
    // The queue ends, the gate gets the lock, and its claim comes back.
    b.release("l4", "done", null);
    b.release("l2", "done", null);
    b.tick(cap(1000));
    b.tick(cap(1000));
    expect(b.get("l3")?.state).toBe("granted");
    expect(b.get("l1")).not.toHaveProperty("gaveBack");
  });

  it("ends after the grace time when the memory of the cycle is in real use, because no lease has a hold to give back", () => {
    const { b, advance } = broker({ use: { l1: 800 } });
    b.request({ holder: "a", job: "merge gate", amounts: { memory: 800 }, ...LIVE });
    b.request({ holder: "b", job: "queue", amounts: { lock: 1 }, ...LIVE });
    b.tick(cap(1000));
    b.request({ holder: "a", job: "take the lock", amounts: { lock: 1 }, parent: "l1", ...LIVE });
    b.request({ holder: "b", job: "merge test", amounts: { memory: 900 }, parent: "l2", ...LIVE });
    for (let round = 0; round < 400; round += 1) {
      b.tick(cap(200));
      if (round === 10) expect([b.get("l3")?.state, b.get("l4")?.state]).toEqual(["waiting", "waiting"]);
      advance(2000);
    }
    expect(b.get("l4")).toMatchObject({ state: "cancelled", reason: expect.stringContaining(DEADLOCK_REASON_START) });
  });

  it("cancels the youngest waiting lease of a cycle between two locks, because a lock does not go back", () => {
    const { b, advance } = broker();
    b.request({ holder: "a", job: "one", amounts: { x: 1 }, ...LIVE });
    b.request({ holder: "b", job: "two", amounts: { y: 1 }, ...LIVE });
    b.tick(cap(1000));
    b.request({ holder: "a", job: "one y", amounts: { y: 1 }, parent: "l1", ...LIVE });
    advance(1000);
    b.request({ holder: "b", job: "two x", amounts: { x: 1 }, parent: "l2", ...LIVE });
    const changed = b.tick(cap(1000));
    expect(changed.map((lease) => lease.id)).toContain("l4");
    expect(b.get("l4")).toMatchObject({ state: "cancelled", reason: expect.stringContaining(LOCK_CYCLE_REASON_START) });
    expect(b.takeCycles()).toMatchObject([{ victim: "l4", action: "cancelled", short: expect.arrayContaining(["x", "y"]) }]);
    expect(b.leaseTree().cycles).toBe(1);
  });
});

/** The amounts of a random lease: a memory amount in MB, and a lock or none. */
interface ModelPart {
  readonly memory: number;
  readonly lock: string | null;
}

/** One random job of the model: its own amounts, the claim of its lease, and the amounts of its inner jobs, one after the other. */
interface ModelJob extends ModelPart {
  readonly claim: boolean;
  readonly inner: readonly ModelPart[];
}

const amountsOf = (job: ModelPart): Record<string, number> => ({ memory: job.memory, ...(job.lock === null ? {} : { [job.lock]: 1 }) });

/** This function gives the arbitrary of a random job over the memory and the locks. */
function modelJob(locks: readonly string[], maxMb: number): fc.Arbitrary<ModelJob> {
  const part = { memory: fc.integer({ min: 1, max: maxMb / 100 }).map((value) => value * 100), lock: fc.constantFrom(null, ...locks) };
  return fc.record({ ...part, claim: fc.boolean(), inner: fc.array(fc.record(part), { maxLength: 3 }) });
}

/**
 * This function runs random jobs over 1000 MB of memory and locks. A job asks for its outer lease, then for one inner lease
 * after the other. It ends its outer lease after its last inner lease. The function gives the most ticks with no progress in
 * a row. With no cycle, each tick has progress: a grant or an end.
 */
function longestStall(jobs: readonly ModelJob[]): { readonly stall: number; readonly done: number } {
  const { b, advance } = broker();
  const runs = jobs.map((job, index) => ({ job, step: 0, outer: b.request({ holder: `h${index}`, job: `outer ${index}`, amounts: amountsOf(job), ...(job.claim ? { claim: job.memory } : {}), ...LIVE }).id, inner: null as string | null, done: false }));
  let stall = 0;
  let longest = 0;
  for (let round = 0; round < 200 && runs.some((run) => !run.done); round += 1) {
    b.tick(cap(1000));
    let progress = false;
    for (const run of runs) {
      if (run.done || b.get(run.outer)?.state !== "granted") continue;
      const inner = run.inner === null ? null : (b.get(run.inner) as Lease);
      if (inner !== null && inner.state === "waiting") continue;
      progress = true;
      if (inner?.state === "granted") b.release(inner.id, "done", null);
      const next = run.job.inner[run.step];
      if (next === undefined) {
        b.release(run.outer, "done", null);
        run.done = true;
        continue;
      }
      run.step += 1;
      run.inner = b.request({ holder: `i${run.outer}`, job: "inner", amounts: amountsOf(next), parent: run.outer, ...LIVE }).id;
    }
    stall = progress ? 0 : stall + 1;
    longest = Math.max(longest, stall);
    // 200 rounds of 2 seconds are less than the 10 minutes of the grace time, so that rule does not hide a cycle.
    advance(2000);
  }
  return { stall: longest, done: runs.filter((run) => run.done).length };
}

describe("random jobs over the memory and the locks", () => {
  /** This function checks that no cycle lasts past one tick, for random jobs over the memory and the locks. */
  function checkModel(locks: readonly string[], maxMb: number): void {
    fc.assert(
      fc.property(fc.array(modelJob(locks, maxMb), { minLength: 2, maxLength: 6 }), (jobs) => {
        const result = longestStall(jobs);
        expect(result.done).toBe(jobs.length);
        expect(result.stall).toBeLessThanOrEqual(1);
      }),
      { seed: 1222, numRuns: 400 },
    );
  }

  it("has no cycle over the memory and a lock that lasts past one tick, and each job ends", () => {
    checkModel(["lock"], 1000);
  });

  it("has no cycle of two locks that lasts past one tick, and each job ends", () => {
    checkModel(["lock", "browser"], 100);
  });
});
