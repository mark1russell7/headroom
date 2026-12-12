import { random, seedOf } from "@mark1russell7/rigor-generators";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { Broker, type BrokerOptions, type Capacity, type Lease } from "./broker.ts";

// h243: a job tree can nest jobs to any depth, and each outer job waits for its inner job. On 12-12 at 13:25Z three
// worker sessions held 1000 MB each, and the inner run of each one (1400, 1344 and 1500 MB) waited at a free room of
// 415 MB. The rooms of the runs were 935, 962 and 759 MB. Each worker waited for its run, so the unused holds of the
// workers stayed idle, and no run started: a cycle of waits. These tests are the probes of the grants in a tree.

const MINUTE = 60_000;
const RESERVE_MB = 1000;
/** The time that an inner lease stays stuck before the broker ends the cycle of waits. */
const GRACE_MS = 10 * MINUTE;
const cap = (availableMb: number, totalMb = 32_000): Capacity => ({ totalMb, availableMb, pools: {} });

function broker(use: Map<string, number>, options: BrokerOptions = {}): { broker: Broker; advance: (ms: number) => void; now: () => number } {
  let now = 1_000_000;
  let next = 0;
  const made = new Broker({
    now: () => now,
    newId: () => `l${++next}`,
    isAlive: () => true,
    used: (lease, id) => (id === "memory" ? (use.get(lease.id) ?? 0) : null),
    reserveMb: RESERVE_MB,
    headWaitMs: 10 * MINUTE,
    ...options,
  });
  return { broker: made, advance: (ms) => (now += ms), now: () => now };
}

/**
 * A tree of three levels: a driver of 3000 MB that uses 500 MB, and a worker of 1000 MB inside it that uses 400 MB. The
 * driver keeps 3000 - 500 - 1000 = 1500 MB unused, and the worker 600 MB.
 */
function chain(): { b: Broker; use: Map<string, number>; driver: Lease; worker: Lease } {
  const use = new Map<string, number>();
  const { broker: b } = broker(use);
  const driver = b.request({ holder: "d", job: "driver", amounts: { memory: 3000 }, pid: 10 });
  use.set(driver.id, 500);
  b.tick(cap(20_000));
  const worker = b.request({ holder: "d", job: "worker", amounts: { memory: 1000 }, pid: 11, parent: driver.id });
  use.set(worker.id, 400);
  b.tick(cap(20_000));
  expect(b.get(worker.id)?.state).toBe("granted");
  return { b, use, driver, worker };
}

describe("a grant inside a chain of leases (h243 probes 1 and 2)", () => {
  it("grants a job inside a chain with room at once, from the unused holds of its parent and grandparent, with no new room from the pool", () => {
    const { b, worker } = chain();
    // Free: 3100 - 1000 - 1500 - 600 = 0.
    expect(b.free(cap(3100))["memory"]).toBe(0);
    const test = b.request({ holder: "d", job: "vitest", amounts: { memory: 1500 }, pid: 12, parent: worker.id });
    b.tick(cap(3100));
    // Before h243 the room was the 600 MB of the worker only, and the test waited.
    expect(b.get(test.id)).toMatchObject({ state: "granted", parent: worker.id, reason: null });
    // The test took 600 MB from the worker and 900 MB from the driver: the free room did not change.
    expect(b.free(cap(3100))["memory"]).toBe(0);
  });

  it("takes from the pool only the part above the unused holds of the chain", () => {
    const { b, worker } = chain();
    expect(b.free(cap(4100))["memory"]).toBe(1000);
    const test = b.request({ holder: "d", job: "vitest", amounts: { memory: 2500 }, pid: 12, parent: worker.id });
    b.tick(cap(4100));
    expect(b.get(test.id)?.state).toBe("granted");
    // The chain gives 600 + 1500 = 2100 MB, and the pool gives the other 400 MB.
    expect(b.free(cap(4100))["memory"]).toBe(600);
  });
});

/** A job of a tree, with the room that it uses alone and the jobs inside it. */
interface TreeJob {
  readonly lease: Lease;
  readonly amountMb: number;
  readonly usedMb: number;
}

/** The room of the subtree of a lease: the larger of its amount and its own use plus the rooms of its children. */
function footOf(id: string, jobs: readonly TreeJob[]): number {
  const job = jobs.find((each) => each.lease.id === id) as TreeJob;
  const below = jobs.filter((each) => each.lease.parent === id).reduce((sum, child) => sum + footOf(child.lease.id, jobs), 0);
  return Math.max(job.amountMb, job.usedMb + below);
}

