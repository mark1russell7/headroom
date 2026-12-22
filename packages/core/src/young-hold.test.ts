import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDatabase } from "@mark1russell7/sqlite";
import { random, seedOf } from "@mark1russell7/rigor-generators";
import { quantile } from "@mark1russell7/rigor-statistics";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { Broker, type BrokerOptions, type Capacity, type Lease } from "./broker.ts";
import { Engine } from "./engine.ts";
import { LONG_HOLD_MARGIN } from "./long-hold.ts";
import type { JobKey, MemoryPrediction, RunEstimate } from "./predict.ts";
import type { Sampler } from "./sampler.ts";
import { Store } from "./store.ts";
import type { ProcessInfo } from "./types.ts";
import { commandKind, KIND_MAX_LENGTH, KIND_PEAK_QUANTILE, KIND_PEAKS_KEPT, KIND_RUNS_MIN, kindPeak, runKind, youngHold, type YoungHoldInput } from "./young-hold.ts";

const MIN = 60_000;
const cap = (availableMb: number): Capacity => ({ totalMb: 28_000, availableMb, pools: {} });
const p = (pid: number, ppid: number, name: string, privateMb: number): ProcessInfo => ({ pid, ppid, name, privateMb, workingMb: privateMb });

// 2026-12-12 10:11Z: the headless workers stated 1000 MB, used about 420 MB and peaked at 530 to 800 MB.
const WORKER = "claude -p --output-format stream-json --verbose --session-id <id> --name worker-28 --mode";
const key = (command: string): JobKey => ({ kind: "other", repo: "shop", lock: null, filter: ".", warm: true, packages: null, command });

/** This function gives a broker on a test clock, with a use for each lease. */
function brokerAt(clock: { now: number }, use: (lease: Lease) => number | null, options: BrokerOptions = {}): Broker {
  let next = 0;
  return new Broker({
    now: () => clock.now,
    newId: () => `l${++next}`,
    isAlive: () => true,
    used: (lease, id) => (id === "memory" ? use(lease) : null),
    reserveMb: 2048,
    ...options,
  });
}

/** This function steps the clock one minute at a time and ticks, for a count of minutes. */
function run(broker: Broker, clock: { now: number }, minutes: number, availableMb: number): void {
  for (let minute = 0; minute < minutes; minute++) {
    clock.now += MIN;
    broker.tick(cap(availableMb));
  }
}

describe("commandKind and runKind", () => {
  it("removes the numbers and the arguments after --, so the runs of one job have one kind", () => {
    expect(commandKind(WORKER)).toBe("claude -p --output-format stream-json --verbose --session-id <id> --name worker-<n> --mode");
    expect(commandKind("claude -p --name worker-26 --mode")).toBe(commandKind("claude -p --name worker-9 --mode"));
    expect(commandKind("pnpm exec vitest run -- src/a.test.ts src/b.test.ts")).toBe("pnpm exec vitest run");
    expect(commandKind("node  build.mjs\t--out  dist")).toBe("node build.mjs --out dist");
    expect(commandKind("tsc --build")).toBe("tsc --build");
  });

  it("gives the stated kind first, then the kind of the key, and no kind with neither", () => {
    expect(runKind(key(WORKER), "  headless-worker ")).toBe("headless-worker");
    expect(runKind(key(WORKER))).toBe(JSON.stringify(["other", "shop", ".", true, commandKind(WORKER)]));
    expect(runKind(key(WORKER), "")).toBe(runKind(key(WORKER)));
    expect(runKind(null)).toBeNull();
    expect(runKind(undefined, "   ")).toBeNull();
    // A different repository or filter is a different kind.
    expect(runKind({ ...key(WORKER), repo: "client" })).not.toBe(runKind(key(WORKER)));
    expect(runKind(key("x".repeat(2000)))?.length).toBe(KIND_MAX_LENGTH);
  });
});

describe("kindPeak", () => {
  it("gives no peak below the fewest runs, and the 95th percentile of the last runs from them", () => {
    expect(kindPeak([])).toBeNull();
    expect(kindPeak([530, 611, 800, 625])).toBeNull();
    expect(kindPeak([530, 611, 800, 625, 640])).toBe(800);
    expect(kindPeak([530, 611, 800, 625], 4)).toBe(800);
    // The percentile is the quantile of rigor-statistics with the method `higher`. Of 40 runs, it is the value at the
    // rank ceil(0.95 × 39) = 38 from 0, the 39th value.
    const peaks = Array.from({ length: 40 }, (_, index) => 500 + index * 10);
    expect(kindPeak(peaks)).toBe(quantile(peaks, KIND_PEAK_QUANTILE, "higher"));
    expect(kindPeak(peaks)).toBe(880);
  });

  it("keeps only the last runs, and drops the peaks that are not above 0", () => {
    const old = Array.from({ length: 30 }, () => 4000);
    const recent = Array.from({ length: KIND_PEAKS_KEPT }, () => 600);
    expect(kindPeak([...old, ...recent])).toBe(600);
    expect(kindPeak([0, -1, Number.NaN, 700, 700, 700, 700])).toBeNull();
    expect(KIND_RUNS_MIN).toBe(5);
  });
});

