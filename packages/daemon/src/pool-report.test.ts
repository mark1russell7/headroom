/** The tests of the days of the pool report: civil days of a time zone that is an input. */

import { describe, expect, it } from "vitest";
import { dayFolds } from "./pool-report.ts";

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
