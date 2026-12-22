import { quantile } from "@mark1russell7/rigor-statistics";
import { describe, expect, it } from "vitest";
import { CAP_DERIVE_DAYS, CAP_DERIVE_MAX, CAP_DERIVE_STEP, CAP_DERIVE_WAIT_MS, capDeriveMostLate, deriveStartCap } from "./cap-derive.ts";
import type { StartSample } from "./cap-replay.ts";
import type { StartCap } from "./start-cap.ts";

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;

/** The samples of some days, one each 10 minutes. The start rate goes evenly from 1,000 to 3,000 a minute. */
function samplesOf(days: number): StartSample[] {
  const count = days * 144 + 1;
  return Array.from({ length: count }, (_, index) => ({ at: index * 10 * MINUTE, perMinute: 1000 + (2000 * index) / (count - 1), poolsMb: 4000, cost: null, prior: { peak: 162, window: 100 } }));
}

/** 2 of 100 jobs wait. Their wait gets shorter with a higher cap: 2 minutes at 3,000 a minute, and less above it. */
const waitsWith = (cap: StartCap): number[] => Array.from({ length: 100 }, (_, index) => (index < 2 ? (3000 * 2 * MINUTE) / (cap.at(-1)?.perMinute ?? 1) : 0));

/** This function derives the cap with one grant at each sample. */
const derive = (samples: readonly StartSample[], waits: (cap: StartCap) => readonly number[]) => deriveStartCap(samples, samples.map((sample) => sample.at), (cap) => ({ waitsMs: waits(cap), stopped: false }));

describe("the derivation of the start cap (H200)", () => {
  it("gives the lowest cap with a p99 wait under 2 minutes, and the median rate for the first hour", () => {
    const derived = derive(samplesOf(7), waitsWith);
    expect(derived.cap).toEqual([{ afterMs: 0, perMinute: 2000 }, { afterMs: 60 * MINUTE, perMinute: 3500 }]);
    expect(derived.tries.map((each) => each.perMinute)).toEqual([2500, 3000, 3500, 5000]);
    // A wait of exactly 2 minutes does not pass.
    expect(derived.tries[1]).toMatchObject({ perMinute: 3000, leases: 100, heldShare: 0.02, p99WaitMs: 2 * MINUTE });
    expect(derived).toMatchObject({ enough: true, medianPerMinute: 2000, priorPerMinute: 162 });
    expect(derived.days).toBeCloseTo(CAP_DERIVE_DAYS, 5);
  });

  it("keeps the first hour at or under the later cap", () => {
    expect(derive(samplesOf(7), () => [0]).cap).toEqual([{ afterMs: 0, perMinute: CAP_DERIVE_STEP }, { afterMs: 60 * MINUTE, perMinute: CAP_DERIVE_STEP }]);
  });

  it("reads the rate at the grants, and gives the first hour at least one step", () => {
    // The computer is quiet but for one hour, and all the grants are in that hour.
    const samples = samplesOf(7).map((sample, index) => ({ ...sample, perMinute: index < 6 ? 1500 : 3 }));
    const busy = samples.slice(0, 6).map((sample) => sample.at);
    expect(deriveStartCap(samples, busy, (cap) => ({ waitsMs: waitsWith(cap), stopped: false }))).toMatchObject({ medianPerMinute: 1500, cap: [{ perMinute: 1500 }, { perMinute: 3500 }] });
    expect(derive(samples, waitsWith)).toMatchObject({ medianPerMinute: 3, cap: [{ perMinute: CAP_DERIVE_STEP }, { perMinute: 3500 }] });
    // The replay of each value has one step, so the value of the first hour has no effect on the later value.
    const tried: StartCap[] = [];
    derive(samples, (cap) => (tried.push(cap), waitsWith(cap)));
    expect(tried.every((cap) => cap.length === 1)).toBe(true);
  });

  it("does not pass a value whose replay stopped, and stops only when the 99th percentile cannot pass", () => {
    const samples = samplesOf(7);
    const stops = deriveStartCap(samples, samples.map((sample) => sample.at), (cap) => ({ waitsMs: [0], stopped: (cap[0]?.perMinute ?? 0) < 4000 }));
    expect(stops.cap?.at(-1)?.perMinute).toBe(4000);
    expect(stops.tries.find((each) => each.perMinute === 3500)).toMatchObject({ stopped: true });
    for (const jobs of [1, 2, 6, 100, 101, 102, 1500]) {
      const late = capDeriveMostLate(jobs) + 1;
      if (late > jobs) continue;
      expect(quantile(Array.from({ length: jobs }, (_, index) => (index < late ? CAP_DERIVE_WAIT_MS : 0)), 0.99)).toBe(CAP_DERIVE_WAIT_MS);
    }
  });

  it("does not count the time of a gap, so a short history is not enough", () => {
    expect(derive(samplesOf(3), waitsWith)).toMatchObject({ enough: false, cap: [{ perMinute: 2000 }, { perMinute: 3500 }] });
    const two = [...samplesOf(3), ...samplesOf(3).map((sample) => ({ ...sample, at: sample.at + 6 * DAY }))];
    expect(derive(two, waitsWith)).toMatchObject({ enough: false });
    expect(derive(two, waitsWith).days).toBeCloseTo(6, 5);
  });

  it("gives no cap with no job, with no start rate, and with no value that passes", () => {
    expect(derive(samplesOf(7), () => [])).toMatchObject({ cap: null, tries: [] });
    expect(derive(samplesOf(7).map((sample) => ({ ...sample, perMinute: null })), waitsWith)).toMatchObject({ cap: null, medianPerMinute: null, enough: false });
    const never = derive(samplesOf(7), () => [10 * MINUTE]);
    expect(never.cap).toBeNull();
    expect(never.tries.at(-1)?.perMinute).toBe(CAP_DERIVE_MAX);
  });
});
