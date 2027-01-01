import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { random } from "@mark1russell7/rigor-generators";
import { describe, expect, it } from "vitest";
import { DISK_PERFORMANCE_SIZE, DriveSpeeds, checkDriveRatings, deviceNumbers, driveRatingsOf, parseBlockStat, parseDiskPerformance, parseDriveWrites, writeLife, type DriveCounters, type DriveReading } from "./disk-speed.ts";
import { Engine } from "./engine.ts";
import { linuxDriveCounters } from "./linux.ts";
import type { Sampler } from "./sampler.ts";
import { Store } from "./store.ts";

const START = Date.UTC(2026, 11, 22, 12);
const DAY = 24 * 60 * 60_000;
const drive = (writtenBytes: number, busyMs = 0, readBytes = 0): DriveCounters => ({ mount: "/", device: "sda", readBytes, writtenBytes, busyMs });

describe("the counters of a drive", () => {
  it("reads the line of a block device of Linux", () => {
    expect(parseBlockStat("75587238 23506331 1000 6797891 29057806 110504990 2000 25282676 0 17646888 32718817\n")).toEqual({ readBytes: 512_000, writtenBytes: 1_024_000, busyMs: 17_646_888 });
    expect(parseBlockStat("")).toBeNull();
    expect(parseBlockStat("a b c d e f g h i j")).toBeNull();
  });

  it("reads the struct DISK_PERFORMANCE of Windows, with the busy time as the query time less the idle time", () => {
    const buffer = Buffer.alloc(DISK_PERFORMANCE_SIZE);
    buffer.writeBigInt64LE(4096n, 0);
    buffer.writeBigInt64LE(8192n, 8);
    buffer.writeBigInt64LE(90_000_000n, 32);
    buffer.writeBigInt64LE(100_000_000n, 56);
    expect(parseDiskPerformance(buffer)).toEqual({ readBytes: 4096, writtenBytes: 8192, busyMs: 1000 });
    expect(parseDiskPerformance(buffer.subarray(0, 80))).toBeNull();
  });

  it("splits a device number as the kernel does", () => {
    expect(deviceNumbers(0x801n)).toEqual({ major: 8, minor: 1 });
    // nvme with an extended minor: major 259, minor 65,537.
    expect(deviceNumbers((65_536n << 12n) | (259n << 8n) | 1n)).toEqual({ major: 259, minor: 65_537 });
  });

  // A name of a folder on Windows has no colon.
  it.skipIf(process.platform === "win32")("gives the counters of the whole device for a partition, and no counters without a block device", () => {
    const root = mkdtempSync(join(tmpdir(), "headroom-blocks-"));
    try {
      mkdirSync(join(root, "sda", "8:1"), { recursive: true });
      writeFileSync(join(root, "sda", "stat"), "0 0 10 0 0 0 20 0 0 30 0");
      writeFileSync(join(root, "sda", "8:1", "partition"), "1");
      writeFileSync(join(root, "sda", "8:1", "stat"), "0 0 1 0 0 0 2 0 0 3 0");
      const read = (dev: bigint) => linuxDriveCounters(["/"], join(root, "sda"), () => dev);
      expect(read(0x801n)).toEqual([{ mount: "/", device: "sda", readBytes: 5120, writtenBytes: 10_240, busyMs: 30 }]);
      expect(read(0x2dn)).toEqual([{ mount: "/", device: null }]);
      // A folder that is not there is no drive.
      const gone = (): bigint => {
        throw new Error("ENOENT");
      };
      expect(linuxDriveCounters(["/gone"], join(root, "sda"), gone)).toEqual([]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it.runIf(process.platform === "win32")("reads the counters of the system drive of this Windows computer", async () => {
    const { windowsSampler } = await import("./windows.ts");
    const sampler = windowsSampler();
    const system = sampler.driveCounters?.().find((each) => each.mount === (process.env["SystemDrive"] ?? "C:").toUpperCase());
    expect(system?.device).toEqual(expect.any(String));
    expect((system as DriveCounters).readBytes).toBeGreaterThan(0);
    expect((system as DriveCounters).writtenBytes).toBeGreaterThan(0);
    sampler.close();
  });
});

describe("DriveSpeeds", () => {
  it("gives no number for a drive with no counters, and keeps the drives in their order", () => {
    const speeds = new DriveSpeeds();
    const unread: DriveReading = { mount: "/net", device: null };
    speeds.add(START, [unread, drive(0)]);
    speeds.add(START + 60_000, [unread, drive(600)]);
    const [first, second] = speeds.speeds();
    expect(first).toEqual({ mount: "/net", device: null, busyPercent: null, readBytesPerSecond: null, writtenBytesPerSecond: null, since: null, writtenBytes: null, writtenBytesPerDay: null });
    expect(second).toMatchObject({ mount: "/", writtenBytesPerSecond: 10 });
  });

  it("gives the busy part and the rates of the last minute", () => {
    const speeds = new DriveSpeeds();
    speeds.add(START, [drive(0)]);
    expect(speeds.speeds()[0]).toMatchObject({ busyPercent: null, writtenBytesPerSecond: null });
    for (let second = 10; second <= 120; second += 10) speeds.add(START + second * 1000, [drive(second * 1000, second * 250, second * 40)]);
    expect(speeds.speeds()[0]).toMatchObject({ busyPercent: 25, readBytesPerSecond: 40, writtenBytesPerSecond: 1000, writtenBytes: 120_000, writtenBytesPerDay: null });
    // The load ends: after one minute, the drive is idle.
    for (let second = 130; second <= 190; second += 10) speeds.add(START + second * 1000, [drive(120_000, 30_000, 4800)]);
    expect(speeds.speeds()[0]).toMatchObject({ busyPercent: 0, writtenBytesPerSecond: 0 });
  });

  it("gives no speed over a sleep or a start of the computer, and counts the bytes after the start", () => {
    const speeds = new DriveSpeeds();
    speeds.add(START, [drive(1000)]);
    speeds.add(START + 3_600_000, [drive(5000)]);
    expect(speeds.speeds()[0]).toMatchObject({ busyPercent: null, writtenBytes: 4000 });
    speeds.add(START + 3_610_000, [drive(300)]);
    expect(speeds.speeds()[0]).toMatchObject({ busyPercent: null, writtenBytes: 4300 });
  });

  it("counts each written byte one time, for each split of the readings and for two mount points of one device", () => {
    const draws = random("disk-speed.test splits");
    for (let round = 0; round < 50; round++) {
      let speeds = new DriveSpeeds();
      let [at, written] = [START, Math.floor(draws.next() * 1e6)];
      const first = written;
      for (let step = 0; step < 40; step++) {
        speeds.add(at, [drive(written), { ...drive(written), mount: "/home" }]);
        // A restart of the daemon continues from the record of the store.
        if (draws.next() < 0.2) speeds = new DriveSpeeds(parseDriveWrites(JSON.stringify(speeds.writes())));
        at += Math.floor(draws.next() * 7_200_000);
        written += Math.floor(draws.next() * 1e6);
      }
      speeds.add(at, [drive(written)]);
      expect(speeds.speeds()[0]?.writtenBytes).toBe(written - first);
    }
  });

  it("gives the bytes of one day after one day, and keeps 30 days", () => {
    const speeds = new DriveSpeeds();
    for (let day = 0; day <= 60; day++) speeds.add(START + day * DAY, [drive(day * 1e9)]);
    const [speed] = speeds.speeds();
    expect(Object.keys(speeds.writes().days["sda"] ?? {})).toHaveLength(30);
    expect(speed?.writtenBytes).toBe(30e9);
    // 30 readings in the 29.5 days from the start of the first day that stays.
    expect(speed?.writtenBytesPerDay).toBeCloseTo(30e9 / 29.5, 0);
  });

  it("starts again from a record that it cannot read", () => {
    expect(parseDriveWrites("{")).toEqual({ last: {}, since: {}, days: {} });
    expect(parseDriveWrites("null")).toEqual({ last: {}, since: {}, days: {} });
  });
});

describe("writeLife", () => {
  it("compares the bytes of one day with the rating", () => {
    // 600 TB in 5 years is 120 TB in a year. 120 TB / 365 in one day is the rated pace.
    const rated = writeLife(120e12 / 365, { terabytes: 600, years: 5 });
    expect(rated.pace).toBeCloseTo(1, 10);
    expect(rated.years).toBeCloseTo(5, 10);
    expect(rated.yearPartPerWeek).toBeCloseTo(7 / 365, 10);
    expect(writeLife(0, { terabytes: 600, years: 5 })).toEqual({ yearPartPerWeek: 0, pace: 0, years: null });
  });
});

describe("the engine", () => {
  it("reads the drives with the processes, and keeps the written bytes over a restart", () => {
    const store = new Store(":memory:");
    const saved = store.driveWrites();
    expect(saved).toBeNull();
    let written = 0;
    let now = START;
    const sampler: Sampler = {
      memory: () => ({ totalMb: 64_000, availableMb: 32_000, commitLimitMb: 96_000, commitMb: 40_000, kernelPagedMb: 1_000, kernelNonpagedMb: 1_000 }),
      processes: () => [],
      driveCounters: () => [drive(written)],
      close: () => {},
    };
    const start = () => new Engine({ sampler, store, now: () => now, sessionsDir: "/nowhere" });
    const engine = start();
    for (let minute = 0; minute < 12; minute++) {
      engine.tick();
      now += 60_000;
      written += 1000;
    }
    expect(engine.driveSpeeds().speeds()[0]?.writtenBytes).toBe(11_000);
    // H199: the busy time of the drive is a sample of each minute, for the cause of a slow commit.
    const samples = store.resourceSince(`drive:${drive(0).mount}`, START);
    expect(samples).toHaveLength(11);
    expect(samples[0]).toMatchObject({ capacity: 100, used: 0, free: 100 });
    // The last write to the store was at minute 10. The next daemon counts the bytes from there.
    const next = start();
    next.tick();
    expect(next.driveSpeeds().speeds()[0]?.writtenBytes).toBe(12_000);
  });
});

describe("the rated write life of a drive", () => {
  it("checks each rating, and reads no rating from a bad text", () => {
    const ratings = { "C:": { terabytes: 600, years: 5 } };
    expect(driveRatingsOf(JSON.stringify(ratings))).toEqual(ratings);
    expect(() => checkDriveRatings(ratings)).not.toThrow();
    for (const bad of [{ "": ratings["C:"] }, { "C:": { terabytes: 0, years: 5 } }, { "C:": { terabytes: 600, years: 101 } }, { "C:": { terabytes: Number.NaN, years: 5 } }]) {
      expect(() => checkDriveRatings(bad)).toThrow();
      expect(driveRatingsOf(JSON.stringify(bad))).toEqual({});
    }
    expect([driveRatingsOf(undefined), driveRatingsOf("{"), driveRatingsOf("null")]).toEqual([{}, {}, {}]);
  });
});
