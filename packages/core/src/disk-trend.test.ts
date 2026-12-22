import { random } from "@mark1russell7/rigor-generators";
import { describe, expect, it } from "vitest";
import { diskBursts, diskTrend, driveText, type FreeReading } from "./disk-trend.ts";

const START = Date.UTC(2026, 11, 21, 12);
const GIB = 1024;

/** This function gives one reading each minute, from the free space at each minute. */
const series = (minutes: number, freeAt: (minute: number) => number): FreeReading[] =>
  Array.from({ length: minutes + 1 }, (_, minute): FreeReading => [START + minute * 60_000, freeAt(minute)]);

/** A flat drive with a burst of 3 GiB each 70 minutes. Each burst comes back after 12 minutes. */
const bursts = series(360, (minute) => 200 * GIB - (minute % 70 >= 50 && minute % 70 < 62 ? 3 * GIB : 0));

describe("diskTrend", () => {
  it("gives no time to full for a flat drive with bursts of 3 GiB that come back, and gives the bursts apart", () => {
    const trend = diskTrend(bursts);
    expect(trend?.minutesToFull).toBeNull();
    expect(trend?.highPerHour).toBeGreaterThanOrEqual(0);
    expect(trend?.bursts).toEqual({ count: 5, largestMb: 3 * GIB, backMinutes: 13 });
    // The two ends of the same series show a loss of 3 GiB when the last reading is in a burst.
    const during = bursts.slice(0, 336);
    expect((during[0]?.[1] ?? 0) - (during.at(-1)?.[1] ?? 0)).toBe(3 * GIB);
    expect(diskTrend(during)?.minutesToFull).toBeNull();
  });

  it("gives the time to full for a loss of 2 GiB an hour", () => {
    const trend = diskTrend(series(360, (minute) => 100 * GIB - (2 * GIB * minute) / 60));
    // 88 GiB stay after 6 hours.
    expect(trend).toMatchObject({ mbPerHour: -2 * GIB, minutesToFull: 44 * 60, spanMinutes: 360, bursts: null });
  });

  it("gives the time to full for a loss of 2 GiB an hour with bursts and noise, and the interval holds the true slope", () => {
    const draws = random("disk-trend.test loss");
    const next = (): number => draws.next();
    const trend = diskTrend(series(360, (minute) => 100 * GIB - (2 * GIB * minute) / 60 - (minute % 70 >= 50 && minute % 70 < 62 ? 3 * GIB : 0) + (next() - 0.5) * 200));
    expect(trend?.minutesToFull).not.toBeNull();
    expect(trend?.lowPerHour).toBeLessThan(-2 * GIB);
    expect(trend?.highPerHour).toBeGreaterThan(-2 * GIB);
    expect(trend?.bursts?.count).toBe(5);
  });

  it("gives a time to full in few of 100 flat drives with random bursts", () => {
    const draws = random("disk-trend.test flat");
    const next = (): number => draws.next();
    let wrong = 0;
    for (let run = 0; run < 100; run += 1) {
      const from = Array.from({ length: 6 }, () => [next() * 340, 5 + next() * 25, (1 + next() * 4) * GIB] as const);
      const trend = diskTrend(series(360, (minute) => 200 * GIB + next() * 50 - from.reduce((sum, [at, long, mb]) => sum + (minute >= at && minute < at + long ? mb : 0), 0)));
      if (trend?.minutesToFull !== null) wrong += 1;
    }
    // The interval has 2.5% on each side.
    expect(wrong).toBeLessThanOrEqual(3);
  });

  it("gives no trend with less than 2 hours of readings, and reads only the last 6 hours", () => {
    expect(diskTrend([])).toBeNull();
    expect(diskTrend(series(119, () => 1000))).toBeNull();
    expect(diskTrend(series(120, () => 1000))).not.toBeNull();
    // The loss of 50 GiB before the window does not count.
    expect(diskTrend(series(480, (minute) => (minute < 110 ? 150 * GIB : 100 * GIB)))?.mbPerHour).toBe(0);
  });
});

describe("diskBursts", () => {
  it("does not count a drop that stays or a slow loss, and counts a burst with a lower part", () => {
    expect(diskBursts(series(360, (minute) => (minute < 100 ? 200 * GIB : 190 * GIB)))).toBeNull();
    expect(diskBursts(series(360, (minute) => 200 * GIB - minute * 34))).toBeNull();
    expect(diskBursts(series(60, (minute) => 200 * GIB - (minute < 10 || minute >= 30 ? 0 : minute < 20 ? 2 * GIB : 5 * GIB)))).toEqual({ count: 1, largestMb: 5 * GIB, backMinutes: 21 });
  });
});

describe("driveText", () => {
  const drive = { mount: "C:", freeMb: 88 * GIB, totalMb: 952 * GIB, dropMbPerHour: 40 * GIB };

  it("names the unit of each amount, and shows the trend and the bursts", () => {
    expect(driveText({ ...drive, trend: diskTrend(bursts) })).toBe("C: 88 GiB free of 952 GiB (no clear loss over 6 h, 5 bursts, the largest 3 GiB, back in 13 min)");
    expect(driveText({ ...drive, trend: diskTrend(series(360, (minute) => 100 * GIB - (2 * GIB * minute) / 60)) }))
      .toBe("C: 88 GiB free of 952 GiB (2 GiB less each hour over 6 h (95%: 2 GiB to 2 GiB), full in 44 h)");
    expect(driveText({ ...drive, trend: diskTrend(series(360, () => 88 * GIB)) })).toBe("C: 88 GiB free of 952 GiB");
  });

  it("names the 2 readings when the drive has no trend", () => {
    expect(driveText(drive)).toBe("C: 88 GiB free of 952 GiB (40 GiB less each hour, from 2 readings)");
    expect(driveText({ ...drive, dropMbPerHour: 100 })).toBe("C: 88 GiB free of 952 GiB");
  });
});
