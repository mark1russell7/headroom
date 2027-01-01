import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { START_CAP_SHORT_WAIT_REASON, Store, WAIT_ENDED_REASON, type KeyedLease, type Lease } from "@headroom/core";
import { afterEach, describe, expect, it } from "vitest";
import { foregroundLines, foregroundWaits, leaseReport, leaseReportLines, nearLines, readLeaseReport, replayKey, ruleName, RULE_GRID, WAIT_SPLIT_GATE, waitLines, waitSplit } from "./lease-report.ts";

const MINUTE = 60_000;
const DAY = 86_400_000;
const START = Date.UTC(2026, 10, 10);

/** A lease of a job of before H78, with no key: its request at `at`, a wait of half a minute and a run of 20 seconds. */
function lease(id: string, job: string, at: number, memoryMb: number | null, peakMb: number | null): KeyedLease {
  return { id, holder: "shop", job, state: "released", memoryMb, peakMb, requestedAt: at, grantedAt: at + MINUTE / 2, endedAt: at + MINUTE, exitCode: 0, keyed: null };
}

describe("the foreground runs that did not start", () => {
  it("counts the long waits and the ends by the forecast of each day, with no detached run", () => {
    const ended = (id: string, at: number, waitMs: number, fields: Partial<KeyedLease>): KeyedLease => ({ ...lease(id, "pnpm test", at, 512, null), state: "released", grantedAt: null, endedAt: at + waitMs, exitCode: null, logged: false, ...fields });
    const leases = [
      ended("a", START, 8 * MINUTE, { reason: WAIT_ENDED_REASON }),
      ended("b", START + MINUTE, 90_000, { reason: WAIT_ENDED_REASON }),
      ended("c", START + 2 * MINUTE, 59_999, { reason: WAIT_ENDED_REASON }),
      ended("d", START + DAY, 80, { reason: START_CAP_SHORT_WAIT_REASON }),
      ended("detached", START, 30 * MINUTE, { reason: WAIT_ENDED_REASON, logged: true }),
      ended("cancelled", START, 30 * MINUTE, { reason: "cancelled by shop" }),
      ended("before", START - DAY, 30 * MINUTE, { reason: WAIT_ENDED_REASON }),
      lease("ran", "pnpm test", START, 512, 100),
    ];
    const days = foregroundWaits(leases, START, START + 2 * DAY - 1);
    expect(days).toEqual([
      { day: "2026-11-10", longWaits: 2, minutes: 9.5, atOnce: 0 },
      { day: "2026-11-11", longWaits: 0, minutes: 0, atOnce: 1 },
    ]);
    expect(foregroundLines(days).slice(2)).toEqual([
      "  day         after 60 s or more  minutes of wait  at once, by the forecast",
      "  2026-11-10                   2              9.5                         0",
      "  2026-11-11                   0              0.0                         1",
    ]);
    expect(leaseReport(leases, 1, START + DAY).foreground?.[0]).toEqual(days[0]);
  });
});