describe("youngHold", () => {
  const input = (fields: Partial<YoungHoldInput>): YoungHoldInput => ({ amount: 2400, kindPeak: 800, margin: 1.25, floor: null, claim: 0, ...fields });

  it("gives the peak of the kind times the margin, not above the stated amount", () => {
    expect(youngHold(input({}))).toBe(1000);
    expect(youngHold(input({ kindPeak: 3000 }))).toBe(2400);
  });

  it("is never below the floor of the command or the claim, up to the stated amount", () => {
    expect(youngHold(input({ floor: 1500 }))).toBe(1500);
    expect(youngHold(input({ claim: 1800 }))).toBe(1800);
    expect(youngHold(input({ floor: 3000 }))).toBe(2400);
  });

  it("keeps each bound for seeded draws of the inputs", () => {
    for (let seed = 1; seed <= 400; seed++) {
      const draw = random(`young-hold-${seed}`);
      const amount = draw.int(0, 8000);
      const fields: YoungHoldInput = {
        amount,
        kindPeak: draw.int(1, 8000),
        margin: 1 + draw.next(),
        floor: draw.next() < 0.3 ? null : draw.int(0, 8000),
        claim: draw.next() < 0.7 ? 0 : draw.int(0, amount),
      };
      const hold = youngHold(fields);
      const why = `seed ${draw.seed}: ${JSON.stringify(fields)} gives ${hold}`;
      expect(hold, why).toBeLessThanOrEqual(fields.amount);
      expect(hold, why).toBeGreaterThanOrEqual(Math.min(fields.amount, fields.kindPeak * fields.margin));
      expect(hold, why).toBeGreaterThanOrEqual(Math.min(fields.amount, fields.floor ?? 0));
      expect(hold, why).toBeGreaterThanOrEqual(fields.claim);
      // A larger peak of the kind never gives a smaller hold.
      expect(youngHold({ ...fields, kindPeak: fields.kindPeak + draw.int(0, 500) }), why).toBeGreaterThanOrEqual(hold);
    }
  });
});

