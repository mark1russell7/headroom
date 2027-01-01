import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { Broker, type Lease } from "./broker.ts";
import { Engine } from "./engine.ts";
import { leasesOf, RESOURCES, tracedSourcesText, type Owners, type Readings } from "./resources.ts";
import type { Sampler } from "./sampler.ts";
import { dailyStarts, openStartLog, startsOfPid, type StartOwner } from "./start-log.ts";
import { NO_STARTS, type ProcessStarts } from "./starts.ts";
import { Store } from "./store.ts";
import {
  COVERS_PER_READ,
  DLL_INIT_FAILED,
  OTHER_PROGRAMS,
  PROGRAMS_KEPT,
  TRACE_HOLD_KINDS,
  TraceBook,
  traceCovers,
  TRACED_KINDS,
  traceKindsOf,
  traceKindsText,
  startLogText,
  traceLines,
  withTrace,
  type StartTrace,
  type StartTraceOptions,
  type TraceCoverOptions,
  type TracedStarts,
  type TraceEvent,
} from "./trace.ts";
import type { OwnerKind, ProcessInfo } from "./types.ts";

const S = 1000;
const MIN = 60 * S;
const p = (pid: number, ppid: number, name: string, startedAt: number | undefined): ProcessInfo => ({ pid, ppid, name, privateMb: 1, workingMb: 1, startedAt });
const start = (key: number, pid: number, ppid: number | null, name: string | null, at: number): TraceEvent => ({ type: "start", key, pid, ppid, name, at });
const exit = (key: number, pid: number, exitCode: number | null, at: number): TraceEvent => ({ type: "exit", key, pid, exitCode, at });
const kinds = new Map<string, OwnerKind>([
  ["session:shop", "session"],
  ["session:client", "session"],
  ["mcp:vex", "mcp"],
  ["browser", "browser"],
]);
const idle = { jobs: 0, failure: null };

/** The lease of `headroom run` (process 30) for the holder `client`. */
function grantedLease(pid = 30, holder = "client"): Lease {
  const broker = new Broker({ now: () => 0, newId: () => "L1", isAlive: () => true });
  broker.request({ holder, job: "pnpm test", amounts: {}, pid });
  broker.tick({ totalMb: 1000, availableMb: 1000, pools: {} });
  const lease = broker.get("L1");
  if (lease === undefined) throw new Error("no lease");
  return lease;
}

describe("the setting startTrace (H188)", () => {
  it("reads off, a list of kinds and the default", () => {
    expect(traceKindsOf(undefined)).toEqual(TRACED_KINDS);
    expect(traceKindsOf("off")).toEqual([]);
    expect(traceKindsOf("mcp,session")).toEqual(["session", "mcp"]);
    // A kind that is not traceable gives the default, so a bad value in the store does not stop the trace.
    expect(traceKindsOf("session,kernel")).toEqual(TRACED_KINDS);
  });

  it("reads the setting startTraceHold with its own default (H191)", () => {
    expect(TRACE_HOLD_KINDS).toEqual(["session"]);
    expect(traceKindsOf(undefined, TRACE_HOLD_KINDS)).toEqual(["session"]);
    expect(traceKindsOf("off", TRACE_HOLD_KINDS)).toEqual([]);
    expect(traceKindsOf("mcp,session", TRACE_HOLD_KINDS)).toEqual(["session", "mcp"]);
    expect(traceKindsOf("session,kernel", TRACE_HOLD_KINDS)).toEqual(["session"]);
  });

  it("writes the kinds in their order, and refuses a kind that is not traceable", () => {
    expect(traceKindsText([])).toBe("off");
    expect(traceKindsText(["docker", "session"])).toBe("session,docker");
    expect(() => traceKindsText(["session", "kernel"])).toThrow(RangeError);
  });
});

