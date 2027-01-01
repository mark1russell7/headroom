import { random } from "@mark1russell7/rigor-generators";
import type { PoolGate, PoolHistory, PoolLease, PoolMemorySample } from "@headroom/core";
import { describe, expect, it } from "vitest";
import { dayFolds, poolReport, poolReportLines, poolVerdict, poolVerdicts } from "./pool-report.ts";

// The gate of the grant policy on the measured use. The jobs of this history reach their peak early and hold it, as a
// test run does. A share of the leases has a measured curve.

const MINUTE = 60_000;
const FOLD_MS = 6 * 60 * MINUTE;
const FOLDS = 3;
const START = 1_800_000_000_000;
const folds = Array.from({ length: FOLDS + 1 }, (_, index) => START + index * FOLD_MS);

/** A seeded history in which each lease with `draw < measured` has the curve of its use. The computer has `totalMb` of memory. */
function history(seed: string, measured: number, totalMb = 32_000): PoolHistory {
  const draw = random(seed);
  const leases: PoolLease[] = [];
  for (let at = START, index = 0; at < START + FOLDS * FOLD_MS; at += draw.range(0.5, 2.5) * MINUTE, index += 1) {
    const amountMb = 3000;
    const peakMb = Math.round(amountMb * draw.range(0.25, 0.6));
    const curve = Array.from({ length: 5 }, (_, minute) => ({ afterMs: minute * MINUTE, mb: peakMb }));
    const has = draw.range(0, 1) < measured;
    const lease = { id: `l${index}`, job: "vitest run", kind: "test", amountMb, peakMb, priority: 0, loanMs: null, requestedAt: at, grantedAt: at };
    leases.push({ ...lease, endedAt: at + draw.range(5, 25) * MINUTE, curve: has ? curve : undefined });
  }
  const memory: PoolMemorySample[] = [];
  for (let at = START; at < START + FOLDS * FOLD_MS; at += MINUTE) {
    let used = 0;
    for (const lease of leases) if (lease.grantedAt <= at && at < lease.endedAt) used += lease.peakMb ?? 0;
    memory.push({ at, totalMb, availableMb: totalMb - 6000 - used });
  }
  return { leases, memory };
}