describe("the young hold of a known kind in the broker", () => {
  const options: BrokerOptions = { kindPeakOf: (lease) => (lease.kind === "worker" ? 800 : null) };

  it("holds the peak of the kind times the margin from the first measure, and the stated amount with no kind", () => {
    const clock = { now: 0 };
    const broker = brokerAt(clock, () => 420, options);
    const known = broker.request({ holder: "worker", job: "worker-28", amounts: { memory: 2400 }, pid: 5, kind: "worker" });
    const other = broker.request({ holder: "worker", job: "worker-29", amounts: { memory: 2400 }, pid: 6 });
    const unknown = broker.request({ holder: "worker", job: "worker-30", amounts: { memory: 2400 }, pid: 7, kind: "server" });
    broker.tick(cap(20_000));
    expect(broker.holdOf(known.id, "memory")).toBe(2400);
    run(broker, clock, 1, 20_000);
    expect(broker.holdOf(known.id, "memory")).toBe(800 * LONG_HOLD_MARGIN);
    expect(broker.holdOf(other.id, "memory")).toBe(2400);
    expect(broker.holdOf(unknown.id, "memory")).toBe(2400);
    expect(broker.holds()).toMatchObject({ statedMb: 7200, heldMb: 1000 + 4800, lowered: 1, young: 1 });
    // After 30 minutes, the long hold comes in its place.
    run(broker, clock, 31, 20_000);
    expect(broker.holdOf(known.id, "memory")).toBe(Math.max(420 * LONG_HOLD_MARGIN, 420 + 64));
    expect(broker.holds()).toMatchObject({ young: 0 });
  });

  it("keeps the floor of the command and the claim", () => {
    const clock = { now: 0 };
    const broker = brokerAt(clock, () => 420, { ...options, floorOf: () => 1500 });
    const floored = broker.request({ holder: "worker", job: "build", amounts: { memory: 2400 }, pid: 5, kind: "worker" });
    const claimed = broker.request({ holder: "worker", job: "build", amounts: { memory: 2400 }, pid: 6, kind: "worker", claim: 2000 });
    broker.tick(cap(20_000));
    run(broker, clock, 1, 20_000);
    expect(broker.holdOf(floored.id, "memory")).toBe(1500);
    expect(broker.holdOf(claimed.id, "memory")).toBe(2000);
  });

  it("gives the stated amount at once when the use rises above the hold of the kind, with one break, for the full young time", () => {
    const clock = { now: 0 };
    let used = 420;
    const broker = brokerAt(clock, () => used, options);
    const lease = broker.request({ holder: "worker", job: "worker-28", amounts: { memory: 2400 }, pid: 5, kind: "worker" });
    broker.tick(cap(20_000));
    run(broker, clock, 1, 20_000);
    expect(broker.holdOf(lease.id, "memory")).toBe(1000);
    broker.takePeaks();
    used = 1240;
    run(broker, clock, 1, 20_000);
    expect(broker.holdOf(lease.id, "memory")).toBe(2400);
    expect(broker.takePeaks().kindBreaks).toEqual([{ leaseId: lease.id, id: "memory", kind: "worker", used: 1240, held: 1000, amount: 2400 }]);
    // The use falls again, but the peak of the lease is above the hold of its kind: it holds its stated amount, with no new break.
    used = 420;
    run(broker, clock, 5, 20_000);
    expect(broker.holdOf(lease.id, "memory")).toBe(2400);
    expect(broker.takePeaks().kindBreaks).toBeUndefined();
    // 30 minutes after the break, the long hold comes.
    run(broker, clock, 25, 20_000);
    expect(broker.holdOf(lease.id, "memory")).toBe(1240 * LONG_HOLD_MARGIN);
  });

  it("gives no hold of the kind to a long lease after a rise above its long hold", () => {
    const clock = { now: 0 };
    let used = 420;
    const broker = brokerAt(clock, () => used, options);
    const lease = broker.request({ holder: "worker", job: "worker-28", amounts: { memory: 2400 }, pid: 5, kind: "worker" });
    broker.tick(cap(20_000));
    run(broker, clock, 32, 20_000);
    used = 700;
    run(broker, clock, 1, 20_000);
    // The use of 700 MB is above the long hold of 525 MB and below the hold of the kind: the lease holds its stated amount.
    expect(broker.holdOf(lease.id, "memory")).toBe(2400);
    expect(broker.takePeaks().kindBreaks).toBeUndefined();
  });

  it("never leaves a use above a lowered hold, for generated uses, amounts and peaks of the kind", () => {
    const uses = fc.array(fc.integer({ min: 1, max: 4000 }), { minLength: 1, maxLength: 50 });
    const mb = fc.integer({ min: 1, max: 4000 });
    fc.assert(
      fc.property(uses, mb, mb, (series, amount, kindPeakMb) => {
        const clock = { now: 0 };
        let used = 0;
        const broker = brokerAt(clock, () => used, { kindPeakOf: () => kindPeakMb });
        const lease = broker.request({ holder: "worker", job: "worker-28", amounts: { memory: amount }, pid: 5, kind: "worker" });
        broker.tick(cap(20_000));
        for (const next of series) {
          used = next;
          run(broker, clock, 1, 20_000);
          const hold = broker.holdOf(lease.id, "memory") ?? Number.NaN;
          // The hold is the stated amount, or it covers the use of the same tick.
          expect(hold).toBeLessThanOrEqual(amount);
          if (hold < amount) expect(used).toBeLessThanOrEqual(hold);
        }
      }),
      { seed: seedOf("young hold covers the use"), numRuns: 300 },
    );
  });

  it("gives the own peak of each ended run of a kind of 1 minute or more", () => {
    const clock = { now: 0 };
    const broker = brokerAt(clock, () => 420, options);
    const long = broker.request({ holder: "worker", job: "worker-28", amounts: { memory: 2400 }, pid: 5, kind: "worker" });
    const short = broker.request({ holder: "worker", job: "worker-29", amounts: { memory: 2400 }, pid: 6, kind: "worker" });
    const none = broker.request({ holder: "worker", job: "worker-30", amounts: { memory: 2400 }, pid: 7 });
    broker.tick(cap(20_000));
    clock.now += 30_000;
    broker.tick(cap(20_000));
    broker.release(short.id);
    run(broker, clock, 2, 20_000);
    broker.release(long.id);
    broker.release(none.id);
    broker.tick(cap(20_000));
    const peaks = broker.takePeaks().kindPeaks;
    expect(peaks).toEqual([{ leaseId: long.id, id: "memory", kind: "worker", peak: 420, runMs: 150_000 }]);
  });

  it("refuses an empty or a too long kind", () => {
    const broker = brokerAt({ now: 0 }, () => 420);
    for (const kind of ["", "   ", "k".repeat(KIND_MAX_LENGTH + 1)]) {
      expect(() => broker.request({ holder: "worker", job: "j", amounts: { memory: 100 }, pid: 5, kind }), JSON.stringify(kind)).toThrow(RangeError);
    }
    expect(broker.request({ holder: "worker", job: "j", amounts: { memory: 100 }, pid: 5, kind: " worker " }).kind).toBe("worker");
  });
});