describe("leaseReport (H78)", () => {
  it("gives the leases as they ran, the base, the ladder and the rule that the gates choose", () => {
    const leases = [
      // 20 runs of one job: the first asks the default, the others ask 512 MB.
      ...Array.from({ length: 20 }, (_, at) => lease(`t${at}`, "pnpm test", START + at * 2 * MINUTE, at === 0 ? 1024 : 512, 400 + (at % 5) * 10)),
      // New job names of the kind lint: the base has no run of each name, the ladder has the runs of the kind.
      ...Array.from({ length: 10 }, (_, at) => lease(`l${at}`, `h${at}-lint`, START + (60 + at * 2) * MINUTE, 1024, 200)),
      // A lease with no memory request counts in the leases, not in the measures.
      lease("n0", "git fetch", START + 100 * MINUTE, null, 30),
    ];
    const report = leaseReport(leases, 7, START + DAY);
    expect(report.ran.all).toMatchObject({ leases: 31, measured: 30, keyedShare: 0, keyedMeasuredShare: null });
    expect(report.ran.all.defaultShare).toBeCloseTo(11 / 30, 6);
    expect(report.ran.all.waitP90Min).toBe(0.5);
    expect(Object.keys(report.ran.byKind)).toEqual(["test", "lint", "git"]);
    // The base: the first run of each name asks the default.
    expect(report.base.measures).toMatchObject({ leases: 30, defaultShare: 11 / 30, kindShare: 0 });
    // The ladder: only the first run of each kind asks the default.
    expect(report.current.measures).toMatchObject({ leases: 30, defaultShare: 2 / 30, measuredShare: 19 / 30, kindShare: 9 / 30 });
    expect(Object.keys(report.byRung)).toEqual(["job", "kind", "none"]);
    expect(Object.keys(report.byKind)).toEqual(["test", "lint"]);
    expect(report.grid).toHaveLength(RULE_GRID.length);
    // 30 leases are too few for the over gate: the upper end of the 95% interval of 0 of 30 is 11%.
    expect(report.chosen).toBeNull();
  });

  it("compares the rule with the one where each past run counts, and gives the memory that no job used", () => {
    const failed = (id: string, at: number): KeyedLease => ({ ...lease(id, "pnpm typecheck", at, 1024, 60), exitCode: 2, endedAt: at + 30_000 + 1000 });
    const leases = [
      ...Array.from({ length: 2 }, (_, at) => lease(`g${at}`, "pnpm typecheck", START + at * 10 * MINUTE, 1024, 500)),
      ...Array.from({ length: 20 }, (_, at) => failed(`f${at}`, START + (30 + at) * MINUTE)),
      lease("last", "pnpm typecheck", START + 100 * MINUTE, 1024, 500),
    ];
    const report = leaseReport(leases, 7, START + DAY);
    expect(report.previous?.measures).toMatchObject({ leases: 23, overShare: 1 / 23 });
    expect(report.current.measures).toMatchObject({ leases: 23, overShare: 0 });
    expect(report.current.measures?.unusedGb).toBeGreaterThan(0);
    expect(report.current.measures?.unusedGbHours).toBeGreaterThan(0);
    const lines = leaseReportLines(report);
    expect(lines.some((line) => line.startsWith("  ladder, p90×1.1+128MB, each past run counts"))).toBe(true);
    expect(lines.some((line) => line.includes("unused GB  unused GB h"))).toBe(true);
  });

  it("gives the text of the report, with no read for the empty measures", () => {
    const lines = leaseReportLines(leaseReport([lease("a", "pnpm install", START, 1024, 600)], 1, START + DAY));
    expect(lines[0]).toBe("headroom report leases: the 1 day from 2026-11-10 00:00 to 2026-11-11 00:00 UTC, 1 lease, 1 with a memory request and a peak, 0.0% with a key.");
    expect(lines.some((line) => line.startsWith("  base: rung job, p90×1.25"))).toBe(true);
    expect(lines).toContain("  install wait p90 as the leases ran: 0.50 min");
  });

  it("names the rules of the grid, and takes the kind of a lease of before H78 from its job text", () => {
    expect(ruleName({ quantile: 0.9, factor: 1.1, spread: 0, addMb: 128, floorMb: 256, stepMb: 64 })).toBe("p90×1.1+128MB");
    expect(ruleName({ quantile: 1, factor: 1, spread: 1, addMb: 0, floorMb: 128, stepMb: 64 })).toBe("max+1sd floor128");
    expect(replayKey(lease("a", "pnpm --filter x typecheck", 0, 512, 300))).toEqual({
      kind: "typecheck",
      repo: null,
      lock: null,
      filter: "x",
      warm: null,
      packages: null,
      command: "pnpm --filter x typecheck",
    });
  });
});

describe("readLeaseReport (H78)", () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  it("reads a store read-only", () => {
    const dir = mkdtempSync(join(tmpdir(), "headroom-report-"));
    dirs.push(dir);
    const path = join(dir, "headroom.db");
    const store = new Store(path);
    const saved: Lease = {
      id: "a",
      holder: "shop",
      job: "pnpm test",
      amounts: { memory: 512 },
      priority: 0,
      pid: null,
      ttlMs: MINUTE,
      state: "released",
      requestedAt: START,
      grantedAt: START,
      endedAt: START + MINUTE,
      heartbeatAt: 0,
      reason: null,
      peakMb: 400,
      exitCode: 0,
    };
    store.saveLease(saved);
    store.close();
    expect(readLeaseReport(path, 7, START + DAY).ran.all).toMatchObject({ leases: 1, measured: 1, ratio: 512 / 400 });
  });
});

describe("the intervals of the predictions", () => {
  it("gives the share of the peaks in their intervals, or no read with too few runs", () => {
    // 60 runs of one job with the peaks 401 to 419 MB in turn. Then one run is far above them.
    const runs = Array.from({ length: 60 }, (_, at) => lease(`l${at}`, "pnpm test", START + at * 10 * MINUTE, 1000, at === 59 ? 2000 : 401 + (at % 19)));
    const report = leaseReport(runs, 7, START + DAY);
    // The first 19 leases have fewer than 19 past runs, so their intervals state less than the level.
    expect(report.intervals).toMatchObject({ leases: 41, aboveShare: 1 / 41 });
    expect(leaseReportLines(report).filter((line) => line.includes("The intervals of the predictions"))).toEqual([expect.stringMatching(/of 41 leases, and they state 9\d\.\d%\. 2\.4% of the peaks were above them\.$/)]);
    expect(leaseReportLines(leaseReport(runs.slice(0, 3), 7, START + DAY)).join("\n")).toContain("The intervals of the predictions: no read");
  });
});

