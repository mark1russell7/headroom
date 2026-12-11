import { random } from "@mark1russell7/rigor-generators";
import { describe, expect, it } from "vitest";
import { Broker, type BrokerOptions, type Capacity, type Lease } from "./broker.ts";
import { Engine } from "./engine.ts";
import type { Sampler } from "./sampler.ts";
import { Store } from "./store.ts";
import type { ProcessInfo } from "./types.ts";

// h290: on 12-11 from 18:11Z to 18:40Z the queue stopped for 28 minutes. A sweep of 1,024 MB waited for room that the
// leases of the worker sessions held. After its long wait the broker held each later lease for it (H178). The jobs of the
// workers waited behind the sweep, and the workers waited for their jobs: a cycle of waits. 11 jobs gave up.

const MINUTE = 60_000;
const cap = (availableMb: number, pools: Record<string, number> = {}): Capacity => ({ totalMb: 32_000, availableMb, pools });

function broker(options: BrokerOptions & { use?: (lease: Lease) => number } = {}): { broker: Broker; advance: (ms: number) => void } {
  let now = 1_000_000;
  let next = 0;
  const { use, ...rest } = options;
  const made = new Broker({
    now: () => now,
    newId: () => `l${++next}`,
    isAlive: () => true,
    used: (lease, id) => (id === "memory" ? (use?.(lease) ?? 0) : null),
    reserveMb: 1000,
    headWaitMs: 10 * MINUTE,
    ...rest,
  });
  return { broker: made, advance: (ms) => (now += ms) };
}

