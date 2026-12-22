import { afterEach, describe, expect, it } from "vitest";
import { PERSON_PRIORITY } from "./broker.ts";
import { Engine } from "./engine.ts";
import { checkPersonHolders, FORCE_REFUSED_CODE, ForceRefusedError, isPersonHolder, PERSON_HOLDERS_MAX, personHoldersOf } from "./person.ts";
import { Store } from "./store.ts";
import type { Sampler } from "./sampler.ts";

const RESERVE_MB = 1000;
const engines: Engine[] = [];

afterEach(() => {
  for (const engine of engines.splice(0)) engine.close();
});

/** This function gives an engine of a computer of 16 GB with a reserve of 1000 MB. `availableMb` is the free memory at each read. */
function setup(availableMb: number, userName: string | null = "ana") {
  let now = 1_000_000;
  const memory = { free: availableMb };
  const sampler: Sampler = {
    memory: () => ({ totalMb: 16_000, availableMb: memory.free, commitMb: 0, commitLimitMb: 0, kernelPagedMb: 0, kernelNonpagedMb: 0 }),
    processes: () => [],
    close: () => undefined,
  };
  const engine = new Engine({ sampler, store: new Store(":memory:"), now: () => now, sessionsDir: "/nowhere", reserveMb: RESERVE_MB, userName });
  engines.push(engine);
  engine.tick();
  const ask = (holder: string, mb: number, more: { priority?: number; force?: boolean } = {}) => engine.request({ holder, job: `${holder} ${mb}`, amounts: { memory: mb }, ttlMs: 86_400_000, ...more });
  const stateOf = (lease: { id: string }): string | undefined => engine.get(lease.id)?.state;
  const advance = (ms: number): void => {
    now += ms;
    engine.tick();
  };
  return { engine, ask, stateOf, advance, memory };
}

describe("the person class of a lease", () => {
  it("goes before each session lease that waits, also after a long wait of that lease", () => {
    const { engine, ask, stateOf, advance } = setup(7000);
    const build = ask("shop", 6000);
    const first = ask("client", 5000);
    const second = ask("site", 5000, { priority: 50 });
    advance(3 * 3_600_000);
    const person = ask("ana", 5000);
    expect(person.priority).toBe(PERSON_PRIORITY);
    expect([build, first, second, person].map(stateOf)).toEqual(["granted", "waiting", "waiting", "waiting"]);
    engine.release(build.id);
    expect([first, second, person].map(stateOf)).toEqual(["waiting", "waiting", "granted"]);
  });

  it("does not pass the memory reserve", () => {
    const { ask, stateOf, advance, memory } = setup(3000);
    // 3000 MB are free, and the leases get 2000 MB of them.
    const person = ask("ana", 2500);
    expect(stateOf(person)).toBe("waiting");
    expect(person.reason).toMatch(/waits for memory: needs 2500, 2000 free/);
    memory.free = 3500;
    advance(10_000);
    expect(stateOf(person)).toBe("granted");
  });

  it("passes the memory reserve with force, but not the free memory", () => {
    const { ask, stateOf } = setup(3000);
    expect(stateOf(ask("ana", 3500, { force: true }))).toBe("waiting");
    const { ask: again } = setup(3000);
    const forced = again("ana", 2500, { force: true });
    expect([forced.state, forced.conditions?.force]).toEqual(["granted", true]);
    // The next lease finds no room: the forced lease holds a part of the reserve.
    expect(again("shop", 1).state).toBe("waiting");
  });

  it("refuses force of a holder that is not a person, and makes no lease", () => {
    const { engine, ask } = setup(3000);
    expect(() => ask("shop", 100, { force: true })).toThrow(ForceRefusedError);
    expect(() => engine.fits({ holder: "shop", job: "test", amounts: { memory: 100 }, force: true })).toThrow(ForceRefusedError);
    expect(new ForceRefusedError("shop")).toMatchObject({ code: FORCE_REFUSED_CODE, name: "ForceRefusedError" });
    expect(engine.status().leases).toEqual([]);
  });

  it("keeps the stated priority of a person", () => {
    const { ask } = setup(3000);
    expect(ask("ana", 100, { priority: 0 }).priority).toBe(0);
    expect(ask("ana", 100, { priority: 0, force: true })).toMatchObject({ priority: 0, conditions: { force: true } });
  });

  it("gives the class in the dry tick too", () => {
    const { engine, ask } = setup(7000);
    ask("shop", 5500);
    ask("client", 5000);
    // 500 MB are free. The first request of a session keeps no room yet, and the reserve holds for a person.
    expect(engine.fits({ holder: "ana", job: "test", amounts: { memory: 400 } })).toMatchObject({ fits: true });
    expect(engine.fits({ holder: "ana", job: "test", amounts: { memory: 1200 } })).toMatchObject({ fits: false });
    expect(engine.fits({ holder: "ana", job: "test", amounts: { memory: 1200 }, force: true })).toMatchObject({ fits: true });
  });

  it("does not cancel a forced lease above the capacity less the reserve", () => {
    const { ask } = setup(3000);
    expect(ask("ana", 15_500).state).toBe("cancelled");
    expect(ask("ana", 15_500, { force: true }).state).toBe("waiting");
  });

  it("reads the persons from the setting, and the user of the daemon without it", () => {
    const { engine, ask } = setup(3000);
    expect(engine.personHolders()).toEqual(["ana"]);
    expect(engine.setConfig({ personHolders: ["ben", "Ben ", "eve"] }).personHolders).toEqual(["ben", "eve"]);
    expect([ask("ana", 1).priority, ask("BEN", 1).priority]).toEqual([0, PERSON_PRIORITY]);
    engine.setConfig({ personHolders: [] });
    expect([engine.personHolders(), ask("ben", 1).priority]).toEqual([[], 0]);
    expect(engine.setConfig({ personHolders: null }).personHolders).toBeNull();
    expect(engine.personHolders()).toEqual(["ana"]);
    expect(() => engine.setConfig({ personHolders: [" "] })).toThrow(RangeError);
    expect(setup(3000, null).engine.personHolders()).toEqual([]);
  });
});

describe("the list of the person holders", () => {
  it("compares names without case, and keeps no double name", () => {
    expect([isPersonHolder("Ana", ["ana"]), isPersonHolder("shop", ["ana"]), isPersonHolder("ana", [])]).toEqual([true, false, false]);
    expect(checkPersonHolders(["ana", "ANA", " ben "])).toEqual(["ana", "ben"]);
    expect(() => checkPersonHolders(Array.from({ length: PERSON_HOLDERS_MAX + 1 }, (_, index) => `p${index}`))).toThrow(RangeError);
  });

  it("gives no person for a text that is not a valid list", () => {
    expect(personHoldersOf(undefined)).toBeNull();
    expect(personHoldersOf('["ana"]')).toEqual(["ana"]);
    for (const bad of ["no json", '"ana"', "[1]", '[""]']) expect(personHoldersOf(bad)).toEqual([]);
  });
});
