import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { random } from "@mark1russell7/rigor-generators";
import fc from "fast-check";
import { afterEach, describe, expect, it } from "vitest";
import { Engine } from "./engine.ts";
import { bytesOfTable, LEASE_USE_ROW_BYTES, leaseUseBytes } from "./lease-use.ts";
import { isSmallUse, OVERSIZED_AFTER_MS, OversizedLeases, type OversizedEvent } from "./oversized.ts";
import { Store } from "./store.ts";
import type { ProcessInfo } from "./types.ts";

const MIN = 60_000;
const KEPT_MS = 7 * 24 * 60 * MIN;

const folders: string[] = [];
afterEach(() => {
  for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true });
});
/** This function gives the path of a store file in a new folder. */
function storePath(): string {
  const folder = mkdtempSync(join(tmpdir(), "headroom-oversized-"));
  folders.push(folder);
  return join(folder, "headroom.db");
}

/** A computer with one job, a fake clock and a fake table of processes. */
class Computer {
  now = 1_000_000;
  jobMb: number;
  readonly events: OversizedEvent[] = [];
  constructor(jobMb: number) {
    this.jobMb = jobMb;
  }
  engine(path = ":memory:"): Engine {
    const list = (): ProcessInfo[] => [
      { pid: 4, ppid: 0, name: "System", privateMb: 1, workingMb: 1 },
      { pid: process.pid, ppid: 4, name: "node", privateMb: this.jobMb, workingMb: this.jobMb },
    ];
    const engine = new Engine({
      sampler: { memory: () => ({ totalMb: 28_000, availableMb: 12_000, commitMb: 30_000, commitLimitMb: 80_000, kernelPagedMb: 900, kernelNonpagedMb: 1000 }), processes: list, close: () => undefined },
      store: new Store(path),
      now: () => this.now,
      sessionsDir: "/nowhere",
    });
    engine.onOversized((event) => this.events.push(event));
    return engine;
  }
  /** This function runs the engine for a count of minutes, with a tick each 10 seconds. */
  run(engine: Engine, minutes: number, lease: string): void {
    for (let step = 0; step < minutes * 6; step += 1) {
      this.now += 10_000;
      engine.tick();
      engine.renew(lease);
    }
  }
}

describe("a small use", () => {
  it("is at most half of the stated memory, and leaves 1 GB or more", () => {
    expect(isSmallUse({ statedMb: 2700, usedMb: 480 })).toBe(true);
    expect(isSmallUse({ statedMb: 2700, usedMb: 1351 })).toBe(false);
    expect(isSmallUse({ statedMb: 1100, usedMb: 77 })).toBe(false);
    expect(isSmallUse({ statedMb: 1100, usedMb: 76 })).toBe(true);
  });
});

