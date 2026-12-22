import { describe, expect, it } from "vitest";
import { utcClock } from "./clock-text.ts";
import { conditionWait, isConditionWait } from "./conditions.ts";
import { Engine } from "./engine.ts";
import { checkNight, NO_NIGHT, NO_NIGHT_WAIT, nightLine, nightReserve, nightState, parseNight } from "./night.ts";
import type { Sampler } from "./sampler.ts";
import { Store } from "./store.ts";

const ZONE = "America/New_York";
const HOUR = 3_600_000;

describe("the quiet hours (H42)", () => {
  it("reads two local times, and refuses each other text", () => {
    expect(parseNight("22:00-07:00", ZONE)).toEqual({ zone: ZONE, start: "22:00", end: "07:00" });
    expect(checkNight(" 9:30 - 17:00 ")).toBe("09:30-17:00");
    for (const bad of ["22:00", "22:00-22:00", "25:00-07:00", "22:00-07:00-08:00", "night", ""]) {
      expect(parseNight(bad, ZONE)).toBeNull();
      expect(() => checkNight(bad)).toThrow(/two different local times, for example 22:00-07:00/);
    }
  });

  it("knows the hours across midnight, and the next start or end", () => {
    const evening = Date.parse("2026-12-22T21:00:00-05:00");
    expect(nightState("22:00-07:00", evening, ZONE)).toEqual({ hours: "22:00-07:00", active: false, nextAt: evening + HOUR });
    expect(nightState("22:00-07:00", evening + HOUR, ZONE)).toEqual({ hours: "22:00-07:00", active: true, nextAt: evening + 10 * HOUR });
    expect(nightState("22:00-07:00", evening + 10 * HOUR, ZONE).active).toBe(false);
    // The clock goes forward on 2027-03-14: the night has one hour less.
    const spring = Date.parse("2027-03-13T22:00:00-05:00");
    expect(nightState("22:00-07:00", spring, ZONE).nextAt).toBe(spring + 8 * HOUR);
    expect(nightState(null, evening, ZONE)).toEqual(NO_NIGHT);
    expect(nightState("bad", evening, ZONE)).toEqual(NO_NIGHT);
  });

  it("leaves the cores of the night to the leases, and never lowers the reserve", () => {
    const on = { hours: "22:00-07:00", active: true, nextAt: null };
    expect(nightReserve(2, on, 4, 16)).toBe(12);
    expect(nightReserve(2, on, 16, 16)).toBe(2);
    expect(nightReserve(2, on, null, 16)).toBe(2);
    expect(nightReserve(2, { ...on, active: false }, 4, 16)).toBe(2);
  });

  it("writes a status line only in the quiet hours", () => {
    expect(nightLine(undefined, String)).toBeNull();
    expect(nightLine({ ...NO_NIGHT, cores: 4 }, String)).toBeNull();
    expect(nightLine({ hours: "22:00-07:00", active: true, nextAt: 5, cores: null }, String)).toBe("Quiet hours: on until 5.");
    expect(nightLine({ hours: "22:00-07:00", active: true, nextAt: 5, cores: 1 }, String)).toBe("Quiet hours: on until 5. The jobs share 1 core and run in efficiency mode.");
  });
});

describe("the engine in the quiet hours (H42)", () => {
  function setup(first: number) {
    let now = first;
    const sampler: Sampler = {
      memory: () => ({ totalMb: 28_000, availableMb: 20_000, commitMb: 30_000, commitLimitMb: 80_000, kernelPagedMb: 900, kernelNonpagedMb: 1000 }),
      processes: () => [],
      close: () => undefined,
    };
    const engine = new Engine({ sampler, store: new Store(":memory:"), now: () => now, sessionsDir: "/nowhere", processors: 16 });
    engine.tick();
    return { engine, to: (at: number): void => { now = at; engine.tick(); } };
  }
  // The local evening of the computer that runs the test.
  const evening = new Date(2026, 11, 22, 21, 0).getTime();
  const suite = { holder: "shop", job: "pnpm e2e", amounts: { memory: 512 }, ttlMs: 86_400_000 };

  it("holds a job with --when night until the start, and names the command with no hours", () => {
    const { engine, to } = setup(evening);
    const lease = engine.request({ ...suite, when: ["night"] });
    expect(lease).toMatchObject({ state: "waiting", reason: NO_NIGHT_WAIT });
    expect(isConditionWait(lease.reason)).toBe(true);
    engine.setConfig({ night: "22:00-07:00" });
    to(evening + 60_000);
    expect(engine.get(lease.id)?.reason).toBe(`waits until the quiet hours start at ${utcClock(evening + HOUR)} (22:00-07:00 local time)`);
    to(evening + HOUR);
    expect(engine.get(lease.id)?.state).toBe("granted");
    // The job continues after the night, and its record tells it.
    to(new Date(2026, 11, 23, 7, 1).getTime());
    expect(engine.get(lease.id)?.unmet).toMatchObject({ condition: "night", state: "outside the quiet hours" });
  });

  it("gives the leases the cores of the night only in the quiet hours, with efficiency mode", () => {
    const { engine, to } = setup(evening);
    const day = engine.request({ ...suite, amounts: { cpu: 6 } });
    expect(day.state).toBe("granted");
    expect(engine.ecoOf(day)).toEqual({ on: false, reason: null });
    engine.setConfig({ night: "22:00-07:00", nightCores: 4 });
    expect(engine.status()).toMatchObject({ cpuReserve: 2, night: { hours: "22:00-07:00", active: false, cores: 4 } });
    to(evening + HOUR);
    expect(engine.status()).toMatchObject({ cpuReserve: 12, night: { active: true } });
    expect(engine.ecoOf(day)).toEqual({ on: true, reason: "the quiet hours keep the fans quiet" });
    const second = engine.request({ ...suite, job: "pnpm build", amounts: { cpu: 6 } });
    expect(second.state).toBe("waiting");
    to(new Date(2026, 11, 23, 7, 1).getTime());
    expect(engine.get(second.id)?.state).toBe("granted");
    expect(engine.ecoOf(day).on).toBe(false);
  });

  it("keeps the full speed of the night with hours and no limit of cores", () => {
    const { engine, to } = setup(evening);
    engine.setConfig({ night: "22:00-07:00" });
    to(evening + HOUR);
    expect(engine.status().cpuReserve).toBe(2);
    expect(engine.ecoOf(engine.request(suite))).toEqual({ on: false, reason: null });
  });

  it("refuses wrong settings, and removes the hours with null", () => {
    const { engine } = setup(evening);
    expect(() => engine.setConfig({ night: "22-7" })).toThrow(RangeError);
    expect(() => engine.setConfig({ nightCores: 0 })).toThrow(/above 0 and up to 16/);
    expect(() => engine.setConfig({ nightCores: 17 })).toThrow(RangeError);
    expect(engine.setConfig({ night: "22:00-07:00", nightCores: 4 })).toMatchObject({ night: "22:00-07:00", nightCores: 4 });
    expect(engine.setConfig({ night: null, nightCores: null })).toMatchObject({ night: null, nightCores: null });
  });

  it("fails closed when the facts have no quiet hours", () => {
    const { engine } = setup(evening);
    const lease = engine.request({ ...suite, when: ["night"] });
    expect(conditionWait(lease, { now: evening, ac: true, percent: null, usage: { state: "unset" }, starts: null, presence: null }, null)).toBe(NO_NIGHT_WAIT);
  });
});