describe("The floor section of the report (H215)", () => {
  const key = { kind: "build" as const, repo: "visuals", lock: "0123456789abcdef", filter: ".", warm: true, packages: 400, command: "pnpm -s build" };
  /** A keyed lease of the bundle build: its request at `at`, a run of half a minute. */
  const keyed = (id: string, at: number, memoryMb: number, peakMb: number, more: { predictedMb?: number; belowPeak?: string } = {}): KeyedLease => ({
    ...lease(id, "visuals bundle", at, memoryMb, peakMb),
    holder: "visuals",
    keyed: { key, predictedMb: more.predictedMb ?? null, rung: "key", runs: 1, predictedMs: null, runFrom: null, floorMb: null, belowPeak: more.belowPeak ?? null },
  });

  it("counts the leases below the floor of the last run of the same command, and their peak over their amount", () => {
    const leases = [
      keyed("a", START, 900, 803),
      // The case of H215: 500 MB after a run of 803 MB, and a peak of 790 MB.
      keyed("b", START + 10 * MINUTE, 500, 790),
      // At the floor of the run b: 790 × 1.1 = 869.
      keyed("c", START + 20 * MINUTE, 869, 700),
      // --mem auto below the floor of the run c (770): the rule raises it.
      keyed("d", START + 30 * MINUTE, 600, 650, { predictedMb: 600 }),
      // A reason to start below the floor of the run d (715).
      keyed("e", START + 40 * MINUTE, 300, 280, { belowPeak: "a half input" }),
    ];
    const report = leaseReport(leases, 7, START + DAY);
    expect(report.floor).toMatchObject({ leases: 5, withFloor: 4 });
    expect(report.floor?.refused.map((row) => [row.id, row.memoryMb, row.floorMb, row.peakMb])).toEqual([["b", 500, 884, 790]]);
    expect(report.floor?.raised.map((row) => [row.id, row.floorMb])).toEqual([["d", 770]]);
    expect(report.floor?.below.map((row) => [row.id, row.floorMb, row.reason])).toEqual([["e", 715, "a half input"]]);
    const lines = leaseReportLines(report);
    expect(lines).toContain("The floor of a command (H215): the peak of its last run times 1.1. A stated amount below the floor gets a refusal.");
    expect(lines).toContain("  5 keyed leases with a memory amount, 4 with a floor at the request.");
    expect(lines).toContain("  The rule refuses 1. Of those with a peak, 1 of 1 used more than the amount (median peak/amount 1.58×).");
    expect(lines).toContain("  1 lease started below the floor with a reason (--below-peak).");
    expect(lines).toContain("  visuals bundle (visuals): 300 MB, floor 715 MB. Reason: a half input");
  });
});

describe("the real waits by cause", () => {
  const waited = (id: string, ms: number): KeyedLease => ({ ...lease(id, "pnpm test", START, 512, 400), grantedAt: START + ms });

  it("gives the share of each cause, and the parts add up to the measured waits", () => {
    const leases = [waited("a", 10 * MINUTE), waited("b", 2 * MINUTE), waited("old", 4 * MINUTE), waited("at once", 0), { ...waited("never", 0), grantedAt: null }];
    const waits = new Map([
      ["a", { memory: 7 * MINUTE, "start-cap": 3 * MINUTE }],
      ["b", { "start-cap": 2 * MINUTE }],
      ["never", { memory: 30 * MINUTE }],
    ]);
    const split = waitSplit(leases, waits);
    expect(split).toMatchObject({ leases: 2, measuredMs: 12 * MINUTE, recordedMs: 12 * MINUTE, unrecorded: { leases: 1, ms: 4 * MINUTE } });
    expect(split.causes).toEqual([
      { cause: "memory", ms: 7 * MINUTE, share: 7 / 12, leases: 1, p90Min: 7 },
      { cause: "start-cap", ms: 5 * MINUTE, share: 5 / 12, leases: 2, p90Min: 3 },
    ]);
    const lines = waitLines(split);
    expect(lines[0]).toBe("The real wait by cause: 2 leases waited 12.0 min from the request to the grant.");
    expect(lines[2]).toMatch(/memory\s+7\.0 min\s+58\.3%\s+1\s+7\.00 min/);
    expect(lines.at(-1)).toBe("  1 lease waited 4.0 min with no record of the cause (a daemon of an older version).");
    expect(leaseReportLines(leaseReport(leases, 1, START + DAY, waits))).toEqual(expect.arrayContaining(lines));
  });

  it("tells that the parts differ from the measured waits by more than the limit", () => {
    const at = (ms: number): string => waitLines(waitSplit([waited("a", 100 * MINUTE)], new Map([["a", { cpu: ms }]]))).join("\n");
    expect(at((1 - WAIT_SPLIT_GATE) * 100 * MINUTE)).not.toContain("Do not use the shares");
    expect(at(98 * MINUTE)).toContain("The parts differ from the measured wait by 2.0%, above the limit of 1.0%. Do not use the shares.");
    expect(waitLines(waitSplit([], new Map()))).toEqual(["The real wait by cause: no lease with a record waited."]);
  });
});