describe("the report of the grant policy with the measured use", () => {
  it("lets the measured gate decide when the measures cover the run time, and shows its flip", () => {
    const report = poolReport(history("report-measured", 1), { folds, reserveMb: 2048, runs: 200 });
    expect(report.measuredShare).toBe(1);
    expect(report.measured).toBe(true);
    expect(report.gates.map((gate) => [gate.ramp, gate.measured])).toEqual([[0, false], [1, false], [0, true]]);
    // The verdict and the flip are those of the measured gate alone.
    expect(report.passed).toBe(report.gates[2]?.passed);
    expect(report.flipFailed).toBe(report.flips[2]?.passed === false);
    // The jobs of this history wait, so the gate has something to compare.
    expect(report.gates[2]?.holds.waitP90Min).toBeGreaterThan(0);
    expect(report.passed).not.toBeNull();
    const lines = poolReportLines(report).join("\n");
    expect(lines).not.toContain("no verdict");
    expect(lines).toContain("Pooled, the measured use: ");
    expect(lines).toContain("The measured use covers 100% of the run time of the leases, so its gate decides.");
  }, 60_000);

  it("gives no verdict on the policy for a window with no wait, because its gate and its flip cannot tell anything", () => {
    const report = poolReport(history("report-idle", 1, 400_000), { folds, reserveMb: 2048, runs: 50 });
    expect(report.gates[2]?.holds).toMatchObject({ waitP90Min: 0, risk: 0 });
    // The gate of each policy fails, because a wait of 0 cannot go down. The flip fails for the same reason.
    expect(report.gates[2]?.passed).toBe(false);
    expect(report).toMatchObject({ measured: true, passed: null, flipFailed: null });
    const last = poolReportLines(report).at(-1);
    expect(last).toContain("no verdict");
    expect(last).not.toContain("as it must");
    // The line of each gate agrees with the last line.
    expect(poolReportLines(report).filter((line) => line.includes(", the measured use: ")).map((line) => line.split(": ")[1])).toEqual(["no verdict", "no verdict"]);

    // Another gate with the facts that decide: its p90 of the waits under the holds, and its risk.
    const gate = (waitP90Min: number, riskHeld: boolean, passed = false): PoolGate => {
      const base = report.gates[2] as PoolGate;
      return { ...base, holds: { ...base.holds, waitP90Min }, riskHeld, passed };
    };
    // Only a gate that failed decides, so one model with no wait is enough for no verdict.
    expect(poolVerdict([gate(0, true), gate(3, true, true)])).toBeNull();
    expect(poolVerdict([gate(3, true, true)])).toBe(true);
    // A risk that goes up, and a wait that stays, are a verdict.
    expect(poolVerdict([gate(0, false)])).toBe(false);
    expect(poolVerdict([gate(0, true), gate(3, true)])).toBe(false);
    // A policy that makes a wait from no wait is worse, and not a case with no verdict.
    const idle = gate(0, true);
    expect(poolVerdict([{ ...idle, policy: { ...idle.policy, waitP90Min: 5 } }])).toBe(false);
    // It is also worse when the longer waits are below the 10 % tail, or when more jobs do not start.
    expect(poolVerdict([{ ...idle, waitChange: { ...idle.waitChange, high: 2 } }])).toBe(false);
    expect(poolVerdict([{ ...idle, policy: { ...idle.policy, notStarted: idle.holds.notStarted + 0.01 } }])).toBe(false);
    // The flip has its own verdict: with no wait, a flip that raises the risk still shows that the gate sees it.
    expect(poolVerdicts([gate(0, true)], [gate(0, false)])).toEqual({ passed: null, flipFailed: true });
    expect(poolVerdicts([gate(3, true, true)], [gate(0, true)])).toEqual({ passed: true, flipFailed: null });
    const seen = poolReportLines({ ...report, flipFailed: true }).at(-1);
    expect(seen).toContain("Gate: no verdict");
    expect(seen).toContain("as it must");
  }, 60_000);

  it("lets the two models decide when the measures cover only a part of the run time", () => {
    const report = poolReport(history("report-part", 0.5), { folds, reserveMb: 2048, runs: 50 });
    expect(report.measuredShare).toBeGreaterThan(0.3);
    expect(report.measuredShare).toBeLessThan(0.7);
    expect(report.measured).toBe(false);
    expect(report.gates).toHaveLength(3);
    expect(report.passed).toBe(report.gates.slice(0, 2).every((gate) => gate.passed));
    expect(poolReportLines(report).join("\n")).toContain("so the gates of the two models decide.");
  }, 60_000);

  it("runs only the two models for a history with no measure", () => {
    const report = poolReport(history("report-none", 0), { folds, reserveMb: 2048, runs: 50 });
    expect(report.gates.map((gate) => gate.measured)).toEqual([false, false]);
    expect(poolReportLines(report).join("\n")).toContain("The measured use covers 0% of the run time");
  }, 60_000);
});

const HOUR = 3_600_000;
const at = (text: string): number => Date.parse(text);

describe("the folds of the pool report", () => {
  it("starts each day at the midnight of the zone, and not of the computer", () => {
    const until = at("2026-12-12T15:00:00Z");
    expect(dayFolds(until, 2, "UTC")).toEqual([at("2026-12-11T00:00:00Z"), at("2026-12-12T00:00:00Z"), until]);
    expect(dayFolds(until, 2, "Asia/Tokyo")).toEqual([at("2026-12-10T15:00:00Z"), at("2026-12-11T15:00:00Z"), until]);
    expect(dayFolds(until, 1, "America/New_York")).toEqual([at("2026-12-12T05:00:00Z"), until]);
  });

  it("gives a day of 25 hours and a day of 23 hours at the changes of the clock", () => {
    const back = dayFolds(at("2026-10-26T12:00:00Z"), 3, "Europe/Zurich");
    expect((back[2] ?? 0) - (back[1] ?? 0)).toBe(25 * HOUR);
    const forward = dayFolds(at("2026-03-30T12:00:00Z"), 3, "Europe/Zurich");
    expect((forward[2] ?? 0) - (forward[1] ?? 0)).toBe(23 * HOUR);
  });

  it("starts a day with no midnight at its first instant", () => {
    // In Beirut, the clock of 2026-03-29 went from 00:00 to 01:00.
    expect(dayFolds(at("2026-03-29T12:00:00Z"), 1, "Asia/Beirut")[0]).toBe(at("2026-03-28T22:00:00Z"));
  });

  it("does not give an empty day when the window ends at a midnight of the zone", () => {
    const until = at("2026-12-11T23:00:00Z");
    expect(dayFolds(until, 1, "Europe/Zurich")).toEqual([until - 24 * HOUR, until]);
  });

  it("refuses a name that is not a time zone", () => {
    expect(() => dayFolds(0, 1, "Mars/Base")).toThrow(/not a time zone/);
  });
});
