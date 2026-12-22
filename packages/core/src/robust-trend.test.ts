import { describe, expect, it } from "vitest";
import { detect, type AlertInput } from "./alerts.ts";
import { driveTrend, forecastFrom } from "./forecast.ts";
import { hourLow, hourLows, robustTrend, swingOf, type Reading } from "./robust-trend.ts";

const MINUTE = 60_000;
const NOW = 100 * 3_600_000;
const memory = { totalMb: 28_000, availableMb: 9000, commitMb: 30_000, commitLimitMb: 80_000, kernelPagedMb: 900, kernelNonpagedMb: 1000 };

/** This function gives the readings of the last hours, one each minute, from a function of the minutes before now. */
const minutes = (hours: number, value: (back: number) => number): Reading[] =>
  Array.from({ length: hours * 60 }, (_, index) => [NOW - (hours * 60 - 1 - index) * MINUTE, value(hours * 60 - 1 - index)]);
const input = (disks: AlertInput["disks"], extra: Partial<AlertInput> = {}): AlertInput => ({ memory, processes: [], ownerOf: new Map(), kindOf: new Map(), leases: [], disks, ...extra });
/** A drive that loses 100 MB an hour. A build takes 2.4 GB of it for some minutes: at this minute, and at some times before. */
const swingingFree = (back: number): number => 15_000 + (back * 100) / 60 - (back === 0 || back % 47 < 9 ? 2458 : 0);
const trendOf = (free: (back: number) => number, hours = 6) => robustTrend(minutes(hours, (back) => -free(back)), NOW);

describe("the trend of a series that swings", () => {
  it("gives a slope near the true trend with a swing of 2.4 GB in one minute", () => {
    const trend = trendOf(swingingFree);
    expect(trend).toMatchObject({ clear: true, hours: 6 });
    expect(trend?.perHour).toBeGreaterThan(80);
    expect(trend?.perHour).toBeLessThan(120);
    expect(trend?.low).toBeGreaterThan(0);
    expect(trend?.coverage).toBeGreaterThanOrEqual(0.95);
  });

  it("gives no clear trend for a swing with no net growth, for one step, and for a flat series", () => {
    expect(trendOf((back) => 15_000 - (back % 47 < 9 ? 2458 : 0))).toMatchObject({ clear: false, perHour: 0 });
    expect(trendOf((back) => (back > 150 ? 50_000 : 20_000))).toMatchObject({ clear: false });
    expect(trendOf(() => 15_000)).toMatchObject({ clear: false, perHour: 0, tau: 0 });
  });

  it("gives no trend with less than 4 hours, and tells the lower coverage of the interval of 4 hours", () => {
    expect(trendOf(swingingFree, 3)).toBeNull();
    // The full range of the slopes of 4 points holds the slope with the chance 1 - 2 / 4!.
    expect(trendOf(swingingFree, 4)?.coverage).toBeCloseTo(1 - 2 / 24, 10);
    // No reading of the last hour: the state of the series is not known.
    expect(robustTrend(minutes(6, () => 1).filter(([at]) => at < NOW - 90 * MINUTE), NOW)).toBeNull();
  });

  it("counts an hour only when its readings cover 50 minutes, and ignores a reading after the time", () => {
    const readings: Reading[] = [[NOW - 65 * MINUTE, 3], [NOW - 61 * MINUTE, 1], [NOW - 57 * MINUTE, 9], [NOW - 5 * MINUTE, 7], [NOW + MINUTE, 0]];
    expect(hourLows(readings, NOW, 3)).toEqual([[NOW - 5 * MINUTE, 7], null, null]);
    expect(hourLow(readings, NOW)).toEqual({ lowMb: 7, growthMb: null });
    expect(hourLow([], NOW)).toBeNull();
    expect(swingOf([], NOW)).toBeNull();
  });
});

