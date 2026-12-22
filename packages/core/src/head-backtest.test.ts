import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { seedOf } from "@mark1russell7/rigor-generators";
import fc from "fast-check";
import { afterEach, describe, expect, it } from "vitest";
import { Broker, HEAD_WAIT_DEFAULT_MS } from "./broker.ts";
import { fitUses, HEAD_BACKTEST_BASE_MS, headBacktest, headGate, headHours, headValues, type HeadHour, type HeadHourRow } from "./head-backtest.ts";
import type { PoolLease, PoolMemorySample, UsePoint } from "./pool-replay.ts";
import { readPoolHistory, Store } from "./store.ts";

/**
 * The gate of the head wait on two full hours of a Linux computer with 24 GB (h318). The fixture has no names: only the
 * times, the amounts, the measured peaks, the predicted runs and the past runs. Of the 85 hours with a request in that
 * week, these two hours had more than 90% of the waits of the replay with the wait of 1 minute.
 */
interface Fixture {
  readonly hours: readonly {
    readonly start: string;
    readonly realSumMs: number;
    readonly memory: readonly (readonly [number, number, number])[];
    readonly standing: readonly (readonly [number, number | null, number, number, readonly (readonly [number, number])[], number, number | null, number | null, number | null])[];
    readonly leases: readonly (readonly [number, number | null, number, number | null, number, number | null, number, number, number | null, number | null, readonly (readonly [number, number])[], number | null])[];
    /** The tables of the past runs. The last value of a lease is the index of its table. */
    readonly runs: readonly (readonly number[])[];
  }[];
}

const RESERVE_MB = 1024;
const HOUR = 3_600_000;
const fixture = JSON.parse(readFileSync(join(import.meta.dirname, "fixtures", "head-hours.json"), "utf8")) as Fixture;
const parentOf = (parent: number | null): { parent?: string } => (parent === null ? {} : { parent: `l${parent}` });
const hours: HeadHour[] = fixture.hours.map((hour) => {
  const start = Date.parse(hour.start);
  const end = (at: number | null): number => (at === null ? Number.POSITIVE_INFINITY : start + at);
  const pastRuns = new Map([...hour.standing.map((each) => [each[0], each[8]] as const), ...hour.leases.map((each) => [each[0], each[11]] as const)].flatMap(([id, table]) => (table === null ? [] : [[`l${id}`, hour.runs[table] ?? []] as const])));
  return {
    start,
    pastRuns,
    realSumMs: hour.realSumMs,
    memory: hour.memory.map(([at, totalMb, availableMb]) => ({ at: start + at, totalMb, availableMb })),
    standing: hour.standing.map(([id, parent, amountMb, usedMb, slots, granted, ended, runMs]) => ({
      id: `l${id}`,
      job: "standing",
      amountMb,
      usedMb,
      slots: slots.map(([at, peak]) => ({ start: start + at, peak })),
      since: start + granted,
      grantedAt: start + granted,
      endedAt: end(ended),
      runMs,
      ...parentOf(parent),
    })),
    leases: hour.leases.map(([id, parent, amountMb, peakMb, priority, loanMs, requested, granted, ended, runMs, curve]) => ({
      id: `l${id}`,
      job: "job",
      kind: null,
      amountMb,
      peakMb,
      priority,
      loanMs,
      requestedAt: start + requested,
      grantedAt: start + granted,
      endedAt: end(ended),
      runMs,
      curve: curve.map(([afterMs, mb]): UsePoint => ({ afterMs, mb })),
      ...parentOf(parent),
    })),
  };
});
const [evening, morning] = hours as [HeadHour, HeadHour];
const WAITS = [HEAD_WAIT_DEFAULT_MS, HEAD_BACKTEST_BASE_MS];

const folders: string[] = [];
afterEach(() => {
  for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true });
});

describe("the gate of the head wait on two hours of a week (h318)", () => {
  it("passes for the wait of 1 minute in the hour with 780 leases, and fails for the wait of 10 minutes (the flip)", () => {
    const rows = headBacktest([morning], RESERVE_MB, WAITS);
    expect(headGate(rows, HEAD_WAIT_DEFAULT_MS)).toMatchObject({ passed: true, waitRises: [], starvationRises: [] });
    // With 10 minutes, the longest wait of a lease is about 16 minutes. With 1 minute, it is less than 8 on each grid.
    const flip = headGate(rows, HEAD_BACKTEST_BASE_MS, { baseMs: HEAD_WAIT_DEFAULT_MS });
    expect(flip.passed).toBe(false);
    expect(flip.starvationRises.map((rise) => rise.measure)).toEqual(["largestMs", "longestMs"]);
    expect(Math.max(...headValues(rows[0] as HeadHourRow, HEAD_WAIT_DEFAULT_MS, "longestMs"))).toBeLessThan(8 * 60_000);
  }, 60_000);

  it("records that the wait of 1 minute FAILS in the hour with 273 leases: the sum of the waits is 2 times the sum with 10 minutes", () => {
    // This is a finding, not a goal. A change that repairs this hour must make this test fail, and then it changes the test.
    const rows = headBacktest([evening], RESERVE_MB, WAITS);
    const gate = headGate(rows, HEAD_WAIT_DEFAULT_MS);
    expect(gate.passed).toBe(false);
    expect(gate.waitRises.map((rise) => rise.measure)).toEqual(["sumMs", "p95Ms"]);
    expect(gate.sumMs / gate.baseSumMs).toBeGreaterThan(1.8);
    // The daemon of this history had the wait of 1 minute. Its real waits were 237 minutes, so the replay is near them.
    expect(gate.sumMs / evening.realSumMs).toBeLessThan(1.25);
    // The two waits trade: the largest leases start sooner with 1 minute.
    expect(headGate(rows, HEAD_BACKTEST_BASE_MS, { baseMs: HEAD_WAIT_DEFAULT_MS }).starvationRises.map((rise) => rise.measure)).toEqual(["largestMs"]);
  }, 60_000);
});

