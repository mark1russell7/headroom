import { random } from "@mark1russell7/rigor-generators";
import { describe, expect, it } from "vitest";
import { Broker, type BrokerOptions, type Capacity, type Lease } from "./broker.ts";
import { Store } from "./store.ts";

// h305: on 12-12 at 06:28Z three worker sessions held leases of 1000 MB and used about 430 MB each. Their inner jobs (an
// install of 1800 MB and two typechecks of 1000 MB) waited, because the free room was -992 MB. The rule of h290 added the
// free room to the unused hold of the parent, so the free room below 0 cancelled the 570 MB of each parent. No inner job
// started, and each worker waited for its job: a cycle of waits. These tests hold the two parts of the fix: the room of an
// inner lease is the unused hold of its parent plus the free room above 0, and a claim holds the room of the inner jobs.

const MINUTE = 60_000;
const cap = (availableMb: number, pools: Record<string, number> = {}): Capacity => ({ totalMb: 32_000, availableMb, pools });
/** The available memory of 06:28Z: free = 1718 - 1000 (reserve) - 3 x 570 (the unused holds of the parents) = -992. */
const AVAILABLE_0628 = 1718;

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

/** The use of 06:28Z: each worker session uses 430 MB of its 1000 MB, and an inner job uses nothing yet. */
const use0628 = (lease: Lease): number => (lease.job.startsWith("claude") ? 430 : 0);

describe("the room of an inner lease (h305 part 1)", () => {
  it("is the unused hold of its parent when the free room is below 0, so the free room does not cancel the hold", () => {
    const { broker: b } = broker({ use: use0628 });
    const workers = [0, 1, 2].map((i) => b.request({ holder: `worker-${i}`, job: `claude-${i}`, amounts: { memory: 1000 }, pid: 10 + i }));
    b.tick(cap(8000));
    b.tick(cap(AVAILABLE_0628));
    expect(b.free(cap(AVAILABLE_0628))["memory"]).toBe(-992);
    const parent = workers[0] as Lease;
    const inner = b.request({ holder: parent.holder, job: "vitest related", amounts: { memory: 500 }, pid: 20, parent: parent.id });
    const stranger = b.request({ holder: "x", job: "vitest related", amounts: { memory: 500 }, pid: 21 });
    b.tick(cap(AVAILABLE_0628));
    // Before h305 the room was -992 + 570 = -422, and the inner lease waited.
    expect(b.get(inner.id)).toMatchObject({ state: "granted", parent: parent.id });
    expect(b.get(stranger.id)?.state).toBe("waiting");
    // The part of the parent adds no new promise: the free room does not change.
    expect(b.free(cap(AVAILABLE_0628))["memory"]).toBe(-992);
  });

  it("takes the unused hold of its parent first and the rest from the free room above 0, and waits when the two are too small", () => {
    const { broker: b } = broker({ use: use0628 });
    const worker = b.request({ holder: "w", job: "claude", amounts: { memory: 1000 }, pid: 10 });
    b.tick(cap(8000));
    // Free: 2000 - 1000 - 570 = 430. The inner lease of 700 takes 570 from the parent and 130 from the free room.
    const first = b.request({ holder: "w", job: "build", amounts: { memory: 700 }, pid: 11, parent: worker.id });
    b.tick(cap(2000));
    expect(b.get(first.id)?.state).toBe("granted");
    expect(b.free(cap(2000))["memory"]).toBe(300);
    // At a free room of -200, a second parent gives its 570, and an inner lease of 600 does not fit in it.
    const other = b.request({ holder: "v", job: "claude-2", amounts: { memory: 1000 }, pid: 12 });
    b.tick(cap(8000));
    expect(b.get(other.id)?.state).toBe("granted");
    expect(b.free(cap(2070))["memory"]).toBe(-200);
    const big = b.request({ holder: "v", job: "test", amounts: { memory: 600 }, pid: 13, parent: other.id });
    b.tick(cap(2070));
    expect(b.get(big.id)).toMatchObject({ state: "waiting", reason: "waits for memory: needs 600, 570 free" });
    const small = b.request({ holder: "v", job: "lint", amounts: { memory: 570 }, pid: 14, parent: other.id });
    b.tick(cap(2070));
    expect(b.get(small.id)?.state).toBe("granted");
    expect(b.free(cap(2070))["memory"]).toBe(-200);
  });
});

