import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { DEFAULT_ALERT_RULES } from "./alerts.ts";
import { Engine } from "./engine.ts";
import { DEFAULT_HEALTH, type ServiceHealth } from "./services.ts";
import type { Sampler } from "./sampler.ts";
import { START_CAP_DEFAULT } from "./start-cap.ts";
import { RECENT_STARTS_SAMPLE } from "./starts.ts";
import { HOLDS_POLICY } from "./pool.ts";
import { defaultQueueEngine } from "./queue-engine.ts";
import { Store } from "./store.ts";

/** The presence settings of H33 by default. */
const PRESENCE_SETTINGS = { presence: true, awayAfterMs: 300_000, busyWaitMs: 1_200_000, presentReserve: 2 };
import type { BatteryRead, PoolTag, ProcessInfo } from "./types.ts";

describe("Engine stop alerts", () => {
  it("flags clients of headroom run that stop without a release, for 15 minutes", () => {
    let now = 1_000_000;
    const sampler: Sampler = {
      memory: () => ({ totalMb: 28_000, availableMb: 9000, commitMb: 30_000, commitLimitMb: 80_000, kernelPagedMb: 900, kernelNonpagedMb: 1000 }),
      processes: () => [],
      close: () => undefined,
    };
    const engine = new Engine({ sampler, store: new Store(":memory:"), now: () => now, sessionsDir: "/nowhere" });
    // Process IDs that do not exist: the broker ends each lease at once, as after a stop of its client.
    engine.request({ holder: "client", job: "vitest", amounts: {}, pid: 2_000_000_001 });
    expect(engine.alerts().active).toEqual([]);
    engine.request({ holder: "assistant", job: "tsc", amounts: {}, pid: 2_000_000_003 });
    const [alert] = engine.alerts().active;
    expect(alert).toMatchObject({ id: "stop:clients", kind: "stop" });
    expect(alert?.message).toContain("2 clients of headroom run stopped without a release in 2 minutes (holders: client, assistant)");
    now += 16 * 60_000;
    engine.tick();
    expect(engine.alerts().active).toEqual([]);
    expect(engine.alerts().ended[0]?.id).toBe("stop:clients");
    engine.close();
  });
});

describe("Engine process starts (H29)", () => {
  it("keeps the start rate of the last 2 minutes in each sample of the store, next to the average of 10 minutes", () => {
    let now = 1_000_000;
    let sequence = 5000;
    const sampler: Sampler = {
      memory: () => ({ totalMb: 28_000, availableMb: 9000, commitMb: 30_000, commitLimitMb: 80_000, kernelPagedMb: 900, kernelNonpagedMb: 1000 }),
      processes: () => [{ pid: 4, ppid: 0, name: "System", privateMb: 1, workingMb: 1, startedAt: 0 }],
      processSequence: () => sequence,
      close: () => undefined,
    };
    const store = new Store(":memory:");
    const engine = new Engine({ sampler, store, now: () => now, sessionsDir: "/nowhere" });
    engine.tick();
    // 8 minutes with 120 starts a minute, then 2 minutes with 3,000 a minute.
    for (let read = 0; read < 60; read += 1) {
      now += 10_000;
      sequence += read < 48 ? 20 : 500;
      engine.tick();
    }
    const last = (id: string): number | null | undefined => store.resourceSince(id, 0).at(-1)?.used;
    expect(last(RECENT_STARTS_SAMPLE)).toBe(3000);
    expect(last("procs")).toBeCloseTo(696, -1);
    // The first read of a computer has no rate, so it has no sample.
    expect(store.resourceSince(RECENT_STARTS_SAMPLE, 0)[0]?.at).toBeGreaterThan(1_000_000);
    engine.close();
  });

  it("measures the starts, keeps the count of a job from its heartbeat, and gives the instance procs", () => {
    let now = 1_000_000;
    let sequence = 5000;
    const process = (pid: number, ppid: number, name: string, startedAt: number): ProcessInfo => ({ pid, ppid, name, privateMb: 1, workingMb: 1, startedAt });
    let list: ProcessInfo[] = [process(4, 0, "System", 0)];
    const sampler: Sampler = {
      memory: () => ({ totalMb: 28_000, availableMb: 9000, commitMb: 30_000, commitLimitMb: 80_000, kernelPagedMb: 900, kernelNonpagedMb: 1000 }),
      processes: () => list,
      processSequence: () => sequence,
      close: () => undefined,
    };
    const engine = new Engine({ sampler, store: new Store(":memory:"), now: () => now, sessionsDir: "/nowhere" });
    engine.tick();
    expect(engine.status().resources.find((each) => each.id === "procs")).toBeUndefined();
    const lease = engine.request({ holder: "client", job: "coeval-063-test-compiler", amounts: {}, ttlMs: 600_000 });
    now += 10_000;
    sequence += 250;
    list = [...list, process(77, 4, "bash.exe", now - 1000)];
    engine.tick();
    expect(engine.renew(lease.id, 120)?.processes).toBe(120);
    const status = engine.status();
    expect(status.starts).toMatchObject({ perMinute: 1500, exact: true, spanMs: 10_000 });
    // The holder owns the job. No session has the name of the holder, so the owner is the holder.
    expect(status.starts.jobs[0]).toMatchObject({ job: "coeval-063-test-compiler", owner: "client", processes: 120, perMinute: 720 });
    expect(status.starts.owners).toContainEqual({ owner: "client", kind: "other", perMinute: 720, jobsPerMinute: 720, ownPerMinute: 0 });
    expect(status.resources.find((each) => each.id === "procs")).toMatchObject({ kind: "procs", unit: "per minute", used: 1500, capacity: null });
    expect(engine.jobs({ query: lease.id })[0]?.processes).toBe(120);
    expect(engine.release(lease.id, "the job ended with code 0", null, undefined, { code: 0, signal: null }, 300)?.processes).toBe(300);
    expect(engine.jobs({ query: lease.id })[0]).toMatchObject({ state: "exited", processes: 300 });
    engine.close();
  });
});

