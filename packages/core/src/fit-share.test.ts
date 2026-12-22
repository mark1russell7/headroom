import { describe, expect, it } from "vitest";
import { Engine } from "./engine.ts";
import { FIT_SHARE_LOW, fitShare, fitShareText, isLowShare } from "./fit-share.ts";
import type { Sampler } from "./sampler.ts";
import { Store } from "./store.ts";

const MINUTE = 60_000;

/** Six hours of samples: 19 of 360 minutes have 4400 MB available, and the other minutes have 2500 MB. */
const SAMPLES = Array.from({ length: 360 }, (_, minute) => (minute < 19 ? 4400 : 2500));

describe("the share of the recent samples in which a size fitted", () => {
  it("counts the samples that hold the size and the reserve", () => {
    const share = fitShare(SAMPLES, 2000, 2304);
    expect(share).toMatchObject({ needMb: 4304, samples: 360, fitted: 19, mostMb: 4400 });
    expect(share!.share).toBeCloseTo(0.053, 3);
    expect(isLowShare(share!)).toBe(true);
    expect(fitShareText(share!)).toContain("the size of 2.0 GB fitted in 5.3 % of the samples of the last 6 hours");
  });

  it("is not low for a size that fits, and for a window with few samples", () => {
    expect(isLowShare(fitShare(SAMPLES, 1000, 1024)!)).toBe(false);
    expect(isLowShare(fitShare([100, 100], 2000, 1024)!)).toBe(false);
    expect(fitShare([], 2000, 1024)).toBeNull();
    const atLimit = Array.from({ length: 100 }, (_, index) => (index < FIT_SHARE_LOW * 100 ? 9000 : 0));
    expect(isLowShare(fitShare(atLimit, 2000, 1024)!)).toBe(false);
  });

  it("falls to no sample when the size is above each of them", () => {
    expect(fitShareText(fitShare(SAMPLES, 9000, 1024)!)).toContain("fitted in none of the samples");
  });
});

describe("the share of a lease in the engine", () => {
  const start = 1_700_000_000_000;

  /** This function gives an engine with 6 hours of samples, and 2500 MB available at the last read. */
  function engine(clock: () => number): Engine {
    const memory = (availableMb: number) => ({ totalMb: 28_000, availableMb, commitMb: 1000, commitLimitMb: 80_000, kernelPagedMb: 900, kernelNonpagedMb: 900 });
    const sampler: Sampler = { memory: () => memory(2500), processes: () => [], close: () => undefined };
    const store = new Store(":memory:");
    SAMPLES.forEach((available, minute) => store.saveSample(start - (360 - minute) * MINUTE, memory(available), []));
    return new Engine({ sampler, store, sessionsDir: "/nowhere", now: clock });
  }

  it("gives the share of a waiting lease above the samples, and none for a size that fits or for a granted lease", () => {
    let now = start;
    const subject = engine(() => now);
    subject.tick();
    const large = subject.request({ holder: "a", job: "large", amounts: { memory: 3000 }, ttlMs: 3_600_000 });
    expect(large.state).toBe("waiting");
    expect(subject.lowShareOf(large)).toMatchObject({ fitted: 19, memoryMb: 3000 });
    const small = subject.request({ holder: "a", job: "small", amounts: { memory: 500 }, ttlMs: 3_600_000 });
    expect(subject.lowShareOf({ ...small, state: "waiting" })).toBeNull();
    expect(subject.lowShareOf({ ...large, state: "granted" })).toBeNull();
    // The share follows the time of the wait: after 1 hour, the 19 large samples of the first minutes are out of the window.
    now = start + 3_600_000;
    expect(subject.lowShareOf(large)).toMatchObject({ fitted: 0, memoryMb: 3000 });
    // A window with few samples tells nothing about the size.
    now = start + 5.8 * 3_600_000;
    expect(subject.lowShareOf(large)).toBeNull();
    subject.close();
  });
});