describe("the requests with no memory or no key in the report (H217)", () => {
  it("gives the count of the changed leases by source, and their peak over the amount of the rule and over the stated amount", () => {
    const row = { job: "pnpm test", holder: "shop" };
    const lines = nearLines({
      noAmount: 3,
      noKey: 2,
      changed: [
        { ...row, id: "a", memoryMb: null, nearMb: 1000, source: "command", peakMb: 900 },
        { ...row, id: "b", memoryMb: 500, nearMb: 1000, source: "head", peakMb: 1100 },
        { ...row, id: "c", memoryMb: null, nearMb: 512, source: "auto", peakMb: null },
      ],
    });
    expect(lines.slice(2)).toEqual([
      "  3 leases with no memory amount, 2 with an amount and no key.",
      "  The rule changes 3: 1 from the same command, 1 from the same first words, 1 from the ladder of --mem auto.",
      "  Of those with a peak, 1 of 2 used more than the amount of the rule (median peak/amount 1.00×).",
      "  With the stated amounts, 1 of 1 used more (median peak/amount 2.20×).",
      "  job (holder)      stated MB  rule MB   source  peak MB  peak/amount",
      "  pnpm test (shop)       none     1000  command      900        0.90×",
      "  pnpm test (shop)        500     1000     head     1100        1.10×",
      "  pnpm test (shop)       none      512     auto  no read      no read",
    ]);
  });
});

describe("the record of the floor in the report (H218)", () => {
  const key = { kind: "build" as const, repo: "shop", lock: null, filter: ".", warm: true, packages: 4, command: "pnpm -s build" };
  const keyed = (id: string, at: number, memoryMb: number, peakMb: number, belowPeak: string | null): KeyedLease => ({ ...lease(id, "bundle", at, memoryMb, peakMb), keyed: { key, floorMb: 884, belowPeak } as KeyedLease["keyed"] });
  const refused = { at: START + 5 * MINUTE, holder: "shop", job: "retry", signature: { kind: "build" as const, repo: "shop", filter: ".", warm: true, command: "pnpm -s build" }, statedMb: 500, floorMb: 884, peakMb: 803 };

  it("gives the counts of the starts and of the refusals, and the factor with its interval", () => {
    const leases = [keyed("a", START, 900, 803, null), keyed("b", START + 2 * MINUTE, 400, 500, "a half input"), keyed("c", START + 10 * MINUTE, 884, 600, null)];
    const report = leaseReport(leases, 7, START + DAY, new Map(), [refused, { ...refused, at: START + 20 * MINUTE }]);
    expect(report.floorWeek).toBeDefined();
    const text = leaseReportLines(report).join("\n");
    expect(text).toContain("The floor in the window (H218): 1 start below it with a reason, 2 refusals.");
    expect(text).toContain("Starts with --below-peak: 1 of 1 with a peak used more than the amount");
    expect(text).toContain("bundle (shop): 400 MB, floor 884 MB, peak 500 MB. Reason: a half input");
    expect(text).toContain("used more than the refused amount in 1 of 1");
    expect(text).toMatch(/retry \(shop\) +500 +884 +884 +600/);
    expect(text).toMatch(/retry \(shop\) +500 +884 +no run +no run/);
    expect(text).toContain("It covers 50.0% of the next runs (2 pairs of runs, 1 command).");
    expect(text).toMatch(/The factor from the data is 1\.\d\d: .* to no read\./);
  });

  it("gives the section with no start and no refusal", () => {
    expect(leaseReportLines(leaseReport([], 7, START)).join("\n")).toContain("0 starts below it with a reason, 0 refusals.");
  });
});