describe("the peaks of the kinds in the store", () => {
  it("keeps the last peaks of each kind, oldest first, and the kind of each lease", () => {
    const store = new Store(join(mkdtempSync(join(tmpdir(), "headroom-kind-")), "kinds.db"));
    try {
      store.saveLease({ id: "a", holder: "worker", job: "build", amounts: { memory: 2400 }, priority: 0, pid: 5, ttlMs: 60_000, state: "granted", requestedAt: 1, grantedAt: 1, endedAt: null, heartbeatAt: 1, reason: null, peakMb: null, kind: "worker" });
      expect(store.lease("a")?.kind).toBe("worker");
      for (let index = 0; index < KIND_PEAKS_KEPT + 5; index++) {
        store.saveLeasePeaks({ saved: [], dropped: [], kindPeaks: [{ leaseId: `w${index}`, id: "memory", kind: "worker", peak: 500 + index, runMs: 90_000 }] }, 1000 + index);
      }
      store.saveLeasePeaks({ saved: [], dropped: [], kindPeaks: [{ leaseId: "s1", id: "memory", kind: "server", peak: 900, runMs: 60_000 }] }, 5000);
      const worker = store.kindPeaks("worker", "memory");
      expect(worker).toHaveLength(KIND_PEAKS_KEPT);
      expect(worker[0]).toBe(505);
      expect(worker.at(-1)).toBe(500 + KIND_PEAKS_KEPT + 4);
      expect(store.kindPeaks("server", "memory")).toEqual([900]);
      expect(store.kindPeaks("worker", "disk")).toEqual([]);
    } finally {
      store.close();
    }
  });

  it("fills the peaks of each kind from the keyed leases of a file of step 27, and the kind of each lease that runs", () => {
    const path = join(mkdtempSync(join(tmpdir(), "headroom-kind-")), "step18.db");
    const first = new Store(path);
    const lease = (id: string, state: Lease["state"], grantedAt: number | null, endedAt: number | null, peakMb: number | null, parent?: string): Lease => ({
      id, holder: "worker", job: id, amounts: { memory: 2400 }, priority: 0, pid: 5, ttlMs: 60_000, state, requestedAt: grantedAt ?? 1, grantedAt, endedAt, heartbeatAt: 1, reason: null, peakMb,
      ...(parent === undefined ? {} : { parent }),
    });
    const PREDICTION: MemoryPrediction = { mb: 2400, rung: "kind", runs: 3, peakMb: 600 };
    const RUN: RunEstimate = { ms: 120_000, from: "all", runs: 2 };
    const keyed = (each: Lease, command: string): void => {
      first.saveLease(each);
      first.saveLeaseKey(each.id, key(command), PREDICTION, RUN);
    };
    try {
      // The worker runs of 2 minutes peaked at 600 MB, 601 MB and up: the fill keeps the last 50.
      const runs = KIND_PEAKS_KEPT + 3;
      for (let worker = 0; worker < runs; worker++) {
        const end = 1_000_000 + worker * 10 * MIN;
        keyed(lease(`w${worker}`, "released", end - 2 * MIN, end, 600 + worker), `${WORKER} -- run ${worker}`);
      }
      // The store records the parents from this inner lease. A run from before it gives no peak: it can have inner jobs.
      first.saveLease(lease("first-inner", "released", 500_000, 560_000, 100, "gone"));
      keyed(lease("before", "released", 100_000, 400_000, 9000), WORKER);
      keyed(lease("before-lint", "released", 100_000, 400_000, 9000), "pnpm lint");
      // These runs give no peak: a run of 30 s, a run with no peak, a run with an inner lease, and a run with no key.
      keyed(lease("short", "released", 2_000_000_000, 2_000_030_000, 9000), WORKER);
      keyed(lease("unmeasured", "released", 2_000_000_000, 2_000_300_000, null), WORKER);
      keyed(lease("outer", "released", 2_000_000_000, 2_000_300_000, 9000), WORKER);
      first.saveLease(lease("inner", "released", 2_000_060_000, 2_000_120_000, 400, "outer"));
      first.saveLease(lease("plain", "released", 2_000_000_000, 2_000_300_000, 9000));
      // A run of another kind, and a worker that runs.
      keyed(lease("lint", "released", 10 * MIN, 12 * MIN, 300), "pnpm lint");
      keyed(lease("live", "granted", 2_100_000_000, null, null), `${WORKER} -- live`);
    } finally {
      first.close();
    }
    // The file goes back to step 27: no kind column and no table of the kinds.
    const old = openDatabase(path);
    old.exec("DROP TABLE kind_peaks");
    old.exec("ALTER TABLE leases DROP COLUMN kind");
    old.exec("PRAGMA user_version = 27");
    old.close();
    const store = new Store(path);
    try {
      const worker = runKind(key(WORKER));
      expect(worker).not.toBeNull();
      const peaks = store.kindPeaks(worker ?? "", "memory");
      expect(peaks).toEqual(Array.from({ length: KIND_PEAKS_KEPT }, (_, index) => 603 + index));
      // The 95th percentile of the 50 peaks is the 48th peak: 603 + 47 MB.
      expect(kindPeak(peaks)).toBe(650);
      expect(store.kindPeaks(runKind(key("pnpm lint")) ?? "", "memory")).toEqual([300]);
      expect(store.lease("live")?.kind).toBe(worker);
      expect(store.lease("w0")?.kind).toBeUndefined();
    } finally {
      store.close();
    }
    const read = openDatabase(path);
    expect(read.prepare("SELECT COUNT(*) AS rows, MIN(run_ms) AS run FROM kind_peaks").get()).toEqual({ rows: KIND_PEAKS_KEPT + 1, run: 2 * MIN });
    expect(read.prepare("PRAGMA user_version").get()).toEqual({ user_version: 30 });
    read.close();
  });
});

