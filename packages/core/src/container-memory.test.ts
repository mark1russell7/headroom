import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { random } from "@mark1russell7/rigor-generators";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { readCgroupMemory } from "./container-memory.ts";
import { linuxSampler } from "./linux.ts";

const MB = 1024 * 1024;

describe("the memory of a Linux container", () => {
  let root: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "headroom-container-"));
    mkdirSync(join(root, "self"));
    // The host: 64 GB of memory, with 40 GB available and 900 MB in the slabs of the kernel.
    writeFileSync(join(root, "meminfo"), `MemTotal: ${64 * 1024 * 1024} kB\nMemAvailable: ${40 * 1024 * 1024} kB\nSUnreclaim: ${900 * 1024} kB\n`);
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  /** This function writes the files of one cgroup, with its values in MB. No limit has the text "max". */
  function cgroup(path: string, maxMb: number | "max", currentMb: number, inactiveMb = 0): void {
    const folder = join(root, "fs/cgroup", path);
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, "memory.max"), `${maxMb === "max" ? maxMb : maxMb * MB}\n`);
    writeFileSync(join(folder, "memory.current"), `${currentMb * MB}\n`);
    writeFileSync(join(folder, "memory.stat"), `anon 1\ninactive_file ${inactiveMb * MB}\nslab_unreclaimable ${8 * MB}\nkernel_stack ${2 * MB}\n`);
  }

  function memory(own: string): ReturnType<ReturnType<typeof linuxSampler>["memory"]> {
    writeFileSync(join(root, "self", "cgroup"), own);
    return linuxSampler(root, root).memory();
  }

  it("reads the limit of the container, not the memory of the host", () => {
    cgroup("", 4096, 3000, 500);
    expect(memory("0::/\n")).toMatchObject({ totalMb: 4096, availableMb: 1596, kernelNonpagedMb: 10, limitedBy: "/" });
  });

  it("reads the memory of the host with no limit, and on a computer with no cgroup v2", () => {
    cgroup("", "max", 3000);
    const host = { totalMb: 65_536, availableMb: 40_960, kernelNonpagedMb: 900 };
    expect(memory("0::/\n")).toMatchObject(host);
    expect(memory("0::/\n").limitedBy).toBeUndefined();
    expect(memory("0::/not/there\n")).toMatchObject(host);
    expect(memory("4:memory:/docker/a\n")).toMatchObject(host);
    rmSync(join(root, "self"), { recursive: true });
    expect(linuxSampler(root, root).memory()).toMatchObject(host);
  });

  it("takes the lowest limit of nested cgroups, and the lowest available memory of them", () => {
    cgroup("pods.slice", 8192, 7900);
    cgroup("pods.slice/pod.slice", "max", 100);
    cgroup("pods.slice/pod.slice/box.scope", 2048, 512);
    // The box has 1,536 MB below its limit, but the slice above it has only 292 MB.
    expect(memory("0::/pods.slice/pod.slice/box.scope\n")).toMatchObject({ totalMb: 2048, availableMb: 292, limitedBy: "/pods.slice/pod.slice/box.scope" });
  });

  it("does not count the limit of the own service or of the scope of a lease, but counts a slice above it", () => {
    cgroup("app.slice/headroom.service", 512, 100);
    cgroup("app.slice/headroom-job-7.scope", 512, 100);
    cgroup("app.slice", "max", 100);
    expect(memory("0::/app.slice/headroom.service\n").totalMb).toBe(65_536);
    expect(memory("0::/app.slice/headroom-job-7.scope\n").totalMb).toBe(65_536);
    cgroup("app.slice", 16_384, 384);
    expect(memory("0::/app.slice/headroom.service\n")).toMatchObject({ totalMb: 16_384, availableMb: 16_000 });
  });

  it("does not give more memory than the host has free, and a limit above the host changes nothing", () => {
    cgroup("", 60_000, 100);
    expect(memory("0::/\n")).toMatchObject({ totalMb: 60_000, availableMb: 40_960 });
    cgroup("", 200_000, 100);
    expect(memory("0::/\n").limitedBy).toBeUndefined();
  });

  it("keeps the available memory between 0 and the lowest limit, for 300 seeded trees", () => {
    const draw = random("container-memory");
    for (let round = 0; round < 300; round += 1) {
      const names = Array.from({ length: draw.int(1, 4) }, (_, index) => `g${index}`);
      const files = new Map<string, string>();
      const limits: number[] = [];
      names.forEach((_, index) => {
        const folder = `/m/${names.slice(0, index + 1).join("/")}`;
        const limit = draw.chance(0.3) ? null : draw.int(1, 10_000);
        if (limit !== null) limits.push(limit);
        files.set(`${folder}/memory.max`, limit === null ? "max\n" : `${limit * MB}\n`);
        files.set(`${folder}/memory.current`, `${draw.int(0, 12_000) * MB}\n`);
        files.set(`${folder}/memory.stat`, `inactive_file ${draw.int(0, 12_000) * MB}\n`);
      });
      const read = readCgroupMemory(`0::/${names.join("/")}\n`, "/m", (path) => files.get(path) ?? null);
      expect(read?.limitMb).toBe(limits.length === 0 ? undefined : Math.min(...limits));
      if (read === undefined) continue;
      expect(read.availableMb).toBeGreaterThanOrEqual(0);
      expect(read.availableMb).toBeLessThanOrEqual(read.limitMb);
    }
  });
});