describe("Engine suggest", () => {
  const sampler: Sampler = {
    memory: () => ({ totalMb: 28_000, availableMb: 20_000, commitMb: 30_000, commitLimitMb: 80_000, kernelPagedMb: 900, kernelNonpagedMb: 1000 }),
    processes: () => [],
    close: () => undefined,
  };

  it("sizes a job from the peaks of its last runs, the runs of the same holder first", () => {
    const engine = new Engine({ sampler, store: new Store(":memory:"), sessionsDir: "/nowhere" });
    expect(engine.suggest("pnpm test", "shop")).toEqual({ memoryMb: null, runs: 0, peakMb: null, rung: "none", cores: null, coreRuns: 0, peakCores: null });
    const run = (holder: string, peakMb: number) => {
      const lease = engine.request({ holder, job: "pnpm test", amounts: { memory: 512 }, ttlMs: 60_000 });
      engine.release(lease.id, "the job ended", peakMb);
    };
    for (const peak of [400, 420, 900, 410]) run("shop", peak);
    run("client", 3000);
    // The runs of shop: the 90th percentile is 900 MB. 10% and 128 MB more is 1118 MB, rounded up to 1152 MB (H78).
    expect(engine.suggest("pnpm test", "shop")).toEqual({ memoryMb: 1152, runs: 4, peakMb: 900, rung: "job", interval: { lowMb: 400, highMb: 900, coverage: 3 / 5 }, cores: null, coreRuns: 0, peakCores: null });
    // A holder with no run of its own uses the runs of all holders.
    expect(engine.suggest("pnpm test", "vex")).toMatchObject({ runs: 5, peakMb: 3000 });
    engine.close();
  });

  it("gives the cores of --cpu auto from the peak cores of the last runs, up to the cores that leases can get (H23)", () => {
    let now = 1_000_000;
    const engine = new Engine({ sampler, store: new Store(":memory:"), sessionsDir: "/nowhere", processors: 16, now: () => now });
    // The processor time of the job object over the run time gives the peak of a job with no read of one minute.
    const run = (holder: string, cpuMs: number, ranMs: number) => {
      const lease = engine.request({ holder, job: "vitest run", amounts: { cpu: 1 }, ttlMs: 600_000 });
      now += ranMs;
      return engine.release(lease.id, "the job ended", null, { cpuMs });
    };
    expect(run("shop", 30_000, 10_000)?.peakCores).toBe(3);
    for (const [cpuMs, ranMs] of [[20_000, 10_000], [25_000, 10_000], [9_000, 10_000]] as const) run("shop", cpuMs, ranMs);
    // The 90th percentile of 3, 2, 2.5 and 0.9 cores is 3. With 25% more, it is 3.75, up to 4 cores.
    expect(engine.suggest("vitest run", "shop")).toMatchObject({ cores: 4, coreRuns: 4, peakCores: 3 });
    expect(engine.jobs({ query: "vitest run" })[0]).toMatchObject({ peakCores: 0.9 });
    // A run of 15 cores gives 19 cores with 25% more, so the amount is the 14 cores that the leases can get.
    run("assistant", 150_000, 10_000);
    expect(engine.suggest("vitest run", "assistant")).toMatchObject({ cores: 14, peakCores: 15 });
    // A smaller reserve gives the leases more cores.
    engine.setConfig({ cpuReserve: 0 });
    expect(engine.suggest("vitest run", "assistant").cores).toBe(16);
    expect(() => engine.setConfig({ cpuReserve: 17 })).toThrow(/from 0 to 16/);
    engine.close();
  });

  it("keeps the run times of the jobs that ended with an exit code, the runs of the holder first (H178)", () => {
    let now = 1_000_000;
    const store = new Store(":memory:");
    const engine = new Engine({ sampler, store, sessionsDir: "/nowhere", now: () => now });
    const run = (holder: string, ranMs: number, exit = { code: 0 as number | null, signal: null as string | null }) => {
      const lease = engine.request({ holder, job: "pnpm install", amounts: { memory: 100 }, ttlMs: 600_000 });
      now += ranMs;
      engine.release(lease.id, "the job ended", 200, undefined, exit);
    };
    run("shop", 40_000);
    run("shop", 50_000, { code: 1, signal: null });
    // A signal stopped this run, so its short time does not tell the run time of the job.
    run("shop", 1_000, { code: null, signal: "SIGTERM" });
    run("vex", 300_000);
    expect(store.runTimesOf("pnpm install", "shop")).toEqual([50_000, 40_000]);
    expect(store.runTimesOf("pnpm install")).toEqual([300_000, 50_000, 40_000]);
    expect(store.runTimesOf("pnpm install", "lag")).toEqual([]);
    engine.close();
  });

  it("gives a job with no run the base rate of its size class, then of each job (H184)", () => {
    let now = 1_000_000;
    const store = new Store(":memory:");
    const engine = new Engine({ sampler, store, sessionsDir: "/nowhere", now: () => now });
    const run = (holder: string, job: string, amounts: Record<string, number>, ranMs: number) => {
      const lease = engine.request({ holder, job, amounts, ttlMs: 600_000 });
      now += ranMs;
      engine.release(lease.id, "the job ended", 200, undefined, { code: 0, signal: null });
    };
    expect(engine.runEstimate("vitest related", "lag", { memory: 900 })).toEqual({ ms: null, from: null, runs: 0 });
    run("shop", "tsc", { memory: 300 }, 20_000);
    run("shop", "lock", {}, 1_000);
    // No run of the job, and no run in its class (above 512 MB, up to 1024 MB): the runs of each job
    expect(engine.runEstimate("vitest related", "lag", { memory: 900 })).toEqual({ ms: 20_000, from: "all", runs: 2 });
    run("shop", "playwright", { memory: 1024 }, 120_000);
    run("shop", "vite build", { memory: 600 }, 60_000);
    expect(engine.runEstimate("vitest related", "lag", { memory: 900 })).toEqual({ ms: 120_000, from: "size", runs: 2 });
    // A lease with no memory has its own class
    expect(engine.runEstimate("other lock", "lag", {})).toEqual({ ms: 1_000, from: "size", runs: 1 });
    // The runs of the job come before its class, and the runs of the holder come first
    run("shop", "vitest related", { memory: 900 }, 30_000);
    run("lag", "vitest related", { memory: 900 }, 45_000);
    expect(engine.runEstimate("vitest related", "vex", { memory: 900 })).toEqual({ ms: 45_000, from: "job", runs: 2 });
    expect(engine.runEstimate("vitest related", "shop", { memory: 900 })).toEqual({ ms: 30_000, from: "own", runs: 1 });
    engine.close();
  });

  it("gives a short window of the peak only to a job with 5 past runs of its own, all of a few hours", () => {
    let now = 1_000_000;
    const store = new Store(":memory:");
    const engine = new Engine({ sampler, store, sessionsDir: "/nowhere", now: () => now });
    const hour = 3_600_000;
    const start = (job: string): string => {
      const { id } = engine.request({ holder: "driver", job, amounts: { memory: 10 }, ttlMs: 48 * hour });
      engine.tick();
      return id;
    };
    const run = (job: string, ranMs: number): void => {
      const id = start(job);
      now += ranMs;
      engine.release(id, "the job ended", 10, undefined, { code: 0, signal: null });
    };
    for (let round = 0; round < 4; round += 1) run("worker", 3 * hour);
    start("worker");
    // Four runs are too few.
    expect(engine.holdView()).toMatchObject({ statedMb: 10, shortWindows: 0 });
    run("worker", 2 * hour);
    now += 61_000;
    expect(engine.holdView()).toMatchObject({ shortWindows: 1 });
    // A server has no finished run of its own, and the runs of the other jobs do not count for it.
    start("serve");
    expect(engine.holdView()).toMatchObject({ statedMb: 20, shortWindows: 1 });
    // A job with one run of a day or more keeps the full window.
    for (let round = 0; round < 5; round += 1) run("nightly", round === 2 ? 25 * hour : hour);
    now += 61_000;
    start("nightly");
    expect(engine.holdView().shortWindows).toBe(0);
    engine.close();
  });

  it("writes the key of a request, and sizes a new job name from the runs of its key, then of its kind (H78)", () => {
    let now = 1_000_000;
    const store = new Store(":memory:");
    const engine = new Engine({ sampler, store, sessionsDir: "/nowhere", now: () => now });
    const key = { kind: "test" as const, repo: "shop", lock: "0123456789abcdef", filter: ".", warm: true, packages: 800, command: "pnpm test" };
    const run = (job: string, peakMb: number, ranMs: number, each: typeof key | null = key) => {
      const lease = engine.request({ holder: "shop", job, amounts: { memory: 512 }, ttlMs: 600_000, key: each });
      now += ranMs;
      engine.release(lease.id, "the job ended", peakMb, undefined, { code: 0, signal: null });
      return lease.id;
    };
    // The first run has no run before it: the rung none.
    const first = run("h1-test", 400, 20_000);
    expect(store.leaseKeyRow(first)).toMatchObject({ key, predictedMb: null, rung: "none", runs: 0 });
    run("h2-test", 600, 40_000);
    // A new job name with the same key: the rung key, and its run time from the key.
    expect(engine.suggest("h3-test", "shop", key)).toMatchObject({ memoryMb: 832, rung: "key", runs: 2, peakMb: 600 });
    expect(engine.runEstimate("h3-test", "shop", { memory: 512 }, key)).toEqual({ ms: 40_000, from: "key", runs: 2 });
    // The same name without a key: no run of the name, as before H78.
    expect(engine.suggest("h3-test", "shop")).toMatchObject({ memoryMb: null, rung: "none" });
    // Another repo of the same kind: the rung kind.
    expect(engine.suggest("h3-test", "shop", { ...key, repo: "vex", packages: null })).toMatchObject({ rung: "kind", runs: 2 });
    // A request without a key writes no key.
    expect(store.leaseKeyRow(run("h4-test", 300, 1_000, null))).toBeNull();
    engine.close();
  });

  it("keeps the peak of a lease in the store, and adds the column to an older database", () => {
    const dir = mkdtempSync(join(tmpdir(), "headroom-store-"));
    const path = join(dir, "old.db");
    const old = new DatabaseSync(path);
    old.exec(`CREATE TABLE leases (
      id TEXT PRIMARY KEY, holder TEXT NOT NULL, job TEXT NOT NULL, amounts TEXT NOT NULL,
      priority INTEGER NOT NULL, pid INTEGER, ttl_ms INTEGER NOT NULL, state TEXT NOT NULL,
      requested_at INTEGER NOT NULL, granted_at INTEGER, ended_at INTEGER, heartbeat_at INTEGER NOT NULL, reason TEXT)`);
    old.close();
    let now = 1_000_000;
    const engine = new Engine({ sampler, store: new Store(path), sessionsDir: "/nowhere", now: () => now });
    const lease = engine.request({ holder: "shop", job: "tsc", amounts: {}, ttlMs: 60_000 });
    engine.release(lease.id, "the job ended", 640);
    // H23: the columns cpu_cap and peak_cores, and the setting of the reserve.
    const capped = engine.request({ holder: "shop", job: "tsc", amounts: { cpu: 2 }, ttlMs: 60_000, cpuCap: 2 });
    now += 4000;
    engine.release(capped.id, "the job ended", 300, { cpuMs: 6000 });
    engine.setConfig({ cpuReserve: 3 });
    engine.close();
    const reopened = new Store(path);
    expect(reopened.jobRuns("tsc").map((run) => run.peakMb)).toEqual([300, 640]);
    expect(reopened.corePeaksOf("tsc")).toEqual([1.5]);
    expect(reopened.lease(capped.id)).toMatchObject({ cpuCap: 2, peakCores: 1.5 });
    expect(reopened.config().cpuReserve).toBe(3);
    reopened.setConfig("cpuReserve", null);
    expect(reopened.config().cpuReserve).toBe(2);
    reopened.close();
  });

  it("gives the state of a job with its exit code, and keeps an ended lease 7 days with a shorter retention (H26)", () => {
    let now = 1_000_000;
    const day = 24 * 3_600_000;
    const engine = new Engine({ sampler, store: new Store(":memory:"), now: () => now, retentionMs: 3_600_000, sessionsDir: "/nowhere" });
    const lease = engine.request({ holder: "shop", job: "shop-e2e", amounts: {}, ttlMs: 60_000, log: "D:\\logs\\e2e.log" });
    expect(engine.jobs({ query: "shop-e2e" })).toMatchObject([{ id: lease.id, state: "running", exitCode: null, log: "D:\\logs\\e2e.log" }]);
    now += 60_000;
    engine.release(lease.id, "the job ended with code 1", 512, undefined, { code: 1, signal: null });
    expect(engine.jobs({ query: lease.id })).toMatchObject([{ state: "exited", exitCode: 1, ranMs: 60_000, peakMb: 512 }]);
    now += 6 * day;
    engine.tick();
    expect(engine.jobs({ query: "shop-e2e" })).toHaveLength(1);
    now += 2 * day;
    engine.tick();
    expect(engine.jobs({ query: "shop-e2e" })).toEqual([]);
    engine.close();
  });
});

describe("Engine pool tags", () => {
  it("names the pool tag that grows in the pool alert", () => {
    let now = 1_000_000;
    let tags: PoolTag[] = [
      { tag: "DAL3", nonPagedMb: 270, pagedMb: 0 },
      { tag: "File", nonPagedMb: 80, pagedMb: 0 },
      { tag: "Swng", nonPagedMb: 10, pagedMb: 0 },
    ];
    // H279: the alert needs an effect. The two pools reach the default level of the automatic drain (6 GB) at the second tick.
    let nonPagedMb = 5000;
    const sampler: Sampler = {
      memory: () => ({ totalMb: 28_000, availableMb: 9000, commitMb: 30_000, commitLimitMb: 80_000, kernelPagedMb: 900, kernelNonpagedMb: nonPagedMb }),
      processes: () => [],
      poolTags: () => tags,
      close: () => undefined,
    };
    const engine = new Engine({ sampler, store: new Store(":memory:"), now: () => now, sessionsDir: "/nowhere" });
    engine.tick();
    expect(engine.alerts().active).toEqual([]);
    // The hour before the growth. The tag `Swng` is at the top of its swing at each second read.
    for (let i = 0; i < 9; i += 1) {
      now += 6 * 60_000;
      tags = [...tags.slice(0, 2), { tag: "Swng", nonPagedMb: i % 2 === 0 ? 400 : 10, pagedMb: 0 }];
      engine.tick();
    }

    now += 6 * 60_000;
    tags = [
      { tag: "DAL3", nonPagedMb: 570, pagedMb: 0 },
      { tag: "File", nonPagedMb: 82, pagedMb: 0 },
      { tag: "Swng", nonPagedMb: 10, pagedMb: 0 },
    ];
    nonPagedMb = 5300;
    engine.tick();
    expect(engine.poolTags().pagedGrowing).toEqual([]);
    expect(engine.poolTags().growing.map((row) => [row.tag, row.growthMb])).toEqual([
      ["DAL3", 300],
      ["File", 2],
    ]);
    const [alert] = engine.alerts().active;
    expect(alert?.kind).toBe("pool");
    expect(alert?.message).toContain("The kernel pools are at 6.1 GB, at or above the level of the automatic drain (6.0 GB).");
    // One reading does not tell if a tag falls back. After one hour, the lowest sizes tell it.
    expect(alert?.message).not.toContain("The tags that grow");
    for (let i = 0; i < 10; i += 1) {
      now += 6 * 60_000;
      tags = [...tags.slice(0, 2), { tag: "Swng", nonPagedMb: i % 2 === 0 ? 10 : 400, pagedMb: 0 }];
      engine.tick();
    }
    const lines = engine.alerts().active[0]?.message.split("\n") ?? [];
    expect(lines[0]).toMatch(/The tags that grow and do not fall back:$/);
    expect(lines.slice(1).map((line) => line.split(". ")[0])).toEqual(["  DAL3 +300 MB an hour: amdkmdag.sys", "  File +2 MB an hour: the file objects of Windows"]);
    engine.close();
  });
});

