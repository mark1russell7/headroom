import { describe, expect, it } from "vitest";
import { Engine } from "./engine.ts";
import { parseMeminfo } from "./linux.ts";
import type { Sampler } from "./sampler.ts";
import { Store } from "./store.ts";

const HOUR = 3_600_000;
const MINUTE = 60_000;
const START = Date.UTC(2026, 11, 19, 1, 0);

/**
 * This function gives a `/proc/meminfo` text in kB. The default values are the read of the agents VM on 2026-12-19: 9.1 GB
 * of reclaimable slab, 1.2 GB of unreclaimable slab and 18.6 GB available.
 */
function meminfo(fields: { sReclaimable?: number; sUnreclaim?: number } = {}): string {
  const sReclaimable = fields.sReclaimable ?? 9_138_396;
  const sUnreclaim = fields.sUnreclaim ?? 1_216_112;
  return [
    "MemTotal:       32858000 kB",
    "MemFree:         2048000 kB",
    "MemAvailable:   18629764 kB",
    "Committed_AS:   20480000 kB",
    "CommitLimit:    32858000 kB",
    `SReclaimable:   ${sReclaimable} kB`,
    `SUnreclaim:     ${sUnreclaim} kB`,
    "KernelStack:       20480 kB",
    "PageTables:        61440 kB",
    "",
  ].join("\n");
}

/** A Linux computer that reads its memory from a meminfo text, with a start 3 days ago. */
function linuxSampler(text: () => string): Sampler {
  return {
    memory: () => parseMeminfo(text()),
    processes: () => [],
    bootedAt: () => START - 3 * 24 * HOUR,
    close: () => undefined,
  };
}

describe("parseMeminfo: the reclaimable slab is no kernel pool on Linux", () => {
  it("gives the paged pool as 0 and the reclaimable slab as the kernel cache", () => {
    const memory = parseMeminfo(meminfo());
    expect(memory.kernelPagedMb).toBe(0);
    expect(memory.kernelCacheMb).toBe(Math.round(9_138_396 / 1024));
    expect(memory.kernelNonpagedMb).toBe(Math.round((1_216_112 + 20_480 + 61_440) / 1024));
  });
});

describe("Engine on Linux with a large reclaimable slab", () => {
  const clock = { now: START };
  /** This function moves the clock in steps of 30 s, with a tick at each step. */
  const pass = (engine: Engine, ms: number): void => {
    for (let spent = 0; spent < ms; spent += 30_000) {
      clock.now += 30_000;
      engine.tick();
    }
  };
  const heavy = (engine: Engine, job: string) => engine.request({ holder: "client", job, amounts: {}, ttlMs: 24 * HOUR, spawnHeavy: true });

  it("gives no drain, no pool alert and no reboot advice for 9 GB of reclaimable slab", () => {
    clock.now = START;
    const text = meminfo();
    const engine = new Engine({ sampler: linuxSampler(() => text), store: new Store(":memory:"), now: () => clock.now, sessionsDir: "/nowhere" });
    try {
      engine.tick();
      pass(engine, 70 * MINUTE);
      expect(engine.drain()).toBeNull();
      expect(heavy(engine, "pnpm install").state).toBe("granted");
      expect(engine.alerts().active.filter((alert) => alert.id.startsWith("pool:"))).toEqual([]);
      const reboot = engine.status().reboot;
      expect(reboot.advice.level).toBe("none");
      expect(reboot.autoDrain?.poolsMb).toBeLessThan(2000);
      expect(reboot.pools.find((pool) => pool.id === "pool:paged")?.usedMb).toBe(0);
      expect(engine.status().memory.kernelCacheMb).toBe(Math.round(9_138_396 / 1024));
    } finally {
      engine.close();
    }
  });

  it("still gives the drain for 7 GB of unreclaimable slab", () => {
    clock.now = START;
    const text = meminfo({ sReclaimable: 512_000, sUnreclaim: 7 * 1024 * 1024 });
    const engine = new Engine({ sampler: linuxSampler(() => text), store: new Store(":memory:"), now: () => clock.now, sessionsDir: "/nowhere" });
    try {
      engine.tick();
      pass(engine, 3 * MINUTE);
      expect(engine.drain()).toMatchObject({ state: "active", until: null, auto: { levelMb: 6144 } });
      expect(heavy(engine, "pnpm install").state).toBe("waiting");
    } finally {
      engine.close();
    }
  });
});
