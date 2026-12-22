import { random } from "@mark1russell7/rigor-generators";
import type { PoolHistory, PoolLease, PoolMemorySample } from "@headroom/core";
import { describe, expect, it } from "vitest";
import { dayFolds, poolReport, poolReportLines } from "./pool-report.ts";

// The gate of the grant policy on the measured use. The jobs of this history reach their peak early and hold it, as a
// test run does. A share of the leases has a measured curve.

const MINUTE = 60_000;
const FOLD_MS = 6 * 60 * MINUTE;
const FOLDS = 3;
const START = 1_800_000_000_000;
const folds = Array.from({ length: FOLDS + 1 }, (_, index) => START + index * FOLD_MS);

/** A seeded history in which each lease with `draw < measured` has the curve of its use. */
function history(seed: string, measured: number): PoolHistory {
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
    memory.push({ at, totalMb: 32_000, availableMb: 26_000 - used });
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
    const lines = poolReportLines(report).join("\n");
    expect(lines).toContain("Pooled, the measured use: ");
    expect(lines).toContain("The measured use covers 100% of the run time of the leases, so its gate decides.");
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