describe("Engine pool tags after a restart", () => {
  it("continues the window of the snapshots from the store", () => {
    let now = 1_000_000;
    let tags: PoolTag[] = [{ tag: "DAL3", nonPagedMb: 270, pagedMb: 10 }];
    const sampler: Sampler = {
      memory: () => ({ totalMb: 28_000, availableMb: 9000, commitMb: 30_000, commitLimitMb: 80_000, kernelPagedMb: 900, kernelNonpagedMb: 1000 }),
      processes: () => [],
      poolTags: () => tags,
      close: () => undefined,
    };
    const path = join(mkdtempSync(join(tmpdir(), "headroom-tags-")), "tags.db");
    const first = new Engine({ sampler, store: new Store(path), now: () => now, sessionsDir: "/nowhere" });
    first.tick();
    expect(first.poolTags().at).toBe(1_000_000);
    first.close();

    now += 60_000;
    const second = new Engine({ sampler, store: new Store(path), now: () => now, sessionsDir: "/nowhere" });
    expect(second.poolTags()).toMatchObject({ at: 1_000_000, sinceAt: 1_000_000 });
    second.tick();
    // The last snapshot is 1 minute old, so the second engine takes no snapshot at once.
    expect(second.poolTags().at).toBe(1_000_000);

    now += 5 * 60_000;
    tags = [{ tag: "DAL3", nonPagedMb: 400, pagedMb: 30 }];
    second.tick();
    expect(second.poolTags()).toMatchObject({
      at: now,
      sinceAt: 1_000_000,
      growing: [{ tag: "DAL3", nonPagedMb: 400, growthMb: 130 }],
      pagedGrowing: [{ tag: "DAL3", pagedMb: 30, growthMb: 20 }],
    });
    second.close();
  });

  it("drops the snapshots and the pool history from before a start of the computer", () => {
    let now = 1_000_000;
    let bootedAt = 0;
    let tags: PoolTag[] = [{ tag: "File", nonPagedMb: 900, pagedMb: 10 }];
    let nonPagedMb = 1000;
    const sampler: Sampler = {
      memory: () => ({ totalMb: 28_000, availableMb: 9000, commitMb: 30_000, commitLimitMb: 80_000, kernelPagedMb: 900, kernelNonpagedMb: nonPagedMb }),
      processes: () => [],
      poolTags: () => tags,
      bootedAt: () => bootedAt,
      close: () => undefined,
    };
    const path = join(mkdtempSync(join(tmpdir(), "headroom-boot-")), "boot.db");
    const first = new Engine({ sampler, store: new Store(path), now: () => now, sessionsDir: "/nowhere" });
    first.tick();
    first.close();

    // The computer starts again 55 minutes later, and the daemon starts 1 minute after it.
    now += 56 * 60_000;
    bootedAt = now - 60_000;
    tags = [{ tag: "File", nonPagedMb: 40, pagedMb: 1 }];
    nonPagedMb = 1600;
    const second = new Engine({ sampler, store: new Store(path), now: () => now, sessionsDir: "/nowhere" });
    expect(second.poolTags().at).toBeNull();
    second.tick();
    expect(second.poolTags()).toMatchObject({ at: now, sinceAt: now, largest: [{ tag: "File", nonPagedMb: 40, growthMb: 0 }] });
    // The pool grew 600 MB since the sample of the first engine, but a start of the computer is between them.
    expect(second.alerts().active).toEqual([]);
    second.close();
  });
});

describe("Engine pool tag lines (H53)", () => {
  const minute = 60_000;

  it("gives the tags that grew most since the start of Windows, with their size at each snapshot in time order", () => {
    let now = 60 * minute;
    const bootedAt = 50 * minute;
    const store = new Store(":memory:");
    // A snapshot from before the start of Windows. No line starts from it, and its tag is in no line.
    store.savePoolTags(10 * minute, [
      { tag: "Old ", nonPagedMb: 900, pagedMb: 0 },
      { tag: "DAL3", nonPagedMb: 5, pagedMb: 0 },
    ]);
    let tags: PoolTag[] = [
      { tag: "DAL3", nonPagedMb: 100, pagedMb: 0 },
      { tag: "File", nonPagedMb: 40, pagedMb: 10 },
      { tag: "Flat", nonPagedMb: 70, pagedMb: 0 },
      { tag: "FMfn", nonPagedMb: 0, pagedMb: 200 },
    ];
    const sampler: Sampler = {
      memory: () => ({ totalMb: 28_000, availableMb: 9000, commitMb: 30_000, commitLimitMb: 80_000, kernelPagedMb: 900, kernelNonpagedMb: 1000 }),
      processes: () => [],
      poolTags: () => tags,
      bootedAt: () => bootedAt,
      close: () => undefined,
    };
    const engine = new Engine({ sampler, store, now: () => now, sessionsDir: "/nowhere" });
    engine.tick();
    // One snapshot gives one time and no line: nothing grew yet.
    expect(engine.poolTags(10, 0, 2).series).toEqual({ readable: true, times: [60 * minute], nonPaged: [], paged: [] });

    now += 5 * minute;
    tags = [
      { tag: "DAL3", nonPagedMb: 160, pagedMb: 0 },
      { tag: "File", nonPagedMb: 41, pagedMb: 10 },
      { tag: "Flat", nonPagedMb: 70, pagedMb: 0 },
      { tag: "FMfn", nonPagedMb: 0, pagedMb: 260 },
      { tag: "New ", nonPagedMb: 3, pagedMb: 0 },
    ];
    engine.tick();
    now += 5 * minute;
    tags = [
      { tag: "DAL3", nonPagedMb: 250, pagedMb: 0 },
      { tag: "File", nonPagedMb: 43, pagedMb: 12 },
      { tag: "Flat", nonPagedMb: 70, pagedMb: 0 },
      { tag: "FMfn", nonPagedMb: 0, pagedMb: 330 },
      { tag: "New ", nonPagedMb: 6, pagedMb: 0 },
    ];
    engine.tick();

    const sinceBoot = engine.poolTags(10, 0, 2);
    expect(sinceBoot.sinceAt).toBe(60 * minute);
    // The two tags that grew most in each pool, the largest growth first. A tag absent from a snapshot counts 0 MB there.
    expect(sinceBoot.series).toEqual({
      readable: true,
      times: [60 * minute, 65 * minute, 70 * minute],
      nonPaged: [
        { tag: "DAL3", growthMb: 150, mb: [100, 160, 250] },
        { tag: "New ", growthMb: 6, mb: [0, 3, 6] },
      ],
      paged: [
        { tag: "FMfn", growthMb: 130, mb: [200, 260, 330] },
        { tag: "File", growthMb: 2, mb: [10, 10, 12] },
      ],
    });
    // The lists agree with the lines: the lines are the first tags of `growing` and `pagedGrowing`.
    expect(sinceBoot.growing.map((row) => row.tag)).toEqual(["DAL3", "New ", "File"]);
    // The window of the last hour gives the same lines from the snapshots in memory.
    expect(engine.poolTags(10, undefined, 2).series).toEqual(sinceBoot.series);
    // A call without lines gives no field `series`, as before H53.
    expect("series" in engine.poolTags(10, 0)).toBe(false);
    expect("series" in engine.poolTags()).toBe(false);
    engine.close();
  });

  it("gives empty lines and readable false on a platform with no pool tags", () => {
    const sampler: Sampler = {
      memory: () => ({ totalMb: 28_000, availableMb: 9000, commitMb: 30_000, commitLimitMb: 80_000, kernelPagedMb: 900, kernelNonpagedMb: 1000 }),
      processes: () => [],
      close: () => undefined,
    };
    const engine = new Engine({ sampler, store: new Store(":memory:"), now: () => 60 * minute, sessionsDir: "/nowhere" });
    engine.tick();
    expect(engine.poolTags(10, 0, 5)).toEqual({
      at: null,
      sinceAt: null,
      largest: [],
      growing: [],
      pagedGrowing: [],
      largestPaged: [],
      series: { readable: false, times: [], nonPaged: [], paged: [] },
    });
    engine.close();
  });
});