describe("TraceBook (H188)", () => {
  it("names each start with its owner, its parent and its program, and counts the failed starts", () => {
    const book = new TraceBook();
    expect(book.summary(0, idle, () => null)).toBeNull();
    book.root(1, { pid: 10, name: "claude.exe", owner: "session:shop", kind: "session", lease: null }, 0);
    const events: TraceEvent[] = [start(1, 10, 1, "claude.exe", 0), start(1, 11, 10, "bash.exe", 1 * S)];
    for (let index = 0; index < 30; index++) events.push(start(1, 100 + index, 11, "git.exe", 2 * S + index), exit(1, 100 + index, 0, 3 * S));
    for (let index = 0; index < 6; index++) events.push(start(1, 200 + index, 11, "gh.exe", 4 * S), exit(1, 200 + index, DLL_INIT_FAILED, 4 * S));
    // A nested job gives a second message for a start that the book has.
    events.push(start(2, 11, 10, "bash.exe", 1 * S));
    book.add(events, { leases: [], kindOf: kinds, processes: [] });
    const traced = book.summary(MIN, { jobs: 1, failure: null }, (spanMs) => (spanMs === MIN ? 74 : null));
    expect(traced).toMatchObject({ perMinute: 37, failedPerMinute: 6, spanMs: MIN, processes: 2, jobs: 1, refused: 0, failure: null });
    // 37 of the 74 starts of the computer.
    expect(traced?.coverage).toBe(0.5);
    expect(traced?.sources).toEqual([
      { owner: "session:shop", kind: "session", parent: "bash.exe", name: "git.exe", perMinute: 30, failedPerMinute: 0 },
      { owner: "session:shop", kind: "session", parent: "bash.exe", name: "gh.exe", perMinute: 6, failedPerMinute: 6 },
    ]);
    expect(traced?.named).toBeCloseTo(36 / 37, 3);
  });

  it("gives the starts under a granted lease to the holder of the lease", () => {
    const book = new TraceBook();
    const lease = grantedLease(30, "client");
    book.root(1, { pid: 30, name: "node.exe", owner: "session:client", kind: "session", lease: lease.id }, 0);
    // The child of `headroom run` and its child: both are in the lease.
    const owners = book.add([start(1, 31, 30, "pnpm.exe", S), start(1, 32, 31, "node.exe", 2 * S)], { leases: [lease], kindOf: kinds, processes: [] });
    // The book gives the owner of each start, for the row of the start in the log.
    expect(owners).toEqual([
      { key: 1, pid: 31, at: S, owner: "session:client", kind: "session" },
      { key: 1, pid: 32, at: 2 * S, owner: "session:client", kind: "session" },
    ]);
    const traced = book.summary(MIN, idle, () => null);
    expect(traced?.sources.map((each) => [each.owner, each.parent, each.name])).toEqual([
      // The same count: the names decide the order.
      ["session:client", "pnpm.exe", "node.exe"],
      ["session:client", "node.exe", "pnpm.exe"],
    ]);
    expect(traced?.coverage).toBeNull();
  });

  it("keeps the sources to 90 % of the starts, and at most 12", () => {
    const book = new TraceBook();
    book.root(1, { pid: 10, name: "claude.exe", owner: "session:shop", kind: "session", lease: null }, 0);
    const events: TraceEvent[] = [];
    let pid = 1000;
    // 20 programs with 100 starts each, and one with 1000: 3000 starts.
    for (let index = 0; index < 1000; index++) events.push(start(1, pid++, 10, "git.exe", S));
    for (let program = 0; program < 20; program++) for (let index = 0; index < 100; index++) events.push(start(1, pid++, 10, `tool${String(program).padStart(2, "0")}.exe`, S));
    book.add(events, { leases: [], kindOf: kinds, processes: [] });
    const traced = book.summary(MIN, idle, () => null);
    expect(traced?.sources).toHaveLength(12);
    expect(traced?.sources[0]?.name).toBe("git.exe");
    expect(traced?.named).toBeCloseTo(2100 / 3000, 3);
    // With few programs, the list stops at 90 %.
    const small = new TraceBook();
    small.root(1, { pid: 10, name: "claude.exe", owner: "session:shop", kind: "session", lease: null }, 0);
    const few: TraceEvent[] = [];
    for (let index = 0; index < 95; index++) few.push(start(1, 2000 + index, 10, "git.exe", S));
    for (let index = 0; index < 5; index++) few.push(start(1, 3000 + index, 10, "gh.exe", S));
    small.add(few, { leases: [], kindOf: kinds, processes: [] });
    expect(small.summary(MIN, idle, () => null)?.sources.map((each) => each.name)).toEqual(["git.exe"]);
  });

  it("takes the name of a parent out of the trace from the read of the processes", () => {
    const book = new TraceBook();
    book.root(1, { pid: 10, name: "claude.exe", owner: "session:shop", kind: "session", lease: null }, 0);
    // The process 50 started before its job: its name comes from the read.
    book.add([start(1, 51, 50, "git.exe", S), start(1, 52, null, null, S)], { leases: [], kindOf: kinds, processes: [p(50, 10, "bash.exe", -S)] });
    expect(book.summary(MIN, idle, () => null)?.sources.map((each) => [each.parent, each.name])).toEqual([
      ["?", "?"],
      ["bash.exe", "git.exe"],
    ]);
  });

  it("prunes the ended processes, forgets the old counts, and starts the rates again after a sleep", () => {
    const book = new TraceBook(10 * MIN);
    book.root(1, { pid: 10, name: "claude.exe", owner: "session:shop", kind: "session", lease: null }, 0);
    book.add([start(1, 11, 10, "bash.exe", S)], { leases: [], kindOf: kinds, processes: [] });
    book.refuse(70, 5);
    // The read has no process 11 and no process 70: the exit of 11 did not come.
    book.prune([p(10, 1, "claude.exe", -S)], 20 * S);
    expect(book.covers(11)).toBe(false);
    expect(book.covers(10)).toBe(true);
    expect(book.refused(70, 5)).toBe(false);
    book.cpu(0, 0);
    book.cpu(MIN, 30);
    expect(book.summary(MIN, idle, () => null)).toMatchObject({ perMinute: 1, cpuMsPerMinute: 30 });
    book.gap(5 * MIN);
    expect(book.summary(6 * MIN, idle, () => null)).toMatchObject({ perMinute: 0, spanMs: MIN, cpuMsPerMinute: 0 });
  });

  it("gives the failure of the trace before the first root", () => {
    const book = new TraceBook();
    const traced = book.summary(MIN, { jobs: 0, failure: "the trace did not start: no port" }, () => null);
    expect(traced).toMatchObject({ spanMs: 0, failure: "the trace did not start: no port" });
    expect(traceLines(traced)).toEqual(["Traced starts: none. The trace stopped: the trace did not start: no port."]);
  });
});

describe("traceCovers (H188)", () => {
  const owners: Owners = {
    ownerOf: new Map([
      [10, "session:shop"],
      [11, "session:shop"],
      [12, "session:shop"],
      [20, "browser"],
      [30, "session:client"],
      [31, "session:client"],
    ]),
    kindOf: kinds,
    leaseOf: new Map([[31, "L1"]]),
  };
  const processes = [
    p(4, 0, "System", 0),
    p(10, 1, "claude.exe", 0),
    p(11, 10, "bash.exe", 50 * S),
    // Too young: its start message in the job of its parent can still come.
    p(12, 10, "git.exe", 58 * S),
    p(20, 1, "chrome.exe", 0),
    p(31, 30, "node.exe", 40 * S),
  ];

  it("gives the leased processes first, then the oldest of the traced kinds", () => {
    const book = new TraceBook();
    const covers = traceCovers(book, { processes, owners, leases: [grantedLease(30, "client")], kinds: TRACED_KINDS, self: 99, now: 60 * S });
    expect(covers.map((each) => [each.root.pid, each.root.owner, each.root.lease])).toEqual([
      [31, "session:client", "L1"],
      [10, "session:shop", null],
      [11, "session:shop", null],
    ]);
  });

  it("skips the daemon, the processes in the trace and the refused processes, and stops at the cap", () => {
    const book = new TraceBook();
    book.root(1, { pid: 10, name: "claude.exe", owner: "session:shop", kind: "session", lease: null }, 0);
    book.refuse(11, 50 * S);
    expect(traceCovers(book, { processes, owners, leases: [], kinds: TRACED_KINDS, self: 31, now: 60 * S })).toEqual([]);
    // A new process with the ID of a refused process is not the same process.
    expect(traceCovers(book, { processes: [p(11, 10, "bash.exe", 51 * S)], owners, leases: [], kinds: TRACED_KINDS, self: 99, now: 60 * S })).toHaveLength(1);
    const many = Array.from({ length: COVERS_PER_READ + 50 }, (_, index) => p(1000 + index, 10, "node.exe", 0));
    const manyOwners: Owners = { ...owners, ownerOf: new Map(many.map((info) => [info.pid, "session:shop"])) };
    expect(traceCovers(new TraceBook(), { processes: many, owners: manyOwners, leases: [], kinds: TRACED_KINDS, self: 99, now: 60 * S })).toHaveLength(COVERS_PER_READ);
    expect(traceCovers(new TraceBook(), { processes, owners, leases: [], kinds: [], self: 99, now: 60 * S })).toEqual([]);
  });
});