describe("the state oversized of a lease", () => {
  it("names a lease of 2.7 GB with a use of 480 MB for four hours, with its age, after a peak near its amount", () => {
    const computer = new Computer(2600);
    const engine = computer.engine();
    try {
      const lease = engine.request({ holder: "worker", job: "report", amounts: { memory: 2700 }, ttlMs: 3_600_000, pid: process.pid });
      computer.run(engine, 10, lease.id);
      expect(engine.leaseUseNow()[0]?.oversized).toBeUndefined();
      // The job printed its results. It does not end, and it uses 480 MB.
      computer.jobMb = 480;
      computer.run(engine, 29, lease.id);
      expect(engine.leaseUseNow()[0]?.oversized).toBeUndefined();
      computer.run(engine, 2, lease.id);
      expect(computer.events).toEqual([expect.objectContaining({ change: "started", lease: lease.id, holder: "worker", job: "report", statedMb: 2700, usedMb: 480, ageMs: OVERSIZED_AFTER_MS })]);
      computer.run(engine, 4 * 60 - 31, lease.id);
      const [use] = engine.leaseUseNow();
      expect(use).toMatchObject({ statedMb: 2700, usedMb: 480, peakMb: 2600, oversized: { unusedMb: 2220 } });
      expect(use?.oversized?.ageMs).toBe(4 * 60 * MIN - 10_000);
      expect(engine.status().leaseUse?.[0]?.oversized).toEqual(use?.oversized);
      // The state is a reading: the lease still runs with its amount.
      expect(engine.status().leases.find((each) => each.id === lease.id)).toMatchObject({ state: "granted", amounts: { memory: 2700 } });
      expect(computer.events).toHaveLength(1);
      // One read above the half ends the state at once.
      computer.jobMb = 2000;
      computer.run(engine, 1, lease.id);
      expect(engine.leaseUseNow()[0]?.oversized).toBeUndefined();
      expect(computer.events.slice(1)).toEqual([expect.objectContaining({ change: "ended", usedMb: 2000 })]);
    } finally {
      engine.close();
    }
  });

  it("continues the age after a restart of the daemon, and ends with the lease", () => {
    const computer = new Computer(480);
    const path = storePath();
    const first = computer.engine(path);
    const lease = first.request({ holder: "worker", job: "report", amounts: { memory: 2700 }, ttlMs: 3_600_000, pid: process.pid });
    computer.run(first, 60, lease.id);
    const before = first.leaseUseNow()[0]?.oversized;
    first.close();
    const second = computer.engine(path);
    try {
      computer.run(second, 1, lease.id);
      const after = second.leaseUseNow()[0]?.oversized;
      // The rows have one time for each minute, so the start moves by at most one minute.
      expect(Math.abs((after?.since ?? 0) - (before?.since ?? 0))).toBeLessThanOrEqual(MIN);
      expect(after?.ageMs).toBeGreaterThanOrEqual(59 * MIN);
      expect(computer.events.map((event) => event.change)).toEqual(["started"]);
      second.release(lease.id, "the job ended");
      computer.run(second, 1, lease.id);
      expect(computer.events.at(-1)).toMatchObject({ change: "ended", lease: lease.id, job: "report" });
    } finally {
      second.close();
    }
  });

  it.each([10, 45])("keeps the state and its age when the daemon does not run for %i minutes", (downMinutes) => {
    const computer = new Computer(480);
    const path = storePath();
    const first = computer.engine(path);
    const lease = first.request({ holder: "worker", job: "report", amounts: { memory: 2700 }, ttlMs: 7_200_000, pid: process.pid });
    computer.run(first, 60, lease.id);
    first.close();
    computer.now += downMinutes * MIN;
    const second = computer.engine(path);
    try {
      computer.run(second, 1, lease.id);
      expect(second.leaseUseNow()[0]?.oversized?.ageMs).toBeGreaterThanOrEqual((59 + downMinutes) * MIN);
      expect(computer.events.map((event) => event.change)).toEqual(["started"]);
    } finally {
      second.close();
    }
  });

  it("keeps the state over a time with no measure, and its age stops at the last read", () => {
    const sizes = new OversizedLeases();
    const small = new Map([["l", { statedMb: 2700, usedMb: 480 }]]);
    const granted = (): boolean => true;
    sizes.read(0, small, granted);
    sizes.read(40 * MIN, small, granted);
    expect(sizes.read(90 * MIN, new Map(), granted)).toEqual([]);
    expect(sizes.of("l")).toMatchObject({ since: 0, ageMs: 40 * MIN });
    // The first read after that time is large, so the state ends.
    expect(sizes.read(91 * MIN, new Map([["l", { statedMb: 2700, usedMb: 2000 }]]), granted)).toMatchObject([{ change: "ended", ageMs: 40 * MIN }]);
  });

  it("gives the state exactly when each read of the last 30 minutes is small", () => {
    fc.assert(
      fc.property(fc.array(fc.integer({ min: 0, max: 3000 }).map((mb) => (mb > 200 ? 480 : 2000)), { minLength: 1, maxLength: 90 }), (uses) => {
        const sizes = new OversizedLeases();
        uses.forEach((usedMb, minute) => sizes.read(minute * MIN, new Map([["l", { statedMb: 2700, usedMb }]]), () => true));
        const line = uses.length - 1 - uses.lastIndexOf(2000);
        const ageMs = (line - 1) * MIN;
        expect(sizes.of("l")).toEqual(ageMs >= OVERSIZED_AFTER_MS ? { since: (uses.length - line) * MIN, ageMs, unusedMb: 2220 } : null);
      }),
    );
  });
});

