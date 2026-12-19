import { describe, expect, it } from "vitest";
import { Engine } from "./engine.ts";
import { LINUX_KERNEL_POOLS, platformOf, WINDOWS_KERNEL_POOLS, type KernelPools } from "./platform.ts";
import type { Sampler } from "./sampler.ts";
import { Store } from "./store.ts";

const MINUTE = 60_000;
const START = Date.UTC(2026, 9, 25, 1, 0);

/**
 * This function ticks an engine for 40 minutes. The paged reading grows 20 MB each minute, from 2,000 MB to 2,800 MB, and the
 * non-paged reading stays at 1,000 MB. The fit then reaches the warning level of the paged pool (4 GB) in approximately one hour.
 */
function pagedGrowth(kernelPools: KernelPools | undefined) {
  let now = START;
  let paged = 2000;
  const sampler: Sampler = {
    memory: () => ({ totalMb: 28_000, availableMb: 12_000, commitMb: 30_000, commitLimitMb: 80_000, kernelPagedMb: paged, kernelNonpagedMb: 1000 }),
    processes: () => [],
    bootedAt: () => 0,
    close: () => undefined,
  };
  const engine = new Engine({ sampler, store: new Store(":memory:"), now: () => now, sessionsDir: "/nowhere", kernelPools });
  for (let minute = 0; minute <= 40; minute += 1) {
    paged = 2000 + 20 * minute;
    engine.tick();
    now += MINUTE;
  }
  const status = engine.status();
  engine.close();
  return {
    resource: status.resources.find((each) => each.id === "pool:paged")?.forecast,
    budget: status.reboot.pools.find((each) => each.id === "pool:paged")?.forecast,
    reading: status.resources.find((each) => each.id === "pool:paged")?.used,
  };
}

describe("the forecast of the paged kernel pool by platform", () => {
  it("gives the forecast of the paged pool on Windows, also with no record given", () => {
    for (const pools of [WINDOWS_KERNEL_POOLS, platformOf("win32")?.kernelPools, undefined]) {
      const { resource, budget } = pagedGrowth(pools);
      expect(resource).toMatchObject({ target: { on: "used", amount: 4096, name: "warning" }, source: "fit" });
      expect(resource?.minutes).toBeGreaterThanOrEqual(60);
      expect(resource?.minutes).toBeLessThanOrEqual(75);
      expect(budget).toEqual(resource);
    }
  });

  it("gives no forecast of the reclaimable slab on Linux, and keeps the reading", () => {
    for (const pools of [LINUX_KERNEL_POOLS, platformOf("linux")?.kernelPools]) {
      const { resource, budget, reading } = pagedGrowth(pools);
      expect(resource).toBeUndefined();
      expect(budget).toBeNull();
      // The reading stays in the status. Only its forecast goes.
      expect(reading).toBe(2800);
    }
  });
});
