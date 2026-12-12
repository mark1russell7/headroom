import { random } from "@mark1russell7/rigor-generators";
import { describe, expect, it } from "vitest";
import { Broker, type Capacity, type Lease } from "./broker.ts";
import { addGrowth, EMPTY_POOL, growthOf, HOLDS_POLICY, isGrantPolicy, policyText, poolMargin, POOLED_POLICY, ratioTable, type GrantPolicy, type RatioTable } from "./pool.ts";

// h296: the holds of the leases were 1.91 times the peaks of their jobs (12-12, 8501 leases in 7 days), because each
// amount has its own margin. One pooled margin for the growth of all the granted leases keeps the same cover with less room.

const uniform = (low: number, high: number, count: number): number[] => Array.from({ length: count }, (_, index) => low + ((high - low) * (index + 0.5)) / count);
const cap = (availableMb: number): Capacity => ({ totalMb: 32_000, availableMb, pools: {} });

describe("the grant policy as data (h296)", () => {
  it("accepts the holds and a pooled level above 0.5 and below 1 only", () => {
    expect(isGrantPolicy(HOLDS_POLICY)).toBe(true);
    expect(isGrantPolicy(POOLED_POLICY)).toBe(true);
    expect(isGrantPolicy({ mode: "pooled", level: 0.5 })).toBe(false);
    expect(isGrantPolicy({ mode: "pooled", level: 1 })).toBe(false);
    expect(isGrantPolicy({ mode: "pooled" })).toBe(false);
    expect(isGrantPolicy({ mode: "sum" })).toBe(false);
    expect(isGrantPolicy(null)).toBe(false);
    expect(policyText(POOLED_POLICY)).toBe("pooled p99");
    expect(policyText(HOLDS_POLICY)).toBe("holds");
  });
});

describe("the table of the peak ratios (h296)", () => {
  it("needs the fewest runs, drops a ratio that is not above 0, and sorts the ratios", () => {
    expect(ratioTable([0.5, 0.6], 3)).toBeNull();
    const table = ratioTable([0.9, Number.NaN, 0.3, 0, -1, 0.6], 3);
    expect(table?.ratios).toEqual([0.3, 0.6, 0.9]);
    expect(table?.tails.map((tail) => tail.n)).toEqual([3, 2, 1, 0]);
  });

  it("gives the growth from the past ratios at or above the ratio of the peak so far", () => {
    const table = ratioTable(uniform(0.4, 0.6, 100)) as RatioTable;
    const fresh = growthOf(1000, 0, table);
    expect(fresh.runs).toBe(100);
    expect(fresh.meanMb).toBeCloseTo(500, 6);
    expect(fresh.sdMb).toBeGreaterThan(50);
    // At a peak so far of 550 MB, only the ratios from 0.55 count: their mean is 0.575.
    const late = growthOf(1000, 550, table);
    expect(late.runs).toBe(25);
    expect(late.meanMb).toBeCloseTo(25, 6);
    expect(late.sdMb).toBeLessThan(fresh.sdMb);
    // A job above each past run has no growth left that the history knows.
    expect(growthOf(1000, 700, table)).toEqual({ meanMb: 0, sdMb: 0, runs: 0 });
  });

  it("gives an expected final peak that does not go down as the peak so far goes up, for 300 seeded tables", () => {
    for (let seed = 0; seed < 300; seed++) {
      const draw = random(`h296-growth-${seed}`);
      const table = ratioTable(Array.from({ length: draw.int(30, 200) }, () => draw.range(0.05, 2)), 30) as RatioTable;
      const hold = draw.int(100, 8000);
      let last = 0;
      for (let peak = 0; peak <= hold * 2.2; peak += hold / 20) {
        const growth = growthOf(hold, peak, table);
        expect(growth.meanMb).toBeGreaterThanOrEqual(0);
        expect(growth.sdMb).toBeGreaterThanOrEqual(0);
        if (growth.runs === 0) continue;
        expect(peak + growth.meanMb).toBeGreaterThanOrEqual(last - 1e-6);
        last = peak + growth.meanMb;
      }
    }
  });
});

