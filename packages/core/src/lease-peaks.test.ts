import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDatabase } from "@mark1russell7/sqlite";
import { random } from "@mark1russell7/rigor-generators";
import { describe, expect, it } from "vitest";
import { Broker, type Capacity, type Lease, type LeasePeak } from "./broker.ts";
import { Engine } from "./engine.ts";
import type { Sampler } from "./sampler.ts";
import { Store } from "./store.ts";
import type { ProcessInfo } from "./types.ts";

const MIN = 60_000;
const cap = (availableMb: number): Capacity => ({ totalMb: 16_000, availableMb, pools: {} });
const p = (pid: number, ppid: number, name: string, privateMb: number): ProcessInfo => ({ pid, ppid, name, privateMb, workingMb: privateMb });

function brokerAt(clock: { now: number }, use: (lease: Lease) => number | null): Broker {
  let next = 0;
  return new Broker({
    now: () => clock.now,
    newId: () => `l${++next}`,
    isAlive: () => true,
    used: (lease, id) => (id === "memory" ? use(lease) : null),
    reserveMb: 1000,
  });
}

describe("the measured hold of a lease over a restart of the daemon (h289)", () => {
  it("gives a second engine on the same store the same hold and the same free memory after a long run", () => {
    // 2026-12-11: worker leases of 1500 MB held about 800 MB each. A restart gave each its full 1500 MB again for 30 minutes.
    let now = 1_000_000;
    const job = process.pid;
    let childMb = 800;
    const sampler: Sampler = {
      memory: () => ({ totalMb: 28_000, availableMb: 12_000, commitMb: 30_000, commitLimitMb: 80_000, kernelPagedMb: 900, kernelNonpagedMb: 1000 }),
      processes: () => [p(4, 0, "System", 1), p(job, 4, "node.exe", 0), p(job + 1, job, "node.exe", childMb)],
      close: () => undefined,
    };
    const path = join(mkdtempSync(join(tmpdir(), "headroom-h289-")), "peaks.db");
    const first = new Engine({ sampler, store: new Store(path), now: () => now, sessionsDir: "/nowhere" });
    const lease = first.request({ holder: "worker", job: "worker-22", amounts: { memory: 1500 }, ttlMs: 3_600_000, pid: job });
    expect(lease.state).toBe("granted");
    for (let minute = 0; minute <= 31; minute++) {
      first.tick();
      first.renew(lease.id);
      now += MIN;
      // The job falls below its peak after the first minutes.
      if (minute === 5) childMb = 600;
    }
    first.tick();
    const before = first.status();
    // The lease holds its peak times 1.25 (1000 MB) and uses 600 of it. Its amount of 1500 MB would leave 500 MB less.
    expect(before.leaseUse?.[0]).toMatchObject({ usedMb: 600, peakMb: 800 });
    first.close();

    now += 5_000;
    const second = new Engine({ sampler, store: new Store(path), now: () => now, sessionsDir: "/nowhere" });
    try {
      second.tick();
      const after = second.status();
      expect(after.leaseUse?.[0]).toMatchObject({ usedMb: 600, peakMb: 800 });
      expect(after.free["memory"]).toBe(before.free["memory"]);
    } finally {
      second.close();
    }
  });
});

