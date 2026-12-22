import fc from "fast-check";
import { seedOf } from "@mark1russell7/rigor-generators";
import { describe, expect, it } from "vitest";
import { CANARY_EVERY_MS, CANARY_FIND_MS, CANARY_HOLDER, CANARY_MB, CANARY_QUIET_MS, CANARY_TARGETS_MS, slowSteps, unheldLeases } from "./canary.ts";
import { Store } from "./store.ts";
import type { Lease } from "./broker.ts";

const NOW = 1_000_000_000;

function lease(over: Partial<Lease> = {}): Lease {
  return { id: "a", holder: "work", job: "job", amounts: { memory: 100 }, priority: 1, state: "granted", requestedAt: NOW, grantedAt: NOW, endedAt: null, heartbeatAt: NOW, ttlMs: 90_000, pid: null, reason: null, peakMb: null, ...over };
}

describe("unheldLeases (H336)", () => {
  it("finds an ended process at once, and a quiet lease with no process after the quiet time", () => {
    const facts = { now: NOW + CANARY_QUIET_MS + 1, isAlive: (pid: number) => pid === 1 };
    const found = unheldLeases([lease({ id: "live", pid: 1 }), lease({ id: "ended", pid: 2 }), lease({ id: "quiet" }), lease({ id: "beats", heartbeatAt: NOW + CANARY_QUIET_MS })], facts);
    expect(found).toEqual([
      { leaseId: "ended", holder: "work", job: "job", memoryMb: 100, cause: "process-ended", lastSignAt: NOW },
      { leaseId: "quiet", holder: "work", job: "job", memoryMb: 100, cause: "no-heartbeat", lastSignAt: NOW },
    ]);
    expect(unheldLeases([lease()], { ...facts, now: NOW + CANARY_QUIET_MS })).toEqual([]);
  });

  it("leaves out a waiting request, and a process that this machine cannot see", () => {
    const facts = { now: NOW + 10 * CANARY_QUIET_MS, isAlive: () => false };
    expect(unheldLeases([lease({ state: "waiting" })], facts)).toEqual([]);
    expect(unheldLeases([lease({ pid: 2 })], { now: facts.now })).toEqual([]);
  });

  it("has a set time of 7 minutes", () => {
    expect(CANARY_FIND_MS).toBe(7 * 60_000);
  });

  it("finds a lease with no holder inside the set time, at each phase of the rounds (property)", () => {
    fc.assert(
      fc.property(fc.integer({ min: 0, max: CANARY_EVERY_MS - 1 }), fc.boolean(), (phase, hasProcess) => {
        const lost = lease(hasProcess ? { pid: 2 } : {});
        for (let at = NOW + phase; at <= NOW + CANARY_FIND_MS; at += CANARY_EVERY_MS) if (unheldLeases([lost], { now: at, isAlive: () => false }).length > 0) return true;
        return false;
      }),
      { seed: seedOf("h336-phases"), numRuns: 200 },
    );
  });
});

describe("slowSteps (H336)", () => {
  it("names each step above its target", () => {
    expect(slowSteps({ claim: 1, grant: 1, start: 1, release: 1 }, CANARY_TARGETS_MS)).toEqual([]);
    expect(slowSteps({ claim: CANARY_TARGETS_MS.claim + 1, grant: CANARY_TARGETS_MS.grant }, CANARY_TARGETS_MS)).toEqual(["claim"]);
  });
});

describe("the reports of a store with a canary (H336)", () => {
  it("leaves the leases of the canary out of the replays", () => {
    const store = new Store(":memory:");
    for (const [id, holder, mb] of [["work", "work", 100], ["canary", CANARY_HOLDER, CANARY_MB]] as const) store.saveLease(lease({ id, holder, amounts: { memory: mb }, state: "released", endedAt: NOW + 1000 }));
    expect(store.poolLeases(0, NOW + 10_000).map((each) => each.id)).toEqual(["work"]);
    store.close();
  });
});