describe("the young hold of a known kind in the engine", () => {
  it("lowers the hold of a young worker after five runs of its kind, from the store", () => {
    let now = 1_000_000;
    const job = process.pid;
    const childMb = 500;
    const sampler: Sampler = {
      memory: () => ({ totalMb: 28_000, availableMb: 20_000, commitMb: 30_000, commitLimitMb: 80_000, kernelPagedMb: 900, kernelNonpagedMb: 1000 }),
      processes: () => [p(4, 0, "System", 1), p(job, 4, "node.exe", 0), p(job + 1, job, "node.exe", childMb)],
      close: () => undefined,
    };
    const engine = new Engine({ sampler, store: new Store(join(mkdtempSync(join(tmpdir(), "headroom-kind-")), "engine.db")), now: () => now, sessionsDir: "/nowhere" });
    try {
      const start = (worker: number): Lease => engine.request({ holder: "worker", job: `worker-${worker}`, amounts: { memory: 2400 }, ttlMs: 3_600_000, pid: job, key: key(`claude -p --name worker-${worker} --mode`) });
      for (let worker = 1; worker <= KIND_RUNS_MIN; worker++) {
        const lease = start(worker);
        expect(lease.kind).toBe(runKind(key("claude -p --name worker-1 --mode")));
        for (let minute = 0; minute < 3; minute++) {
          engine.tick();
          engine.renew(lease.id);
          now += MIN;
        }
        // With four runs of the kind, the fifth run still holds its stated amount.
        if (worker === KIND_RUNS_MIN) expect(engine.holdView()).toMatchObject({ heldMb: 2400, young: 0 });
        engine.release(lease.id);
        now += 1000;
      }
      const lease = start(6);
      engine.tick();
      now += MIN;
      engine.tick();
      // The kind peaked at 500 MB in each run: the young worker holds 500 x 1.25 MB, not 2400 MB.
      expect(engine.holdView()).toMatchObject({ statedMb: 2400, heldMb: 500 * LONG_HOLD_MARGIN, lowered: 1, young: 1 });
      engine.release(lease.id);
      // A stated kind comes first.
      expect(engine.request({ holder: "worker", job: "x", amounts: { memory: 100 }, ttlMs: 60_000, pid: job, kind: "headless-worker" }).kind).toBe("headless-worker");
    } finally {
      engine.close();
    }
  });
});
