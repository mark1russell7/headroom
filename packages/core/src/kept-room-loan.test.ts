import { describe, expect, it } from "vitest";
import { Broker, KEPT_LOAN_WAIT_MS, type Capacity, type Lease } from "./broker.ts";

const RESERVE_MB = 1000;
/** The capacity with the available memory of a sample. */
const at = (availableMb: number): Capacity => ({ totalMb: 20_000, availableMb, pools: {} });

/** This function makes a broker with a worker of 2400 MB that uses 600 MB. `kindPeakMb` is the peak of the kind of the worker. */
function setup(kindPeakMb: number | null) {
  let now = 1_000_000;
  let next = 0;
  const use = new Map<string, number>([["worker", 600]]);
  const broker = new Broker({
    now: () => now,
    newId: () => `l${++next}`,
    isAlive: () => true,
    used: (lease, id) => (id === "memory" ? (use.get(lease.job) ?? 0) : null),
    reserveMb: RESERVE_MB,
    kindPeakOf: (lease) => (lease.kind === "worker" ? kindPeakMb : null),
  });
  const worker = broker.request({ holder: "w", job: "worker", amounts: { memory: 2400 }, pid: 10, kind: "worker" });
  broker.tick(at(12_000));
  // The measures of a lease start at the first tick after its grant.
  broker.tick(at(12_000));
  return { broker, worker, use, advance: (ms: number): void => void (now += ms), now: () => now };
}

const push = { holder: "ci", job: "push", pid: 30, loanMs: 120_000 };
const state = (broker: Broker, lease: Lease): string | undefined => broker.get(lease.id)?.state;

describe("the loan from a young lease of a known kind", () => {
  it("lends the unused part of the hold of the kind, and not of the stated amount", () => {
    // The worker holds 800 x 1.25 = 1000 MB and uses 600 MB. With 1500 MB available, 500 - 400 = 100 MB are free, and 400 MB are lent.
    const { broker, worker } = setup(800);
    expect(broker.holdOf(worker.id, "memory")).toBe(1000);
    const large = broker.request({ ...push, job: "large push", amounts: { memory: 501 } });
    const fits = broker.request({ ...push, amounts: { memory: 500 } });
    broker.tick(at(1500));
    expect(state(broker, large)).toBe("waiting");
    expect(broker.get(fits.id)).toMatchObject({ state: "granted", loan: { amounts: { memory: 400 } } });
    expect(broker.leaseTree()).toMatchObject({ loans: 1, keptLoans: 0 });
  });

  it("lends nothing when the kind has too few runs, and when the use rose above the hold of the kind", () => {
    const unknown = setup(null);
    const first = unknown.broker.request({ ...push, amounts: { memory: 300 } });
    unknown.broker.tick(at(1500));
    expect(state(unknown.broker, first)).toBe("waiting");

    const risen = setup(800);
    risen.use.set("worker", 1100);
    risen.broker.tick(at(12_000));
    risen.use.set("worker", 600);
    risen.broker.tick(at(12_000));
    expect(risen.broker.holdOf(risen.worker.id, "memory")).toBe(2400);
    const second = risen.broker.request({ ...push, amounts: { memory: 300 } });
    risen.broker.tick(at(1500));
    expect(state(risen.broker, second)).toBe("waiting");
  });
});

describe("the loan of the room that a waiting inner job keeps", () => {
  /** The worker asks for an inner job of 3000 MB. With 2400 MB available, 1000 MB are free, and the inner job needs 2600 MB of them. */
  function keeping() {
    const parts = setup(800);
    const inner = parts.broker.request({ holder: "w", job: "inner", amounts: { memory: 3000 }, pid: 20, parent: parts.worker.id });
    parts.broker.tick(at(2400));
    expect(state(parts.broker, inner)).toBe("waiting");
    return { ...parts, inner };
  }

  it("starts a job on a loan in the kept room, and a job with no loan waits for the inner job", () => {
    const { broker } = keeping();
    const plain = broker.request({ holder: "ci", job: "plain", amounts: { memory: 700 }, pid: 31 });
    const loan = broker.request({ ...push, amounts: { memory: 1400 } });
    broker.tick(at(2400));
    expect(broker.get(plain.id)).toMatchObject({ state: "waiting", reason: "waits for the inner job (inner) that keeps the free room" });
    // The loan has the kept 1000 MB and the unused 400 MB of the hold of the worker.
    expect(broker.get(loan.id)).toMatchObject({ state: "granted", loan: { amounts: { memory: 1400 } } });
    expect(broker.leaseTree()).toMatchObject({ loans: 1, keptLoans: 1 });
  });

  it("lends the kept room one time only, and never the reserve", () => {
    const { broker } = keeping();
    const loans = [1, 2, 3].map((n) => broker.request({ ...push, job: `push ${n}`, amounts: { memory: 700 } }));
    broker.tick(at(2400));
    expect(loans.map((each) => state(broker, each))).toEqual(["granted", "granted", "waiting"]);
  });

  it("ends a loan of kept room at its limit while the inner job waits, and keeps the lease when the inner job does not wait", () => {
    for (const waits of [true, false]) {
      const { broker, inner, advance, use } = keeping();
      const loan = broker.request({ ...push, amounts: { memory: 1400 } });
      broker.tick(at(2400));
      expect(broker.get(loan.id)?.loan).toMatchObject({ kept: true });
      use.set("push", 1300);
      if (!waits) broker.release(inner.id);
      advance(push.loanMs);
      // Another program ended, so 700 - 100 = 600 MB are free above the holds. The inner job needs 3000 - 400 = 2600 MB, and it can start without the push.
      broker.tick(at(2900));
      expect(state(broker, loan)).toBe(waits ? "expired" : "granted");
      if (waits) expect(broker.get(loan.id)?.reason).toBe("the loan ended at its time limit, and a waiting inner job needs the free memory (H219)");
      broker.tick(at(4200));
      if (waits) expect(state(broker, inner)).toBe("granted");
    }
  });

  it("gives an inner job its room in the end, also with overlapping loans that have no end", () => {
    const { broker, inner, advance, now, use } = keeping();
    const asked = now();
    const loans: Lease[] = [];
    const granted = (): Lease[] => loans.filter((loan) => state(broker, loan) === "granted");
    // Each push runs for 60 s, and the next one asks 30 s after it. So one push at least runs at each time. With no push, the inner job fits.
    for (let tick = 0; state(broker, inner) === "waiting" && now() - asked < 3 * KEPT_LOAN_WAIT_MS; tick += 1) {
      for (const loan of granted()) if (now() - (broker.get(loan.id)?.grantedAt ?? now()) >= 60_000) broker.release(loan.id);
      if (tick % 6 === 0) {
        const loan = broker.request({ ...push, job: `push ${tick}`, amounts: { memory: 700 } });
        use.set(loan.job, 650);
        loans.push(loan);
      }
      // Another program holds memory at the first tick, so the first push gets its loan before the inner job fits.
      broker.tick(at(tick === 0 ? 2400 : 4200 - 650 * granted().length));
      advance(5000);
    }
    expect(state(broker, inner)).toBe("granted");
    const waited = (broker.get(inner.id)?.grantedAt ?? Number.NaN) - asked;
    expect(waited).toBeGreaterThan(KEPT_LOAN_WAIT_MS - 60_000);
    expect(waited).toBeLessThanOrEqual(KEPT_LOAN_WAIT_MS + 120_000);
  });
});
