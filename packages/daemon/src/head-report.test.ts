import type { PoolHistory, PoolLease } from "@headroom/core";
import { describe, expect, it } from "vitest";
import { headReport, headReportLines } from "./head-report.ts";

const HOUR = 3_600_000;
const MINUTE = 60_000;

/** This function makes a lease that asked and started at a minute of the hour. */
function lease(id: string, minute: number, runMinutes: number, amountMb: number): PoolLease {
  return { id, job: id, kind: null, amountMb, peakMb: amountMb / 2, priority: 0, loanMs: null, requestedAt: minute * MINUTE, grantedAt: minute * MINUTE, endedAt: (minute + runMinutes) * MINUTE, runMs: runMinutes * MINUTE };
}

/**
 * This function makes the history of one hour with a large request behind small jobs. A stream of small jobs of 9
 * minutes arrives each minute, so with the old head wait the large request waits behind them for 10 minutes.
 */
function history(): PoolHistory {
  const small = Array.from({ length: 50 }, (_, index) => lease(`small-${index}`, index, 9, 900));
  return { leases: [...small, lease("large", 5, 5, 12_000)], memory: Array.from({ length: 60 }, (_, index) => ({ at: index * MINUTE, totalMb: 16_000, availableMb: 11_000 })) };
}

describe("the report of the head wait (h318)", () => {
  it("gives the hour with its waits at each head wait, and a gate for each head wait", () => {
    const report = headReport(history(), 0, HOUR, 1024);
    expect(report).toMatchObject({ hours: 1, leases: 51, headWaitMs: MINUTE });
    expect(report.rows.map((row) => row.cells.map((cell) => cell.headWaitMs / MINUTE))).toEqual([[0, 1, 2, 5, 10]]);
    // The large request starts sooner with a shorter head wait.
    const cells = report.rows[0]?.cells ?? [];
    expect(cells[1]?.largestMs).toBeLessThan(cells[4]?.largestMs ?? 0);
    expect(report.gates.map((gate) => gate.headWaitMs / MINUTE)).toEqual([0, 1, 2, 5]);
    expect(report.passed).toBe(report.gates[1]?.passed);
    expect(report.flip.starvationRises.map((rise) => rise.measure)).toContain("largestMs");
    const lines = headReportLines(report);
    expect(lines[0]).toBe("headroom report head: 1970-01-01 00:00 to 1970-01-01 01:00 UTC, 1 hours with 51 leases, reserve 1024 MB.");
    expect(lines).toContain("Flip, the old wait against the wait in force: fail, so the gate can fail.");
    expect(lines.at(-1)).toBe(`Gate: ${report.passed === true ? "PASS" : "FAIL"} for the head wait in force, 1.0 min.`);
  }, 30_000);

  it("gives no verdict when no hour has a wait", () => {
    const report = headReport({ leases: [lease("a", 1, 1, 100)], memory: history().memory }, 0, HOUR, 1024);
    expect(report).toMatchObject({ hours: 1, rows: [], passed: null });
    expect(headReportLines(report).at(-1)).toBe("Gate: no read. No hour had a wait of 1 minute in sum in the replay.");
  });
});
