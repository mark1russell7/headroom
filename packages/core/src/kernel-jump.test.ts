import { describe, expect, it } from "vitest";
import { Engine } from "./engine.ts";
import { KERNEL_JUMP_ID, KernelJumps, kernelInRamMb } from "./kernel-jump.ts";
import type { Sampler } from "./sampler.ts";
import { Store } from "./store.ts";
import type { SystemMemory } from "./types.ts";

/** This function gives a memory with these kernel amounts, in MB. */
function memoryOf(nonpaged: number, paged: number, pagedInRam: number | undefined, availableMb: number): SystemMemory {
  const memory: SystemMemory = { totalMb: 32_000, availableMb, commitMb: 30_000, commitLimitMb: 80_000, kernelNonpagedMb: nonpaged, kernelPagedMb: paged };
  return pagedInRam === undefined ? memory : { ...memory, kernelPagedResidentMb: pagedInRam };
}

/** The case of the jump: the pools grow 365 MB, and 1.4 GB of the paged pool comes back into RAM. */
const BEFORE = memoryOf(1500, 4000, 1200, 9000);
const AFTER = memoryOf(1800, 4065, 2640, 7260);

/** This function gives an engine on a memory that the test changes. */
function engineOn(state: { now: number; memory: SystemMemory }): Engine {
  const sampler: Sampler = { memory: () => state.memory, processes: () => [], close: () => undefined };
  return new Engine({ sampler, store: new Store(":memory:"), now: () => state.now, sessionsDir: "/nowhere" });
}

describe("the jump of the kernel memory in RAM", () => {
  it("gives one jump for a rise of 1.7 GB in one minute, with its parts", () => {
    const jumps = new KernelJumps();
    expect(jumps.observe(0, BEFORE, 1024)).toBeNull();
    expect(jumps.observe(30_000, BEFORE, 1024)).toBeNull();
    expect(jumps.observe(58_000, AFTER, 1024)).toEqual({ from: 30_000, to: 58_000, mb: 1740, nowMb: 4440, sizeMb: 365, pagedInRamMb: 1440, availableMb: -1740 });
    // The same rise gives no second jump.
    expect(jumps.observe(60_000, AFTER, 1024)).toBeNull();
  });

  it("gives no jump for the same rise over ten minutes", () => {
    const jumps = new KernelJumps();
    for (let step = 0; step <= 60; step += 1) {
      const part = step / 60;
      const memory = memoryOf(1500 + 300 * part, 4000 + 65 * part, 1200 + 1440 * part, 9000 - 1740 * part);
      expect(jumps.observe(step * 10_000, memory, 1024)).toBeNull();
    }
  });

  it("uses the size of the paged pool when the platform does not give its part in RAM", () => {
    expect(kernelInRamMb(memoryOf(500, 700, undefined, 9000))).toBe(1200);
    const jumps = new KernelJumps();
    jumps.observe(0, memoryOf(500, 700, undefined, 9000), 1024);
    expect(jumps.observe(10_000, memoryOf(600, 1700, undefined, 7900), 1024)).toMatchObject({ mb: 1100, sizeMb: 1100, pagedInRamMb: null });
  });

  it("gives nothing with a limit of 0, and starts again when the clock goes back", () => {
    const off = new KernelJumps();
    off.observe(0, BEFORE, 0);
    expect(off.observe(10_000, AFTER, 0)).toBeNull();
    const back = new KernelJumps();
    back.observe(100_000, BEFORE, 1024);
    expect(back.observe(50_000, AFTER, 1024)).toBeNull();
  });

  it("notes an alert that names the jump and the jobs that started in that minute", () => {
    const state = { now: Date.UTC(2026, 0, 5, 1, 13, 0), memory: BEFORE };
    const engine = engineOn(state);
    engine.tick();
    engine.request({ holder: "session-a", job: "old build", amounts: {}, ttlMs: 3_600_000 });
    for (let step = 0; step < 8; step += 1) {
      state.now += 10_000;
      engine.tick();
    }
    engine.request({ holder: "session-b", job: "image build", amounts: {}, ttlMs: 3_600_000 });
    state.now += 10_000;
    state.memory = AFTER;
    engine.tick();
    const alert = engine.alerts().active.find((each) => each.id === KERNEL_JUMP_ID);
    expect(alert).toMatchObject({ kind: "pool", mb: 1740 });
    expect(alert?.message).toBe(
      "The kernel memory in RAM rose 1.7 GB in 10 s, to 4.3 GB, at 01:14:30 UTC. The available memory changed -1.7 GB, and the size of the pools changed +365 MB. " +
        "About 1.3 GB of the paged pool came back into RAM from the page file. Jobs that started in that minute: image build (session-b).",
    );
    expect(engine.kernelJumps()).toMatchObject({ jumps: 1, last: { mb: 1740 } });
    engine.close();
  });

  it("gives no alert for a rise over a sleep of the computer", () => {
    const state = { now: 1_000_000, memory: BEFORE };
    const engine = engineOn(state);
    engine.tick();
    engine.powerEvent({ type: "resume" });
    state.now = 1_030_000;
    state.memory = AFTER;
    engine.tick();
    expect(engine.kernelJumps()).toEqual({ jumps: 0, last: null });
    engine.close();
  });
});