describe("the claim of a lease (h305 part 2)", () => {
  it("starts the lease only when the claim fits, and holds the claim", () => {
    const { broker: b } = broker({ use: use0628 });
    const worker = b.request({ holder: "w", job: "claude", amounts: { memory: 1000 }, pid: 10, claim: 2500 });
    expect(worker.claim).toBe(2500);
    b.tick(cap(3000));
    // Free 2000: the amount fits, the claim does not.
    expect(b.get(worker.id)).toMatchObject({ state: "waiting", reason: "waits for memory: needs 2500, 2000 free" });
    b.tick(cap(4000));
    expect(b.get(worker.id)?.state).toBe("granted");
    // The lease holds its claim less its use: 4000 - 1000 - (2500 - 430) = 930.
    expect(b.free(cap(4000))["memory"]).toBe(930);
  });

  it("refuses a claim that is not a number of MB above 0, and cancels a claim above the capacity", () => {
    const { broker: b } = broker();
    for (const claim of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() => b.request({ holder: "w", job: "claude", amounts: { memory: 1000 }, pid: 10, claim })).toThrow(RangeError);
    }
    const huge = b.request({ holder: "w", job: "claude", amounts: { memory: 1000 }, pid: 10, claim: 40_000 });
    b.tick(cap(8000));
    expect(b.get(huge.id)?.state).toBe("cancelled");
  });

  it("holds the claim after a long run, and lends no part of it to a loan", () => {
    const { broker: b, advance } = broker({ use: use0628 });
    const worker = b.request({ holder: "w", job: "claude", amounts: { memory: 1000 }, pid: 10, claim: 3000 });
    b.tick(cap(10_000));
    for (let minute = 0; minute <= 35; minute += 5) {
      advance(5 * MINUTE);
      b.renew(worker.id);
      b.tick(cap(10_000));
    }
    // After 30 minutes a lease with no claim holds 430 x 1.25 (H187). The lease with a claim still holds 3000.
    expect(b.free(cap(4500))["memory"]).toBe(4500 - 1000 - (3000 - 430));
    const borrower = b.request({ holder: "x", job: "build", amounts: { memory: 1500 }, pid: 11, loanMs: MINUTE });
    b.tick(cap(4500));
    expect(b.get(borrower.id)?.state).toBe("waiting");
    expect(b.get(borrower.id)?.loan).toBeUndefined();
    const inner = b.request({ holder: "w", job: "install", amounts: { memory: 2500 }, pid: 12, parent: worker.id });
    b.tick(cap(4500));
    expect(b.get(inner.id)?.state).toBe("granted");
  });

  it("keeps the claim of a lease in the store, so a restart keeps it", () => {
    const { broker: b } = broker();
    const lease = b.request({ holder: "w", job: "claude", amounts: { memory: 1000 }, pid: 10, claim: 2300 });
    const store = new Store(":memory:");
    store.saveLease(lease);
    expect(store.lease(lease.id)?.claim).toBe(2300);
    const plain = b.request({ holder: "w", job: "claude", amounts: { memory: 1000 }, pid: 11 });
    store.saveLease(plain);
    expect(store.lease(plain.id)).not.toHaveProperty("claim");
    store.close();
  });
});

describe("the state of 06:28Z on 12-12 (h305 gate)", () => {
  it("starts each inner job inside the claim of its parent at a free room of -992 MB, and each lease then ends", () => {
    const { broker: b } = broker({ use: use0628 });
    // The worker sessions claim the room of their jobs: an install of 1800 MB, and a typecheck of 1000 MB each.
    const a = b.request({ holder: "worker-a", job: "claude-a", amounts: { memory: 1000 }, pid: 10, claim: 2300 });
    const bw = b.request({ holder: "worker-b", job: "claude-b", amounts: { memory: 1000 }, pid: 11, claim: 1500 });
    const c = b.request({ holder: "worker-c", job: "claude-c", amounts: { memory: 1000 }, pid: 12, claim: 1500 });
    b.tick(cap(8000));
    for (const worker of [a, bw, c]) expect(b.get(worker.id)?.state).toBe("granted");
    // Other processes take the memory. The rule of h290 with no claim gives the free room of 06:28Z.
    const install = b.request({ holder: "worker-a", job: "pnpm install", amounts: { memory: 1800 }, pid: 20, parent: a.id });
    const typecheckB = b.request({ holder: "worker-b", job: "tsc --noEmit", amounts: { memory: 1000 }, pid: 21, parent: bw.id });
    const typecheckC = b.request({ holder: "worker-c", job: "tsc --noEmit", amounts: { memory: 1000 }, pid: 22, parent: c.id });
    const stranger = b.request({ holder: "x", job: "vitest", amounts: { memory: 300 }, pid: 23 });
    b.tick(cap(AVAILABLE_0628));
    // Before h305 the parents held 1000 each, and each inner job waited: no inner job started.
    for (const inner of [install, typecheckB, typecheckC]) expect(b.get(inner.id)?.state, inner.job).toBe("granted");
    expect(b.get(stranger.id)?.state).toBe("waiting");
    expect(b.innerWaits()).toEqual({ waiting: 0, oldestMs: null });
    // The inner jobs end, then the workers end. The memory comes back, and the stranger starts and ends.
    for (const lease of [install, typecheckB, typecheckC, a, bw, c]) expect(b.release(lease.id)?.state).toBe("released");
    b.tick(cap(AVAILABLE_0628 + 3000));
    expect(b.release(stranger.id)?.state).toBe("released");
    expect(b.leases().every((lease) => lease.state === "released")).toBe(true);
  });

  it("with no claims, starts no inner job of 06:28Z: the unused hold of 570 MB is too small for each one", () => {
    const { broker: b, advance } = broker({ use: use0628 });
    const workers = ["a", "b", "c"].map((name, i) => b.request({ holder: `worker-${name}`, job: `claude-${name}`, amounts: { memory: 1000 }, pid: 10 + i }));
    b.tick(cap(8000));
    const amounts = [1800, 1000, 1000];
    const inners = workers.map((worker, i) => b.request({ holder: worker.holder, job: `inner-${i}`, amounts: { memory: amounts[i] ?? 0 }, pid: 20 + i, parent: worker.id }));
    b.tick(cap(AVAILABLE_0628));
    advance(MINUTE);
    for (const inner of inners) expect(b.get(inner.id)?.state).toBe("waiting");
    expect(b.innerWaits()).toEqual({ waiting: 3, oldestMs: MINUTE });
  });
});