describe("Broker.takePeaks and restorePeaks (h289)", () => {
  it("gives a change at the first measure and at each growth, and drops the records of an ended lease", () => {
    const clock = { now: 1_000_000 };
    let used = 300;
    const broker = brokerAt(clock, () => used);
    const lease = broker.request({ holder: "shop", job: "build", amounts: { memory: 1000 }, pid: 5 });
    broker.tick(cap(8000));
    // The measures of a lease start at the first tick after its grant.
    expect(broker.takePeaks()).toEqual({ saved: [], dropped: [] });
    broker.tick(cap(8000));
    expect(broker.takePeaks()).toEqual({ saved: [{ leaseId: lease.id, id: "memory", peak: 300, since: 1_000_000, slots: [{ start: 0, peak: 300 }] }], dropped: [] });
    clock.now += MIN;
    used = 200;
    broker.tick(cap(8000));
    expect(broker.takePeaks()).toEqual({ saved: [], dropped: [] });
    used = 450;
    broker.tick(cap(8000));
    expect(broker.takePeaks()).toEqual({ saved: [{ leaseId: lease.id, id: "memory", peak: 450, since: 1_000_000, slots: [{ start: 0, peak: 450 }] }], dropped: [] });
    used = 500;
    broker.tick(cap(8000));
    broker.release(lease.id, "done");
    broker.tick(cap(8000));
    // The growth before the end does not go to the store: the lease lost its record.
    expect(broker.takePeaks()).toEqual({ saved: [], dropped: [lease.id] });
  });

  it("restores only the records of the granted leases that it knows", () => {
    const clock = { now: 1_000_000 };
    const broker = brokerAt(clock, () => 100);
    const granted = broker.request({ holder: "shop", job: "a", amounts: { memory: 1000 }, pid: 5 });
    const waiting = broker.request({ holder: "shop", job: "b", amounts: { memory: 9000 }, pid: 6 });
    broker.tick(cap(4000));
    expect(broker.get(waiting.id)?.state).toBe("waiting");
    const restarted = brokerAt(clock, () => 100);
    restarted.restore(broker.leases());
    restarted.restorePeaks([
      { leaseId: granted.id, id: "memory", peak: 640, since: 900_000, slots: [{ start: 0, peak: 640 }] },
      { leaseId: waiting.id, id: "memory", peak: 640, since: 900_000, slots: [{ start: 0, peak: 640 }] },
      { leaseId: "gone", id: "memory", peak: 640, since: 900_000, slots: [{ start: 0, peak: 640 }] },
      { leaseId: granted.id, id: "gpu", peak: Number.NaN, since: 900_000, slots: [] },
    ]);
    expect(restarted.peakOf(granted.id, "memory")).toBe(640);
    expect(restarted.peakOf(granted.id, "gpu")).toBeNull();
    expect(restarted.peakOf(waiting.id, "memory")).toBeNull();
    expect(restarted.peakOf("gone", "memory")).toBeNull();
  });

  it("replays to the same peaks and the same free memory at each point of a seeded run", () => {
    for (let seed = 0; seed < 25; seed++) {
      const draw = random(`h289-replay-${seed}`);
      const clock = { now: 1_000_000 };
      const use = new Map<string, number>();
      const broker = brokerAt(clock, (lease) => use.get(lease.id) ?? null);
      // The model of the store: the rows after each change.
      const rows = new Map<string, LeasePeak>();
      const apply = (): void => {
        const changes = broker.takePeaks();
        for (const id of changes.dropped) for (const [key, row] of rows) if (row.leaseId === id) rows.delete(key);
        for (const record of changes.saved) rows.set(`${record.leaseId} ${record.id}`, record);
      };
      const live: string[] = [];
      for (let step = 0; step < 60; step++) {
        const roll = draw.next();
        if (roll < 0.15 || live.length === 0) {
          live.push(broker.request({ holder: "shop", job: `job-${step}`, amounts: { memory: 200 + Math.floor(draw.next() * 1500) }, pid: 5, ttlMs: 3_600_000 }).id);
        } else if (roll < 0.25) {
          const [ended] = live.splice(Math.floor(draw.next() * live.length), 1);
          if (ended !== undefined) broker.release(ended, "done");
        }
        for (const id of live) {
          broker.renew(id);
          if (draw.next() < 0.8) use.set(id, Math.floor(draw.next() * 1600));
          else use.delete(id);
        }
        // Steps of up to 1 hour, so the slots of the window change and the oldest slots leave the window of 24 hours.
        clock.now += Math.floor(draw.next() * 60 * MIN);
        broker.tick(cap(9000));
        apply();
        const restarted = brokerAt(clock, (lease) => use.get(lease.id) ?? null);
        restarted.restore(broker.leases());
        restarted.restorePeaks(rows.values());
        for (const lease of broker.leases()) expect(restarted.peakOf(lease.id, "memory"), `seed ${seed} step ${step}`).toBe(broker.peakOf(lease.id, "memory"));
        expect(restarted.free(cap(9000)), `seed ${seed} step ${step}`).toEqual(broker.free(cap(9000)));
      }
    }
  });
});