describe("the traced starts in the starts, the status and the alert (H188)", () => {
  const traced: TracedStarts = {
    perMinute: 900,
    coverage: 0.9,
    failedPerMinute: 12,
    sources: [
      { owner: "session:shop", kind: "session", parent: "bash.exe", name: "git.exe", perMinute: 600, failedPerMinute: 0 },
      { owner: "mcp:vex", kind: "mcp", parent: "node.exe", name: "cmd.exe", perMinute: 250, failedPerMinute: 12 },
    ],
    named: 0.944,
    spanMs: 10 * MIN,
    processes: 40,
    jobs: 12,
    refused: 1,
    cpuMsPerMinute: 85,
    failure: null,
  };
  const starts: ProcessStarts = {
    ...NO_STARTS,
    perMinute: 1000,
    exact: true,
    spanMs: 10 * MIN,
    owners: [{ owner: "session:shop", kind: "session", perMinute: 700, jobsPerMinute: 0, ownPerMinute: 700 }, { owner: "browser", kind: "browser", perMinute: 40, jobsPerMinute: 0, ownPerMinute: 40 }],
  };

  it("gives an owner the higher of its two rates, and adds an owner that only the trace has", () => {
    const joined = withTrace(starts, traced);
    expect(joined.owners.map((each) => [each.owner, each.perMinute])).toEqual([
      ["session:shop", 700],
      ["mcp:vex", 250],
      ["browser", 40],
    ]);
    expect(joined.traced).toBe(traced);
    expect(withTrace(starts, null)).toBe(starts);
  });

  it("writes the lines of the status and the sources of the alert", () => {
    expect(traceLines(traced)).toEqual([
      "Traced starts: 900 a minute, 90 % of all the starts. 12 a minute failed with 0xC0000142. The trace used 85 ms of processor time a minute, with 12 jobs and 40 live processes.",
      "  Most: session:shop bash.exe > git.exe 600, mcp:vex node.exe > cmd.exe 250, 12 failed.",
    ]);
    // 94.4 % of the traced starts, and the trace has 90 % of all the starts: the sources hold 85 % of all the starts.
    expect(tracedSourcesText(traced)).toBe(" Sources: session:shop bash.exe > git.exe 600, mcp:vex node.exe > cmd.exe 250, 12 failed (85 % of all the starts). 12 a minute failed with 0xC0000142.");
    expect(tracedSourcesText(null)).toBe("");
  });

  it("writes the starts that the trace missed, and no line for none", () => {
    const none = { dropped: 0, gone: 0, refused: 0, failed: 0 };
    expect(traceLines({ ...traced, misses: { ...none, dropped: 1 } }).at(-1)).toBe("  Missed starts since the start of the daemon: 1 with no message from Windows.");
    expect(traceLines({ ...traced, misses: { dropped: 1200, gone: 30, refused: 2, failed: 1 } }).at(-1)).toBe(
      "  Missed starts since the start of the daemon: 1,200 with no message from Windows, 30 ended before the read, 2 that Windows did not open, 1 with a failed read.",
    );
    expect(traceLines({ ...traced, misses: none })).toEqual(traceLines(traced));
  });

  it("adds the line of the start log (H193)", () => {
    const log = { path: "starts.db", starts: 12_400, withCommand: 12_276, withCreated: 12_400, adopted: 0, exits: 12_380, commits: 9000, writeMs: 4100, slowestWriteMs: 38, slowestLagMs: 141, checkpoints: 40, slowestCheckpointMs: 12, slowSteps: 0, failure: null };
    expect(traceLines({ ...traced, log }).at(-1)).toBe(
      "  Start log: 12,400 starts and 12,380 exits since the start of the daemon, 99 % with a command line. The longest time from the creation of a new process to its row on the disk was 141 ms. headroom starts --top ranks the starters.",
    );
    expect(startLogText({ ...log, adopted: 560 })).toContain("99 % with a command line. It also has 560 processes that ran before the trace put them in a job. The longest");
    expect(startLogText({ ...log, starts: 0, adopted: 1 })).toBe("Start log: no start yet, in starts.db. It also has 1 process that ran before the trace put it in a job.");
    expect(startLogText({ ...log, starts: 0 })).toBe("Start log: no start yet, in starts.db.");
    expect(startLogText({ ...log, failure: "the start log stopped at a write: disk I/O error" })).toBe(
      "Start log: the start log stopped at a write: disk I/O error. 12,400 starts are in starts.db.",
    );
    expect(startLogText(null)).toBeNull();
  });

  it("names the slow steps of the start log (H199)", () => {
    const log = { path: "starts.db", starts: 12_400, withCommand: 12_276, withCreated: 12_400, adopted: 0, exits: 12_380, commits: 9000, writeMs: 4100, slowestWriteMs: 1200, slowestLagMs: 12_840, checkpoints: 40, slowestCheckpointMs: 900, slowSteps: 3, failure: null };
    expect(startLogText(log)).toBe(
      "Start log: 12,400 starts and 12,380 exits since the start of the daemon, 99 % with a command line. The longest time from the creation of a new process to its row on the disk was 12,840 ms. headroom starts --top ranks the starters. 3 steps of the log were slow (above 500 ms): headroom starts --slow gives each one with its cause.",
    );
    expect(startLogText({ ...log, slowSteps: 1 })).toContain(" 1 step of the log was slow (above 500 ms)");
  });

  it("gives the spread of the lag and of the commits of the start log (H199)", () => {
    const log = {
      path: "starts.db", starts: 12_400, withCommand: 12_276, withCreated: 12_400, adopted: 0, exits: 12_380, commits: 9000, writeMs: 4100,
      slowestWriteMs: 1564, slowestLagMs: 2327, checkpoints: 40, slowestCheckpointMs: 12, slowSteps: 0, failure: null,
      lagSpread: { count: 12_400, p50: 61.2, p99: 240.4, max: 2327 },
      writeSpread: { count: 9000, p50: 2.34, p99: 31.6, max: 1564 },
    };
    expect(startLogText(log)).toBe(
      "Start log: 12,400 starts and 12,380 exits since the start of the daemon, 99 % with a command line. The time from the creation of a new process to its row on the disk was 61 ms at the median, 240 ms at p99 and 2,327 ms at most. A commit took 2.3 ms at the median, 32 ms at p99 and 1,564 ms at most. headroom starts --top ranks the starters.",
    );
    expect(startLogText({ ...log, writeSpread: null })).toContain("2,327 ms at most. headroom starts --top");
    expect(startLogText({ ...log, lagSpread: null })).toContain("The longest time from the creation of a new process to its row on the disk was 2,327 ms.");
  });

  it("gives the instances procs:traced and procs:failed, and the churn alert names the sources", () => {
    const resources = RESOURCES.get("procs")?.measure.read({ starts: withTrace(starts, traced) } as Readings) ?? [];
    expect(resources.map((each) => [each.id, each.used])).toEqual([
      ["procs", 1000],
      ["procs:traced", 900],
      ["procs:failed", 12],
    ]);
  });
});

