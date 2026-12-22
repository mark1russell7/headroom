import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { utcClock, utcDayClock, utcMinutes, utcNear } from "./clock-text.ts";
import { unmetText } from "./conditions.ts";

const AT = Date.parse("2026-10-22T02:10:00Z");
let zone: string | undefined;

// A zone far from UTC shows a local clock: 22:10 on the day before.
beforeAll(() => {
  zone = process.env["TZ"];
  process.env["TZ"] = "America/New_York";
});

afterAll(() => {
  if (zone === undefined) delete process.env["TZ"];
  else process.env["TZ"] = zone;
});

describe("the clock of a text", () => {
  it("is UTC and names its zone, in a local zone that is not UTC", () => {
    expect(new Date(AT).getHours()).toBe(22);
    expect(utcMinutes(AT)).toBe("02:10");
    expect(utcClock(AT)).toBe("02:10 UTC");
    expect(utcDayClock(AT)).toBe("22 Oct 02:10 UTC");
  });

  it("gives the date only on another UTC day", () => {
    expect(utcNear(AT, AT + 60_000)).toBe("02:10 UTC");
    expect(utcNear(AT, AT + 86_400_000)).toBe("22 Oct 02:10 UTC");
  });

  it("names the zone of each time of a record without its condition", () => {
    const unmet = { condition: "ac" as const, state: "on battery", since: AT, until: AT + 900_000 };
    expect(unmetText(unmet)).toBe("ran without its condition ac: on battery from 02:10 UTC to 02:25 UTC");
  });
});
