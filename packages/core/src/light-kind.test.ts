import { describe, expect, it } from "vitest";
import { Engine } from "./engine.ts";
import { autoDefaultMb, LIGHT_DEFAULT_MB, predictMemory, type JobKey, type PeakReads } from "./predict.ts";
import { replayLeases } from "./replay.ts";
import { PEAK_RULE } from "./predict.ts";
import type { Sampler } from "./sampler.ts";
import { Store } from "./store.ts";

const TEST: JobKey = { kind: "test", repo: "shop", lock: "0123456789abcdef", filter: ".", warm: true, packages: 400, command: "pnpm test" };
const GIT: JobKey = { ...TEST, kind: "git", command: "git commit -m <id>" };

const sampler: Sampler = {
  memory: () => ({ totalMb: 28_000, availableMb: 20_000, commitMb: 30_000, commitLimitMb: 80_000, kernelPagedMb: 900, kernelNonpagedMb: 1000 }),
  processes: () => [],
  close: () => undefined,
};

describe("the light kinds (H222)", () => {
  it("sizes a git command from the runs of the git kind, not from the tests of its repository", () => {
    let now = 1_000_000;
    const engine = new Engine({ sampler, store: new Store(":memory:"), sessionsDir: "/nowhere", now: () => now });
    const run = (job: string, key: JobKey, peakMb: number): void => {
      const lease = engine.request({ holder: "shop", job, amounts: { memory: 2000 }, ttlMs: 600_000, key });
      now += 10_000;
      engine.release(lease.id, "the job ended", peakMb, undefined, { code: 0, signal: null });
    };
    for (let at = 0; at < 12; at++) run(`tests ${at}`, TEST, 1400);
    // With no run of the git kind, the repository gives nothing. The client then takes the small default.
    expect(engine.suggest("commit a", "shop", GIT)).toMatchObject({ memoryMb: null, rung: "none" });
    expect(autoDefaultMb("git", 1024)).toBe(LIGHT_DEFAULT_MB);
    for (let at = 0; at < 3; at++) run(`old commit ${at}`, { ...GIT, repo: "tools" }, 90);
    expect(engine.suggest("commit a", "shop", GIT)).toMatchObject({ memoryMb: 256, rung: "kind", runs: 3, peakMb: 90 });
    // The runs of the git kind in the same repository come first: its commit hook can be heavy.
    run("commit in shop", GIT, 500);
    expect(engine.suggest("commit b", "shop", GIT)).toMatchObject({ memoryMb: 704, rung: "key", runs: 1 });
    expect(engine.suggest("tests new", "shop", TEST)).toMatchObject({ rung: "key", peakMb: 1400 });
    engine.close();
  });

  it("does not use the fit on the packages for a light kind", () => {
    const reads: PeakReads = { own: () => [], job: () => [], key: () => [], repo: () => [], sized: () => Array.from({ length: 20 }, (_, at) => ({ packages: 100 + at * 50, peakMb: 300 + at * 60 })), kind: () => [90] };
    expect(predictMemory(reads, GIT)).toMatchObject({ rung: "kind", mb: 256 });
    expect(predictMemory(reads, TEST).rung).toBe("fit");
  });

  it("gives the default of the kind, also in the replay of the report", () => {
    expect([autoDefaultMb("read", 1024), autoDefaultMb("git", 128), autoDefaultMb("other", 1024), autoDefaultMb(null, 1024), autoDefaultMb(undefined, 1024)]).toEqual([256, 128, 1024, 1024, 1024]);
    const lease = { id: "a", holder: "shop", job: "commit", state: "released", memoryMb: 1024, peakMb: 60, requestedAt: 1, grantedAt: 1, endedAt: 2, exitCode: 0, keyed: null };
    expect(replayLeases([lease], { rule: PEAK_RULE, ladder: true, defaultMb: 1024, since: 0, keyOf: () => GIT })[0]).toMatchObject({ rung: "none", requestMb: 256 });
  });
});
