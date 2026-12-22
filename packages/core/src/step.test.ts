import { describe, expect, it } from "vitest";
import { diskTrend, driveLoss, driveText, type FreeReading } from "./disk-trend.ts";
import { fitTrend, forecast, forecastText, type ResourcePoint } from "./forecast.ts";
import { findStep, stepText, withoutStep } from "./step.ts";

const GB = 1024;
const TOTAL = 756 * GB;

/** The case of 2026-11-19: 242.8 GB through 02:42:55Z, 227.3 GB from 02:43:56Z, and 0.4 GB less each hour, over 30 minutes. */
const FIRST = Date.UTC(2026, 10, 19, 2, 23, 55);
const pageFile: FreeReading[] = Array.from({ length: 31 }, (_, minute): FreeReading => [
  FIRST + minute * 60_000 + (minute > 19 ? 1000 : 0),
  (minute > 19 ? 227.3 : 242.8) * GB - ((minute - 19) * 0.4 * GB) / 60,
]);
const points = (readings: readonly FreeReading[]): ResourcePoint[] => readings.map(([at, free]): ResourcePoint => [at, TOTAL - free, free]);

describe("the step rule", () => {
  it("names the step of a page file with its minute, and gives the rate of the rest", () => {
    const loss = driveLoss(pageFile);
    expect(loss.step?.amount).toBeCloseTo(-15.5 * GB, -2);
    expect(loss.dropMbPerHour).toBeGreaterThan(400);
    expect(loss.dropMbPerHour).toBeLessThan(420);
    // The difference of the two ends stays the full difference.
    expect(loss.droppedMb).toBeGreaterThan(15.5 * GB);
    expect(driveText({ mount: "C:", freeMb: 227 * GB, totalMb: TOTAL, ...loss })).toMatch(/^C: 227 GiB free of 756 GiB \(a step of -15\.5 GiB at 02:43Z, then 4[01]\d MiB less each hour\)$/);
  });

  it("gives no loss after a step with 11 flat samples", () => {
    const flat = pageFile.map(([at], minute): FreeReading => [at, (minute > 19 ? 227.3 : 242.8) * GB]);
    const loss = driveLoss(flat);
    expect(loss.dropMbPerHour).toBe(0);
    expect(driveText({ mount: "C:", freeMb: 227.3 * GB, totalMb: TOTAL, ...loss })).toBe("C: 227 GiB free of 756 GiB (a step of -15.5 GiB at 02:43Z, then no loss)");
  });

  it("uses the rate without the step for the forecast of a limit", () => {
    const target = { on: "free", amount: 20 * GB, name: "warning" } as const;
    const near = forecast(points(pageFile), target);
    expect(near?.rate).toBeCloseTo(-0.4 * GB, 0);
    // 207 GB at 0.4 GB each hour is 21 days. The rate with the step gives 7 hours.
    expect(near?.minutes).toBeGreaterThan(20 * 1440);
    const text = forecastText({ id: "disk:C:", kind: "disk", unit: "MB", capacity: TOTAL, forecast: near ?? undefined });
    expect(text).toMatch(/^Drive C: 20 GB free in 2\d days \(at .*, confidence 1\.00, without a step of -15\.5 GB at 02:43Z\)\.$/);
  });

  it("gives no step for a steady loss, and keeps its rate", () => {
    const steady = pageFile.map(([at], minute): FreeReading => [at, 242.8 * GB - minute * 500]);
    expect(driveLoss(steady).step).toBeNull();
    expect(driveLoss(steady).dropMbPerHour).toBeGreaterThan(29_900);
    expect(fitTrend(points(steady), "free")).not.toHaveProperty("step");
  });

  it("uses the same rule for a step of the memory", () => {
    const memory = Array.from({ length: 40 }, (_, minute): ResourcePoint => [FIRST + minute * 60_000, 9000 + minute * 10 + (minute >= 20 ? 6000 : 0), null]);
    expect(fitTrend(memory, "used")).toMatchObject({ rate: 600, step: { at: FIRST + 20 * 60_000, amount: 6000 } });
  });

  it("gives no step for a change that comes back, for noise and for few values", () => {
    const values = (each: (minute: number) => number) => Array.from({ length: 31 }, (_, minute) => ({ t: minute * 60_000, v: each(minute) }));
    expect(findStep(values((minute) => (minute >= 10 && minute < 13 ? -3000 : 0)))).toBeNull();
    expect(findStep(values((minute) => (minute % 2) * 50))).toBeNull();
    expect(findStep(values(() => 7))).toBeNull();
    expect(findStep(values((minute) => (minute === 1 ? 5 : 0)).slice(0, 3))).toBeNull();
  });

  it("names a gain with a plus sign, and changes no value with no step", () => {
    expect(stepText({ at: FIRST, amount: 80 }, (amount) => `${amount} GB`)).toBe("a step of +80 GB at 02:23Z");
    expect(withoutStep([{ t: 1, v: 2 }], null)).toEqual([{ t: 1, v: 2 }]);
  });

  it("keeps the step out of the trend of 6 hours", () => {
    const day = Array.from({ length: 361 }, (_, minute): FreeReading => [FIRST + minute * 60_000, 243 * GB - (minute >= 200 ? 15.5 * GB : 0)]);
    const trend = diskTrend(day);
    expect(trend).toMatchObject({ mbPerHour: 0, minutesToFull: null, step: { amount: -15.5 * GB } });
    expect(driveText({ mount: "C:", freeMb: 227.5 * GB, totalMb: TOTAL, dropMbPerHour: 0, trend })).toBe("C: 228 GiB free of 756 GiB (a step of -15.5 GiB at 05:43Z, then no clear loss over 6 h)");
  });
});