describe("Engine start trace (H188)", () => {
  it("puts no process in a job before the reader of the trace runs (H193)", () => {
    let now = 1_000_000;
    let ready = false;
    const covered: number[] = [];
    const fake: StartTrace = {
      cover: (pid) => {
        covered.push(pid);
        return covered.length;
      },
      drain: () => [],
      cpuMs: () => 0,
      jobs: () => covered.length,
      failure: () => null,
      ready: () => ready,
      misses: () => ({ dropped: 2, gone: 1, refused: 0, failed: 0 }),
      close: () => undefined,
    };
    const sampler: Sampler = {
      memory: () => ({ totalMb: 28_000, availableMb: 9000, commitMb: 30_000, commitLimitMb: 80_000, kernelPagedMb: 900, kernelNonpagedMb: 1000 }),
      processes: () => [p(4, 0, "System", 0), p(77, 1, "bash.exe", now - MIN)],
      processSequence: () => 5000,
      startTrace: () => fake,
      close: () => undefined,
    };
    const engine = new Engine({ sampler, store: new Store(":memory:"), now: () => now, sessionsDir: "/nowhere" });
    engine.setConfig({ startTrace: ["other"] });
    engine.tick();
    expect(covered).toEqual([]);
    ready = true;
    now += 10 * S;
    engine.tick();
    expect(covered).toEqual([77]);
    // The status has the starts that the trace missed.
    expect(engine.startMisses()).toEqual({ dropped: 2, gone: 1, refused: 0, failed: 0 });
    now += 10 * S;
    engine.tick();
    expect(engine.status().starts.traced?.misses).toEqual({ dropped: 2, gone: 1, refused: 0, failed: 0 });
    engine.close();
  });

  it("puts the traced processes in jobs, names their starts, and stops the trace with the setting", () => {
    let now = 1_000_000;
    let sequence = 5000;
    // The parent 1 is gone, so the processes are not in the tree of System.
    let list: ProcessInfo[] = [p(4, 0, "System", 0), p(77, 1, "bash.exe", now - MIN), p(78, 1, "protected.exe", now - MIN)];
    let pending: TraceEvent[] = [];
    const covered: number[] = [];
    let closed = 0;
    const owned: StartOwner[] = [];
    const fake: StartTrace = {
      own: (list) => {
        owned.push(...list);
      },
      cover: (pid) => {
        if (pid === 78) return null;
        covered.push(pid);
        return covered.length;
      },
      drain: () => {
        const out = pending;
        pending = [];
        return out;
      },
      cpuMs: () => (now - 1_000_000) / 1000,
      jobs: () => covered.length,
      failure: () => null,
      close: () => {
        closed++;
      },
    };
    let started = 0;
    const sampler: Sampler = {
      memory: () => ({ totalMb: 28_000, availableMb: 9000, commitMb: 30_000, commitLimitMb: 80_000, kernelPagedMb: 900, kernelNonpagedMb: 1000 }),
      processes: () => list,
      processSequence: () => sequence,
      startTrace: () => {
        started++;
        return fake;
      },
      close: () => undefined,
    };
    const engine = new Engine({ sampler, store: new Store(":memory:"), now: () => now, sessionsDir: "/nowhere" });
    // No session here, so the processes have the owner kind other.
    expect(engine.setConfig({ startTrace: ["other"] }).startTrace).toEqual(["other"]);
    engine.tick();
    expect(covered).toEqual([77]);
    now += 10 * S;
    sequence += 100;
    for (let index = 0; index < 50; index++) pending.push(start(1, 1000 + index, 77, "git.exe", now - 5 * S), exit(1, 1000 + index, index === 0 ? DLL_INIT_FAILED : 0, now - 4 * S));
    engine.tick();
    const traced = engine.status().starts.traced;
    // 50 of the 100 starts of the computer in 10 seconds. Process 78 refused its job, and a read does not try it again.
    expect(traced).toMatchObject({ perMinute: 300, coverage: 0.5, failedPerMinute: 6, jobs: 1, refused: 1, failure: null });
    expect(traced?.sources[0]).toMatchObject({ owner: "other", parent: "bash.exe", name: "git.exe", perMinute: 300 });
    // The engine gives the owner of each start back to the trace, for the start log.
    expect(owned).toHaveLength(50);
    expect(owned[0]).toEqual({ key: 1, pid: 1000, at: now - 5 * S, owner: "other", kind: "other" });
    expect(engine.status().resources.filter((each) => each.kind === "procs").map((each) => [each.id, each.used])).toEqual([
      ["procs", 600],
      ["procs:traced", 300],
      ["procs:failed", 6],
    ]);
    expect(engine.setConfig({ startTrace: [] }).startTrace).toEqual([]);
    expect(closed).toBe(1);
    now += 10 * S;
    engine.tick();
    expect(engine.status().starts.traced).toBeUndefined();
    expect(() => engine.setConfig({ startTrace: ["kernel"] })).toThrow(RangeError);
    expect(engine.setConfig({ startTrace: null }).startTrace).toEqual(TRACED_KINDS);
    engine.close();
    expect(started).toBe(1);
  });

  it("gives a held job to the held kinds, and changes the open jobs with the setting (H191)", () => {
    let now = 1_000_000;
    const list: ProcessInfo[] = [p(4, 0, "System", 0), p(77, 1, "bash.exe", now - MIN), p(78, 1, "node.exe", now - MIN)];
    const covers: [number, TraceCoverOptions | undefined][] = [];
    const limits: [number, boolean][] = [];
    const fake: StartTrace = {
      cover: (pid, options) => {
        covers.push([pid, options]);
        return covers.length;
      },
      limit: (key, hold) => {
        limits.push([key, hold]);
        return true;
      },
      drain: () => [],
      cpuMs: () => 0,
      jobs: () => covers.length,
      failure: () => null,
      close: () => undefined,
    };
    const sampler: Sampler = {
      memory: () => ({ totalMb: 28_000, availableMb: 9000, commitMb: 30_000, commitLimitMb: 80_000, kernelPagedMb: 900, kernelNonpagedMb: 1000 }),
      processes: () => list,
      processSequence: () => 0,
      startTrace: () => fake,
      close: () => undefined,
    };
    const engine = new Engine({ sampler, store: new Store(":memory:"), now: () => now, sessionsDir: "/nowhere" });
    // By default only the sessions are held. These processes have the kind other, so their jobs let a child break away.
    expect(engine.setConfig({ startTrace: ["other"] }).startTraceHold).toEqual(["session"]);
    engine.tick();
    expect(covers).toEqual([
      [77, { hold: false }],
      [78, { hold: false }],
    ]);
    // A change of the setting changes the limits of each open job.
    expect(engine.setConfig({ startTraceHold: ["other"] }).startTraceHold).toEqual(["other"]);
    expect(limits).toEqual([
      [1, true],
      [2, true],
    ]);
    list.push(p(79, 1, "git.exe", now - MIN));
    now += 10 * S;
    engine.tick();
    expect(covers[2]).toEqual([79, { hold: true }]);
    // Off takes back the hold of each open job at once.
    expect(engine.setConfig({ startTraceHold: [] }).startTraceHold).toEqual([]);
    expect(limits.slice(2)).toEqual([
      [1, false],
      [2, false],
      [3, false],
    ]);
    expect(() => engine.setConfig({ startTraceHold: ["kernel"] })).toThrow(RangeError);
    expect(engine.setConfig({ startTraceHold: null }).startTraceHold).toEqual(["session"]);
    engine.close();
  });

  it("shows a trace that did not start, and does not try again until a change of the setting", () => {
    let starts = 0;
    let now = 1_000_000;
    const sampler: Sampler = {
      memory: () => ({ totalMb: 28_000, availableMb: 9000, commitMb: 30_000, commitLimitMb: 80_000, kernelPagedMb: 900, kernelNonpagedMb: 1000 }),
      processes: () => [p(4, 0, "System", 0)],
      processSequence: () => 0,
      startTrace: () => {
        starts++;
        throw new Error("no port");
      },
      close: () => undefined,
    };
    const engine = new Engine({ sampler, store: new Store(":memory:"), now: () => now, sessionsDir: "/nowhere" });
    engine.tick();
    now += 10 * S;
    engine.tick();
    expect(starts).toBe(1);
    expect(engine.status().starts.traced).toMatchObject({ failure: "the trace did not start: no port" });
    engine.setConfig({ startTrace: ["session"] });
    now += 10 * S;
    engine.tick();
    expect(starts).toBe(2);
    engine.close();
  });
});

