import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { placeLease, type MachineOffer } from "./place.ts";

const here = (more: Partial<MachineOffer> = {}): MachineOffer => ({ machine: "here", local: true, os: "linux", startInMs: 0, transferMs: 0, ...more });
const there = (machine: string, more: Partial<MachineOffer> = {}): MachineOffer => ({ machine, local: false, os: "linux", startInMs: 0, transferMs: 10_000, ...more });

describe("the place of a lease", () => {
  it("keeps the job on this computer when it has room now", () => {
    expect(placeLease({}, [there("a", { transferMs: 0 }), here()])).toMatchObject({ machine: "here", local: true, why: "this computer has room now" });
  });

  it("counts the transfer: a far machine with room loses against a short local wait", () => {
    expect(placeLease({}, [here({ startInMs: 9000 }), there("a")]).machine).toBe("here");
    expect(placeLease({}, [here({ startInMs: 11_000 }), there("a")]).machine).toBe("a");
  });

  it("takes this computer at the same time, then the first name", () => {
    expect(placeLease({}, [there("a"), here({ startInMs: 10_000 })]).machine).toBe("here");
    expect(placeLease({}, [there("b"), there("a")]).machine).toBe("a");
  });

  it("puts a known start before an unknown start, and waits here when no start is known", () => {
    expect(placeLease({}, [here({ startInMs: null }), there("a", { startInMs: 3_600_000 })]).machine).toBe("a");
    expect(placeLease({}, [there("a", { startInMs: null }), here({ startInMs: null })])).toMatchObject({ machine: "here", why: "no machine knows a start, so the job waits in the first queue" });
  });

  it("names the reason of each machine that does not fit", () => {
    const place = placeLease({ os: "win32", zone: "jobs", has: ["browser"] }, [
      here({ os: "linux" }),
      there("a", { os: "win32" }),
      there("b", { os: "win32", zone: "fleet" }),
      there("c", { os: "win32", zone: "jobs" }),
      there("d", { os: "win32", zone: "jobs", has: ["browser"], never: true, reason: "it needs more memory than the machine has" }),
    ]);
    expect(place.machine).toBeNull();
    expect(place.rows.map((row) => [row.machine, row.refused])).toEqual([
      ["here", "it runs linux, and the job needs win32"],
      ["a", "it is in no zone, and the job needs the zone jobs"],
      ["b", "it is in the zone fleet, and the job needs the zone jobs"],
      ["c", "it does not have browser"],
      ["d", "it needs more memory than the machine has"],
    ]);
    expect(placeLease({}, []).machine).toBeNull();
  });

  it("gives no slower machine than the best one, for each order of the offers", () => {
    const time = fc.option(fc.integer({ min: 0, max: 100_000 }), { nil: null });
    const offers = fc.uniqueArray(fc.record({ machine: fc.constantFrom("here", "a", "b", "c", "d"), startInMs: time, transferMs: fc.integer({ min: 0, max: 50_000 }), never: fc.boolean() }), { selector: (each) => each.machine, minLength: 1 });
    fc.assert(
      fc.property(offers, (list) => {
        const all: MachineOffer[] = list.map((each) => ({ ...each, local: each.machine === "here", os: "linux" }));
        const place = placeLease({}, all);
        expect(placeLease({}, all.toReversed())).toEqual(place);
        const open = all.filter((each) => each.never !== true);
        if (open.length === 0) {
          expect(place.machine).toBeNull();
          return;
        }
        const readyAt = (each: MachineOffer): number => (each.startInMs === null ? Number.POSITIVE_INFINITY : each.startInMs + (each.local ? 0 : each.transferMs));
        const taken = open.find((each) => each.machine === place.machine);
        expect(taken).toBeDefined();
        expect(readyAt(taken as MachineOffer)).toBe(Math.min(...open.map(readyAt)));
      }),
    );
  });
});
