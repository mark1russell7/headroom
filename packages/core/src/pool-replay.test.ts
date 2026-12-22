import { random } from "@mark1russell7/rigor-generators";
import { describe, expect, it } from "vitest";
import { HOLDS_POLICY, POOLED_POLICY } from "./pool.ts";
import { curveAt, measuredShare, poolGate, poolReplay, useAt, type PoolLease, type PoolMemorySample } from "./pool-replay.ts";

// h296: the walk-forward replay gives the leases of a history to the real broker again, under one grant policy. The gate
// holds the gain of the pooled margin: the p90 wait goes down, and the risk of a use over the budget does not go up.

const MINUTE = 60_000;
const FOLD_MS = 6 * 60 * MINUTE;
const FOLDS = 7;
const TOTAL_MB = 32_000;

/**
 * A seeded history: a job each 1.5 minutes on average, with an amount of approximately two times its peak, as the leases of 12-12.
 * The real leases started at their request. The other processes use 6 GB, and more on some folds.
 */
function history(seed: string, ramp: number): { leases: PoolLease[]; memory: PoolMemorySample[]; folds: number[] } {
  const draw = random(seed);
  const start = 1_800_000_000_000;
  const folds = Array.from({ length: FOLDS + 1 }, (_, index) => start + index * FOLD_MS);
  const leases: PoolLease[] = [];
  for (let at = start + draw.range(0, MINUTE), index = 0; at < start + FOLDS * FOLD_MS; at += draw.range(0.5, 2.5) * MINUTE, index += 1) {
    const build = draw.int(0, 2) === 0;
    const amountMb = build ? 2000 : 3000;
    const run = draw.range(5, 25) * MINUTE;
    leases.push({
      id: `l${index}`,
      job: build ? "pnpm build" : "vitest run",
      kind: build ? "build" : "test",
      amountMb,
      peakMb: Math.round(amountMb * (build ? draw.range(0.4, 0.9) : draw.range(0.25, 0.6))),
      priority: 0,
      loanMs: null,
      requestedAt: at,
      grantedAt: at,
      endedAt: at + run,
    });
  }
  const memory: PoolMemorySample[] = [];
  for (let at = start; at < start + FOLDS * FOLD_MS; at += MINUTE) {
    const other = 6000 + 500 * (Math.floor((at - start) / FOLD_MS) % 3);
    let used = 0;
    for (const lease of leases) if (lease.grantedAt <= at && at < lease.endedAt) used += useAt(lease.peakMb ?? 0, ramp, at - lease.grantedAt, lease.endedAt - lease.grantedAt);
    memory.push({ at, totalMb: TOTAL_MB, availableMb: TOTAL_MB - other - used });
  }
  return { leases, memory, folds };
}

describe("the model use of a job (h296)", () => {
  it("gives the peak from the grant at ramp 0, and a straight line to the peak at ramp 1", () => {
    expect(useAt(1000, 0, 0, 10 * MINUTE)).toBe(1000);
    expect(useAt(1000, 1, 0, 10 * MINUTE)).toBe(0);
    expect(useAt(1000, 1, 5 * MINUTE, 10 * MINUTE)).toBe(500);
    expect(useAt(1000, 1, 20 * MINUTE, 10 * MINUTE)).toBe(1000);
    expect(useAt(1000, 0.5, 0, 0)).toBe(1000);
  });
});

describe("the measured use of a job", () => {
  const curve = [
    { afterMs: MINUTE, mb: 100 },
    { afterMs: 2 * MINUTE, mb: 900 },
    { afterMs: 4 * MINUTE, mb: 300 },
  ];

  it("gives a straight line between two points, and the first and the last use outside them", () => {
    expect([0, 1, 1.5, 2, 3, 4, 60].map((minute) => curveAt(curve, minute * MINUTE))).toEqual([100, 100, 500, 900, 600, 300, 300]);
    expect(curveAt([{ afterMs: 0, mb: 7 }], 5)).toBe(7);
    expect(() => curveAt([], 0)).toThrow(RangeError);
  });

  it("tells the part of the run time with a measure", () => {
    const { leases } = history("measured-share", 0);
    const [first, second] = leases;
    if (first === undefined || second === undefined) throw new Error("the history has no leases");
    const run = (lease: PoolLease): number => lease.endedAt - lease.grantedAt;
    expect(measuredShare([])).toBe(0);
    expect(measuredShare([first, second])).toBe(0);
    expect(measuredShare([{ ...first, curve }, { ...second, curve: [] }])).toBeCloseTo(run(first) / (run(first) + run(second)), 9);
  });

  it("replays the measured use and not the peak: a history that used little has less use of the leases in the budget", () => {
    // Each job uses its peak only at one minute, and 100 MB else. The peak model counts the peak for the whole run.
    const { leases, memory, folds: all } = history("measured-replay", 0);
    const folds = all.slice(0, 3);
    const spiky = leases.map((lease) => ({ ...lease, curve: [{ afterMs: 0, mb: 100 }, { afterMs: MINUTE, mb: lease.peakMb ?? 0 }, { afterMs: 2 * MINUTE, mb: 100 }] }));
    const options = { policy: HOLDS_POLICY, ramp: 0, reserveMb: 2048, folds };
    const model = poolReplay(leases, memory, options);
    // A curve changes nothing until the replay asks for it.
    expect(poolReplay(spiky, memory, options)).toEqual(model);
    const measured = poolReplay(spiky, memory, { ...options, measured: true });
    expect(measured.measured).toBe(true);
    // The use of the leases at each minute is the measured use, so its sum is much smaller than with the peaks.
    const total = (run: typeof model): number => run.minutes.reduce((sum, minute) => sum + minute.usedMb, 0);
    expect(total(measured)).toBeLessThan(total(model) * 0.5);
    // The gate refuses to compare a measured run with a run of the model.
    expect(() => poolGate(model, measured, { runs: 10 })).toThrow(RangeError);
  }, 60_000);

  it("gives the same replay when the measured use is the peak from the grant", () => {
    const { leases, memory, folds: all } = history("measured-parity", 0);
    const folds = all.slice(0, 3);
    const flat = leases.map((lease) => ({ ...lease, curve: [{ afterMs: 0, mb: lease.peakMb ?? 0 }] }));
    const options = { policy: HOLDS_POLICY, ramp: 0, reserveMb: 2048, folds };
    expect({ ...poolReplay(flat, memory, { ...options, measured: true }), measured: false }).toEqual(poolReplay(leases, memory, options));
  }, 60_000);
});

