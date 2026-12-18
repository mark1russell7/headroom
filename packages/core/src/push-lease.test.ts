import { random } from "@mark1russell7/rigor-generators";
import { quantile } from "@mark1russell7/rigor-statistics";
import { describe, expect, it } from "vitest";
import type { Lease } from "./broker.ts";
import { Engine } from "./engine.ts";
import type { JobKey } from "./predict.ts";
import type { Sampler } from "./sampler.ts";
import { Store } from "./store.ts";

// The gate of the push leases: --mem auto gives each push at least the 95th percentile of the measured peaks of the
// pushes of its repository, times 1.3. The store and the engine are real, so the gate reads the keys of the ladder.

const MARGIN = 1.3;
const LOCK = "0123456789abcdef";
const NEW_LOCK = "fedcba9876543210";

const sampler: Sampler = {
  memory: () => ({ totalMb: 28_000, availableMb: 20_000, commitMb: 30_000, commitLimitMb: 80_000, kernelPagedMb: 900, kernelNonpagedMb: 700 }),
  processes: () => [],
  close: () => undefined,
};

/** This function gives the key of a push of a repository, as the client makes it. */
function pushKey(repo: string, command = "git push", lock = LOCK): JobKey {
  return { kind: "push", repo, lock, filter: null, warm: true, packages: 800, command };
}

/** A store with the runs of a test, and the engine on it. */
class Runs {
  readonly store: Store = new Store(":memory:");
  readonly engine: Engine = new Engine({ sampler, store: this.store, now: () => 1_000_000_000, sessionsDir: "/nowhere" });
  #count = 0;

  /** This function writes a run that ended with a peak. Each run ends 1 second after the run before it. */
  add(key: JobKey, peakMb: number, job: string = key.command): void {
    const at = 900_000_000 + 1000 * ++this.#count;
    const id = `run-${this.#count}`;
    const lease: Lease = { id, holder: "shop", job, amounts: { memory: 2048 }, priority: 0, pid: null, ttlMs: 60_000, state: "released", requestedAt: at - 900, grantedAt: at - 800, endedAt: at, heartbeatAt: 0, reason: null, peakMb, exitCode: 0 };
    this.store.saveLease(lease);
    this.store.saveLeaseKey(id, key, { mb: null, rung: "none", runs: 0, peakMb: null }, { ms: null, from: null, runs: 0 });
  }

  /** This function gives the amount of --mem auto for a new push. */
  auto(key: JobKey, job = key.command): number {
    return this.engine.suggest(job, "shop", key).memoryMb ?? 0;
  }
}

describe("the auto lease of a git push", () => {
  it("is at least the 95th percentile of the peaks of its repository times 1.3", () => {
    // Full hook runs of a repository with ten checks peaked at 1019 to 1052 MB. The other repositories have light hooks.
    const measured: Readonly<Record<string, readonly number[]>> = { shop: [1019, 1041, 1052], vex: [372, 310, 184], atlas: [143], docs: [476, 438, 450, 455] };
    const runs = new Runs();
    for (const [repo, peaks] of Object.entries(measured)) peaks.forEach((peak, at) => runs.add(pushKey(repo, `git push origin ${repo}-${at}`), peak));
    for (const [repo, peaks] of Object.entries(measured)) {
      const amount = runs.auto(pushKey(repo, "git push origin next"));
      expect(amount, repo).toBeGreaterThanOrEqual(quantile(peaks, 0.95, "higher") * MARGIN);
      // The peaks of the other repositories do not count.
      expect(amount, repo).toBeLessThan(Math.max(...peaks) * MARGIN + 256);
    }
  });

  it("holds the gate for seeded peaks, with each count of runs", () => {
    const draw = random("push peaks");
    for (let count = 1; count <= 20; count++) {
      const runs = new Runs();
      const peaks = Array.from({ length: count }, () => draw.range(120, 2400));
      peaks.forEach((peak, at) => runs.add(pushKey("shop", `git push origin b${at}`), peak));
      expect(runs.auto(pushKey("shop", "git push origin next")), `${count} runs`).toBeGreaterThanOrEqual(quantile(peaks, 0.95, "higher") * MARGIN);
    }
  });

  it("does not count the other commands of the repository", () => {
    const runs = new Runs();
    runs.add(pushKey("shop", "git push origin a"), 200);
    runs.add({ ...pushKey("shop", "node scripts/gen.mjs"), kind: "other", filter: "." }, 6000);
    expect(runs.auto(pushKey("shop", "git push origin b"))).toBeLessThan(600);
  });

  it("stays at the past peaks of the repository after a light push of a new lockfile or of the same text", () => {
    const runs = new Runs();
    for (const peak of [1019, 1041, 1052]) runs.add(pushKey("shop", `git push origin p${peak}`), peak);
    runs.add(pushKey("shop", "git push", NEW_LOCK), 150);
    expect(runs.auto(pushKey("shop", "git push", NEW_LOCK))).toBeGreaterThanOrEqual(1052 * MARGIN);
    expect(runs.engine.suggest("git push", "shop", pushKey("shop", "git push", NEW_LOCK))).toMatchObject({ rung: "repo", runs: 4, peakMb: 1052 });
  });
});
