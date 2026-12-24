import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { random } from "@mark1russell7/rigor-generators";
import { describe, expect, it } from "vitest";
import { Broker, type BrokerOptions, type Capacity, type Lease } from "./broker.ts";
import { Engine } from "./engine.ts";
import { leaseTreeOrder, liveTempIds, type TreeLease } from "@mark1russell7/scheduler/lease-tree";
import type { Sampler } from "./sampler.ts";
import { Store } from "./store.ts";

// h321: the end of an outer lease did not end its inner leases. An inner lease kept its lease until its own process
// exited or its heartbeat stopped. A hand release of the outer lease also let the temp sweep (H19) remove the temp folder
// of the outer job, while its inner jobs, which start with that TEMP, still ran.

const MINUTE = 60_000;
const cap = (availableMb: number): Capacity => ({ totalMb: 32_000, availableMb, pools: {} });

function broker(options: BrokerOptions = {}): { broker: Broker; advance: (ms: number) => void } {
  let now = 1_000_000;
  let next = 0;
  const made = new Broker({ now: () => now, newId: () => `l${++next}`, isAlive: () => true, used: () => 0, reserveMb: 1000, headWaitMs: MINUTE, ...options });
  return { broker: made, advance: (ms) => (now += ms) };
}

describe("the end of an outer lease ends its inner leases (h321)", () => {
  it("ends the granted and the waiting inner leases at a release of the outer lease, with a reason that names the outer lease", () => {
    const { broker: b } = broker();
    const worker = b.request({ holder: "worker-24", job: "claude", amounts: { memory: 2000 }, pid: 7 });
    b.tick(cap(5000));
    const test = b.request({ holder: "worker-24", job: "vitest related", amounts: { memory: 600 }, pid: 8, parent: worker.id });
    const big = b.request({ holder: "worker-24", job: "build", amounts: { memory: 9000 }, pid: 9, parent: worker.id });
    b.tick(cap(5000));
    const deep = b.request({ holder: "worker-24", job: "esbuild", amounts: { memory: 100 }, pid: 10, parent: test.id });
    b.tick(cap(5000));
    expect([b.get(test.id)?.state, b.get(big.id)?.state, b.get(deep.id)?.state]).toEqual(["granted", "waiting", "granted"]);

    b.release(worker.id, "the job ended");
    const changed = b.tick(cap(5000));
    for (const id of [test.id, big.id, deep.id]) {
      expect(b.get(id)).toMatchObject({ state: "cancelled", endedAt: 1_000_000 });
      expect(changed.map((lease) => lease.id)).toContain(id);
    }
    // Each reason names the outer lease of its own job: the worker for the test and the build, the test for its esbuild.
    expect(b.get(test.id)?.reason).toBe(`its outer lease claude (${worker.id}) ended (h321)`);
    expect(b.get(big.id)?.reason).toBe(`its outer lease claude (${worker.id}) ended (h321)`);
    expect(b.get(deep.id)?.reason).toBe(`its outer lease vitest related (${test.id}) ended (h321)`);
    expect(b.leaseTree().parentEnds).toBe(3);
  });

  it("ends the inner leases in the same tick as an outer lease whose process exited", () => {
    const dead = new Set<number>();
    const { broker: b } = broker({ isAlive: (pid) => !dead.has(pid) });
    const worker = b.request({ holder: "worker-24", job: "claude", amounts: { memory: 2000 }, pid: 7 });
    b.tick(cap(5000));
    const test = b.request({ holder: "worker-24", job: "vitest related", amounts: { memory: 600 }, pid: 8, parent: worker.id });
    b.tick(cap(5000));
    dead.add(7);
    const changed = b.tick(cap(5000));
    expect(b.get(worker.id)?.state).toBe("expired");
    expect(b.get(test.id)).toMatchObject({ state: "cancelled", reason: `its outer lease claude (${worker.id}) ended (h321)` });
    expect(changed.map((lease) => lease.id).sort()).toEqual([test.id, worker.id].sort());
  });

  it("keeps a detached inner lease, because its client runs outside the job of the outer lease", () => {
    const { broker: b } = broker();
    const worker = b.request({ holder: "worker-24", job: "claude", amounts: { memory: 2000 }, pid: 7 });
    b.tick(cap(5000));
    const push = b.request({ holder: "worker-24", job: "git push", amounts: { memory: 300 }, parent: worker.id, detached: true });
    b.tick(cap(5000));
    expect(b.get(push.id)).toMatchObject({ state: "granted", parent: worker.id, detached: true });
    b.release(worker.id, "the job ended");
    b.tick(cap(5000));
    expect(b.get(push.id)?.state).toBe("granted");
    expect(b.leaseTree().parentEnds).toBe(0);
  });

  it("keeps an inner lease whose request came after the end of its outer lease", () => {
    const { broker: b, advance } = broker();
    const worker = b.request({ holder: "worker-24", job: "claude", amounts: { memory: 2000 }, pid: 7 });
    b.tick(cap(5000));
    b.release(worker.id, "the job ended");
    advance(MINUTE);
    // A process that the outer job left can still have HEADROOM_LEASE in its environment.
    const late = b.request({ holder: "worker-24", job: "service", amounts: { memory: 300 }, pid: 8, parent: worker.id });
    b.tick(cap(5000));
    expect(b.get(late.id)?.state).toBe("granted");
  });

  it("ends each active lease below an ended lease and no other, in random forests", () => {
    for (let round = 0; round < 200; round += 1) {
      const draw = random(`h321-forests-${round}`);
      const { broker: b, advance } = broker();
      const leases: Lease[] = [];
      for (let index = 0; index < 12; index += 1) {
        const parent = index > 0 && draw.int(0, 9) < 7 ? leases[draw.int(0, index - 1)] : undefined;
        leases.push(b.request({ holder: "h", job: `job-${index}`, amounts: { memory: 10 }, pid: 100 + index, ...(parent === undefined ? {} : { parent: parent.id }) }));
        b.tick(cap(50_000));
      }
      advance(1000);
      const released = leases.filter(() => draw.int(0, 9) < 3);
      for (const lease of released) b.release(lease.id, "the job ended");
      b.tick(cap(50_000));
      const ended = new Set(released.map((lease) => lease.id));
      // The expected ends: each lease with a released lease in its chain of outer leases.
      const below = (lease: Lease): boolean => {
        for (let id = lease.parent; id !== undefined; id = leases.find((each) => each.id === id)?.parent) if (ended.has(id)) return true;
        return false;
      };
      for (const lease of leases) {
        const now = b.get(lease.id);
        if (ended.has(lease.id)) expect(now?.state).toBe("released");
        else expect(now?.state).toBe(below(lease) ? "cancelled" : "granted");
      }
    }
  });
});