describe("Engine disks", () => {
  it("gives the loss of free space over the last hour, and names the new large files in a disk alert", () => {
    let now = 1_000_000;
    let freeMb = 300_000;
    let searches = 0;
    const sampler: Sampler = {
      memory: () => ({ totalMb: 28_000, availableMb: 9000, commitMb: 30_000, commitLimitMb: 80_000, kernelPagedMb: 900, kernelNonpagedMb: 1000 }),
      processes: () => [],
      disks: () => [
        { mount: "C:", freeMb, totalMb: 974_848 },
        { mount: "D:", freeMb: 125_000, totalMb: 200_000 },
      ],
      close: () => undefined,
    };
    const largeFiles = (mounts: readonly string[]) => {
      searches++;
      expect(mounts).toEqual(["C:"]);
      return [
        { path: "C:\\Users\\<you>\\pool.etl", mb: 98_304, modifiedAt: now },
        { path: "D:\\big.iso", mb: 4096, modifiedAt: now },
      ];
    };
    const engine = new Engine({ sampler, store: new Store(":memory:"), now: () => now, sessionsDir: "/nowhere", largeFiles });
    engine.tick();
    expect(engine.status().disks).toMatchObject([
      { mount: "C:", freeMb: 300_000, totalMb: 974_848, dropMbPerHour: 0, dropSpread: null, droppedMb: 0, windowMinutes: 0 },
      { mount: "D:", freeMb: 125_000, totalMb: 200_000, dropMbPerHour: 0, dropSpread: null, droppedMb: 0, windowMinutes: 0 },
    ]);

    now += 30 * 60_000;
    freeMb = 250_000;
    engine.tick();
    // Two reads give a loss and its time, but no rate.
    expect(engine.status().disks[0]).toMatchObject({ dropMbPerHour: 0, dropSpread: null, droppedMb: 50_000, windowMinutes: 30 });
    expect(engine.alerts().active).toEqual([]);
    expect(searches).toBe(0);

    now += 30 * 60_000;
    freeMb = 4300;
    engine.tick();
    expect(engine.status().disks[0]).toMatchObject({ dropMbPerHour: 0, dropSpread: null, droppedMb: 295_700, windowMinutes: 60 });
    const [alert] = engine.alerts().active;
    expect(alert).toMatchObject({ id: "disk:C:", kind: "disk", severity: "critical", mb: 4300 });
    expect(alert?.message).toBe("Drive C: has 4.2 GiB free of 952 GiB. Its trend is not known, because it needs 4 hours of readings. In the last 60 minutes, its free space was between 4.2 GiB and 293 GiB. It is 289 GiB less than one hour ago. New large files: C:\\Users\\<you>\\pool.etl (96 GB). Run `headroom disk report` to see what uses the space.");

    // The search for large files runs at most one time in 5 minutes.
    now += 2 * 60_000;
    engine.tick();
    expect(searches).toBe(1);

    // The oldest readings leave the window, and free space that grows is no loss.
    now += 10 * 60_000;
    freeMb = 400_000;
    engine.tick();
    expect(engine.status().disks[0]?.dropMbPerHour).toBe(0);
    expect(engine.alerts().active).toEqual([]);
    expect(engine.alerts().ended[0]?.id).toBe("disk:C:");
    engine.close();
  });

  it("gives the rate of a steady loss with its spread and a time to full, and none of them for a drop that comes back", () => {
    let now = 1_800_000_000_000;
    let freeMb = 60_000;
    const sampler: Sampler = {
      memory: () => ({ totalMb: 28_000, availableMb: 8000, commitMb: 60_000, commitLimitMb: 80_000, kernelPagedMb: 900, kernelNonpagedMb: 1000 }),
      processes: () => [],
      disks: () => [{ mount: "C:", freeMb: 400_000, totalMb: 974_848 }, { mount: "D:", freeMb, totalMb: 200_000 }],
      close: () => undefined,
    };
    const engine = new Engine({ sampler, store: new Store(":memory:"), now: () => now, sessionsDir: "/nowhere", largeFiles: () => [] });
    const minutes = (count: number, change: (i: number) => number): void => {
      for (let i = 0; i < count; i += 1) {
        engine.tick();
        now += 60_000;
        freeMb = change(i);
      }
      engine.tick();
    };
    const drive = () => engine.status().disks.find((disk) => disk.mount === "D:");
    const toFull = () => engine.status().resources.find((each) => each.id === "disk:D:")?.forecast;
    // 100 MB less each minute.
    minutes(45, (i) => 60_000 - 100 * (i + 1));
    expect(drive()).toMatchObject({ dropMbPerHour: 6000, dropSpread: { low: 6000, high: 6000, samples: 3 }, trend: null });
    // The rate of one hour gives no time to full. The time comes from the lowest use of each hour, after 4 hours.
    expect(toFull()).toBeUndefined();
    minutes(235, (i) => 55_500 - 100 * (i + 1));
    expect(drive()).toMatchObject({ dropMbPerHour: 6000, trend: { clear: true } });
    expect(toFull()).toBeDefined();
    expect(engine.alerts().active.map((alert) => alert.id)).toContain("forecast:disk:D:");
    // 7 quiet hours, then 2600 MB less for 5 minutes. The trend looks at the last 6 hours.
    minutes(420, () => 40_000);
    minutes(5, () => 37_400);
    expect(drive()).toMatchObject({ dropMbPerHour: 0, droppedMb: 2600 });
    expect(toFull()).toBeUndefined();
    minutes(5, () => 40_000);
    expect(drive()).toMatchObject({ dropMbPerHour: 0, droppedMb: 0 });
    expect(toFull()).toBeUndefined();
    expect(engine.alerts().active.map((alert) => alert.id)).not.toContain("forecast:disk:D:");
    // A loss with a pause of 20 minutes has a trend over the hour, but one third of the hour lost nothing.
    minutes(65, () => 40_000);
    minutes(60, (i) => 40_000 - 100 * Math.min(i + 1, 20) - 100 * Math.max(i - 39, 0));
    expect(drive()?.dropSpread?.low).toBeLessThanOrEqual(5);
    expect(drive()?.dropMbPerHour).toBeGreaterThan(1000);
    expect(toFull()).toBeUndefined();
    engine.close();
  });
});

describe("Engine paged pool tags", () => {
  it("names the paged tag that grows in the paged pool alert", () => {
    let now = 1_000_000;
    let tags: PoolTag[] = [{ tag: "FMfn", nonPagedMb: 0, pagedMb: 470 }];
    let pagedMb = 3000;
    // H279: the alert needs an effect. With the non-paged pool at 2.6 GB, the two pools reach 6 GB at the second tick.
    const sampler: Sampler = {
      memory: () => ({ totalMb: 28_000, availableMb: 9000, commitMb: 30_000, commitLimitMb: 80_000, kernelPagedMb: pagedMb, kernelNonpagedMb: 2600 }),
      processes: () => [],
      poolTags: () => tags,
      close: () => undefined,
    };
    const engine = new Engine({ sampler, store: new Store(":memory:"), now: () => now, sessionsDir: "/nowhere", alertRules: { ...DEFAULT_ALERT_RULES, pagedMb: 3500 } });
    engine.tick();
    for (let i = 0; i < 9; i += 1) {
      now += 6 * 60_000;
      engine.tick();
    }
    now += 6 * 60_000;
    tags = [{ tag: "FMfn", nonPagedMb: 0, pagedMb: 816 }];
    pagedMb = 3600;
    engine.tick();
    expect(engine.poolTags().pagedGrowing).toEqual([{ tag: "FMfn", pagedMb: 816, growthMb: 346 }]);
    for (let i = 0; i < 10; i += 1) {
      now += 6 * 60_000;
      engine.tick();
    }
    const [alert] = engine.alerts().active;
    expect(alert?.id).toBe("pool:paged");
    expect(alert?.message).toContain("The tags that grow and do not fall back:\n  FMfn +346 MB an hour: To find its driver: headroom pool-tags --drivers.");
    engine.close();
  });
});

describe("Engine memory reserve", () => {
  const sampler: Sampler = {
    memory: () => ({ totalMb: 28_000, availableMb: 3000, commitMb: 30_000, commitLimitMb: 80_000, kernelPagedMb: 900, kernelNonpagedMb: 1000 }),
    processes: () => [],
    close: () => undefined,
  };

  it("does not grant a lease that would leave less than the setting, and keeps the setting after a restart (H60)", () => {
    const dir = mkdtempSync(join(tmpdir(), "headroom-reserve-"));
    const path = join(dir, "reserve.db");
    const engine = new Engine({ sampler, store: new Store(path), sessionsDir: "/nowhere" });
    // 3000 MB available and the default reserve: 1500 MB fits.
    expect(engine.status()).toMatchObject({ free: { memory: 3000 - 1024 }, reserveMb: 1024 });
    const first = engine.request({ holder: "shop", job: "tsc", amounts: { memory: 1500 }, ttlMs: 60_000 });
    expect(first.state).toBe("granted");
    engine.release(first.id);

    // The line of this computer is 2048 MB: the same lease would leave 1500 MB, so it waits.
    engine.setConfig({ memoryReserveMb: 2048 });
    expect(engine.status()).toMatchObject({ free: { memory: 3000 - 2048 }, reserveMb: 2048 });
    const second = engine.request({ holder: "shop", job: "tsc", amounts: { memory: 1500 }, ttlMs: 60_000 });
    expect(second.state).toBe("waiting");
    // A lease that leaves the line whole runs.
    const small = engine.request({ holder: "shop", job: "lint", amounts: { memory: 500 }, ttlMs: 60_000 });
    expect(small.state).toBe("granted");
    engine.release(small.id);
    engine.release(second.id);

    expect(() => engine.setConfig({ memoryReserveMb: 28_001 })).toThrow(/from 0 to 28000/);
    expect(() => engine.setConfig({ memoryReserveMb: 1.5 })).toThrow(/whole number/);
    engine.close();

    const reopened = new Engine({ sampler, store: new Store(path), sessionsDir: "/nowhere" });
    expect(reopened.config().memoryReserveMb).toBe(2048);
    expect(reopened.status()).toMatchObject({ free: { memory: 3000 - 2048 }, reserveMb: 2048 });
    reopened.setConfig({ memoryReserveMb: null });
    expect(reopened.config().memoryReserveMb).toBe(1024);
    expect(reopened.status()).toMatchObject({ reserveMb: 1024 });
    reopened.close();
  });
});

describe("Engine cpu", () => {
  const sampler: Sampler = {
    memory: () => ({ totalMb: 28_000, availableMb: 20_000, commitMb: 30_000, commitLimitMb: 80_000, kernelPagedMb: 900, kernelNonpagedMb: 1000 }),
    processes: () => [],
    close: () => undefined,
  };

  it("grants --cpu 2 with no pool cpu, and a pool cpu of 1 cancels it", () => {
    const engine = new Engine({ sampler, store: new Store(":memory:"), sessionsDir: "/nowhere", processors: 16 });
    const lease = engine.request({ holder: "shop", job: "cpu smoke", amounts: { cpu: 2, memory: 100 }, ttlMs: 60_000 });
    expect(lease.state).toBe("granted");
    // H23: the reserve keeps 2 cores for Mark, so 16 - 2 - 2 cores stay free for a new lease.
    expect(engine.status()).toMatchObject({ free: { cpu: 12, memory: 20_000 - 1024 - 100 }, cpuReserve: 2 });
    engine.release(lease.id);
    engine.setPool("cpu", 1);
    const capped = engine.request({ holder: "shop", job: "cpu smoke", amounts: { cpu: 2 }, ttlMs: 60_000 });
    expect(capped.state).toBe("cancelled");
    expect(capped.reason).toBe("cpu: 2 is more than the capacity of 1");
    engine.close();
  });

  it("keeps the peak cores of a lease, and gives a runaway alert for a tree with no lease, from the reads of the tick (H23)", () => {
    let now = 1_000_000;
    let step = 0;
    // The job of the lease uses 3 cores. The process 600 and its child use 6 cores with no lease. The lease process is
    // this test process, so the broker sees it alive.
    const self = process.pid;
    const busy = (pid: number, ppid: number, cores: number): ProcessInfo => ({ pid, ppid, name: `p${pid}.exe`, privateMb: 10, workingMb: 10, startedAt: 0, cpuMs: step * 10_000 * cores });
    const cpuSampler: Sampler = { ...sampler, processes: () => [busy(self, 1, 2), busy(self + 1_000_000, self, 1), busy(600, 1, 4), busy(601, 600, 2)] };
    const engine = new Engine({ sampler: cpuSampler, store: new Store(":memory:"), sessionsDir: "/nowhere", processors: 16, now: () => now });
    const lease = engine.request({ holder: "shop", job: "busy job", amounts: { cpu: 4 }, ttlMs: 3_600_000, pid: self, cpuCap: 4 });
    for (; step <= 66; step++, now += 10_000) engine.tick();
    expect(engine.jobs({ query: lease.id })[0]).toMatchObject({ peakCores: 3, cpuCap: 4 });
    expect(engine.status().resources.find((each) => each.id === "cpu")).toMatchObject({ used: 9, capacity: 16 });
    // 9 of 16 cores is below 85%, so only the tree gives an alert, after 10 minutes above 4 cores.
    expect(engine.status().alerts.map((alert) => alert.id)).toEqual(["runaway:cpu:600"]);
    engine.close();
  });
});

