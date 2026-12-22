import { closeSync, mkdtempSync, openSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { Engine } from "./engine.ts";
import { ioOwners, unownedShare } from "./io-owners.ts";
import { OPEN_FILES_EVERY_MS, topOpenFiles } from "./open-files.ts";
import { createSampler, type Sampler } from "./sampler.ts";
import { Store } from "./store.ts";
import type { ProcessInfo } from "./types.ts";

const MB = 1024 * 1024;
const memory = () => ({ totalMb: 28_000, availableMb: 9000, commitMb: 30_000, commitLimitMb: 80_000, kernelPagedMb: 900, kernelNonpagedMb: 1000 });

describe("the owners of the bytes", () => {
  it("gives the bytes of a detached job to its holder and of a service to its program, so little stays with no owner", () => {
    let now = 1_000_000;
    let step = 0;
    const job = process.pid;
    const proc = (pid: number, ppid: number, name: string, mb: number, handles = 100): ProcessInfo => ({
      pid, ppid, name, privateMb: 10, workingMb: 10, startedAt: 1000, readBytes: mb * MB, writeBytes: mb * MB, handles,
    });
    const sampler: Sampler = {
      memory,
      processes: () => [
        proc(4_000_001, 1, "services.exe", 0),
        proc(job, 1, "node.exe", step),
        proc(4_000_002, job, "vitest.exe", step * 90, 900),
        proc(4_000_003, 4_000_001, "backup.exe", step * 80),
        proc(4_000_004, 4_000_003, "helper.exe", step * 20),
        proc(4_000_005, 1, "stray.exe", step * 9),
      ],
      close: () => undefined,
    };
    const engine = new Engine({ sampler, store: new Store(":memory:"), now: () => now, sessionsDir: "/nowhere" });
    try {
      engine.request({ holder: "shop", job: "build", amounts: { memory: 500 }, ttlMs: 3_600_000, pid: job });
      engine.tick();
      for (step = 1; step <= 6; step += 1) {
        now += 10_000;
        engine.tick();
      }
      const status = engine.status();
      expect(status.reads.map((each) => [each.owner, each.kind, each.mbLastHour])).toEqual([
        ["service:backup", "system", 600],
        ["session:shop", "session", 546],
        ["other", "other", 54],
      ]);
      expect(status.unownedIo?.read).toBeCloseTo(0.045, 3);
      expect(status.unownedIo?.write).toBeCloseTo(0.045, 3);
      // The memory keeps its owners: none of these processes has a session above it.
      expect(status.owners.find((each) => each.owner === "other")?.processes).toBe(6);
      const rows = engine.openFiles(0, 100);
      expect(rows[0]).toMatchObject({ name: "vitest.exe", files: 900, owner: "session:shop", holder: "shop" });
      expect(rows.find((each) => each.name === "backup.exe")).toMatchObject({ owner: "service:backup", holder: null });
    } finally {
      engine.close();
    }
  });

  it("changes only the owner other", () => {
    const processes = [1, 2].map((pid): ProcessInfo => ({ pid, ppid: 0, name: "node.exe", privateMb: 1, workingMb: 1 }));
    const owners = { ownerOf: new Map([[1, "session:kestrel"], [2, "other"]]), kindOf: new Map([["session:kestrel", "session" as const]]), leaseOf: new Map([[1, "a"], [2, "a"]]) };
    const io = ioOwners(processes, owners, [{ id: "a", holder: "shop" }]);
    expect([...io.ownerOf]).toEqual([[1, "session:kestrel"], [2, "session:shop"]]);
    expect(io.kindOf.get("session:shop")).toBe("session");
  });

  it("gives no part with no byte", () => {
    expect(unownedShare(new Map())).toBeNull();
    expect(unownedShare(new Map([["other", 1], ["docker", 3]]))).toBe(0.25);
  });
});

describe("the samples of the open files", () => {
  it("writes one sample in 5 minutes, keeps the 20 processes with the most files, and removes the old rows", () => {
    let now = 1_000_000;
    const list = Array.from({ length: 30 }, (_, index): ProcessInfo => ({ pid: index + 10, ppid: 1, name: `p${index}`, privateMb: 1, workingMb: 1, handles: index * 10 }));
    const store = new Store(":memory:");
    const engine = new Engine({ sampler: { memory, processes: () => list, close: () => undefined }, store, now: () => now, sessionsDir: "/nowhere" });
    try {
      engine.tick();
      now += OPEN_FILES_EVERY_MS - 10_000;
      engine.tick();
      expect(engine.openFiles(0, 1000)).toHaveLength(20);
      now += 10_000;
      engine.tick();
      const rows = engine.openFiles(0, 1000);
      expect(rows).toHaveLength(40);
      expect([rows[0]?.at, rows[0]?.files, rows[19]?.files]).toEqual([now, 290, 100]);
      store.prune(now);
      expect(engine.openFiles(0, 1000)).toHaveLength(20);
    } finally {
      engine.close();
    }
  });

  it("counts the files that a process opens, on this computer", async () => {
    const files = 200;
    const dir = mkdtempSync(join(tmpdir(), "headroom-open-"));
    const sampler = await createSampler();
    const open: number[] = [];
    const count = (): number => {
      const self = sampler.processes().filter((info) => info.pid === process.pid);
      return topOpenFiles(1, self, (info) => info.handles ?? sampler.openFiles?.(info.pid), new Map(), () => undefined)[0]?.files ?? 0;
    };
    try {
      const before = count();
      for (let index = 0; index < files; index += 1) {
        const path = join(dir, `${index}.txt`);
        writeFileSync(path, "x");
        open.push(openSync(path, "r"));
      }
      const opened = count() - before;
      expect(opened).toBeGreaterThanOrEqual(files * 0.9);
      expect(opened).toBeLessThanOrEqual(files * 1.1);
    } finally {
      for (const fd of open) closeSync(fd);
      sampler.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