describe("the alert of a drive that swings", () => {
  const history = (free: (back: number) => number, freeMb = free(0)) => {
    const readings = minutes(6, free);
    return { mount: "D:", freeMb, totalMb: 200_000, trend: trendOf(free), swing: swingOf(readings, NOW), droppedMb: Math.max(0, free(59) - freeMb), windowMinutes: 59 };
  };

  it("leads with the slope and its interval, then gives the range and the difference", () => {
    const [alert] = detect(input([history(swingingFree)]));
    expect(alert?.message).toMatch(/^Drive D: has 12\.2 GiB free of 195 GiB\. It loses 1\d\d MiB an hour over 6 hours \(98% interval: \d+ MiB to \d+ MiB\)\. That is 2\.\d GiB a day, so the drive is full in 5\.\d days\. In the last 6 hours, its free space was between 12\.2 GiB and 15\.\d GiB\. It is 2\.\d GiB less than one hour ago\./);
  });

  it("gives the days left from the free space and the loss: less than one day, and no days for a gain (H72)", () => {
    // 2 GiB an hour and 9.8 GiB free: 5 hours.
    const fast = detect(input([history((back) => 10_000 + (back * 2048) / 60)]));
    expect(fast[0]?.message).toContain("That is 48 GiB a day, so the drive is full in less than a day.");
    const gain = detect(input([history((back) => 10_000 - (back * 100) / 60)]));
    expect(gain[0]?.message).toContain("It gains 100 MiB an hour");
    expect(gain[0]?.message).not.toContain("a day");
  });

  it("gives no loss for a swing with no net growth", () => {
    const [alert] = detect(input([history((back) => 15_000 - (back % 47 < 9 ? 2458 : 0))]));
    expect(alert?.message).toContain("It has no clear trend over 6 hours");
    expect(alert?.message).not.toContain("It loses");
  });

  it("does not name an owner as a writer of the drive, because the drive of a write is not known", () => {
    const writes = [{ owner: "session:shop", kind: "session" as const, mbPerMin: 50, mbLastHour: 6144 }];
    const disks = [{ mount: "C:", freeMb: 400_000, totalMb: 974_848 }, { mount: "D:", freeMb: swingingFree(0), totalMb: 200_000 }];
    const [alert] = detect(input([history(swingingFree)], { writes, disks }));
    expect(alert?.message).toContain("Most writes on all drives in the last hour: session:shop 6 GB. headroom has no count for each drive, so these can be writes to another drive.");
    // With one drive, the writes go to that drive.
    expect(detect(input([history(swingingFree)], { writes }))[0]?.message).toContain("Most writes in the last hour: session:shop 6 GB.");
  });

  it("starts the forecast at the trend, so the swing of the last minute does not move it", () => {
    const quiet = (back: number): number => 15_000 + (back * 100) / 60;
    const target = { on: "free", amount: 5120, name: "critical" } as const;
    const at = (free: (back: number) => number): number => {
      const trend = driveTrend(trendOf(free));
      expect(trend).not.toBeNull();
      return trend === null ? 0 : (forecastFrom(trend, target, NOW)?.minutes ?? 0);
    };
    expect(Math.abs(at(swingingFree) - at(quiet)) / at(quiet)).toBeLessThan(0.15);
    expect(driveTrend(trendOf(() => 15_000))).toBeNull();
  });
});

describe("the alert of a kernel pool that swings", () => {
  const paged = (value: (back: number) => number) =>
    detect(input([], { memory: { ...memory, kernelPagedMb: value(0) }, pagedLow: hourLow(minutes(2, value), NOW), autoDrain: { levelMb: 5000, poolsMb: 5500, forecast: null } })).find((alert) => alert.id === "pool:paged")?.message;

  it("gives the lowest size of the hour, and a growth only when the lowest size grows", () => {
    // The pool swings by 900 MB, and it is at the top of a swing at this time.
    const swing = (back: number): number => 4000 + (back % 20 < 10 ? 900 : 0);
    expect(paged(swing)).toContain("Its lowest size in the last hour is 3.9 GB.");
    expect(paged(swing)).not.toContain("above the lowest size");
    expect(paged((back) => swing(back) + (back < 60 ? 300 : 0))).toContain("Its lowest size in the last hour is 4.2 GB, 300 MB above the lowest size of the hour before.");
  });
});
