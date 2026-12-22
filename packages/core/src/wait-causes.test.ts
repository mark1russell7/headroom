import { mkdtempSync, rmSync } from "node:fs";
import { openDatabase } from "@mark1russell7/sqlite";
import { tmpdir } from "node:os";
import { join } from "node:path";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { Broker, type BrokerOptions, type Capacity } from "./broker.ts";
import { START_CAP_WAIT_START } from "./start-cap.ts";
import { leaseWaitCauses, Store } from "./store.ts";
import { WAIT_CAUSES, WaitClocks, type LeaseWait, type WaitCause } from "./wait-causes.ts";

const MINUTE = 60_000;
const total = (ms: Readonly<Partial<Record<WaitCause, number>>>): number => Object.values(ms).reduce((sum, part) => sum + part, 0);

describe("the clocks of the waits", () => {
  it("gives parts that add up to the wait, for each order of the causes and each restart", () => {
    fc.assert(
      fc.property(
        fc.array(fc.record({ cause: fc.constantFrom(...WAIT_CAUSES), after: fc.integer({ min: 0, max: 600_000 }), restart: fc.boolean() }), { maxLength: 30 }),
        fc.integer({ min: 0, max: 600_000 }),
        (steps, last) => {
          const start = 1_000_000;
          let clocks = new WaitClocks();
          const rows = new Map<string, LeaseWait>();
          const save = (saved: readonly LeaseWait[]): void => saved.forEach((row) => rows.set(row.cause, row));
          let now = start;
          for (const step of steps) {
            now += step.after;
            clocks.mark("a", start, step.cause, now);
            if (!step.restart) continue;
            save(clocks.take().saved);
            clocks = new WaitClocks();
            clocks.restore(rows.values());
          }
          now += last;
          clocks.end("a", start, now, true);
          const { ended, saved } = clocks.take();
          save(saved);
          expect(total(ended[0]?.ms ?? {})).toBe(now - start);
          // The rows of the store say the same, and no part stays open.
          expect([...rows.values()].reduce((sum, row) => sum + row.ms, 0)).toBe(now - start);
          expect([...rows.values()].every((row) => row.since === null)).toBe(true);
        },
      ),
    );
  });

  it("closes the row of a lease that goes back to the tick cause and ends at the same time", () => {
    const clocks = new WaitClocks();
    clocks.mark("a", 1000, "memory", 1000);
    clocks.mark("a", 1000, "tick", 1000);
    clocks.end("a", 1000, 1000, true);
    const { saved, ended } = clocks.take();
    expect(saved.filter((row) => row.since !== null)).toEqual([]);
    expect(ended).toEqual([{ leaseId: "a", granted: true, ms: {} }]);
  });

  it("gives no row to a lease that starts at its first tick", () => {
    const clocks = new WaitClocks();
    clocks.end("a", 1000, 1000, true);
    expect(clocks.take().saved).toEqual([]);
  });

  it("adds no time when the clock of the computer goes back", () => {
    const clocks = new WaitClocks();
    clocks.mark("a", 1000, "memory", 1000);
    clocks.mark("a", 1000, "cpu", 500);
    clocks.end("a", 1000, 2000, true);
    expect(clocks.take().ended).toEqual([{ leaseId: "a", granted: true, ms: { cpu: 1000 } }]);
  });
});

function broker(options: Partial<BrokerOptions> = {}) {
  let now = 1_000_000;
  let next = 0;
  const b = new Broker({ reserveMb: 0, now: () => now, isAlive: () => true, newId: () => `l${++next}`, usedMb: () => 0, ...options });
  return { b, advance: (ms: number) => void (now += ms) };
}

const cap = (availableMb: number, pools: Record<string, number> = {}): Capacity => ({ totalMb: 32_000, availableMb, pools });
const LIVE = { pid: 1, holder: "a" } as const;