describe("the room of the lease trees (h243 probe 4)", () => {
  it("counts the room of each tree one time: the free room is the available memory less the reserve and the unused rooms of the trees, for 300 seeded forests", () => {
    for (let seed = 0; seed < 300; seed++) {
      const draw = random(`h243-trees-${seed}`);
      const use = new Map<string, number>();
      const { broker: b } = broker(use);
      const jobs: TreeJob[] = [];
      let above: Lease[] = [];
      const levels = draw.int(1, 5);
      for (let level = 0; level < levels; level++) {
        const here: Lease[] = [];
        const width = draw.int(1, 4);
        for (let i = 0; i < width; i++) {
          const parent = level === 0 ? undefined : above[draw.int(0, above.length - 1)];
          const amountMb = draw.int(50, 2000);
          const lease = b.request({ holder: "t", job: `job-${level}-${i}`, amounts: { memory: amountMb }, pid: 100 + jobs.length, ...(parent === undefined ? {} : { parent: parent.id }) });
          // A job can use more than its amount.
          const usedMb = draw.int(0, Math.round(amountMb * 1.5));
          use.set(lease.id, usedMb);
          jobs.push({ lease, amountMb, usedMb });
          here.push(lease);
        }
        b.tick(cap(1_000_000, 1_000_000));
        above = here;
      }
      for (const job of jobs) expect(b.get(job.lease.id)?.state, `seed ${seed}`).toBe("granted");
      // The unused room of a tree is the room of its root less the use of each job of the tree.
      const unused = jobs.filter((job) => job.lease.parent === undefined).reduce((sum, root) => sum + footOf(root.lease.id, jobs), 0) - jobs.reduce((sum, job) => sum + job.usedMb, 0);
      const available = draw.int(0, 40_000);
      expect(b.free(cap(available))["memory"], `seed ${seed}`).toBe(available - RESERVE_MB - unused);
    }
  });
});

describe("the queue of the inner leases (h243)", () => {
  it("gives the free room to an inner job before a later lease of a higher priority, because the outer job waits for it", () => {
    const use = new Map<string, number>();
    const { broker: b } = broker(use);
    const worker = b.request({ holder: "w", job: "claude", amounts: { memory: 1000 }, pid: 10 });
    use.set(worker.id, 1000);
    b.tick(cap(20_000));
    // Free: 1800 - 1000 - 0 = 800.
    const inner = b.request({ holder: "w", job: "vitest", amounts: { memory: 800 }, pid: 11, parent: worker.id });
    const urgent = b.request({ holder: "x", job: "build", amounts: { memory: 800 }, pid: 12, priority: 5 });
    b.tick(cap(1800));
    expect(b.get(inner.id)?.state).toBe("granted");
    expect(b.get(urgent.id)).toMatchObject({ state: "waiting", reason: "waits for memory: needs 800, 0 free" });
  });

  it("keeps the free room of an inner job that waits from a later lease with no parent", () => {
    const use = new Map<string, number>();
    const { broker: b } = broker(use);
    const worker = b.request({ holder: "w", job: "claude", amounts: { memory: 1000 }, pid: 10 });
    const build = b.request({ holder: "y", job: "build", amounts: { memory: 1000 }, pid: 11 });
    use.set(worker.id, 1000);
    use.set(build.id, 500);
    b.tick(cap(20_000));
    // Free: 2100 - 1000 - 0 - 500 = 600. The inner job needs 1000, and the end of the build gives the rest.
    const inner = b.request({ holder: "w", job: "vitest", amounts: { memory: 1000 }, pid: 12, parent: worker.id });
    const later = b.request({ holder: "x", job: "lint", amounts: { memory: 500 }, pid: 13 });
    b.tick(cap(2100));
    expect(b.get(inner.id)).toMatchObject({ state: "waiting", reason: "waits for memory: needs 1000, 600 free" });
    expect(b.get(later.id)).toMatchObject({ state: "waiting", reason: "waits for the inner job (vitest) that keeps the free room" });
    b.release(build.id);
    use.delete(build.id);
    b.tick(cap(2600));
    expect(b.get(inner.id)?.state).toBe("granted");
  });
});