// The real trace of Windows: job objects, the completion port and the reader thread.
/** The limit flag of a job that lets a child break away. */
const BREAKAWAY_OK = 0x800;
describe.skipIf(process.platform !== "win32")("the start trace of Windows (H188)", () => {
  /** This function starts the trace and waits for its reader, as the engine does (H193). */
  async function readyTrace(options: StartTraceOptions = {}): Promise<StartTrace> {
    const { windowsStartTrace } = await import("./trace-windows.ts");
    const trace = windowsStartTrace(options);
    for (let tries = 0; tries < 100 && trace.ready?.() !== true; tries++) await new Promise((resolve) => setTimeout(resolve, 20));
    expect(trace.ready?.()).toBe(true);
    return trace;
  }

  it("names the children of a covered process with their parent, gives the exit code of a failed start, and logs them", async () => {
    const folder = mkdtempSync(join(tmpdir(), "headroom-trace-log-"));
    const logPath = join(folder, "starts.db");
    const trace = await readyTrace({ logPath });
    // Each cmd.exe waits for a line on its input, so it lives until the trace named it (H213). The reader names a process
    // only while the process is there. On Windows CI, 5 short starts of cmd.exe gave only 2 or 4 names with a slow reader
    // (runs 44441142407, 45303727777 and 45821920372).
    const script = `process.stdin.once("data", () => {
      const { spawn } = require("node:child_process");
      const holdStarts = [];
      for (let i = 0; i < 5; i++) holdStarts.push(spawn("cmd.exe", ["/c", "set /p line=& exit 3"], { stdio: ["pipe", "ignore", "ignore"] }));
      process.stdout.write("started");
      process.stdin.once("data", () => {
        let left = holdStarts.length;
        for (const each of holdStarts) {
          each.once("exit", () => { left -= 1; if (left === 0) process.stdout.write("done"); });
          each.stdin.end("x\\n");
        }
        process.stdin.once("data", () => process.exit(0));
      });
    });`;
    const child = spawn(process.execPath, ["-e", script], { stdio: ["pipe", "pipe", "inherit"] });
    try {
      await new Promise((resolve) => child.once("spawn", resolve));
      const key = trace.cover(child.pid ?? 0);
      expect(key).not.toBeNull();
      expect(trace.jobs()).toBe(1);
      child.stdin?.write("go\n");
      await new Promise((resolve) => child.stdout?.once("data", resolve));
      // The reader sends a batch at least each second. The first loop waits for the 5 starts of cmd.exe, and the second
      // loop, after the release of the 5 processes, for their exits. An exit of another process of the job, for example of
      // a conhost.exe, does not count (H207: a loop that stopped at 5 exits of any process saw 4 starts of cmd.exe on Windows CI).
      const events: TraceEvent[] = [];
      const cmdStarts = (): Extract<TraceEvent, { type: "start" }>[] =>
        events.filter((each): each is Extract<TraceEvent, { type: "start" }> => each.type === "start" && each.name?.toLowerCase() === "cmd.exe");
      const cmdExits = (): number => {
        const pids = new Set(cmdStarts().map((each) => each.pid));
        return events.filter((each) => each.type === "exit" && pids.has(each.pid)).length;
      };
      for (let tries = 0; tries < 100 && cmdStarts().length < 5; tries++) {
        await new Promise((resolve) => setTimeout(resolve, 100));
        events.push(...trace.drain());
      }
      // Windows does not promise each start message. A start is there, or the count of Windows shows that its message is lost.
      const lost = trace.unread?.(key ?? 0) ?? 0;
      const unnamed = events.filter((each) => each.type === "start" && each.name === null);
      expect(cmdStarts().length + lost + unnamed.length, `${cmdStarts().length} starts of cmd.exe, ${lost} starts with no message, no name: ${JSON.stringify(unnamed)}`).toBeGreaterThanOrEqual(5);
      const named = cmdStarts().length;
      expect(named).toBeGreaterThan(0);
      child.stdin?.write("release\n");
      await new Promise((resolve) => child.stdout?.once("data", resolve));
      for (let tries = 0; tries < 100 && cmdExits() < named; tries++) {
        await new Promise((resolve) => setTimeout(resolve, 100));
        events.push(...trace.drain());
      }
      const starts = cmdStarts();
      expect(starts).toHaveLength(named);
      expect(starts.every((each) => each.ppid === child.pid && each.key === key)).toBe(true);
      // The book counts the real starts for the job record of the lease (H227): each cmd.exe is in the row of its program.
      const lease = grantedLease(child.pid ?? 0);
      const book = new TraceBook();
      book.root(key ?? 0, { pid: child.pid ?? 0, name: "node.exe", owner: "session:client", kind: "session", lease: lease.id }, 0);
      book.add(events, { leases: [lease], kindOf: kinds, processes: [] });
      expect(book.takePrograms(lease.id).find((each) => each.program.toLowerCase() === "cmd.exe")?.starts).toBe(named);
      const exits = events.filter((each): each is Extract<TraceEvent, { type: "exit" }> => each.type === "exit" && starts.some((started) => started.pid === each.pid));
      expect(exits.map((each) => each.exitCode)).toEqual(starts.map(() => 3));
      expect(trace.failure()).toBeNull();
      // The start log has each cmd.exe with its command line, the command line of its parent, and its exit (H193).
      for (let tries = 0; tries < 30 && (trace.log?.()?.exits ?? 0) < named; tries++) await new Promise((resolve) => setTimeout(resolve, 100));
      expect(trace.log?.()).toMatchObject({ path: logPath, failure: null });
      expect(trace.log?.()?.slowestLagMs).toBeLessThan(5000);
      // The daemon gives the owner of each start back on the port of the reader. The reader writes it on the row of the start.
      trace.own?.(starts.map((each) => ({ key: each.key, pid: each.pid, at: each.at, owner: "session:test", kind: "session" as const })));
      for (let tries = 0; tries < 50 && (trace.log?.()?.owned ?? 0) < named; tries++) await new Promise((resolve) => setTimeout(resolve, 100));
      expect(trace.log?.()?.owned).toBe(named);
      const db = openStartLog(logPath);
      try {
        const held = dailyStarts(db, 2).filter((each) => each.holder === "session:test");
        expect(held.reduce((sum, each) => sum + each.starts, 0)).toBe(named);
        expect(held.every((each) => each.holderKind === "session")).toBe(true);
        for (const started of starts) {
          const [logged] = startsOfPid(db, started.pid);
          expect(logged).toMatchObject({ ppid: child.pid, exit: { exitCode: 3 } });
          expect(logged?.image?.toLowerCase()).toMatch(/\\cmd\.exe$/);
          expect(logged?.command).toContain("exit 3");
          expect(logged?.parentCommand).toContain("holdStarts");
          expect(logged?.createdAt).not.toBeNull();
        }
      } finally {
        db.close();
      }
      child.stdin?.write("end\n");
      await new Promise((resolve) => child.once("exit", resolve));
      for (let tries = 0; tries < 30 && trace.jobs() > 0; tries++) {
        await new Promise((resolve) => setTimeout(resolve, 100));
        trace.drain();
      }
      // The last process of the job ended, so the trace closed the job.
      expect(trace.jobs()).toBe(0);
      // The count of Windows for the ended job has each start that the trace lost.
      expect(trace.misses?.().dropped).toBeGreaterThanOrEqual(lost);
      expect(trace.cpuMs()).toBeGreaterThanOrEqual(0);
    } finally {
      if (child.exitCode === null) child.kill();
      trace.close();
      // The reader closes the log when it stops. A file that it still holds stays in the temp folder.
      for (let tries = 0; tries < 20; tries++) {
        try {
          rmSync(folder, { recursive: true, force: true });
          break;
        } catch {
          await new Promise((resolve) => setTimeout(resolve, 100));
        }
      }
    }
  }, 30_000);

  it("gives the reason of each start with no name, also for processes that end at once", async () => {
    const trace = await readyTrace();
    const script = `process.stdin.once("data", () => {
      const { spawnSync } = require("node:child_process");
      for (let i = 0; i < 10; i++) spawnSync("cmd.exe", ["/c", "exit 0"], { stdio: "ignore" });
      process.stdout.write("done");
      process.stdin.once("data", () => process.exit(0));
    });`;
    const child = spawn(process.execPath, ["-e", script], { stdio: ["pipe", "pipe", "inherit"] });
    try {
      await new Promise((resolve) => child.once("spawn", resolve));
      const key = trace.cover(child.pid ?? 0) ?? 0;
      child.stdin?.write("go\n");
      await new Promise((resolve) => child.stdout?.once("data", resolve));
      const events: TraceEvent[] = [];
      const starts = (): Extract<TraceEvent, { type: "start" }>[] => events.filter((each): each is Extract<TraceEvent, { type: "start" }> => each.type === "start");
      for (let tries = 0; tries < 50 && starts().length < 11; tries++) {
        await new Promise((resolve) => setTimeout(resolve, 100));
        events.push(...trace.drain());
      }
      // The 10 short processes and the root. A start with no message is in the count of Windows.
      expect(starts().length + (trace.unread?.(key) ?? 0)).toBeGreaterThanOrEqual(11);
      for (const each of starts()) expect(each.miss, JSON.stringify(each)).toEqual(each.name === null ? expect.stringMatching(/^(gone|refused|failed)$/) : null);
      const nameless = starts().filter((each) => each.name === null).length;
      const { gone = 0, refused = 0, failed = 0 } = trace.misses?.() ?? {};
      expect(gone + refused + failed).toBeGreaterThanOrEqual(nameless);
      child.stdin?.write("end\n");
    } finally {
      if (child.exitCode === null) child.kill();
      trace.close();
    }
  }, 30_000);

  it("gives a held job no breakaway, and changes the limits of an open job (H191)", async () => {
    const trace = await readyTrace();
    // The child gives the limit flags of its innermost job at each line on its standard input: the job of the trace.
    const jobs = new URL("./jobs.ts", import.meta.url).href;
    const script = `import { ownJobFlags } from ${JSON.stringify(jobs)};
      process.stdin.on("data", () => process.stdout.write(String(ownJobFlags()) + "\\n"));`;
    const child = spawn(process.execPath, ["--input-type=module", "-e", script], { stdio: ["pipe", "pipe", "inherit"] });
    const flags = async (): Promise<number> => {
      const line = new Promise<string>((resolve) => child.stdout?.once("data", (chunk) => resolve(String(chunk))));
      child.stdin?.write("?\n");
      return Number((await line).trim());
    };
    try {
      await new Promise((resolve) => child.once("spawn", resolve));
      const key = trace.cover(child.pid ?? 0, { hold: true });
      expect(key).not.toBeNull();
      if (key === null) return;
      expect((await flags()) & BREAKAWAY_OK).toBe(0);
      expect(trace.limit?.(key, false)).toBe(true);
      expect((await flags()) & BREAKAWAY_OK).toBe(BREAKAWAY_OK);
      expect(trace.limit?.(key, true)).toBe(true);
      expect((await flags()) & BREAKAWAY_OK).toBe(0);
      // A key that is not open changes nothing.
      expect(trace.limit?.(key + 1000, false)).toBe(false);
    } finally {
      child.kill();
      trace.close();
    }
  }, 30_000);

  it("refuses a process that is gone", async () => {
    const trace = await readyTrace();
    try {
      const gone = spawnSync(process.execPath, ["-e", "process.stdout.write(String(process.pid))"], { encoding: "utf8" });
      expect(trace.cover(Number(gone.stdout))).toBeNull();
      expect(trace.jobs()).toBe(0);
    } finally {
      trace.close();
    }
  });
});