describe("the temp folder of an outer lease (h321)", () => {
  const sampler: Sampler = {
    memory: () => ({ totalMb: 28_000, availableMb: 20_000, commitMb: 30_000, commitLimitMb: 80_000, kernelPagedMb: 900, kernelNonpagedMb: 1000 }),
    processes: () => [],
    close: () => undefined,
  };

  it("gives each active lease and each outer lease of an active lease", () => {
    const leases: TreeLease[] = [
      { id: "root", state: "released" },
      { id: "mid", state: "released", parent: "root" },
      { id: "leaf", state: "granted", parent: "mid" },
      { id: "done", state: "released", parent: "root" },
      { id: "alone", state: "expired" },
      { id: "waits", state: "waiting", parent: "gone" },
    ];
    expect([...liveTempIds(leases)].sort()).toEqual(["gone", "leaf", "mid", "root", "waits"]);
  });

  it("keeps the folder of an ended outer lease while a detached inner lease of it is active", () => {
    const root = mkdtempSync(join(tmpdir(), "headroom-tree-temp-"));
    try {
      const engine = new Engine({ sampler, store: new Store(":memory:"), sessionsDir: "/nowhere" });
      engine.setConfig({ jobTemp: root });
      const outer = engine.request({ holder: "worker-24", job: "claude", amounts: { memory: 1000 }, ttlMs: 60_000 });
      const push = engine.request({ holder: "worker-24", job: "git push", amounts: { memory: 300 }, ttlMs: 60_000, parent: outer.id, detached: true });
      for (const lease of [outer, push]) mkdirSync(join(root, lease.id));
      engine.release(outer.id, "released by hand");
      expect(engine.get(push.id)?.state).toBe("granted");
      expect(engine.sweepJobTemp()).toEqual([]);
      expect(existsSync(join(root, outer.id))).toBe(true);
      engine.release(push.id, "the job ended");
      expect(engine.sweepJobTemp().sort()).toEqual([outer.id, push.id].sort());
      engine.close();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("keeps the detached mark of a lease after a restart of the daemon", () => {
    const dir = mkdtempSync(join(tmpdir(), "headroom-tree-store-"));
    try {
      const path = join(dir, "headroom.db");
      const first = new Engine({ sampler, store: new Store(path), sessionsDir: "/nowhere" });
      const outer = first.request({ holder: "worker-24", job: "claude", amounts: { memory: 1000 }, ttlMs: 60_000 });
      const push = first.request({ holder: "worker-24", job: "git push", amounts: { memory: 300 }, ttlMs: 60_000, parent: outer.id, detached: true });
      first.close();
      const store = new Store(path);
      try {
        expect(store.lease(push.id)).toMatchObject({ parent: outer.id, detached: true });
        expect(store.lease(outer.id)?.detached).toBeUndefined();
      } finally {
        store.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("the tree of the leases in the status (h321)", () => {
  it("orders each inner lease after its outer lease, one level deeper, and keeps the order of one level", () => {
    const leases: TreeLease[] = [
      { id: "b2", state: "granted", parent: "b" },
      { id: "a", state: "granted" },
      { id: "b", state: "granted" },
      { id: "a1", state: "waiting", parent: "a" },
      { id: "b1", state: "granted", parent: "b" },
      { id: "b11", state: "granted", parent: "b1" },
      { id: "orphan", state: "granted", parent: "ended" },
    ];
    const rows = leaseTreeOrder(leases).map((row) => `${row.lease.id}:${row.depth}`);
    expect(rows).toEqual(["a:0", "a1:1", "b:0", "b2:1", "b1:1", "b11:2", "orphan:0"]);
  });

  it("gives each lease one time, also with a loop of parents", () => {
    const leases: TreeLease[] = [
      { id: "x", state: "granted", parent: "y" },
      { id: "y", state: "granted", parent: "x" },
      { id: "z", state: "granted" },
    ];
    const rows = leaseTreeOrder(leases);
    expect(rows.map((row) => row.lease.id)).toEqual(["z", "x", "y"]);
    expect(rows.map((row) => row.depth)).toEqual([0, 0, 1]);
  });

  it("gives the tree in the status, with the parts of the grant of each inner lease", () => {
    const sampler: Sampler = {
      memory: () => ({ totalMb: 28_000, availableMb: 6_000, commitMb: 30_000, commitLimitMb: 80_000, kernelPagedMb: 900, kernelNonpagedMb: 1000 }),
      processes: () => [],
      close: () => undefined,
    };
    const engine = new Engine({ sampler, store: new Store(":memory:"), sessionsDir: "/nowhere", reserveMb: 1000 });
    try {
      engine.tick();
      const outer = engine.request({ holder: "worker-24", job: "claude", amounts: { memory: 2000 }, ttlMs: 600_000 });
      const other = engine.request({ holder: "worker-25", job: "claude", amounts: { memory: 1000 }, ttlMs: 600_000 });
      const inner = engine.request({ holder: "worker-24", job: "vitest related", amounts: { memory: 600 }, ttlMs: 600_000, parent: outer.id });
      const tree = engine.status().leaseTree ?? [];
      expect(tree.map((row) => [row.id, row.parent, row.depth])).toEqual([
        [outer.id, null, 0],
        [inner.id, outer.id, 1],
        [other.id, null, 0],
      ]);
      expect(tree[1]?.draw).toEqual({ chainMb: 600, freeMb: 0, lentMb: 0 });
      expect(tree[0]?.draw).toBeNull();
    } finally {
      engine.close();
    }
  });
});