describe("the walk-forward replay of the grant policy (h296)", () => {
  it("refuses folds that do not go up and a ramp outside 0 to 1", () => {
    const { leases, memory, folds } = history("h296-replay-shape", 0);
    expect(() => poolReplay(leases, memory, { policy: HOLDS_POLICY, ramp: 0, reserveMb: 2048, folds: [folds[0] ?? 0] })).toThrow(RangeError);
    expect(() => poolReplay(leases, memory, { policy: HOLDS_POLICY, ramp: 0, reserveMb: 2048, folds: [2, 1] })).toThrow(RangeError);
    expect(() => poolReplay(leases, memory, { policy: HOLDS_POLICY, ramp: 2, reserveMb: 2048, folds })).toThrow(RangeError);
  });

  it("trains each fold only on the leases that ended before it, so the first fold has no table and is not scored", () => {
    const { leases, memory, folds } = history("h296-replay-folds", 0);
    const run = poolReplay(leases, memory, { policy: POOLED_POLICY, ramp: 0, reserveMb: 2048, folds });
    expect(run.trained).toEqual([false, true, true, true, true, true, true]);
    // Each lease of the window gets a wait, and each memory sample of the window a row.
    expect(run.waits.length).toBe(leases.length);
    expect(run.minutes.length).toBe(memory.length);
  });

  it("grants as the rule of the holds in the first fold, because the fold has no table", () => {
    const { leases, memory, folds: all } = history("h296-replay-folds", 0);
    // Two folds are enough: the comparison ends at the start of the second fold.
    const folds = all.slice(0, 2);
    const run = poolReplay(leases, memory, { policy: POOLED_POLICY, ramp: 0, reserveMb: 2048, folds });
    // With no table, the pooled policy is the rule of the holds: up to the start of the second fold, the grants are the same.
    // A lease of the first fold that waits into the second fold meets the leases with tables, so its wait can differ.
    // The comparison reads only the first fold, so the replay of the holds stops at the third boundary. A later lease changes no earlier grant.
    const holds = poolReplay(leases, memory, { policy: HOLDS_POLICY, ramp: 0, reserveMb: 2048, folds: folds.slice(0, 3) });
    const requested = new Map(leases.map((lease) => [lease.id, lease.requestedAt]));
    const second = folds[1] ?? 0;
    const first = (waits: typeof run.waits): string[] =>
      waits.filter((wait) => wait.granted && (requested.get(wait.id) ?? 0) + wait.waitMs < second).map((wait) => `${wait.id} ${wait.waitMs}`);
    expect(first(run.waits).length).toBeGreaterThan(100);
    expect(first(run.waits)).toEqual(first(holds.waits));
  });

  it("passes the gate with the pooled margin, and fails it with a margin that is too small", () => {
    // Ramp 0: each job uses its peak from its grant. At ramp 1 the jobs of this history use half as much on average, and
    // their sum stays below the room also with no margin. Thus only ramp 0 can show a margin that is too small.
    const { leases, memory, folds } = history("h296-replay-gate", 0);
    const options = { ramp: 0, reserveMb: 2048, folds };
    const holds = poolReplay(leases, memory, { ...options, policy: HOLDS_POLICY });
    const aa = poolReplay(leases, memory, { ...options, policy: HOLDS_POLICY, tickMs: 14_000 });
    const pooled = poolGate(holds, poolReplay(leases, memory, { ...options, policy: POOLED_POLICY }), { runs: 400, aa });
    expect(pooled.scoredFolds).toEqual([1, 2, 3, 4, 5, 6]);
    expect(pooled.waitDown).toBe(true);
    expect(pooled.policy.waitP90Min).toBeLessThan(pooled.holds.waitP90Min / 2);
    expect(pooled.riskHeld).toBe(true);
    expect(pooled.passed).toBe(true);
    // The flip: the tables at half of each ratio give a margin that is too small, and the risk goes over its floor.
    const flip = poolGate(holds, poolReplay(leases, memory, { ...options, policy: POOLED_POLICY, ratioScale: 0.5 }), { runs: 400, aa });
    expect(flip.riskHeld).toBe(false);
    expect(flip.passed).toBe(false);
  }, 60_000);
});