describe("an inner lease (h290)", () => {
  it("does not wait behind the hold of a first request, and takes the unused room of its parent first", () => {
    // The worker session holds 2000 MB and uses 800 MB. Free: 3100 - 1000 - 1200 = 900, so the sweep of 1024 waits.
    // The session ran past each known run, so it has no expected end, and the start of the sweep is not known (H225).
    const { broker: b, advance } = broker({ use: (lease) => (lease.job === "claude" ? 800 : 0), runMs: (lease) => (lease.job === "claude" ? MINUTE : null), runLeftMs: () => null });
    const worker = b.request({ holder: "worker-24", job: "claude", amounts: { memory: 2000 }, pid: 7 });
    b.tick(cap(3100));
    const sweep = b.request({ holder: "organizer", job: "sweep-daily", amounts: { memory: 1024 }, pid: 8 });
    b.tick(cap(3100));
    advance(11 * MINUTE);
    const test = b.request({ holder: "worker-24", job: "vitest related", amounts: { memory: 600 }, pid: 9, parent: worker.id });
    const stranger = b.request({ holder: "worker-25", job: "vitest related", amounts: { memory: 600 }, pid: 10 });
    b.tick(cap(3100));
    expect(b.get(sweep.id)?.state).toBe("waiting");
    // Before h290 the test of the worker waited behind the sweep, and the worker waited for its test.
    expect(b.get(test.id)).toMatchObject({ state: "granted", parent: worker.id });
    expect(b.get(stranger.id)).toMatchObject({ state: "waiting", reason: "waits for the first request (sweep-daily): the run time of this job is not known" });
    // The test took its 600 from the 1200 that the worker did not use, so the free room did not change.
    expect(b.free(cap(3100))["memory"]).toBe(900);
  });

  it("takes the part above the unused room of its parent from the free room, and waits when the two together are too small", () => {
    const { broker: b } = broker({ use: (lease) => (lease.job === "claude" ? 1700 : 0) });
    const worker = b.request({ holder: "w", job: "claude", amounts: { memory: 2000 }, pid: 7 });
    b.tick(cap(4300));
    // Free: 4300 - 1000 - 300 = 3000. The parent gives 300, the free room gives 200.
    const first = b.request({ holder: "w", job: "build", amounts: { memory: 500 }, pid: 8, parent: worker.id });
    b.tick(cap(4300));
    expect(b.get(first.id)?.state).toBe("granted");
    expect(b.free(cap(4300))["memory"]).toBe(2800);
    // The parent has no unused room now, so a second inner lease of 2900 needs 2900 free.
    const second = b.request({ holder: "w", job: "test", amounts: { memory: 2900 }, pid: 9, parent: worker.id });
    b.tick(cap(4300));
    expect(b.get(second.id)).toMatchObject({ state: "waiting", reason: "waits for memory: needs 2900, 2800 free" });
  });

  it("runs inside the slot of its parent, and beside a parent that it conflicts with", () => {
    const conflict = (lease: Lease, other: Lease): string | null => (lease.job === "playwright" && other.job === "spawn-heavy" ? "waits for spawn-heavy" : null);
    const { broker: b } = broker({ conflict });
    const parent = b.request({ holder: "w", job: "spawn-heavy", amounts: { browser: 1 }, pid: 7 });
    b.tick(cap(8000));
    const inner = b.request({ holder: "w", job: "playwright", amounts: { browser: 1 }, pid: 8, parent: parent.id });
    const outside = b.request({ holder: "x", job: "playwright", amounts: { browser: 1 }, pid: 9 });
    b.tick(cap(8000));
    expect(b.get(inner.id)?.state).toBe("granted");
    expect(b.get(outside.id)).toMatchObject({ state: "waiting", reason: "waits for browser: needs 1, 0 free" });
  });

  it("does not wait for a conflict with a lease that waits before it", () => {
    const conflict = (lease: Lease, other: Lease): string | null => (lease.job === "playwright" && other.job === "gate" ? "waits for gate" : null);
    const { broker: b } = broker({ conflict });
    const worker = b.request({ holder: "w", job: "claude", amounts: { memory: 1000 }, pid: 7 });
    b.tick(cap(4000));
    const gate = b.request({ holder: "x", job: "gate", amounts: { memory: 5000 }, pid: 8 });
    const inner = b.request({ holder: "w", job: "playwright", amounts: { memory: 500 }, pid: 9, parent: worker.id });
    const outside = b.request({ holder: "y", job: "playwright", amounts: { memory: 500 }, pid: 10 });
    b.tick(cap(4000));
    expect(b.get(gate.id)?.state).toBe("waiting");
    expect(b.get(inner.id)?.state).toBe("granted");
    expect(b.get(outside.id)).toMatchObject({ state: "waiting", reason: "waits for gate" });
  });

  it("gets no rule of an inner lease when its parent is not granted, or names a lease that does not exist", () => {
    const { broker: b, advance } = broker();
    const ended = b.request({ holder: "w", job: "claude", amounts: { memory: 1000 }, pid: 7 });
    b.tick(cap(3000));
    b.release(ended.id);
    const sweep = b.request({ holder: "o", job: "sweep", amounts: { memory: 3000 }, pid: 8 });
    b.tick(cap(3000));
    advance(11 * MINUTE);
    const stale = b.request({ holder: "w", job: "test", amounts: { memory: 1500 }, pid: 9, parent: ended.id });
    const unknown = b.request({ holder: "w", job: "test", amounts: { memory: 1500 }, pid: 10, parent: "no-such-lease" });
    b.tick(cap(3000));
    expect(b.get(sweep.id)?.state).toBe("waiting");
    expect(b.get(stale.id)?.reason).toMatch(/^waits for the first request \(sweep\)/);
    expect(b.get(unknown.id)?.reason).toMatch(/^waits for the first request \(sweep\)/);
  });

  it("takes no parent that it does not know at the request, so the parents make no loop", () => {
    const { broker: b } = broker();
    const a = b.request({ holder: "w", job: "a", amounts: { memory: 100 }, pid: 7, parent: "l2" });
    const c = b.request({ holder: "w", job: "c", amounts: { memory: 100 }, pid: 8, parent: "l1" });
    b.tick(cap(3000));
    expect(b.get(a.id)?.state).toBe("granted");
    expect(b.get(a.id)?.parent).toBeUndefined();
    expect(b.get(c.id)).toMatchObject({ state: "granted", parent: a.id });
    // `c` took the 100 of `a`, which `a` does not use. Before the rule of the request, each counted the other: 2000 free.
    expect(b.free(cap(3000))["memory"]).toBe(1900);
  });

  it("never grants more than the free room and the unused room of the parents, and grants each inner lease that fits, for 300 seeded queues", () => {
    for (let seed = 0; seed < 300; seed++) {
      const draw = random(`h290-queue-${seed}`);
      const used = new Map<string, number>();
      const { broker: b, advance } = broker({ use: (lease) => used.get(lease.id) ?? 0 });
      const available = draw.int(2000, 12_000);
      // Some outer leases: each uses a part of its amount.
      const outers: Lease[] = [];
      for (let i = 0; i < draw.int(1, 4); i++) {
        const outer = b.request({ holder: `w${i}`, job: `claude-${i}`, amounts: { memory: draw.int(200, 2500) }, pid: 100 + i });
        used.set(outer.id, draw.int(0, outer.amounts["memory"] ?? 0));
        outers.push(outer);
      }
      b.tick(cap(available));
      // A large first request that waits past the head wait.
      b.request({ holder: "o", job: "sweep", amounts: { memory: draw.int(1000, 20_000) }, pid: 200 });
      b.tick(cap(available));
      advance(11 * MINUTE);
      const freeBefore = b.free(cap(available))["memory"] ?? 0;
      const grantedBefore = new Set(b.leases().filter((lease) => lease.state === "granted").map((lease) => lease.id));
      const granted = outers.filter((outer) => b.get(outer.id)?.state === "granted");
      const slack = new Map(granted.map((outer) => [outer.id, Math.max(0, (outer.amounts["memory"] ?? 0) - (used.get(outer.id) ?? 0))]));
      // Inner leases that each fit alone in the unused room of their parent, and later leases with no parent.
      const inners: Lease[] = [];
      for (let i = 0; i < draw.int(0, 6); i++) {
        if (granted.length === 0 || draw.int(0, 2) === 0) {
          b.request({ holder: "x", job: `other-${i}`, amounts: { memory: draw.int(50, 3000) }, pid: 300 + i });
          continue;
        }
        const parent = granted[draw.int(0, granted.length - 1)] as Lease;
        const left = slack.get(parent.id) ?? 0;
        const amount = draw.int(0, left);
        slack.set(parent.id, left - amount);
        inners.push(b.request({ holder: parent.holder, job: `inner-${i}`, amounts: { memory: amount }, pid: 400 + i, parent: parent.id }));
      }
      b.tick(cap(available));
      for (const inner of inners) expect(b.get(inner.id)?.state, `seed ${seed}`).toBe("granted");
      // The inner leases came out of the unused room of their parents, so the free room stays at least as large as
      // before, less the leases with no parent that the tick granted.
      const others = b.leases().filter((lease) => lease.state === "granted" && lease.parent === undefined && !grantedBefore.has(lease.id));
      const taken = others.reduce((sum, lease) => sum + (lease.amounts["memory"] ?? 0) - (used.get(lease.id) ?? 0), 0);
      expect(b.free(cap(available))["memory"], `seed ${seed}`).toBe(freeBefore - taken);
      if (freeBefore >= 0) expect(b.free(cap(available))["memory"], `seed ${seed}`).toBeGreaterThanOrEqual(0);
    }
  });
});