describe("the state of 13:25Z on 12-12 (h243 gate)", () => {
  it("starts an inner run in the unused holds of the workers that wait for their runs, then the next run at the end of the first", () => {
    const use = new Map<string, number>();
    const { broker: b, advance } = broker(use);
    const driver = b.request({ holder: "driver", job: "headless-driver", amounts: { memory: 150 }, pid: 10 });
    use.set(driver.id, 140);
    b.tick(cap(20_000));
    const workerUse = [480, 453, 656];
    const workers = workerUse.map((usedMb, i) => {
      const worker = b.request({ holder: `worker-${i}`, job: "claude", amounts: { memory: 1000 }, pid: 20 + i, parent: driver.id });
      use.set(worker.id, usedMb);
      return worker;
    });
    const server = b.request({ holder: "server", job: "serve", amounts: { memory: 1024 }, pid: 30 });
    use.set(server.id, 774);
    b.tick(cap(20_000));
    for (const lease of [...workers, server]) expect(b.get(lease.id)?.state).toBe("granted");
    // The unused holds: 520, 547 and 344 MB of the workers and 250 MB of the server. Free: 3076 - 1000 - 1661 = 415.
    const available = 3076;
    expect(b.free(cap(available))["memory"]).toBe(415);
    const runs = [1400, 1344, 1500].map((amountMb, i) => {
      advance(1000);
      return b.request({ holder: `worker-${i}`, job: `run-${i}`, amounts: { memory: amountMb }, pid: 40 + i, parent: (workers[i] as Lease).id });
    });
    const [push, vitest, clip] = runs as [Lease, Lease, Lease];
    b.tick(cap(available));
    // The first run takes the 520 MB of its worker, the free 415 MB, and 465 MB of the idle hold of a worker that waits
    // for its own run. Before h243 each run waited for ever.
    expect(b.get(push.id)?.state).toBe("granted");
    // The lent 465 MB moved from the hold of the lender to the run, so the free room is 0, and the two other runs have
    // 547 + 344 - 465 = 426 MB together.
    expect(b.free(cap(available))["memory"]).toBe(0);
    expect(b.get(vitest.id)).toMatchObject({ state: "waiting", reason: "waits for memory: needs 1344, 426 free" });
    expect(b.get(clip.id)).toMatchObject({ state: "waiting", reason: "waits for memory: needs 1500, 426 free" });
    // The first run ends, and its worker ends after it. The memory of the worker comes back, and the next run starts.
    b.release(push.id);
    b.release((workers[0] as Lease).id);
    use.delete((workers[0] as Lease).id);
    b.tick(cap(available + 480));
    expect(b.get(vitest.id)?.state).toBe("granted");
    expect(b.innerWaits().waiting).toBe(1);
  });
});

describe("the end of a cycle of waits (h243)", () => {
  it("cancels an inner lease that only the held jobs can free, after the grace time, and tells how to give the room", () => {
    const use = new Map<string, number>();
    const { broker: b, advance } = broker(use);
    const worker = b.request({ holder: "w", job: "claude", amounts: { memory: 1000 }, pid: 10 });
    use.set(worker.id, 900);
    b.tick(cap(20_000));
    // Free: 1100 - 1000 - 100 = 0. The worker waits for its job of 2000 MB, and no other lease can end.
    const inner = b.request({ holder: "w", job: "pnpm install", amounts: { memory: 2000 }, pid: 11, parent: worker.id });
    b.tick(cap(1100));
    advance(GRACE_MS - 1);
    b.tick(cap(1100));
    expect(b.get(inner.id)?.state).toBe("waiting");
    advance(2);
    b.tick(cap(1100));
    expect(b.get(inner.id)?.state).toBe("cancelled");
    expect(b.get(inner.id)?.reason).toMatch(/cycle of waits.*--claim/);
    expect(b.get(worker.id)?.state).toBe("granted");
  });

  it("cancels the younger of two stuck inner leases first, and gives the older one a new grace time", () => {
    const use = new Map<string, number>();
    const { broker: b, advance } = broker(use);
    const workers = [0, 1].map((i) => {
      const worker = b.request({ holder: `w${i}`, job: "claude", amounts: { memory: 1000 }, pid: 10 + i });
      use.set(worker.id, 900);
      return worker;
    });
    b.tick(cap(20_000));
    // Free: 1200 - 1000 - 200 = 0.
    const older = b.request({ holder: "w0", job: "install", amounts: { memory: 2000 }, pid: 20, parent: (workers[0] as Lease).id });
    advance(1000);
    const younger = b.request({ holder: "w1", job: "install", amounts: { memory: 2000 }, pid: 21, parent: (workers[1] as Lease).id });
    b.tick(cap(1200));
    advance(GRACE_MS);
    b.tick(cap(1200));
    expect(b.get(younger.id)?.state).toBe("cancelled");
    expect(b.get(older.id)?.state).toBe("waiting");
    advance(GRACE_MS - 1);
    b.tick(cap(1200));
    expect(b.get(older.id)?.state).toBe("waiting");
    advance(2);
    b.tick(cap(1200));
    expect(b.get(older.id)?.state).toBe("cancelled");
  });
});

/** A job of the model: its amount, the part of the amount that it uses, its own run, and the jobs that it runs in turn. */
interface ModelJob {
  readonly amountMb: number;
  readonly usePct: number;
  readonly runMin: number;
  readonly children: readonly ModelJob[];
}

const { job: modelJob } = fc.letrec<{ job: ModelJob }>((tie) => ({
  job: fc.record({
    amountMb: fc.integer({ min: 100, max: 2000 }),
    usePct: fc.integer({ min: 10, max: 100 }),
    runMin: fc.integer({ min: 1, max: 3 }),
    children: fc.oneof({ maxDepth: 3, depthIdentifier: "job" }, fc.constant<readonly ModelJob[]>([]), fc.array(tie("job"), { maxLength: 2, depthIdentifier: "job" })),
  }),
}));