describe("Engine resources", () => {
  it("gives the level of each resource instance in the status, and keeps it in the store each minute", () => {
    let now = 1_000_000;
    const sampler: Sampler = {
      memory: () => ({ totalMb: 28_000, availableMb: 9000, commitMb: 30_000, commitLimitMb: 80_000, kernelPagedMb: 900, kernelNonpagedMb: 1000 }),
      processes: () => [],
      gui: () => ({ userObjects: 2000, gdiObjects: 3000 }),
      disks: () => [{ mount: "C:", freeMb: 265_000, totalMb: 774_000 }, { mount: "D:", freeMb: 125_000, totalMb: 200_000 }],
      close: () => undefined,
    };
    const store = new Store(":memory:");
    const engine = new Engine({ sampler, store, now: () => now, sessionsDir: "/nowhere", processors: 16 });
    engine.request({ holder: "shop", job: "browse", amounts: { browser: 1 }, ttlMs: 600_000 });
    engine.tick();
    const status = engine.status();
    expect(status.resources).toEqual([
      { id: "memory", kind: "memory", unit: "MB", capacity: 28_000, used: 19_000, free: 9000, owners: [] },
      { id: "commit", kind: "commit", unit: "MB", capacity: 80_000, used: 30_000, free: 50_000, owners: [] },
      { id: "pool:nonpaged", kind: "pool", unit: "MB", capacity: null, used: 1000, free: null, owners: [] },
      { id: "pool:paged", kind: "pool", unit: "MB", capacity: null, used: 900, free: null, owners: [] },
      { id: "desktop", kind: "desktop", unit: "count", capacity: null, used: 0, free: null, owners: [] },
      { id: "disk:C:", kind: "disk", unit: "MB", capacity: 774_000, used: 509_000, free: 265_000, owners: [] },
      { id: "disk:D:", kind: "disk", unit: "MB", capacity: 200_000, used: 75_000, free: 125_000, owners: [] },
      { id: "cpu", kind: "cpu", unit: "cores", capacity: 16, used: null, free: null, owners: [] },
      { id: "browser", kind: "slot", unit: "count", capacity: 1, used: 1, free: 0, owners: [] },
    ]);
    // The fields of before stay. `free` gets the processors and the drives, less their reserve.
    expect(status.free).toEqual({ browser: 0, cpu: 16 - 2, "disk:C:": 265_000 - 5120, "disk:D:": 125_000 - 5120, memory: 9000 - 1024 });
    expect(status.memory.availableMb).toBe(9000);
    expect(status.reserveMb).toBe(1024);
    const rows = store.resourcesSince(0);
    expect(rows.map((row) => row.id)).toEqual(status.resources.map((each) => each.id).sort());
    expect(rows.find((row) => row.id === "cpu")).toEqual({ at: now, id: "cpu", capacity: 16, used: null, free: null });
    now += 30_000;
    engine.tick();
    expect(store.resourcesSince(0)).toHaveLength(rows.length);
    now += 31_000;
    engine.tick();
    // H29: the process starts get their instance after two reads of the processes.
    // The store also keeps their rate over the 2 minutes of the start cap.
    expect(store.resourcesSince(now)).toHaveLength(rows.length + 2);
    expect(store.resourcesSince(now).filter((row) => row.id === RECENT_STARTS_SAMPLE)).toHaveLength(1);
    expect(store.resourcesSince(now).find((row) => row.id === "procs")).toEqual({ at: now, id: "procs", capacity: null, used: 0, free: null });
    // The history gives the points of each instance by id. The fields of before stay.
    const history = engine.history(0);
    expect(Object.keys(history.resources).sort()).toEqual([...status.resources.map((each) => each.id), "procs", RECENT_STARTS_SAMPLE].sort());
    expect(history.resources["disk:D:"]).toEqual([
      [now - 61_000, 75_000, 125_000],
      [now, 75_000, 125_000],
    ]);
    expect(history.resources["cpu"]?.[0]).toEqual([now - 61_000, null, null]);
    expect(history.memory).toHaveLength(2);
    // With a step, each point is the average of one step.
    expect(engine.history(0, 3_600_000).resources["memory"]).toHaveLength(1);
    // H201: the end time is not in the window, and only the parts asked for have rows.
    expect(engine.history(0, 0, now).memory.map((row) => row.at)).toEqual([now - 61_000]);
    const memoryOnly = engine.history(0, 0, undefined, ["memory", "sleeps"]);
    expect(memoryOnly.memory).toHaveLength(2);
    expect([memoryOnly.owners, memoryOnly.leases, Object.keys(memoryOnly.resources)]).toEqual([[], [], []]);
    engine.close();
  });

  it("adds the table of the resource samples to an older database", () => {
    const dir = mkdtempSync(join(tmpdir(), "headroom-resources-"));
    const path = join(dir, "old.db");
    const old = new DatabaseSync(path);
    old.exec("CREATE TABLE memory (at INTEGER PRIMARY KEY, total_mb INTEGER, available_mb INTEGER, commit_mb INTEGER, commit_limit_mb INTEGER, kernel_paged_mb INTEGER, kernel_nonpaged_mb INTEGER)");
    old.close();
    const store = new Store(path);
    store.saveSample(5, { totalMb: 1, availableMb: 1, commitMb: 1, commitLimitMb: 1, kernelPagedMb: 1, kernelNonpagedMb: 1 }, [], undefined, [{ id: "memory", capacity: 1, used: 0, free: 1 }]);
    expect(store.resourcesSince(0)).toEqual([{ at: 5, id: "memory", capacity: 1, used: 0, free: 1 }]);
    store.prune(6);
    expect(store.resourcesSince(0)).toEqual([]);
    store.close();
  });
});