describe("the rows of the use of the leases", () => {
  it("gives the job, the granted and the used memory of each minute, and a last row for a job of less than a minute", () => {
    const computer = new Computer(300);
    const engine = computer.engine();
    try {
      engine.tick();
      const lease = engine.request({ holder: "shop", job: "lint", amounts: { memory: 500 }, ttlMs: 600_000, pid: process.pid });
      computer.now += 12_000;
      engine.tick();
      computer.now += 3000;
      engine.release(lease.id, "the job ended");
      expect(engine.leaseUseRows({ since: 0 })).toMatchObject({ rows: [{ at: computer.now - 3000, lease: lease.id, holder: "shop", job: "lint", grantedMb: 500, usedMb: 300 }], table: { rows: 1, lawBytes: LEASE_USE_ROW_BYTES } });
      expect(engine.leaseUseRows({ since: 0, holder: "other" }).rows).toEqual([]);
      expect(engine.leaseUseRows({ since: computer.now }).rows).toEqual([]);
      // A lease with no read of the processes gets no row: nobody measured its job.
      const short = engine.request({ holder: "shop", job: "format", amounts: { memory: 500 }, ttlMs: 600_000, pid: process.pid });
      computer.now += 1000;
      engine.release(short.id, "the job ended");
      expect(engine.leaseUseRows({ since: 0, lease: short.id }).rows).toEqual([]);
    } finally {
      engine.close();
    }
  });

  it("writes one row for a measure that the minute sample has", () => {
    const computer = new Computer(300);
    const engine = computer.engine();
    try {
      engine.tick();
      const lease = engine.request({ holder: "shop", job: "test", amounts: { memory: 500 }, ttlMs: 600_000, pid: process.pid });
      computer.run(engine, 3, lease.id);
      const before = engine.leaseUseRows({ since: 0 }).rows.map((row) => row.at);
      engine.release(lease.id, "the job ended");
      const after = engine.leaseUseRows({ since: 0 }).rows.map((row) => row.at);
      expect(before).toHaveLength(3);
      expect(after).toEqual(before);
    } finally {
      engine.close();
    }
  });

  it("writes no last row for a measure that is older than the minute sample", () => {
    const computer = new Computer(300);
    const engine = computer.engine();
    try {
      engine.tick();
      const lease = engine.request({ holder: "shop", job: "test", amounts: { memory: 500 }, ttlMs: 600_000, pid: process.pid });
      // A tick each 7 seconds reads the processes at each second tick. So the minute sample comes 7 seconds after the last read.
      for (let step = 0; step < 9; step += 1) {
        computer.now += 7000;
        engine.tick();
      }
      expect(engine.leaseUseRows({ since: 0 }).rows.map((row) => row.at)).toEqual([computer.now]);
      engine.release(lease.id, "the job ended");
      expect(engine.leaseUseRows({ since: 0 }).rows.map((row) => row.at)).toEqual([computer.now]);
    } finally {
      engine.close();
    }
  });
});

/** This function gives IDs with the length of a UUID, the same for each run. */
function leaseIds(count: number): string[] {
  const draw = random(`lease ids ${count}`);
  return Array.from({ length: count }, () => Array.from({ length: 36 }, () => draw.int(0, 15).toString(16)).join(""));
}

describe("the law of the size of the table", () => {
  it("gives no bytes for a SQLite with no table dbstat, and gives each other error to the caller", () => {
    const failing = (message: string) => () => {
      throw new Error(message);
    };
    expect(bytesOfTable(() => 4096)).toBe(4096);
    expect(bytesOfTable(failing("no such table: dbstat"))).toBeNull();
    expect(() => bytesOfTable(failing("database disk image is malformed"))).toThrow("malformed");
  });

  it("gives the bytes of a real store for each count of leases, within 15 percent", () => {
    const minutes = 600;
    const sizes = [10, 20, 40].map((held) => {
      // The pages of a table are the same in memory. On a disk, the 1,800 commits took 16 to 30 seconds on Windows.
      const store = new Store(":memory:");
      const ids = leaseIds(held);
      try {
        const start = Date.UTC(2026, 11, 29);
        for (let minute = 0; minute < minutes; minute += 1) store.saveLeaseUse(start + minute * MIN, new Map(ids.map((id, index) => [id, 200 + index * 37 + minute])));
        const table = store.leaseUseTable();
        return { held, rows: table.rows, bytes: table.bytes ?? Number.NaN, law: leaseUseBytes(held, 0, minutes * MIN) };
      } finally {
        store.close();
      }
    });
    for (const { held, rows, bytes, law } of sizes) {
      expect(rows).toBe(held * minutes);
      expect(law).toBe(rows * LEASE_USE_ROW_BYTES);
      expect(Math.abs(bytes / law - 1), `${held} leases: ${bytes} bytes, the law gives ${law}`).toBeLessThan(0.15);
    }
  });

  it("gives 5.7 MB for ten leases that run for 7 days, and 0.6 MB for ten thousand short jobs", () => {
    expect(leaseUseBytes(10, 0, KEPT_MS) / 1e6).toBeCloseTo(5.75, 2);
    expect(leaseUseBytes(0, 10_000, KEPT_MS) / 1e6).toBeCloseTo(0.57, 2);
  });
});
