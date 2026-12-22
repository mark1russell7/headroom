import { random } from "@mark1russell7/rigor-generators";
import { describe, expect, it } from "vitest";
import { crashRanks, type RateSample } from "./crash-rank.ts";

const MINUTE = 60_000;
const samples: RateSample[] = Array.from({ length: 100 }, (_, at) => ({ at: at * MINUTE, perMinute: at + 1 }));

describe("the rank test of the crashes", () => {
  it("gives the rank of the last sample before each crash, and the chance under a constant risk", () => {
    const ranks = crashRanks(samples, [95 * MINUTE + 4000, 91 * MINUTE + 59_999]);
    expect(ranks.crashes.map((each) => [each.sample?.perMinute, each.rank])).toEqual([[92, 0.92], [96, 0.96]]);
    expect(ranks.lowest).toBe(0.92);
    // 9 of the 100 samples have the rate of the lower crash or more.
    expect(ranks.chance).toBeCloseTo(0.09 ** 2, 12);
  });

  it("moves to another sample when the time of the crash moves past it", () => {
    const early = crashRanks(samples, [50 * MINUTE - 32]);
    const dump = crashRanks(samples, [50 * MINUTE + 4000]);
    expect([early.crashes[0]?.sample?.at, dump.crashes[0]?.sample?.at]).toEqual([49 * MINUTE, 50 * MINUTE]);
  });

  it("gives no rank with no sample near the crash", () => {
    expect(crashRanks(samples, [200 * MINUTE])).toMatchObject({ crashes: [{ sample: null, rank: null }], lowest: null, chance: null });
    expect(crashRanks([], [0])).toMatchObject({ samples: 0, chance: null });
    // The crash with no sample does not count in the chance.
    expect(crashRanks(samples, [99 * MINUTE, 200 * MINUTE]).chance).toBeCloseTo(0.01, 12);
  });

  it.each([1, 2, 3, 4, 5])("does not depend on the order of the samples or on a crash that comes two times (seed %i)", (seed) => {
    const draw = random(`crash-rank-${seed}`);
    const mixed = samples.map((sample) => ({ sample, key: draw.int(0, 1_000_000) })).sort((a, b) => a.key - b.key).map((each) => each.sample);
    const crashes = Array.from({ length: 4 }, () => draw.int(0, 99) * MINUTE);
    expect(crashRanks(mixed, [...crashes, ...crashes])).toEqual(crashRanks(samples, crashes));
  });
});