/** This function makes a row with one value for each grid. */
function row(start: number, base: readonly number[], test: readonly number[]): HeadHourRow {
  const measures = (headWaitMs: number, sums: readonly number[]): HeadHourRow["measures"] =>
    sums.map((sumMs, index) => ({ headWaitMs, tickMs: index, leases: 1, sumMs, p95Ms: 0, largestMs: 0, longestMs: 0, notStarted: 0, backfills: 0 }));
  return { start, realSumMs: 0, measures: [...measures(10, base), ...measures(1, test)] };
}

describe("headGate", () => {
  const options = { baseMs: 10, slackMs: 5 };

  it("sees no rise in ranges that overlap, or below the slack", () => {
    expect(headGate([row(0, [100, 200], [190, 900])], 1, options).passed).toBe(true);
    expect(headGate([row(0, [100, 200], [205, 900])], 1, options).passed).toBe(true);
    expect(headGate([row(0, [100, 200], [206, 900])], 1, options).waitRises).toEqual([{ start: 0, measure: "sumMs", baseMs: 200, testMs: 206 }]);
  });

  it("leaves out one grid at each end, so one outlier does not decide", () => {
    const eleven = (value: number, outlier: number): number[] => [outlier, ...Array.from({ length: 10 }, () => value)];
    expect(headGate([row(0, eleven(100, 100), eleven(300, 50))], 1, options).passed).toBe(false);
    expect(headGate([row(0, eleven(100, 900), eleven(300, 300))], 1, options).passed).toBe(false);
    expect(headGate([row(0, eleven(100, 100), [50, ...eleven(300, 50).slice(0, 10)])], 1, options).passed).toBe(true);
  });

  it("fails for one bad hour, also when the sum of all hours goes down", () => {
    const gate = headGate([row(0, [1000], [10]), row(HOUR, [10], [100])], 1, options);
    expect(gate).toMatchObject({ passed: false, hours: 2, baseSumMs: 1010, sumMs: 110 });
    expect(gate.waitRises.map((rise) => rise.start)).toEqual([HOUR]);
  });

  it("refuses rows with no replay of a head wait", () => {
    expect(() => headGate([row(0, [1], [1])], 2, options)).toThrow("no replay with a head wait of 2 ms");
  });
});

/** This function makes a lease of a history. */
function lease(id: string, requestedAt: number, grantedAt: number, endedAt: number, more: Partial<PoolLease> = {}): PoolLease {
  return { id, job: id, kind: null, amountMb: 1000, peakMb: 500, priority: 0, loanMs: null, requestedAt, grantedAt, endedAt, ...more };
}

describe("headHours", () => {
  const memory: PoolMemorySample[] = Array.from({ length: 180 }, (_, index) => ({ at: index * 60_000, totalMb: 16_000, availableMb: 15_000 }));

  it("splits the leases of an hour into the running leases, the waiting leases and the new requests", () => {
    const leases = [
      lease("old", 0, 0, 2.5 * HOUR),
      lease("waited", HOUR - 60_000, HOUR + 60_000, HOUR + 120_000, { parent: "old", runMs: 9000 }),
      lease("new", HOUR + 5000, HOUR + 5000, HOUR + 6000, { parent: "ended" }),
      lease("ended", 0, 0, HOUR - 1),
      lease("later", 2 * HOUR + 1, 2 * HOUR + 1, 2 * HOUR + 2),
    ];
    const list = headHours(leases, memory, 0, 3 * HOUR);
    expect(list.map((hour) => hour.start)).toEqual([0, HOUR, 2 * HOUR]);
    const hour = list[1] as HeadHour;
    expect(hour.standing.map((each) => each.id)).toEqual(["old"]);
    // The old request asks at the start of the hour, and a lease of an ended outer job has no outer job.
    expect(hour.leases.map((each) => [each.id, each.requestedAt, each.parent, each.runMs])).toEqual([
      ["waited", HOUR, "old", 9000],
      ["new", HOUR + 5000, undefined, null],
    ]);
    expect(hour.realSumMs).toBe(60_000);
  });

  it("gives no hour without a request or without a memory sample", () => {
    expect(headHours([lease("a", 5, 5, 3 * HOUR)], memory, 0, 3 * HOUR).map((hour) => hour.start)).toEqual([0]);
    expect(headHours([lease("a", 5, 5, 10)], [], 0, HOUR)).toEqual([]);
  });
});