describe("Engine disk leases and temp folders", () => {
  const sampler: Sampler = {
    memory: () => ({ totalMb: 28_000, availableMb: 20_000, commitMb: 30_000, commitLimitMb: 80_000, kernelPagedMb: 900, kernelNonpagedMb: 1000 }),
    processes: () => [],
    disks: () => [{ mount: "D:", freeMb: 20_000, totalMb: 200_000 }],
    close: () => undefined,
  };

  it("admits a disk lease on the measured free space, less the critical limit of the disk alert", () => {
    const alertRules = { ...DEFAULT_ALERT_RULES, diskCriticalMb: 8192 };
    const engine = new Engine({ sampler, store: new Store(":memory:"), sessionsDir: "/nowhere", alertRules });
    engine.tick();
    expect(engine.status().free["disk:D:"]).toBe(11_808);
    const fits = engine.request({ holder: "a", job: "trace", amounts: { "disk:D:": 11_000 }, ttlMs: 60_000 });
    const waits = engine.request({ holder: "b", job: "test", amounts: { "disk:D:": 1000 }, ttlMs: 60_000 });
    const never = engine.request({ holder: "c", job: "image", amounts: { "disk:Q:": 1000 }, ttlMs: 60_000 });
    expect(fits.state).toBe("granted");
    expect(waits.reason).toBe("waits for disk:D:: needs 1000, 808 free");
    expect(never.state).toBe("cancelled");
    engine.close();
  });

  it("removes the temp folders of the ended leases of the store, and keeps each other folder", () => {
    const root = mkdtempSync(join(tmpdir(), "headroom-sweep-"));
    try {
      const engine = new Engine({ sampler, store: new Store(":memory:"), sessionsDir: "/nowhere" });
      expect(() => engine.setConfig({ jobTemp: "relative\\tmp" })).toThrow(/absolute path/);
      expect(engine.sweepJobTemp()).toEqual([]);
      expect(engine.setConfig({ jobTemp: root })).toEqual({ jobTemp: root, health: DEFAULT_HEALTH, expiry: {}, spawnHeavy: 600, batteryFloor: 25, usageFile: null, gridFile: null, outsideBudgets: {}, night: null, nightCores: null, rolesFile: null, itemsFile: null, memoryReserveMb: 1024, cpuReserve: 2, ...PRESENCE_SETTINGS, autoDrainMb: 6144, worktreeAutoClean: false, reapAuto: false, learnedLimit: false, safeStopImages: ["SystemSettings.exe"], safeStopDryRun: false, personHolders: null, asksFolder: null, startTrace: ["session", "mcp", "service", "docker"], startTraceHold: ["session"], startCap: START_CAP_DEFAULT, alerts: {}, grantPolicy: HOLDS_POLICY, queueEngine: defaultQueueEngine(), guessedStart: "hold", startRateRule: "peak", driveRatings: {} });
      const ended = engine.request({ holder: "a", job: "test", amounts: {}, ttlMs: 60_000 });
      const active = engine.request({ holder: "b", job: "test", amounts: {}, ttlMs: 60_000 });
      engine.release(ended.id, "the job ended", null, { tempMb: 0 });
      for (const name of [ended.id, active.id, "not-a-lease-of-the-store"]) mkdirSync(join(root, name));
      expect(engine.sweepJobTemp()).toEqual([ended.id]);
      expect(existsSync(join(root, ended.id))).toBe(false);
      expect(existsSync(join(root, active.id))).toBe(true);
      expect(existsSync(join(root, "not-a-lease-of-the-store"))).toBe(true);
      expect(engine.history(0).leases[0]?.usage).toEqual({ tempMb: 0 });
      engine.close();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("Engine writes and processor use of the owners", () => {
  it("names the owners that write most, gives the cores of each owner, and continues the hour after a restart", () => {
    const sessions = mkdtempSync(join(tmpdir(), "headroom-sessions-"));
    writeFileSync(join(sessions, "100.json"), JSON.stringify({ pid: 100, name: "shop", sessionId: "s-shop" }));
    let now = 1_000_000;
    let step = 0;
    const MB = 1024 * 1024;
    const proc = (pid: number, ppid: number, name: string, writeMb: number, cpuMs: number): ProcessInfo => ({
      pid, ppid, name, privateMb: 100, workingMb: 100, startedAt: 1000, cpuMs, writeBytes: writeMb * MB,
    });
    // Each read is 10 seconds later. The test of shop writes 1 GB and uses 2 cores. The MCP server writes 50 MB and uses 0.4 cores.
    const sampler: Sampler = {
      memory: () => ({ totalMb: 28_000, availableMb: 9000, commitMb: 30_000, commitLimitMb: 80_000, kernelPagedMb: 900, kernelNonpagedMb: 1000 }),
      processes: () => [proc(100, 1, "claude.exe", 0, 0), proc(101, 100, "node.exe", step * 1024, step * 20_000), proc(200, 1, "node.exe", step * 50, step * 4000)],
      disks: () => [{ mount: "C:", freeMb: 4300, totalMb: 974_848 }],
      close: () => undefined,
    };
    const store = new Store(":memory:");
    const options = { sampler, store, now: () => now, sessionsDir: sessions, processors: 16, servers: () => new Map([[200, "vex"]]), largeFiles: () => [] };
    try {
      const engine = new Engine(options);
      engine.tick();
      expect(engine.status().writes).toEqual([]);
      for (step = 1; step <= 6; step++) {
        now += 10_000;
        engine.tick();
      }
      const status = engine.status();
      expect(status.writes).toEqual([
        { owner: "session:shop", kind: "session", mbPerMin: 6144, mbLastHour: 6144 },
        { owner: "mcp:vex", kind: "mcp", mbPerMin: 300, mbLastHour: 300 },
      ]);
      const cpu = status.resources.find((each) => each.id === "cpu");
      expect(cpu).toMatchObject({ capacity: 16, used: 2.4, free: 13.6 });
      expect(cpu?.owners).toEqual([
        { owner: "session:shop", kind: "session", value: 2, unit: "cores" },
        { owner: "mcp:vex", kind: "mcp", value: 0.4, unit: "cores" },
      ]);
      expect(status.resources.find((each) => each.id === "disk:C:")?.owners[0]).toEqual({ owner: "session:shop", kind: "session", value: 6144, unit: "MB/h" });
      expect(status.resources.find((each) => each.id === "memory")?.owners[0]).toMatchObject({ owner: "session:shop", unit: "MB", value: 200 });
      expect(engine.alerts().active[0]?.message).toBe("Drive C: has 4.2 GiB free of 952 GiB. Its trend is not known, because it needs 4 hours of readings. Most writes in the last hour: session:shop 6 GB, mcp:vex 300 MB. Run `headroom disk report` to see what uses the space.");
      expect(store.writesSince(0)).toEqual([
        { at: 1_060_000, owner: "mcp:vex", kind: "mcp", amount: 300 },
        { at: 1_060_000, owner: "session:shop", kind: "session", amount: 6144 },
      ]);

      // A new engine reads the writes of the last hour from the store.
      now += 5 * 60_000;
      const restarted = new Engine(options);
      expect(restarted.status().writes).toEqual([
        { owner: "session:shop", kind: "session", mbPerMin: 0, mbLastHour: 6144 },
        { owner: "mcp:vex", kind: "mcp", mbPerMin: 0, mbLastHour: 300 },
      ]);
      restarted.close();
    } finally {
      rmSync(sessions, { recursive: true, force: true });
    }
  });
});

describe("Engine use of the leases at each minute", () => {
  it("stores the measured use of a granted lease one time each minute, and no row for a lease that waits", () => {
    let now = 1_000_000;
    let use = 100;
    const sampler: Sampler = {
      memory: () => ({ totalMb: 28_000, availableMb: 20_000, commitMb: 30_000, commitLimitMb: 80_000, kernelPagedMb: 900, kernelNonpagedMb: 1000 }),
      processes: () => [{ pid: process.pid, ppid: 1, name: "node", privateMb: use, workingMb: use }],
      close: () => undefined,
    };
    const store = new Store(":memory:");
    const uses: [number, [string, number][]][] = [];
    const save = store.saveLeaseUse.bind(store);
    store.saveLeaseUse = (at, rows) => {
      uses.push([at, [...rows]]);
      save(at, rows);
    };
    const engine = new Engine({ sampler, store, now: () => now, sessionsDir: "/nowhere" });
    engine.tick();
    const lease = engine.request({ holder: "shop", job: "build", amounts: { memory: 1000 }, pid: process.pid });
    const waits = engine.request({ holder: "shop", job: "large", amounts: { memory: 19_000 }, pid: process.pid });
    expect([lease.state, waits.state]).toEqual(["granted", "waiting"]);
    uses.length = 0;
    for (use of [300, 700, 200]) {
      // Two ticks in each minute give one row.
      now += 30_000;
      engine.tick();
      now += 30_000;
      engine.tick();
    }
    expect(uses.map(([, rows]) => rows)).toEqual([[[lease.id, 300]], [[lease.id, 700]], [[lease.id, 200]]]);
    engine.close();
  });
});

describe("Engine network and ports", () => {
  it("measures the network and the dynamic ports, and gives the listening ports with their processes (H24)", () => {
    let now = 1_000_000;
    let bytes = 0;
    const MiB = 1024 * 1024;
    const sampler: Sampler = {
      memory: () => ({ totalMb: 28_000, availableMb: 20_000, commitMb: 30_000, commitLimitMb: 80_000, kernelPagedMb: 900, kernelNonpagedMb: 1000 }),
      processes: () => [{ pid: 4242, ppid: 1, name: "node.exe", privateMb: 100, workingMb: 100 }],
      network: () => [{ name: "Wi-Fi", inBytes: (bytes += 10 * MiB), outBytes: bytes / 2, inBitsPerSecond: null, outBitsPerSecond: null }],
      tcp: () => ({
        dynamic: { first: 49_152, count: 16_384 },
        connections: [
          { localPort: 5173, state: "listen", pid: 4242, address: "::1" },
          { localPort: 50_000, state: "time-wait", pid: 0 },
        ],
      }),
      close: () => undefined,
    };
    const engine = new Engine({ sampler, store: new Store(":memory:"), now: () => now, sessionsDir: "/nowhere" });
    expect(engine.ports()).toEqual({ at: null, dynamic: null, listening: [] });
    engine.tick();
    now += 10_000;
    engine.tick();
    const status = engine.status();
    const network = status.resources.filter((each) => each.kind === "net" || each.kind === "ports");
    expect(network.map((each) => [each.id, each.unit, each.capacity, each.used])).toEqual([
      ["net:in", "MB/s", null, 1],
      ["net:out", "MB/s", null, 0.5],
      ["ports:tcp", "count", 16_384, 1],
    ]);
    expect(status.tcp).toEqual({ connections: 1, timeWait: 1, listening: 1 });
    expect(engine.ports()).toMatchObject({ at: now, dynamic: { first: 49_152, count: 16_384 }, listening: [{ port: 5173, addresses: ["::1"], pid: 4242, name: "node.exe" }] });
    engine.close();
  });

  it("continues the tick when a read of the network fails", () => {
    const sampler: Sampler = {
      memory: () => ({ totalMb: 28_000, availableMb: 20_000, commitMb: 30_000, commitLimitMb: 80_000, kernelPagedMb: 900, kernelNonpagedMb: 1000 }),
      processes: () => [],
      network: () => {
        throw new Error("GetIfTable2 failed");
      },
      tcp: () => {
        throw new Error("GetExtendedTcpTable failed");
      },
      close: () => undefined,
    };
    const engine = new Engine({ sampler, store: new Store(":memory:"), sessionsDir: "/nowhere" });
    engine.tick();
    const status = engine.status();
    expect(status.tcp).toBeNull();
    expect(status.resources.some((each) => each.kind === "net" || each.kind === "ports")).toBe(false);
    engine.close();
  });
});

describe("Engine services (H27)", () => {
  const sampler: Sampler = {
    memory: () => ({ totalMb: 28_000, availableMb: 9000, commitMb: 30_000, commitLimitMb: 80_000, kernelPagedMb: 900, kernelNonpagedMb: 1000 }),
    processes: () => [],
    close: () => undefined,
  };
  const docker = (state: ServiceHealth["state"], checks: number): ServiceHealth => ({
    name: "docker", type: "docker", title: "The Docker engine", target: "/var/run/docker.sock", critical: true, needs: null,
    state, latencyMs: state === "ok" ? 12 : null, checkedAt: 60_000, since: 0, checks, okAt: null, error: null, errorAt: null,
  });

  it("gives each service as a resource instance, and starts the alert after two checks that are down", () => {
    let now = 1_000_000;
    let services = [docker("down", 1)];
    const engine = new Engine({ sampler, store: new Store(":memory:"), now: () => now, sessionsDir: "/nowhere", services: () => services });
    engine.tick();
    const [resource] = engine.status().resources.filter((each) => each.kind === "service");
    expect(resource).toMatchObject({ id: "service:docker", unit: "state", capacity: null, used: null, free: null, health: { state: "down" } });
    expect(engine.status().free["service:docker"]).toBeUndefined();
    expect(engine.alerts().active).toEqual([]);
    services = [docker("down", 2)];
    now += 30_000;
    engine.tick();
    expect(engine.alerts().active).toMatchObject([{ id: "service:docker", kind: "service", severity: "critical" }]);
    expect(engine.services()).toEqual(services);
    services = [docker("ok", 1)];
    now += 30_000;
    engine.tick();
    expect(engine.alerts().active).toEqual([]);
    expect(engine.status().resources.find((each) => each.id === "service:docker")?.used).toBe(12);
    engine.close();
  });

  it("keeps the URLs of the setting health, and refuses a URL that is not http", () => {
    const engine = new Engine({ sampler, store: new Store(":memory:"), sessionsDir: "/nowhere" });
    expect(engine.config().health).toEqual(DEFAULT_HEALTH);
    expect(engine.setConfig({ health: { "local-site": "http://127.0.0.1:8090", grafana: "http://localhost:3000/login" } }).health).toEqual({
      "local-site": "http://127.0.0.1:8090/",
      grafana: "http://localhost:3000/login",
    });
    expect(() => engine.setConfig({ health: { ftp: "ftp://example.com/" } })).toThrow(/not http or https/);
    expect(() => engine.setConfig({ health: { docker: "http://127.0.0.1:2375/" } })).toThrow(/not "docker"/);
    expect(() => engine.setConfig({ health: { "a:b": "http://127.0.0.1/" } })).toThrow(/not valid/);
    expect(engine.config().health).toHaveProperty("grafana");
    expect(engine.setConfig({ health: {} }).health).toEqual({});
    expect(engine.setConfig({ health: null }).health).toEqual(DEFAULT_HEALTH);
    engine.close();
  });
});

describe("Engine battery, power and sleep (H30)", () => {
  function setup(sleepGapMs?: number) {
    let now = 1_000_000;
    const battery: BatteryRead = { ac: true, charging: true, discharging: false, maxMwh: 50_000, remainingMwh: 46_000, rateMw: 15_000, estimatedSeconds: null };
    let read: BatteryRead = battery;
    const awake: (string | null)[] = [];
    const sampler: Sampler = {
      memory: () => ({ totalMb: 28_000, availableMb: 9000, commitMb: 30_000, commitLimitMb: 80_000, kernelPagedMb: 900, kernelNonpagedMb: 1000 }),
      processes: () => [],
      battery: () => read,
      power: () => ({ "system power": 31.5, "cpu power": 12 }),
      keepAwake: (reason) => awake.push(reason),
      close: () => undefined,
    };
    const engine = new Engine({ sampler, store: new Store(":memory:"), now: () => now, sessionsDir: "/nowhere", sleepGapMs });
    return {
      engine,
      awake,
      advance: (ms: number) => (now += ms),
      now: () => now,
      unplug: () => (read = { ...battery, ac: false, charging: false, discharging: true, remainingMwh: 34_000, rateMw: -18_000, estimatedSeconds: 7080 }),
      plug: () => (read = battery),
    };
  }

  it("measures the battery and the power, and keeps the computer awake on AC power while a job runs", () => {
    const { engine, awake, unplug, plug } = setup();
    engine.tick();
    const status = engine.status();
    expect(status.resources.find((each) => each.id === "battery")).toMatchObject({ kind: "battery", unit: "Wh", capacity: 50, free: 46, battery: { ac: true, percent: 92 } });
    expect(status.resources.find((each) => each.id === "power")).toMatchObject({ kind: "power", unit: "W", used: 31.5, capacity: null });
    expect(awake).toEqual([]);
    const lease = engine.request({ holder: "client", job: "pnpm test", amounts: {}, ttlMs: 600_000 });
    engine.tick();
    expect(awake).toEqual(["headroom: 1 job runs"]);
    expect(engine.powerStatus()).toMatchObject({ ac: true, eco: false, keepAwake: "headroom: 1 job runs" });
    // On battery, the request ends, the jobs get efficiency mode and an alert names the jobs.
    unplug();
    engine.powerEvent({ type: "source", ac: false });
    engine.tick();
    expect(awake).toEqual(["headroom: 1 job runs", null]);
    expect(engine.powerStatus()).toMatchObject({ ac: false, eco: true, keepAwake: null });
    expect(engine.alerts().active.map((alert) => alert.id)).toEqual(["battery:jobs"]);
    expect(engine.renew(lease.id)?.state).toBe("granted");
    // AC power returns: the alert ends and the request starts again.
    plug();
    engine.powerEvent({ type: "source", ac: true });
    engine.tick();
    expect(engine.alerts().active).toEqual([]);
    expect(awake.at(-1)).toBe("headroom: 1 job runs");
    engine.release(lease.id);
    engine.tick();
    expect(awake.at(-1)).toBeNull();
    engine.close();
  });

  it("gives a lease the time of a sleep, and keeps the sleep for the charts", () => {
    const { engine, advance, now } = setup(60_000);
    const lease = engine.request({ holder: "client", job: "pnpm test", amounts: {}, ttlMs: 120_000 });
    engine.tick();
    advance(30_000);
    engine.renew(lease.id);
    const from = now();
    engine.powerEvent({ type: "suspend" });
    // The laptop sleeps for 3 hours. The first call after the wake is the resume event of Windows.
    advance(3 * 3_600_000);
    engine.powerEvent({ type: "resume" });
    engine.tick();
    expect(engine.get(lease.id)).toMatchObject({ state: "granted", heartbeatAt: now() });
    expect(engine.powerStatus().lastSleep).toEqual({ from, to: now() });
    expect(engine.history(0).sleeps).toEqual([[from, now()]]);
    // A gap longer than 60 seconds with no resume event also counts as a sleep.
    advance(10 * 60_000);
    engine.tick();
    expect(engine.history(0).sleeps).toHaveLength(2);
    expect(engine.get(lease.id)?.state).toBe("granted");
    engine.close();
  });

  it("counts no sleep by default, so a test can move the clock", () => {
    const { engine, advance } = setup();
    const lease = engine.request({ holder: "client", job: "pnpm test", amounts: {}, ttlMs: 120_000 });
    engine.tick();
    advance(10 * 60_000);
    engine.tick();
    expect(engine.get(lease.id)?.state).toBe("expired");
    expect(engine.history(0).sleeps).toEqual([]);
    engine.close();
  });
});

describe("Engine forecasts (H32)", () => {
  function setup(path: string, start: number) {
    let now = start;
    let free = 49_900;
    const sampler: Sampler = {
      memory: () => ({ totalMb: 28_000, availableMb: 9000, commitMb: 30_000, commitLimitMb: 80_000, kernelPagedMb: 900, kernelNonpagedMb: 1000 }),
      processes: () => [],
      disks: () => [{ mount: "C:", freeMb: free, totalMb: 974_848 }],
      close: () => undefined,
    };
    const engine = new Engine({ sampler, store: new Store(path), now: () => now, sessionsDir: "/nowhere" });
    return {
      engine,
      now: () => now,
      /** One minute: 100 MB less on the drive, and a tick. */
      minute: () => {
        now += 60_000;
        free -= 100;
        engine.tick();
      },
      setFree: (mb: number) => (free = mb),
    };
  }

  it("fits the lowest use of each hour of a drive over 4 hours, gives the nearest forecast, warns before the critical level, and starts again after a wake", () => {
    const dir = mkdtempSync(join(tmpdir(), "headroom-forecast-"));
    try {
      const path = join(dir, "headroom.db");
      const first = setup(path, 1_000_000);
      first.minute();
      expect(first.engine.status().resources.find((each) => each.id === "disk:C:")?.forecast).toBeUndefined();
      for (let i = 0; i < 40; i += 1) first.minute();
      // 40 minutes of readings give no trend of a drive.
      expect(first.engine.status().resources.find((each) => each.id === "disk:C:")?.forecast).toBeUndefined();
      for (let i = 0; i < 199; i += 1) first.minute();
      const status = first.engine.status();
      const drive = status.resources.find((each) => each.id === "disk:C:");
      // 25 900 MB free, 6000 MB less each hour: 25 GB free in 3 minutes.
      expect(drive?.forecast).toMatchObject({ minutes: 3, target: { on: "free", amount: 25_600, name: "warning" }, rate: -6000, confidence: 1, source: "fit" });
      // The memory and the kernel pools stay flat, so they have no forecast.
      expect(status.resources.filter((each) => each.forecast !== undefined).map((each) => each.id)).toEqual(["disk:C:"]);
      const alert = first.engine.alerts().active.find((each) => each.kind === "forecast");
      expect(alert).toMatchObject({ id: "forecast:disk:C:", severity: "warning" });
      expect(alert?.message).toMatch(/Drive C: loses 5\.[89] GiB an hour \(interval: 5\.[89] GiB to 5\.[89] GiB an hour\)\. At this rate, it has 5 GiB free in 3 h/);
      first.engine.close();

      // A start of the daemon reads the points of the last hour from the store.
      const second = setup(path, first.now() + 60_000);
      second.setFree(25_800);
      second.engine.tick();
      expect(second.engine.status().resources.find((each) => each.id === "disk:C:")?.forecast?.target.name).toBe("warning");
      // A wake starts the fit again: the points before the sleep do not count.
      second.engine.powerEvent({ type: "resume" });
      second.minute();
      expect(second.engine.status().resources.find((each) => each.id === "disk:C:")?.forecast).toBeUndefined();
      second.engine.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("Engine disk trend", () => {
  /** This function runs the engine for some minutes with the free space of each minute, and gives its drive, its forecast and its alerts. */
  function run(minutes: number, freeAt: (minute: number) => number) {
    let now = 1_000_000;
    let minute = 0;
    const sampler: Sampler = {
      memory: () => ({ totalMb: 28_000, availableMb: 9000, commitMb: 30_000, commitLimitMb: 80_000, kernelPagedMb: 900, kernelNonpagedMb: 1000 }),
      processes: () => [],
      disks: () => [{ mount: "C:", freeMb: freeAt(minute), totalMb: 974_848 }],
      close: () => undefined,
    };
    const engine = new Engine({ sampler, store: new Store(":memory:"), now: () => now, sessionsDir: "/nowhere" });
    for (; minute <= minutes; minute += 1) {
      engine.tick();
      now += 60_000;
    }
    const status = engine.status();
    const result = {
      disk: status.disks[0], alerts: engine.alerts().active.filter((each) => each.id.endsWith("disk:C:")), metric: engine.diskTrends().get("C:"),
      forecast: status.resources.find((each) => each.id === "disk:C:")?.forecast,
    };
    // A trend does not span a sleep.
    engine.powerEvent({ type: "resume" });
    engine.tick();
    expect(engine.diskTrends().size).toBe(0);
    engine.close();
    return result;
  }

  it("gives no forecast and no loss for bursts that come back, also while a burst fills the drive for 40 minutes", () => {
    // The last burst writes 6 GiB in 40 minutes. A fit of the last hour gives a time to full for it.
    const { disk, alerts, metric, forecast } = run(300, (minute) => 25 * 1024 - (minute >= 260 ? (minute - 260) * 150 : minute % 70 >= 50 && minute % 70 < 62 ? 3 * 1024 : 0));
    expect(disk?.fit?.minutesToFull).toBeNull();
    expect(disk?.fit?.bursts?.count).toBe(3);
    expect(metric).toEqual(disk?.fit);
    expect(forecast).toBeUndefined();
    expect(alerts.map((each) => each.id)).toEqual(["disk:C:"]);
    expect(alerts[0]?.message).toMatch(/^Drive C: has 19\.1 GiB free of 952 GiB\. It has no clear trend over 5 hours .* It had 3 bursts, the largest 3 GiB, back in 13 min\. /);
  });

  it("uses the trend of a clear loss for the forecast and for the text of the alert, and the second fit agrees", () => {
    const { disk, alerts, forecast } = run(300, (minute) => 25 * 1024 - (2 * 1024 * minute) / 60);
    expect(forecast).toMatchObject({ rate: -2048, confidence: 1, target: { on: "free", amount: 5120, name: "critical" }, minutes: 299 });
    expect(disk?.fit).toMatchObject({ bursts: null });
    expect(disk?.fit?.mbPerHour).toBeCloseTo(-2048, 0);
    const level = alerts.find((each) => each.kind === "disk");
    expect(level?.message).toContain("Drive C: has 15 GiB free of 952 GiB. It loses 2 GiB an hour over 5 hours (98% interval: 2 GiB to 2 GiB).");
    expect(alerts.find((each) => each.kind === "forecast")?.message).toContain("Drive C: loses 2 GiB an hour (interval: 2 GiB to 2 GiB an hour). At this rate, it has 5 GiB free in ");
  });
});

describe("Engine handles and orphans (H48)", () => {
  it("keeps the owner of an orphan over a restart, gives the handles alert, and prunes the record when the process ends", () => {
    const dir = mkdtempSync(join(tmpdir(), "headroom-orphans-"));
    try {
      const sessions = join(dir, "sessions");
      mkdirSync(sessions);
      writeFileSync(join(sessions, "s1.json"), JSON.stringify({ pid: 11, name: "harbor-crane tools", sessionId: "s1" }));
      let now = 1_800_000_000_000;
      const start = now;
      const node = (pid: number, ppid: number, name: string, startedAt: number, handles: number): ProcessInfo => ({ pid, ppid, name, privateMb: 10, workingMb: 10, startedAt, handles });
      let findHandles = 30_000;
      let shell = true;
      let found = true;
      const list = (): ProcessInfo[] => [
        node(4, 0, "System", 0, 12_000),
        node(11, 4, "claude.exe", start - 3_600_000, 900),
        ...(shell ? [node(12, 11, "bash.exe", start - 120_000, 200)] : []),
        ...(found ? [node(13, 12, "find.exe", start - 60_000, findHandles)] : []),
      ];
      const sampler: Sampler = {
        memory: () => ({ totalMb: 28_000, availableMb: 9000, commitMb: 30_000, commitLimitMb: 80_000, kernelPagedMb: 900, kernelNonpagedMb: 1000 }),
        processes: list,
        commandLine: (pid) => (pid === 13 ? '"C:\\Program Files\\Git\\usr\\bin\\find.exe" / -name WIRE-PROTOCOL.md -path *procedures*' : null),
        close: () => undefined,
      };
      const path = join(dir, "headroom.db");
      const first = new Engine({ sampler, store: new Store(path), now: () => now, sessionsDir: sessions });
      first.tick();
      // The shell ends: find.exe keeps the owner of its record, with the label, and its handles grow.
      shell = false;
      for (let step = 0; step < 6; step++) {
        now += 10_000;
        findHandles += 4000;
        first.tick();
      }
      const status = first.status();
      expect(status.owners.find((each) => each.owner === "session:harbor-crane tools (orphan)")).toMatchObject({ kind: "other", processes: 1 });
      expect(status.handles).toMatchObject({ total: 12_000 + 900 + 54_000, warning: 100_000 });
      expect(status.resources.find((each) => each.id === "handles")).toMatchObject({ kind: "handles", unit: "count", used: 66_900 });
      expect(first.alerts().active.find((each) => each.kind === "handles")?.message).toBe(
        "find.exe (pid 13) holds 54,000 handles, +24,000 a minute. It started 2 min ago. Owner: session:harbor-crane tools (orphan, parent ended)." +
          " Command: find / -name WIRE-PROTOCOL.md -path *procedures*. The owner stops it by its pid.",
      );
      first.close();
      // The daemon restarts after the session ended. The record in the store keeps the owner.
      rmSync(join(sessions, "s1.json"));
      findHandles = 1_313_105;
      now += 60_000;
      const second = new Engine({ sampler, store: new Store(path), now: () => now, sessionsDir: sessions });
      second.tick();
      expect(second.status().owners.some((each) => each.owner === "session:harbor-crane tools (orphan)")).toBe(true);
      expect(second.alerts().active.find((each) => each.kind === "handles")).toMatchObject({ id: "runaway:handles:13", severity: "critical" });
      // find.exe ends: the alert ends, and the store loses its record.
      found = false;
      now += 10_000;
      second.tick();
      expect(second.alerts().active.some((each) => each.kind === "handles")).toBe(false);
      second.close();
      const reopened = new Store(path);
      expect(reopened.processOwners().map((row) => row.pid).sort((a, b) => a - b)).toEqual([4, 11]);
      reopened.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("Engine alert limits as a setting (H179)", () => {
  let availableMb = 1800;
  let now = 1_000_000;
  /** One read of the process list, and with it the check of the alerts: the reads come each 10 seconds. */
  const read = (engine: Engine): void => {
    now += 11_000;
    engine.tick();
  };
  const sampler: Sampler = {
    memory: () => ({ totalMb: 28_000, availableMb, commitMb: 30_000, commitLimitMb: 80_000, kernelPagedMb: 900, kernelNonpagedMb: 1000 }),
    processes: () => [],
    close: () => undefined,
  };
  const memoryAlert = (engine: Engine) => engine.alerts().active.find((each) => each.id === "memory");

  it("uses the stored limits at the next tick, keeps them after a restart, and refuses a bad change", () => {
    const dir = mkdtempSync(join(tmpdir(), "headroom-alert-limits-"));
    const path = join(dir, "limits.db");
    const engine = new Engine({ sampler, store: new Store(path), now: () => now, sessionsDir: "/nowhere" });
    read(engine);
    // 1800 MB is above the default line of 1024 MB.
    expect(memoryAlert(engine)).toBeUndefined();
    expect(engine.config().alerts).toEqual({});

    const config = engine.setConfig({ alerts: { availableMb: 3072, availableCriticalMb: 2048 } });
    expect(config.alerts).toEqual({ availableMb: 3072, availableCriticalMb: 2048 });
    expect(engine.alertRules()).toMatchObject({ availableMb: 3072, availableCriticalMb: 2048, poolMb: DEFAULT_ALERT_RULES.poolMb });
    read(engine);
    expect(memoryAlert(engine)).toMatchObject({ kind: "memory", severity: "critical", message: "Only 1800 MB of memory is available" });

    // A bad change gives an error and keeps the stored limits.
    expect(() => engine.setConfig({ alerts: { availableCriticalMb: 4096 } })).toThrow(/at least its critical limit/);
    expect(() => engine.setConfig({ alerts: { notALimit: 1 } as never })).toThrow(/not an alert limit/);
    expect(engine.config().alerts).toEqual({ availableMb: 3072, availableCriticalMb: 2048 });
    engine.close();

    availableMb = 2500;
    const reopened = new Engine({ sampler, store: new Store(path), now: () => now, sessionsDir: "/nowhere" });
    expect(reopened.config().alerts).toEqual({ availableMb: 3072, availableCriticalMb: 2048 });
    read(reopened);
    expect(memoryAlert(reopened)?.severity).toBe("warning");
    // null for one limit gives its default. The order check uses the merged limits, so the critical limit goes first.
    expect(reopened.setConfig({ alerts: { availableCriticalMb: null } }).alerts).toEqual({ availableMb: 3072 });
    // null for the whole change removes the setting.
    expect(reopened.setConfig({ alerts: null }).alerts).toEqual({});
    expect(reopened.alertRules()).toEqual(DEFAULT_ALERT_RULES);
    read(reopened);
    expect(memoryAlert(reopened)).toBeUndefined();
    reopened.close();
    rmSync(dir, { recursive: true, force: true });
  });
});

describe("Engine log of the refusals of long native paths (H203)", () => {
  it("names the session of a refusal from its session ID, and keeps a name that the caller gives", () => {
    const dir = mkdtempSync(join(tmpdir(), "headroom-refusals-"));
    const sessions = join(dir, "sessions");
    mkdirSync(sessions);
    writeFileSync(join(sessions, "kestrel.json"), JSON.stringify({ pid: 100, name: "kestrel", sessionId: "6f1c-kestrel" }));
    const now = 1_000_000;
    const sampler: Sampler = {
      memory: () => ({ totalMb: 28_000, availableMb: 9000, commitMb: 30_000, commitLimitMb: 80_000, kernelPagedMb: 900, kernelNonpagedMb: 1000 }),
      processes: () => [{ pid: 100, ppid: 4, name: "claude.exe", privateMb: 400, workingMb: 400 }],
      close: () => undefined,
    };
    const engine = new Engine({ sampler, store: new Store(":memory:"), now: () => now, sessionsDir: sessions });
    engine.tick();
    const long = { folder: "C:\Temp\scratchpad\wt-a", ntLength: 288, limit: 240, basis: "main checkout" };
    expect(engine.recordNativeRefusal({ ...long, source: "hook", sessionId: "6f1c-kestrel" })).toEqual({ ...long, at: now, source: "hook", session: "kestrel", sessionId: "6f1c-kestrel" });
    // A session ID that no session file has gives no name. The row keeps the ID.
    expect(engine.recordNativeRefusal({ ...long, source: "hook", sessionId: "0b3c-unknown" })).toMatchObject({ session: null, sessionId: "0b3c-unknown" });
    // The holder of headroom run is the name.
    expect(engine.recordNativeRefusal({ ...long, source: "run", session: "otter", sessionId: null, at: now + 5 })).toMatchObject({ at: now + 5, session: "otter" });
    // A check that passes and a check that refuses each add one to the count of the session.
    engine.recordNativeCheck({ source: "hook", sessionId: "6f1c-kestrel", refused: false });
    engine.recordNativeCheck({ source: "hook", sessionId: "6f1c-kestrel", refused: true });
    engine.recordNativeCheck({ source: "run", session: "otter", sessionId: null, refused: false });
    expect(engine.nativeCheckCounts(now, now + 10).map((row) => [row.session, row.source, row.checks, row.refused])).toEqual([
      ["kestrel", "hook", 2, 1],
      ["otter", "run", 1, 0],
    ]);
    expect(engine.nativeRefusalCounts(now, now + 10).map((row) => [row.session, row.source, row.refusals])).toEqual([
      [null, "hook", 1],
      ["kestrel", "hook", 1],
      ["otter", "run", 1],
    ]);
    engine.close();
    rmSync(dir, { recursive: true, force: true });
  });
});