describe("the pooled margin (h296)", () => {
  it("is 0 for an empty pool and the sum of the means for a pool with no spread", () => {
    expect(poolMargin(EMPTY_POOL, 0.99)).toBe(0);
    expect(poolMargin(addGrowth(addGrowth(EMPTY_POOL, { meanMb: 100, sdMb: 0, runs: 40 }), { meanMb: 50, sdMb: 0, runs: 40 }), 0.99)).toBe(150);
  });

  it("is at most its cap: the room that the rule of the holds keeps above the part that the pool counts", () => {
    const growth = { meanMb: 500, sdMb: 400, runs: 50 };
    expect(poolMargin(addGrowth(EMPTY_POOL, growth, 600), 0.99)).toBe(600);
    expect(poolMargin(addGrowth(EMPTY_POOL, growth), 0.99)).toBeGreaterThan(1000);
    expect(addGrowth(addGrowth(EMPTY_POOL, growth, 600), growth, -5).capMb).toBe(600);
  });

  it("is at most the sum of the margins of its members, for 300 seeded pools", () => {
    for (let seed = 0; seed < 300; seed++) {
      const draw = random(`h296-pool-${seed}`);
      let pool = EMPTY_POOL;
      let alone = 0;
      for (let member = 0; member < draw.int(1, 12); member++) {
        const growth = { meanMb: draw.range(0, 3000), sdMb: draw.range(0, 1500), runs: 50 };
        pool = addGrowth(pool, growth);
        alone += poolMargin(addGrowth(EMPTY_POOL, growth), 0.99);
      }
      expect(poolMargin(pool, 0.99)).toBeLessThanOrEqual(alone + 1e-6);
    }
  });

  it("covers the sum of the peaks of independent jobs near its level with less room than the holds, for 4000 seeded draws", () => {
    // Eight jobs with peak ratios from one skewed law, and holds of 1.9 times the mean peak, as the leases of 12-12. The
    // margin at p99 from a table of 200 past runs misses 2.05% of the draws: the t bound is a little short for a skewed
    // law and eight members. The test holds the miss under 3 times the nominal 1%.
    const law = (draw: ReturnType<typeof random>): number => 0.2 + draw.range(0, 1) ** 2;
    const draw = random("h296-cover");
    const table = ratioTable(Array.from({ length: 200 }, () => law(draw))) as RatioTable;
    const holds = [500, 1000, 1500, 2000, 2500, 3000, 4000, 6000];
    let pool = EMPTY_POOL;
    for (const hold of holds) pool = addGrowth(pool, growthOf(hold, 0, table), hold);
    const margin = poolMargin(pool, 0.99);
    let over = 0;
    const trials = 4000;
    for (let trial = 0; trial < trials; trial++) if (holds.reduce((sum, hold) => sum + hold * law(draw), 0) > margin) over += 1;
    expect(over / trials).toBeLessThanOrEqual(0.03);
    expect(margin).toBeLessThan(0.9 * holds.reduce((sum, hold) => sum + hold, 0));
  });
});