describe("the past runs of an hour", () => {
  const memory: PoolMemorySample[] = [{ at: HOUR, totalMb: 16_000, availableMb: 15_000 }];
  const runsOf = (past: readonly PoolLease[], request: PoolLease): readonly number[] | undefined => headHours([...past, request], memory, HOUR, 2 * HOUR)[0]?.pastRuns.get(request.id);
  const request = (more: Partial<PoolLease> = {}): PoolLease => lease("request", HOUR + 1, HOUR + 1, HOUR + 2, { job: "test", ...more });

  it("come from the same job, then from the size class of its memory, then from all jobs", () => {
    const job = lease("job", 0, 0, 100, { job: "test", amountMb: 9000 });
    const size = lease("size", 0, 0, 200, { amountMb: 600 });
    const other = lease("other", 0, 0, 300, { amountMb: 1025 });
    expect(runsOf([job, size, other], request())).toEqual([100]);
    expect(runsOf([size, other], request())).toEqual([200]);
    expect(runsOf([other], request())).toEqual([300]);
    expect(runsOf([], request())).toBeUndefined();
  });

  it("are the newest 20 runs of the job that ended before the hour", () => {
    const past = Array.from({ length: 25 }, (_, index) => lease(`l${index}`, 0, 0, HOUR - 25 + index, { job: "test" }));
    expect(runsOf(past, request())).toEqual(Array.from({ length: 20 }, (_, index) => HOUR - 1 - index));
  });
});

describe("fitUses", () => {
  it("gives no lease more than its peak, and the leases no more than the memory in use (property)", () => {
    const leases = fc.array(fc.record({ from: fc.integer({ min: 0, max: 50 }), run: fc.integer({ min: 1, max: 50 }), peak: fc.integer({ min: 0, max: 9000 }) }), { minLength: 1, maxLength: 12 });
    fc.assert(
      fc.property(leases, fc.array(fc.integer({ min: 0, max: 16_000 }), { minLength: 1, maxLength: 60 }), (list, available) => {
        const memory = available.map((availableMb, at) => ({ at, totalMb: 16_000, availableMb }));
        const fitted = fitUses(list.map((each, index) => lease(`l${index}`, each.from, each.from, each.from + each.run, { peakMb: each.peak })), memory);
        for (const sample of memory) {
          const uses = fitted.flatMap((each) => (each.curve ?? []).filter((point) => each.grantedAt + point.afterMs === sample.at).map((point) => ({ mb: point.mb, peak: each.peakMb ?? 0 })));
          for (const use of uses) expect(use.mb).toBeLessThanOrEqual(use.peak);
          expect(uses.reduce((sum, use) => sum + use.mb, 0)).toBeLessThanOrEqual(sample.totalMb - sample.availableMb + 1e-6);
        }
      }),
      { seed: seedOf("h318-fit-uses"), numRuns: 200 },
    );
  });

  it("keeps a measured curve, and shares only the rest of the memory in use", () => {
    const measured = [{ afterMs: 0, mb: 3000 }];
    const fitted = fitUses([lease("a", 0, 0, 10, { curve: measured }), lease("b", 0, 0, 10, { peakMb: 4000 })], [{ at: 0, totalMb: 16_000, availableMb: 12_000 }]);
    expect(fitted.map((each) => each.curve)).toEqual([measured, [{ afterMs: 0, mb: 1000 }]]);
  });
});

describe("the queue of the history in the store (h318)", () => {
  it("has the inner leases, the leases that still run and the outer leases only with the option", () => {
    const folder = mkdtempSync(join(tmpdir(), "headroom-head-"));
    folders.push(folder);
    const path = join(folder, "headroom.db");
    const store = new Store(path);
    const base = new Broker({ now: () => 1000, newId: () => "outer" }).request({ holder: "a", job: "outer", amounts: { memory: 2000 } });
    store.saveLease({ ...base, state: "granted", grantedAt: 1000 });
    store.saveLease({ ...base, id: "inner", job: "inner", parent: "outer", state: "released", grantedAt: 1500, endedAt: 2000 });
    store.saveLease({ ...base, id: "ended", job: "ended", state: "released", grantedAt: 1500, endedAt: 2000 });
    store.close();
    expect(readPoolHistory(path, 5000).history.leases.map((each) => each.id)).toEqual(["ended"]);
    const queue = readPoolHistory(path, 5000, { queue: true }).history.leases;
    expect(new Map(queue.map((each) => [each.id, [each.parent, each.endedAt, each.runMs]]))).toEqual(
      new Map([
        ["ended", [undefined, 2000, null]],
        ["inner", ["outer", 2000, null]],
        ["outer", [undefined, Number.POSITIVE_INFINITY, null]],
      ]),
    );
  });
});