const MODEL_TOTAL_MB = 6000;

const countOf = (job: ModelJob): number => 1 + job.children.reduce((sum, child) => sum + countOf(child), 0);
const runOf = (job: ModelJob): number => job.runMin + job.children.reduce((sum, child) => sum + runOf(child), 0);

/** A granted job of the model: its lease, the index of its next inner job, and the inner job that runs or waits. */
interface ModelRun {
  readonly job: ModelJob;
  readonly lease: Lease;
  next: number;
  child: string | null;
  endAt: number | null;
}

/**
 * This function runs job trees on a broker, one tick for each minute. A granted job runs its inner jobs one after the
 * other, and waits for each one. Then it runs for its own time and ends. A cancelled job ends with its subtree, and its
 * outer job goes on. It gives the count of the jobs and the count of the jobs that ended in the time limit.
 */
function runTrees(roots: readonly ModelJob[], outsideMb: number): { total: number; done: number; cancelled: number } {
  const use = new Map<string, number>();
  const { broker: b, advance, now } = broker(use);
  const total = roots.reduce((sum, root) => sum + countOf(root), 0);
  // Each cancel of a stuck lease can come after a full grace time.
  const limit = now() + (roots.reduce((sum, root) => sum + runOf(root), 0) + total * (GRACE_MS / MINUTE + 2) + 30) * MINUTE;
  const runs = new Map<string, ModelRun>();
  const asked = new Map<string, { job: ModelJob; parent: string | null }>();
  let pid = 100;
  let done = 0;
  let cancelled = 0;
  const ask = (job: ModelJob, parent: string | null): string => {
    const lease = b.request({ holder: "model", job: `job-${pid}`, amounts: { memory: job.amountMb }, pid: pid++, ...(parent === null ? {} : { parent }) });
    asked.set(lease.id, { job, parent });
    return lease.id;
  };
  const childEnded = (parent: string | null): void => {
    const outer = parent === null ? undefined : runs.get(parent);
    if (outer === undefined) return;
    outer.child = null;
    outer.next += 1;
  };
  for (const root of roots) ask(root, null);
  while (done < total && now() <= limit) {
    for (const run of [...runs.values()]) {
      if (run.child !== null) continue;
      const inner = run.job.children[run.next];
      if (inner !== undefined) {
        run.child = ask(inner, run.lease.id);
        continue;
      }
      run.endAt ??= now() + run.job.runMin * MINUTE;
      if (now() < run.endAt) continue;
      b.release(run.lease.id);
      runs.delete(run.lease.id);
      use.delete(run.lease.id);
      done += 1;
      childEnded(run.lease.parent ?? null);
    }
    const usedMb = [...use.values()].reduce((sum, each) => sum + each, 0);
    for (const changed of b.tick(cap(MODEL_TOTAL_MB - outsideMb - usedMb, MODEL_TOTAL_MB))) {
      const request = asked.get(changed.id);
      if (request === undefined || changed.state === "waiting") continue;
      asked.delete(changed.id);
      if (changed.state === "granted") {
        use.set(changed.id, Math.round((request.job.amountMb * request.job.usePct) / 100));
        runs.set(changed.id, { job: request.job, lease: changed, next: 0, child: null, endAt: null });
        continue;
      }
      cancelled += 1;
      done += countOf(request.job);
      childEnded(request.parent);
    }
    b.forget(now());
    advance(MINUTE);
  }
  return { total, done, cancelled };
}

describe("liveness of the job trees (h243 probe 3)", () => {
  it("ends each job of random job trees of up to 4 levels: no tree waits for ever (a model on fast-check)", () => {
    fc.assert(
      fc.property(fc.array(modelJob, { minLength: 1, maxLength: 3 }), fc.integer({ min: 0, max: 1500 }), (roots, outsideMb) => {
        const run = runTrees(roots, outsideMb);
        return run.done === run.total;
      }),
      { seed: seedOf("h243 job trees"), numRuns: 100 },
    );
  }, 120_000);

  it("runs a tree of 4 levels that fits in the machine with no cancel", () => {
    const leaf: ModelJob = { amountMb: 900, usePct: 80, runMin: 2, children: [] };
    const tree: ModelJob = { amountMb: 600, usePct: 50, runMin: 1, children: [{ amountMb: 800, usePct: 50, runMin: 1, children: [{ amountMb: 700, usePct: 50, runMin: 1, children: [leaf, leaf] }] }] };
    expect(runTrees([tree, tree, tree], 0)).toEqual({ total: 15, done: 15, cancelled: 0 });
  });
});