describe("the broker under the pooled policy (h296)", () => {
  const make = (policy: GrantPolicy = POOLED_POLICY, table: RatioTable | null = ratioTable(uniform(0.2, 0.4, 100))) => {
    let now = 1_000_000;
    let id = 0;
    const used = new Map<string, number>();
    const broker = new Broker({
      now: () => now,
      newId: () => `l${++id}`,
      isAlive: () => true,
      used: (lease: Lease, resource) => (resource === "memory" ? (used.get(lease.id) ?? null) : null),
      reserveMb: 1000,
      grant: policy,
      ratios: () => table,
    });
    return { broker, used, advance: (ms: number) => (now += ms) };
  };

  it("keeps the rule of the holds by default and under the policy of the holds", () => {
    const { broker, used } = make(HOLDS_POLICY);
    expect(new Broker().policy()).toEqual(HOLDS_POLICY);
    const lease = broker.request({ holder: "a", job: "test", amounts: { memory: 4000 }, pid: 1 });
    broker.tick(cap(20_000));
    used.set(lease.id, 1000);
    broker.tick(cap(19_000));
    // 19000 - 1000 reserve - (4000 - 1000) unused hold.
    expect(broker.free(cap(19_000))["memory"]).toBe(15_000);
  });

  it("counts a measured lease at its peak so far and one margin, not at its hold", () => {
    const { broker, used } = make();
    const lease = broker.request({ holder: "a", job: "test", amounts: { memory: 4000 }, pid: 1 });
    broker.tick(cap(20_000));
    // Before its first measure, the lease holds its amount.
    expect(broker.free(cap(20_000))["memory"]).toBe(15_000);
    used.set(lease.id, 1000);
    broker.tick(cap(19_000));
    // The ratio so far is 0.25: the past runs from 0.25 have a mean of 0.325, so the mean growth is 300 MB.
    const view = broker.pool();
    expect(view.members).toBe(1);
    expect(view.meanMb).toBeCloseTo(300, 6);
    expect(view.holdsMb).toBe(3000);
    const free = broker.free(cap(19_000))["memory"] ?? 0;
    expect(free).toBeCloseTo(18_000 - view.marginMb, 6);
    expect(free).toBeGreaterThan(15_000);
    // A dip below the peak so far stays held.
    used.set(lease.id, 600);
    broker.tick(cap(19_400));
    expect(broker.pool().dipsMb).toBe(400);
  });

  it("grants a lease whose growth fits in the margin, and the rule of the holds lets it wait", () => {
    for (const policy of [POOLED_POLICY, HOLDS_POLICY]) {
      const { broker, used } = make(policy);
      const first = broker.request({ holder: "a", job: "test", amounts: { memory: 8000 }, pid: 1 });
      broker.tick(cap(12_000));
      used.set(first.id, 2400);
      broker.tick(cap(9_600));
      const second = broker.request({ holder: "b", job: "test", amounts: { memory: 8000 }, pid: 2 });
      broker.tick(cap(9_600));
      expect(broker.get(second.id)?.state).toBe(policy.mode === "pooled" ? "granted" : "waiting");
    }
  });

  it("never keeps more room than the rule of the holds, for 300 seeded states", () => {
    for (let seed = 0; seed < 300; seed++) {
      const draw = random(`h296-free-${seed}`);
      const table = ratioTable(Array.from({ length: draw.int(30, 120) }, () => draw.range(0.05, 1.6)));
      const pooled = make(POOLED_POLICY, table);
      const holds = make(HOLDS_POLICY, table);
      const available = draw.int(4000, 30_000);
      for (let i = 0; i < draw.int(1, 10); i++) {
        const amounts = { memory: draw.int(100, 4000) };
        const peak = draw.int(0, Math.round((amounts.memory * 3) / 2));
        const now = draw.int(0, peak);
        for (const { broker, used } of [pooled, holds]) {
          const lease = broker.request({ holder: `h${i}`, job: `job-${i}`, amounts, pid: 10 + i });
          broker.tick(cap(100_000));
          used.set(lease.id, peak);
          broker.tick(cap(100_000));
          used.set(lease.id, now);
        }
      }
      pooled.broker.tick(cap(available));
      holds.broker.tick(cap(available));
      const free = pooled.broker.free(cap(available))["memory"] ?? 0;
      expect(free).toBeGreaterThanOrEqual((holds.broker.free(cap(available))["memory"] ?? 0) - 1e-6);
      expect(pooled.broker.pool().marginMb).toBeLessThanOrEqual(pooled.broker.pool().holdsMb - pooled.broker.pool().dipsMb + 1e-6);
      // A request that the rule of the holds grants, the pooled policy grants too.
      const request = { holder: "n", job: "next", amounts: { memory: draw.int(100, 6000) } };
      if (holds.broker.fits(request, cap(available)).fits) expect(pooled.broker.fits(request, cap(available)).fits).toBe(true);
    }
  });

  it("keeps the rule of the holds for a lease with no table", () => {
    const { broker, used } = make(POOLED_POLICY, null);
    const lease = broker.request({ holder: "a", job: "test", amounts: { memory: 4000 }, pid: 1 });
    broker.tick(cap(20_000));
    used.set(lease.id, 1000);
    broker.tick(cap(19_000));
    expect(broker.free(cap(19_000))["memory"]).toBe(15_000);
    expect(broker.pool().members).toBe(0);
  });

  it("counts a lease over its amount at its real use", () => {
    const { broker, used } = make();
    const lease = broker.request({ holder: "a", job: "test", amounts: { memory: 1000 }, pid: 1 });
    broker.tick(cap(20_000));
    used.set(lease.id, 1500);
    broker.tick(cap(18_500));
    // The available memory has the use of 1500 MB. No past run went to 1.5 times its amount, so no growth is left.
    expect(broker.pool()).toMatchObject({ members: 1, marginMb: 0, dipsMb: 0 });
    expect(broker.free(cap(18_500))["memory"]).toBe(17_500);
  });

  it("gives the shadow pool under the policy of the holds, and a dry tick uses the policy of the broker", () => {
    const { broker, used } = make(HOLDS_POLICY);
    const lease = broker.request({ holder: "a", job: "test", amounts: { memory: 8000 }, pid: 1 });
    broker.tick(cap(12_000));
    used.set(lease.id, 2400);
    broker.tick(cap(9_600));
    expect(broker.pool().members).toBe(1);
    expect(broker.fits({ holder: "b", job: "test", amounts: { memory: 8000 } }, cap(9_600)).fits).toBe(false);
    broker.setPolicy(POOLED_POLICY);
    expect(broker.policy()).toEqual(POOLED_POLICY);
    expect(broker.fits({ holder: "b", job: "test", amounts: { memory: 8000 } }, cap(9_600)).fits).toBe(true);
  });
});