describe("the starts of a job by program", () => {
  /** A book with the lease of `headroom run` (process 30), and the starts of the programs `names` in it. */
  function countedBook(names: readonly string[]): { book: TraceBook; lease: Lease } {
    const book = new TraceBook();
    const lease = grantedLease(30, "client");
    book.root(1, { pid: 30, name: "node.exe", owner: "session:client", kind: "session", lease: lease.id }, 0);
    const events = names.map((name, index) => start(1, 100 + index, 30, name, S + index));
    book.add(events, { leases: [lease], kindOf: kinds, processes: [] });
    return { book, lease };
  }

  it("counts each program of a job, the most starts first, with conhost.exe in its own row", () => {
    const { book, lease } = countedBook(["git.exe", "conhost.exe", "git.exe", "node.exe", "git.exe", "conhost.exe", "bash.exe"]);
    expect(book.takePrograms(lease.id)).toEqual([
      { program: "git.exe", starts: 3 },
      { program: "conhost.exe", starts: 2 },
      { program: "bash.exe", starts: 1 },
      { program: "node.exe", starts: 1 },
    ]);
    // The counts go with the call: a second call gives nothing.
    expect(book.takePrograms(lease.id)).toEqual([]);
  });

  it("counts a start with no name as `?`, and counts no start outside a lease", () => {
    const book = new TraceBook();
    book.root(1, { pid: 40, name: "bash.exe", owner: "session:shop", kind: "session", lease: null }, 0);
    book.add([start(1, 41, 40, "git.exe", S)], { leases: [], kindOf: kinds, processes: [] });
    expect(book.takePrograms("none")).toEqual([]);
    const { book: leased, lease } = countedBook([]);
    leased.add([start(1, 200, 30, null, S)], { leases: [lease], kindOf: kinds, processes: [] });
    expect(leased.takePrograms(lease.id)).toEqual([{ program: "?", starts: 1 }]);
  });

  it("puts the programs past the cap in one row, and forgets the leases that the test does not keep", () => {
    const names = Array.from({ length: PROGRAMS_KEPT + 3 }, (_, index) => `tool-${index}.exe`);
    const { book, lease } = countedBook([...names, "tool-0.exe"]);
    const programs = book.takePrograms(lease.id);
    expect(programs).toHaveLength(PROGRAMS_KEPT + 1);
    // The row `(other)` has the 3 names past the cap, so it has the most starts.
    expect(programs.slice(0, 2)).toEqual([
      { program: OTHER_PROGRAMS, starts: 3 },
      { program: "tool-0.exe", starts: 2 },
    ]);
    const { book: second, lease: other } = countedBook(["git.exe"]);
    second.keepPrograms(() => false);
    expect(second.takePrograms(other.id)).toEqual([]);
  });

  it("keeps the programs on the lease when it ends, gives them in the job record and keeps them in the store", () => {
    // The broker asks the system if the process of a lease runs, so the lease has the process of this test.
    const self = process.pid;
    let now = 1_000_000;
    let pending: TraceEvent[] = [];
    const fake: StartTrace = {
      cover: () => 1,
      drain: () => {
        const out = pending;
        pending = [];
        return out;
      },
      cpuMs: () => 0,
      jobs: () => 1,
      failure: () => null,
      close: () => undefined,
    };
    const list: ProcessInfo[] = [p(4, 0, "System", 0), p(self, 1, "node.exe", now - MIN)];
    const sampler: Sampler = {
      memory: () => ({ totalMb: 28_000, availableMb: 9000, commitMb: 30_000, commitLimitMb: 80_000, kernelPagedMb: 900, kernelNonpagedMb: 1000 }),
      processes: () => list,
      startTrace: () => fake,
      close: () => undefined,
    };
    const store = new Store(":memory:");
    const engine = new Engine({ sampler, store, now: () => now, sessionsDir: "/nowhere" });
    const lease = engine.request({ holder: "client", job: "report-github", amounts: {}, pid: self, ttlMs: 600_000 });
    engine.tick();
    expect(engine.get(lease.id)?.state).toBe("granted");
    // The job starts git.exe twice and conhost.exe once. The start of the job object has no count by program.
    now += 10 * S;
    pending.push(start(1, self + 1, self, "git.exe", now - 3 * S), start(1, self + 2, self, "conhost.exe", now - 3 * S), start(1, self + 3, self, "git.exe", now - 2 * S));
    engine.tick();
    // A start that comes between the last tick and the release counts too.
    now += S;
    pending.push(start(1, self + 4, self, "git.exe", now));
    const ended = engine.release(lease.id, "the job ended", 100, undefined, { code: 0, signal: null }, 5);
    expect(ended?.programs).toEqual([
      { program: "git.exe", starts: 3 },
      { program: "conhost.exe", starts: 1 },
    ]);
    const state = engine.jobs({ query: "report-github" })[0];
    expect(state?.programs).toEqual([
      { program: "git.exe", starts: 3 },
      { program: "conhost.exe", starts: 1 },
    ]);
    // The store keeps them: a new engine on the same store reads them back.
    expect(store.lease(lease.id)?.programs).toEqual(ended?.programs);
    engine.close();
  });

  it("covers a process of an inner job with the inner lease, and a process of the outer job with the outer lease", () => {
    const broker = new Broker({ now: () => 0, isAlive: () => true });
    const grant = (job: string, pid: number): Lease => {
      const { id } = broker.request({ holder: "client", job, amounts: {}, pid });
      broker.tick({ totalMb: 1000, availableMb: 1000, pools: {} });
      return broker.get(id) as Lease;
    };
    const [outer, inner] = [grant("outer", 30), grant("inner", 32)];
    const processes = [p(30, 1, "node", 0), p(31, 30, "bash", 0), p(32, 31, "node", 0), p(33, 32, "bash", 0), p(34, 33, "git", 0), p(35, 31, "git", 0)];
    const owners = { ownerOf: new Map(), kindOf: kinds, leaseOf: leasesOf(processes, [outer, inner]) };
    // The memory of the inner job stays in the outer lease.
    expect(owners.leaseOf.get(34)).toBe(outer.id);
    const covers = traceCovers(new TraceBook(), { processes, owners, leases: [outer, inner], kinds: TRACED_KINDS, self: 1, now: MIN });
    expect(covers.map(({ root }) => [root.pid, root.lease === inner.id ? "inner" : "outer"])).toEqual([[30, "outer"], [31, "outer"], [32, "inner"], [33, "inner"], [34, "inner"], [35, "outer"]]);
  });

  /** An engine with a false trace, and two live clients. `emit` gives a start to the next read of the trace. */
  function tracedEngine() {
    const clock = { now: 1_000_000 };
    let pending: TraceEvent[] = [];
    const fake: StartTrace = {
      cover: () => 1,
      drain: () => pending.splice(0),
      cpuMs: () => 0,
      jobs: () => 1,
      failure: () => null,
      close: () => undefined,
    };
    const [job, other] = [process.pid, process.ppid];
    const list: ProcessInfo[] = [p(4, 0, "System", 0), p(job, 1, "node", clock.now - MIN), p(other, 1, "node", clock.now - MIN)];
    const sampler: Sampler = {
      memory: () => ({ totalMb: 28_000, availableMb: 9000, commitMb: 30_000, commitLimitMb: 80_000, kernelPagedMb: 900, kernelNonpagedMb: 1000 }),
      processes: () => list,
      startTrace: () => fake,
      close: () => undefined,
    };
    const store = new Store(":memory:");
    const engine = new Engine({ sampler, store, now: () => clock.now, sessionsDir: "/nowhere" });
    const grant = (name: string, pid: number, parent?: string): string => {
      const { id } = engine.request({ holder: "client", job: name, amounts: {}, pid, ttlMs: 600_000, parent });
      engine.tick();
      expect(engine.get(id)?.state).toBe("granted");
      return id;
    };
    const end = (id: string, processes: number): void => void engine.release(id, "the job ended", 100, undefined, { code: 0, signal: null }, processes);
    return { clock, engine, store, list, job, other, grant, end, emit: (...events: TraceEvent[]) => void pending.push(...events) };
  }

  it("counts the first start of a new job when a different lease ends before the next read of the processes", () => {
    const { clock, engine, job, other, grant, end, emit } = tracedEngine();
    const first = grant("other", other);
    clock.now += S;
    // The daemon read the processes one second ago, so no read has the new lease.
    const lease = grant("new", job);
    clock.now += S;
    emit(start(1, 700_001, job, "bash", clock.now));
    end(first, 0);
    // The children of the first start count for the job too.
    clock.now += 20 * S;
    emit(start(1, 700_002, 700_001, "git", clock.now));
    end(lease, 2);
    expect(engine.get(lease)?.programs).toEqual([
      { program: "bash", starts: 1 },
      { program: "git", starts: 1 },
    ]);
    engine.close();
  });

  it("adds the last starts of a job that the trace gives after its end, and no start from after the end", () => {
    const { clock, engine, store, job, grant, end, emit } = tracedEngine();
    const lease = grant("short", job);
    clock.now += S;
    emit(start(1, 700_001, job, "bash", clock.now));
    end(lease, 3);
    const endedAt = clock.now;
    // The same client gets a new lease, and then the last batch of the first job comes.
    clock.now += S;
    const next = grant("next", job);
    clock.now += S;
    emit(start(1, 700_002, 700_001, "git", endedAt), start(1, 700_003, job, "git", endedAt), start(1, 700_004, 700_001, "late", endedAt + 1), start(1, 700_005, job, "node", clock.now));
    clock.now += 10 * S;
    engine.tick();
    const programs = [
      { program: "git", starts: 2 },
      { program: "bash", starts: 1 },
    ];
    expect(engine.get(lease)?.programs).toEqual(programs);
    expect(store.lease(lease)?.programs).toEqual(programs);
    expect(engine.jobStarts()).toEqual({ named: 3, unnamed: 0 });
    // The record is complete now, and the new lease has only its own start.
    end(next, 4);
    expect(engine.get(next)?.programs).toEqual([{ program: "node", starts: 1 }]);
    clock.now += 11 * S;
    engine.tick();
    expect(engine.jobStarts()).toEqual({ named: 4, unnamed: 3 });
    engine.close();
  });

  /** A live process that is the client of a job. The engine can stop it, and the test stops it at its end. */
  const client = (): { pid: number; stop(): Promise<void> } => {
    const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
    const exited = new Promise<void>((done) => child.once("exit", () => done()));
    return {
      pid: child.pid as number,
      stop: () => {
        child.kill("SIGKILL");
        return exited;
      },
    };
  };

  it("keeps the programs of a job whose client ended with no release", async () => {
    const { clock, engine, store, list, grant, emit } = tracedEngine();
    const child = client();
    list.push(p(child.pid, 1, "node", clock.now - S));
    const lease = grant("cut", child.pid);
    emit(start(1, 700_001, child.pid, "bash", clock.now));
    clock.now += 10 * S;
    engine.tick();
    emit(start(1, 700_002, 700_001, "git", clock.now));
    await child.stop();
    clock.now += S;
    engine.tick();
    expect(engine.get(lease)?.state).toBe("expired");
    clock.now += 10 * S;
    engine.tick();
    const programs = [
      { program: "bash", starts: 1 },
      { program: "git", starts: 1 },
    ];
    expect(engine.get(lease)?.programs).toEqual(programs);
    expect(store.lease(lease)?.programs).toEqual(programs);
    engine.close();
  });

  it("keeps the programs of an inner job that ends with its outer job, and counts its starts one time", async () => {
    const { clock, engine, list, job, other, grant, end, emit } = tracedEngine();
    const child = client();
    try {
      list.push(p(child.pid, other, "node", clock.now - S));
      const outer = grant("outer", other);
      // The first inner job ends long before the outer job. The trace names 2 of its 3 starts.
      const first = grant("first", job, outer);
      emit(start(1, 700_001, job, "git", clock.now), start(1, 700_002, job, "git", clock.now));
      clock.now += S;
      end(first, 3);
      clock.now += 10 * S;
      engine.tick();
      expect(engine.jobStarts()).toEqual({ named: 2, unnamed: 1 });
      // The second inner job runs at the end of the outer job.
      const second = grant("second", child.pid, outer);
      emit(start(1, 700_003, child.pid, "bash", clock.now), start(1, 700_004, other, "node", clock.now));
      clock.now += S;
      // The client of the outer job counts its own 2 starts, 3 of the first inner job and 1 of the second one.
      end(outer, 6);
      expect(engine.get(second)?.state).toBe("cancelled");
      clock.now += 10 * S;
      engine.tick();
      expect(engine.get(second)?.programs).toEqual([{ program: "bash", starts: 1 }]);
      expect(engine.get(outer)?.programs).toEqual([{ program: "node", starts: 1 }]);
      // One start of the first inner job and one of the outer job have no program.
      expect(engine.jobStarts()).toEqual({ named: 4, unnamed: 2 });
    } finally {
      await child.stop();
      engine.close();
    }
  });

  it("does not cover a process with the ID of an ended client with the lease of that client", () => {
    const broker = new Broker({ now: () => 0, isAlive: () => true });
    const grant = (job: string, pid: number): Lease => {
      const { id } = broker.request({ holder: "client", job, amounts: {}, pid });
      broker.tick({ totalMb: 1000, availableMb: 1000, pools: {} });
      return broker.get(id) as Lease;
    };
    // The client of the ended job had the ID 50. A process of the live job has it now, so the ended job has no root.
    const [ended, live] = [grant("ended", 50), grant("live", 30)];
    const roots = new Map([[live.id, { pid: 30, startedAt: 0 }]]);
    // The client of the third job started after the process 61, so it is not the parent of 61.
    const young = grant("young", 60);
    roots.set(young.id, { pid: 60, startedAt: 5 });
    const processes = [p(30, 1, "node", 0), p(50, 30, "bash", 1), p(51, 50, "git", 2), p(60, 30, "node", 5), p(61, 60, "git", 3)];
    const leases = [ended, live, young];
    const owners = { ownerOf: new Map(), kindOf: kinds, leaseOf: new Map(processes.map((info) => [info.pid, live.id])) };
    const covers = traceCovers(new TraceBook(), { processes, owners, leases, kinds: TRACED_KINDS, self: 1, now: MIN, roots });
    const names = new Map([[ended.id, "ended"], [live.id, "live"], [young.id, "young"]]);
    expect(new Map(covers.map(({ root }) => [root.pid, names.get(root.lease ?? "")]))).toEqual(new Map([[30, "live"], [50, "live"], [51, "live"], [61, "live"], [60, "young"]]));
  });
});