const p = (pid: number, ppid: number, name: string, privateMb: number): ProcessInfo => ({ pid, ppid, name, privateMb, workingMb: privateMb });

describe("Engine queue with an inner lease (h290)", () => {
  it("grants the job of a worker session behind a first request of 1,024 MB that waited past the head wait (the case of 12-11)", () => {
    let now = 1_000_000;
    // The worker session is the parent of this process, and its job is this process: the broker sees both as alive.
    const session = process.ppid;
    const job = process.pid;
    const list: ProcessInfo[] = [p(4, 0, "System", 1), p(session, 4, "claude.exe", 800), p(job, session, "node.exe", 60)];
    const sampler: Sampler = {
      memory: () => ({ totalMb: 28_000, availableMb: 3_000, commitMb: 30_000, commitLimitMb: 80_000, kernelPagedMb: 900, kernelNonpagedMb: 1000 }),
      processes: () => list,
      close: () => undefined,
    };
    const engine = new Engine({ sampler, store: new Store(":memory:"), now: () => now, sessionsDir: "/nowhere", reserveMb: 1000 });
    try {
      const ttlMs = 4 * 60 * MINUTE;
      // The past runs: a session of 2 minutes, and a test of 15 minutes, longer than the backfill of 10 minutes (H178).
      for (const [holder, job, mb, minutes] of [["worker-24", "claude worker-24", 2000, 2], ["worker-24", "vitest related", 300, 15]] as const) {
        const past = engine.request({ holder, job, amounts: { memory: mb }, ttlMs, pid: job === "claude worker-24" ? session : process.pid });
        now += minutes * MINUTE;
        engine.release(past.id);
      }
      // Free: 3000 - 1000 - (2000 - 860) = 860, so the sweep of 1024 waits. The session ran past its known run, so it has
      // no expected end, and the start of the sweep is not known (H225).
      const worker = engine.request({ holder: "worker-24", job: "claude worker-24", amounts: { memory: 2000 }, ttlMs, pid: session });
      engine.tick();
      expect(worker.state).toBe("granted");
      const sweep = engine.request({ holder: "organizer", job: "sweep-daily-site-maturity", amounts: { memory: 1024 }, ttlMs });
      expect(sweep.state).toBe("waiting");
      for (let minute = 0; minute < 11; minute++) {
        now += MINUTE;
        engine.renew(worker.id);
        engine.renew(sweep.id);
        engine.tick();
      }
      const test = engine.request({ holder: "worker-24", job: "vitest related", amounts: { memory: 300 }, ttlMs, pid: job, parent: worker.id });
      // Before h290 the job waited for the sweep, the sweep waited for the room of the session, and the session waited for its job.
      expect(test).toMatchObject({ state: "granted", parent: worker.id });
      expect(engine.get(sweep.id)?.state).toBe("waiting");
    } finally {
      engine.close();
    }
  });
});