describe("the causes of the waits in the broker", () => {
  it("splits the wait of one lease by the cause of each tick", () => {
    let unmet: string | null = "waits for the drain";
    const { b, advance } = broker({ condition: (lease) => (lease.job === "job" ? unmet : null) });
    b.request({ job: "memory", amounts: { memory: 900 }, ...LIVE });
    b.request({ job: "cores", amounts: { cpu: 4 }, ...LIVE });
    b.request({ job: "docker", amounts: { docker: 1 }, ...LIVE });
    const room = cap(1000, { cpu: 4, docker: 1 });
    b.tick(room);
    b.request({ job: "job", amounts: { memory: 500, cpu: 1, docker: 1 }, ...LIVE });
    advance(10);
    b.tick(room);
    advance(MINUTE);
    unmet = `${START_CAP_WAIT_START}: the computer starts 2,000 a minute.`;
    b.tick(room);
    advance(2 * MINUTE);
    unmet = null;
    b.tick(room);
    advance(3 * MINUTE);
    b.release("l1");
    b.tick(room);
    advance(4 * MINUTE);
    b.release("l2");
    b.tick(room);
    advance(5 * MINUTE);
    b.release("l3");
    b.tick(room);
    const lease = b.get("l4");
    expect(lease?.state).toBe("granted");
    const ended = b.takeWaits().ended.find((wait) => wait.leaseId === "l4");
    expect(ended).toEqual({ leaseId: "l4", granted: true, ms: { tick: 10, condition: MINUTE, "start-cap": 2 * MINUTE, memory: 3 * MINUTE, cpu: 4 * MINUTE, slot: 5 * MINUTE } });
    expect(total(ended?.ms ?? {})).toBe((lease?.grantedAt ?? 0) - (lease?.requestedAt ?? 0));
  });

  it("tells the place of the first request, also when the lease ends with no grant", () => {
    const { b, advance } = broker({ headWaitMs: MINUTE, headWaitUnknownRunMs: MINUTE, runMs: () => 60 * MINUTE });
    b.request({ job: "long", amounts: { memory: 800 }, ...LIVE });
    b.tick(cap(1000));
    // The job starts 1 hour after the first request can start, so it would delay that request.
    advance(30 * MINUTE);
    b.request({ job: "first", amounts: { memory: 900 }, ...LIVE });
    b.tick(cap(1000));
    advance(2 * MINUTE);
    b.tick(cap(1000));
    b.request({ job: "small", amounts: { memory: 150 }, ...LIVE });
    b.tick(cap(1000));
    expect(b.get("l3")?.reason).toContain("waits for the first request (first)");
    advance(MINUTE);
    b.release("l3", "stopped by its user");
    expect(b.takeWaits().ended.find((wait) => wait.leaseId === "l3")).toEqual({ leaseId: "l3", granted: false, ms: { head: MINUTE } });
  });

  it("tells a conflict: the turn of an earlier job", () => {
    const { b, advance } = broker();
    b.request({ job: "holds", amounts: { memory: 900 }, ...LIVE });
    b.tick(cap(1000));
    b.request({ job: "merge 1", amounts: { "turn:a": 1, memory: 500 }, ...LIVE });
    b.request({ job: "merge 2", amounts: { "turn:a": 1, memory: 10 }, ...LIVE });
    b.tick(cap(1000));
    expect(b.get("l3")?.reason).toContain("asked first");
    advance(MINUTE);
    b.release("l3");
    expect(b.takeWaits().ended.find((wait) => wait.leaseId === "l3")?.ms).toEqual({ conflict: MINUTE });
  });

  it("keeps the parts over a restart of the daemon, and a prune removes the parts of the old leases", () => {
    const dir = mkdtempSync(join(tmpdir(), "headroom-waits-"));
    const path = join(dir, "h.db");
    const store = new Store(path);
    try {
      const save = (from: Broker): void => {
        for (const lease of from.leases()) store.saveLease(lease);
        store.saveLeaseWaits(from.takeWaits().saved);
      };
      const { b } = broker();
      b.request({ job: "long", amounts: { memory: 900 }, ...LIVE });
      b.request({ job: "waits", amounts: { memory: 500 }, ...LIVE });
      b.tick(cap(1000));
      save(b);

      // The next daemon: the time of the restart goes to the last cause. Then the client calls after 1 minute.
      let now = 1_000_000 + 3 * MINUTE;
      const next = new Broker({ reserveMb: 0, now: () => now, isAlive: () => true, usedMb: () => 0 });
      next.restore(store.activeLeases());
      next.restoreWaits(store.leaseWaits());
      next.tick(cap(1000));
      now += MINUTE;
      next.renew("l2");
      next.tick(cap(1000));
      now += 2 * MINUTE;
      next.release("l1");
      next.tick(cap(1000));
      save(next);
      const read = openDatabase(path, { readOnly: true });
      const waits = leaseWaitCauses(read, 0);
      read.close();
      expect(waits.get("l2")).toEqual({ memory: 5 * MINUTE, restart: MINUTE });
      // A lease that started at its first tick has no row.
      expect(waits.has("l1")).toBe(false);

      next.release("l2");
      save(next);
      store.prune(now + 1);
      const after = openDatabase(path, { readOnly: true });
      expect(after.prepare("SELECT COUNT(*) AS n FROM lease_waits").get()).toEqual({ n: 0 });
      after.close();
    } finally {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
