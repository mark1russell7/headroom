import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { Engine } from "./engine.ts";
import { linuxSampler } from "./linux.ts";
import { createSampler } from "./sampler.ts";
import { Store } from "./store.ts";
import { treePeak } from "./tree-peak.ts";
import type { ProcessInfo, SystemMemory } from "./types.ts";

const memory = (): SystemMemory => ({ totalMb: 32_000, availableMb: 16_000, commitMb: 20_000, commitLimitMb: 64_000, kernelPagedMb: 0, kernelNonpagedMb: 0 });
const row = (pid: number, ppid: number, workingMb: number, peakMb?: number): ProcessInfo => ({ pid, ppid, name: `p${pid}`, privateMb: workingMb, workingMb, ...(peakMb === undefined ? {} : { peakMb }) });

/** This function gives an engine over a fake table of processes. */
function engineOver(list: readonly ProcessInfo[], peakMb?: (pid: number) => number | undefined): Engine {
  const engine = new Engine({ sampler: { memory, processes: () => [...list], ...(peakMb === undefined ? {} : { peakMb }), close: () => undefined }, store: new Store(":memory:"), now: () => 1_000_000, sessionsDir: "/nowhere" });
  engine.tick();
  return engine;
}

describe("treePeak", () => {
  it("gives the peak of the process and of each process below it, the largest first, and no other process", () => {
    const list = [row(10, 1, 100, 480), row(11, 10, 50, 2700), row(12, 11, 20, 90), row(20, 1, 9000, 9000)];
    expect(treePeak(10, list, (info) => info.peakMb)).toEqual({
      root: { pid: 10, name: "p10", peakMb: 480, workingMb: 100 },
      processes: [
        { pid: 11, name: "p11", peakMb: 2700, workingMb: 50 },
        { pid: 10, name: "p10", peakMb: 480, workingMb: 100 },
        { pid: 12, name: "p12", peakMb: 90, workingMb: 20 },
      ],
      sumMb: 3270,
      unknown: 0,
    });
  });

  it("counts a process with no known peak, and gives null for a process that does not run", () => {
    const list = [row(10, 1, 100), row(11, 10, 50, 70)];
    expect(treePeak(10, list, (info) => info.peakMb)).toMatchObject({ root: { peakMb: null }, sumMb: 70, unknown: 1 });
    expect(treePeak(99, list, () => 1)).toBeNull();
  });
});

describe("the peak of a process in the engine", () => {
  it("takes the peak of the process list on Windows", () => {
    const engine = engineOver([row(10, 1, 100, 480), row(11, 10, 50, 2700)]);
    try {
      expect(engine.processPeak(10)).toMatchObject({ root: { peakMb: 480 }, sumMb: 3180, unknown: 0 });
    } finally {
      engine.close();
    }
  });

  it("asks the sampler for each process of the tree on Linux, and for no other process", () => {
    const asked: number[] = [];
    const engine = engineOver([row(10, 1, 100), row(11, 10, 50), row(20, 1, 50)], (pid) => (asked.push(pid), pid * 10));
    try {
      expect(engine.processPeak(10)?.processes.map((each) => [each.pid, each.peakMb])).toEqual([[11, 110], [10, 100]]);
      expect(asked).toEqual([10, 11]);
    } finally {
      engine.close();
    }
  });

  it("reads VmHWM of /proc, does not write to the process, and gives nothing for an ended process", () => {
    const root = mkdtempSync(join(tmpdir(), "headroom-peak-"));
    try {
      mkdirSync(join(root, "4242"));
      writeFileSync(join(root, "4242", "status"), "Name:\tnode\nVmHWM:\t  2764800 kB\nVmRSS:\t   491520 kB\n");
      writeFileSync(join(root, "4242", "clear_refs"), "");
      const sampler = linuxSampler(root, root);
      expect([sampler.peakMb?.(4242), sampler.peakMb?.(4242), sampler.peakMb?.(4343)]).toEqual([2700, 2700, undefined]);
      expect(readFileSync(join(root, "4242", "clear_refs"), "utf8")).toBe("");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it.runIf(process.platform === "linux" || process.platform === "win32")("gives the peak of this process, which is not less than its memory now", async () => {
    const sampler = await createSampler();
    try {
      const self = sampler.processes().find((info) => info.pid === process.pid);
      if (self === undefined) throw new Error("this process is not in the list");
      const peak = self.peakMb ?? sampler.peakMb?.(self.pid);
      expect(peak).toBeGreaterThanOrEqual(self.workingMb * 0.95);
    } finally {
      sampler.close();
    }
  });
});