describe("Store lease peaks (h289)", () => {
  it("reads a slots text that is not a list of slots as no slots", () => {
    const path = join(mkdtempSync(join(tmpdir(), "headroom-h289-")), "slots.db");
    const store = new Store(path);
    store.saveLease({
      id: "a", holder: "shop", job: "a", amounts: { memory: 1000 }, priority: 0, pid: 5, ttlMs: 60_000, state: "granted",
      requestedAt: 0, grantedAt: 0, endedAt: null, heartbeatAt: 0, reason: null, peakMb: null,
    });
    store.saveLeasePeaks({ saved: [{ leaseId: "a", id: "memory", peak: 90, since: 50, slots: [{ start: 0, peak: 90 }] }], dropped: [] });
    store.close();
    const raw = openDatabase(path);
    raw.exec(`UPDATE lease_peaks SET slots = '{"start": 0'`);
    raw.exec(`INSERT INTO lease_peaks (lease_id, resource, peak, since, slots) VALUES ('a', 'disk', 5, 50, '[{"start": 0, "peak": "x"}, null, 3, {"start": 3600000, "peak": 7}]')`);
    raw.close();
    const reopened = new Store(path);
    try {
      expect(reopened.leasePeaks()).toEqual([
        { leaseId: "a", id: "disk", peak: 5, since: 50, slots: [{ start: 3_600_000, peak: 7 }] },
        { leaseId: "a", id: "memory", peak: 90, since: 50, slots: [] },
      ]);
    } finally {
      reopened.close();
    }
  });


  it("removes the dropped leases first, reads only the granted leases, and prunes the rest", () => {
    const store = new Store(":memory:");
    try {
      const lease = (id: string, state: Lease["state"]): Lease => ({
        id, holder: "shop", job: id, amounts: { memory: 1000 }, priority: 0, pid: 5, ttlMs: 60_000, state,
        requestedAt: 0, grantedAt: state === "granted" ? 0 : null, endedAt: state === "released" ? 10 : null, heartbeatAt: 0, reason: null, peakMb: null,
      });
      store.saveLease(lease("a", "granted"));
      store.saveLease(lease("b", "granted"));
      store.saveLeasePeaks({ saved: [{ leaseId: "a", id: "memory", peak: 300, since: 5, slots: [{ start: 0, peak: 300 }] }, { leaseId: "b", id: "memory", peak: 700, since: 6, slots: [] }], dropped: [] });
      // A lease that loses its grant and gets a new one in the same changes keeps only its new record.
      store.saveLeasePeaks({ saved: [{ leaseId: "a", id: "memory", peak: 90, since: 50, slots: [{ start: 0, peak: 90 }] }], dropped: ["a"] });
      expect(store.leasePeaks()).toEqual([
        { leaseId: "a", id: "memory", peak: 90, since: 50, slots: [{ start: 0, peak: 90 }] },
        { leaseId: "b", id: "memory", peak: 700, since: 6, slots: [] },
      ]);
      store.saveLease(lease("b", "released"));
      expect(store.leasePeaks()).toEqual([{ leaseId: "a", id: "memory", peak: 90, since: 50, slots: [{ start: 0, peak: 90 }] }]);
      store.prune(0, 0, 0);
      store.saveLease(lease("b", "granted"));
      // The prune removed the row of the ended lease.
      expect(store.leasePeaks()).toEqual([{ leaseId: "a", id: "memory", peak: 90, since: 50, slots: [{ start: 0, peak: 90 }] }]);
    } finally {
      store.close();
    }
  });
});
