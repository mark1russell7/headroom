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

  it("gives the bytes of a process with no parent to its unit of systemd, so little stays with no owner on Linux", () => {
    // 1 is the system manager, 9 the manager of a user. Each other process has its unit.
    const rows: readonly (readonly [pid: number, ppid: number, owner: string, unit: string | null])[] = [
      [1, 0, "other", null],
      [9, 1, "other", null],
      // A worker: the unit has one session. The tool 13 and its child 14 lost their parents.
      [10, 9, "other", "worker-a.service"],
      [11, 10, "session:a", "worker-a.service"],
      [12, 11, "session:a", "worker-a.service"],
      [13, 9, "other", "worker-a.service"],
      [14, 13, "other", "worker-a.service"],
      // A starter of two sessions: an orphan of the unit can be of each one.
      [20, 9, "other", "starter.service"],
      [21, 20, "session:b", "starter.service"],
      [22, 20, "session:c", "starter.service"],
      [23, 9, "other", "starter.service"],
      // A starter with one session: its own tool is not a part of the session.
      [30, 9, "other", "relay.service"],
      [31, 30, "session:d", "relay.service"],
      [32, 30, "other", "relay.service"],
      // A service with no session, a scope with no session, and a process with no unit.
      [40, 1, "other", "backup.service"],
      [41, 9, "other", "app-editor.scope"],
      [42, 9, "other", null],
    ];
    const processes = rows.map(([pid, ppid]): ProcessInfo => ({ pid, ppid, name: "node", privateMb: 1, workingMb: 1 }));
    const ownerOf = new Map(rows.map(([pid, , owner]) => [pid, owner]));
    const kindOf = new Map(rows.map(([, , owner]) => [owner, owner === "other" ? ("other" as const) : ("session" as const)]));
    const units = new Map(rows.map(([pid, , , unit]) => [pid, unit]));
    const reads: number[] = [];
    const unitOf = ({ pid }: { readonly pid: number }): string | null => (reads.push(pid), units.get(pid) ?? null);
    const io = ioOwners(processes, { ownerOf, kindOf, leaseOf: new Map([[14, "l"]]) }, [{ id: "l", holder: "shop" }], unitOf);
    const changed = [...io.ownerOf].filter(([pid, owner]) => owner !== ownerOf.get(pid));
    expect(changed).toEqual([
      [10, "service:worker-a"],
      [13, "session:a"],
      [14, "session:shop"],
      [20, "service:starter"],
      [23, "service:starter"],
      [30, "service:relay"],
      [32, "service:relay"],
      [40, "service:backup"],
    ]);
    expect([io.kindOf.get("service:backup"), io.kindOf.get("session:a")]).toEqual(["system", "session"]);
    // Each unit is read one time, and only the top process of a session is read.
    expect(reads).toHaveLength(new Set(reads).size);
    expect(reads).not.toContain(12);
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

describe("the bytes of a window with no owner", () => {
  const HOUR = 3_600_000;
  const bytes = (amounts: Record<string, number>): Map<string, { kind: "other"; mb: number }> => new Map(Object.entries(amounts).map(([owner, mb]) => [owner, { kind: "other", mb }]));

  it("gives the parts with no owner over the window only, and the holder with the most open files in one sample", () => {
    const store = new Store(":memory:");
    try {
      const now = 100 * HOUR;
      const load = { processes: 1, userObjects: null, gdiObjects: null };
      // Two days ago, half of the bytes had no owner. This minute is before the window of 24 hours.
      store.saveSample(now - 48 * HOUR, memory(), [], load, [], bytes({ other: 500, "session:a": 500 }), bytes({ other: 500 }), []);
      store.saveSample(now - 2 * HOUR, memory(), [], load, [], bytes({ other: 4, "session:a": 36 }), bytes({ "session:b": 100 }), []);
      store.saveSample(now - HOUR, memory(), [], load, [], bytes({ "session:a": 60 }), bytes({ other: 6, "service:db": 94 }), []);
      const file = (at: number, pid: number, files: number, owner: string, holder: string | null) => ({ at, pid, name: "node", created: 1, files, owner, holder });
      store.saveOpenFiles([file(now - 48 * HOUR, 1, 9000, "session:a", null)]);
      // The largest process is of another holder. The two processes of worker have more files together.
      store.saveOpenFiles([file(now - HOUR, 1, 300, "session:a", null), file(now - HOUR, 2, 200, "other", "worker"), file(now - HOUR, 3, 250, "other", "worker")]);
      expect(store.ioWindow(now - 24 * HOUR)).toEqual({
        since: now - 24 * HOUR,
        minutes: 2,
        readMb: 200,
        writeMb: 100,
        read: 0.03,
        write: 0.04,
        unowned: 10 / 300,
        owners: [
          { owner: "session:b", readMb: 100, writeMb: 0 },
          { owner: "session:a", readMb: 0, writeMb: 96 },
          { owner: "service:db", readMb: 94, writeMb: 0 },
          { owner: "other", readMb: 6, writeMb: 4 },
        ],
        mostFiles: { at: now - HOUR, holder: "worker", files: 450, processes: 2 },
      });
      expect(store.ioWindow(now - 72 * HOUR).unowned).toBeCloseTo(1010 / 1800, 10);
      expect(store.ioWindow(now)).toMatchObject({ minutes: 0, read: null, write: null, unowned: null, owners: [], mostFiles: null });
    } finally {
      store.close();
    }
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