describe("liveness of the claims (h305)", () => {
  it("starts each inner job inside a claim at its request, and ends each lease, for 300 seeded machines", () => {
    for (let seed = 0; seed < 300; seed++) {
      const draw = random(`h305-claims-${seed}`);
      const used = new Map<string, number>();
      const { broker: b, advance } = broker({ use: (lease) => used.get(lease.id) ?? 0 });
      // The outer leases: each claims more than its amount, and uses a part of its amount.
      const outers: Lease[] = [];
      let claims = 0;
      for (let i = 0; i < draw.int(1, 4); i++) {
        const amount = draw.int(200, 1500);
        const claim = amount + draw.int(0, 3000);
        const outer = b.request({ holder: `w${i}`, job: `claude-${i}`, amounts: { memory: amount }, pid: 100 + i, claim });
        used.set(outer.id, draw.int(0, amount));
        outers.push(outer);
        claims += claim;
      }
      b.tick(cap(1000 + claims));
      for (const outer of outers) expect(b.get(outer.id)?.state, `seed ${seed}`).toBe("granted");
      // Other processes take memory: the free room can go far below 0. Leases with no parent wait in the queue.
      const available = draw.int(500, 1000 + claims);
      const strangers: Lease[] = [];
      for (let i = 0; i < draw.int(0, 3); i++) strangers.push(b.request({ holder: "x", job: `other-${i}`, amounts: { memory: draw.int(50, 3000) }, pid: 200 + i }));
      // The inner jobs come in rounds. Each round starts inner jobs that fit in the unused claim of their parent, and ends some.
      const slack = new Map(outers.map((outer) => [outer.id, (outer.claim ?? 0) - (used.get(outer.id) ?? 0)]));
      const running: Lease[] = [];
      for (let round = 0; round < draw.int(1, 6); round++) {
        for (let i = 0; i < draw.int(0, 3); i++) {
          const parent = outers[draw.int(0, outers.length - 1)] as Lease;
          const left = slack.get(parent.id) ?? 0;
          if (left <= 0) continue;
          const amount = draw.int(1, left);
          slack.set(parent.id, left - amount);
          const inner = b.request({ holder: parent.holder, job: `inner-${round}-${i}`, amounts: { memory: amount }, pid: 300 + round * 10 + i, parent: parent.id });
          used.set(inner.id, draw.int(0, amount));
          running.push(inner);
        }
        advance(draw.int(1, 5) * MINUTE);
        for (const lease of [...outers, ...running]) b.renew(lease.id);
        b.tick(cap(available));
        // An inner job inside the claim of its parent never waits.
        for (const inner of running) expect(b.get(inner.id)?.state, `seed ${seed} round ${round}`).toBe("granted");
        expect(b.innerWaits().waiting, `seed ${seed}`).toBe(0);
        for (let i = running.length - 1; i >= 0; i--) {
          if (draw.int(0, 1) === 0) continue;
          const [ended] = running.splice(i, 1) as [Lease];
          expect(b.release(ended.id)?.state, `seed ${seed}`).toBe("released");
          slack.set(ended.parent ?? "", (slack.get(ended.parent ?? "") ?? 0) + (ended.amounts["memory"] ?? 0));
        }
      }
      // Each job ends. The memory comes back, and each stranger starts and ends.
      for (const lease of [...running, ...outers]) expect(b.release(lease.id)?.state, `seed ${seed}`).toBe("released");
      for (const stranger of strangers) {
        advance(MINUTE);
        b.renew(stranger.id);
        b.tick(cap(32_000));
        expect(b.get(stranger.id)?.state, `seed ${seed}`).toBe("granted");
        b.release(stranger.id);
      }
      expect(b.leases().every((lease) => lease.state === "released"), `seed ${seed}`).toBe(true);
    }
  });
});
