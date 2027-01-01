import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { seedOf } from "@mark1russell7/rigor-generators";
import fc from "fast-check";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { Engine, ReadOnlyError } from "./engine.ts";
import type { Sampler } from "./sampler.ts";
import { Store } from "./store.ts";
import type { ProcessInfo } from "./types.ts";

const SESSION = { id: "s", name: "s", cwd: "/", pid: 1 } as never;

/** Each method of the engine that changes a lease, a setting, a process or a file, with one call of it. */
const CHANGES: Readonly<Record<string, (engine: Engine) => unknown>> = {
  request: (engine) => engine.request({ holder: "h", job: "j", amounts: { memory: 1 } }),
  release: (engine) => engine.release("lease-of-test"),
  cancel: (engine) => engine.cancel({ job: "held", by: "h", holder: "h" }),
  adopt: (engine) => engine.adopt("lease-of-test", 1),
  renew: (engine) => engine.renew("lease-of-test"),
  noteDiskCap: (engine) => engine.noteDiskCap("lease-of-test", { mbPerSecond: 50, error: null }),
  setPool: (engine) => engine.setPool("browser", 1),
  reap: (engine) => engine.reap(500, SESSION),
  setConfig: (engine) => engine.setConfig({ safeStopImages: ["bad.exe"] }),
  sweepJobTemp: (engine) => engine.sweepJobTemp(),
  sweepLeaseEnds: (engine) => engine.sweepLeaseEnds(),
  setMcpServer: (engine) => engine.setMcpServer("s", null),
  setDrain: (engine) => engine.setDrain(Date.now() + 1000),
  cancelDrain: (engine) => engine.cancelDrain(),
  admitGrant: (engine) => engine.admitGrant("other", { epoch: 1, sequence: 1 } as never),
  attachRoom: (engine) => engine.attachRoom("host", "box"),
  detachRoom: (engine) => engine.detachRoom(),
  applyRoom: (engine) => engine.applyRoom({ box: "box", attach: "a", number: { epoch: 1, seq: 1 }, kind: "grow", limitMb: 1 }),
  reportRoom: (engine) => engine.reportRoom({ box: "box", attach: "a", kind: "attach", number: null, limitMb: 1, heldMb: 1 }),
  setBox: (engine) => engine.setBox({ do: "expect", box: "box", mb: 1 }),
  moveRoom: (engine) => engine.moveRoom("a", "b", 1),
  cancelRoomMove: (engine) => engine.cancelRoomMove("a"),
  setRoomPolicy: (engine) => engine.setRoomPolicy(null),
  recordNativeRefusal: (engine) => engine.recordNativeRefusal({} as never),
  recordNativeCheck: (engine) => engine.recordNativeCheck({} as never),
  raise: (engine) => engine.raise("lease-of-test", 5),
  releaseByHand: (engine) => engine.releaseByHand({ query: "held" } as never),
  giveBack: (engine) => engine.giveBack("lease-of-test", "a wait outside"),
  takeBack: (engine) => engine.takeBack("lease-of-test"),
  reapFrom: (engine) => engine.reapFrom(500, SESSION, undefined),
  reapVerdict: (engine) => engine.reapVerdict(500, "right", null),
};

/** Each other method. It reads, or it changes only the alerts and the state of the engine in memory. */
const READS = [
  "conditionWaits", "expiries", "gridNow", "itemClassOf", "itemRanksState", "lowShareOf", "nativeCheckCounts", "nearAmount", "flaggedReaders", "kernelJumps", "networkCost", "nightNow", "leaseless", "clientPids", "onAutoReap", "onInnerStop", "onKindBreak", "onOversized", "leaseUseRows", "ioWindow", "leaseUseNow", "holderRuns", "onWorktreeRemoval", "outsideBudgets", "worktreeRemovals", "folderHolders", "onCycle", "onFault", "onHeadHold", "onWaitEnd", "onEngineDifference", "queueEngineView",
  "openFiles", "expectedStartRate", "onPoolForecast", "overNotice", "ownerOf", "reapGate", "reapView", "sessionName", "startCapForecast", "startMisses", "traceCost", "trendReadings", "unownedIo", "unreadProcesses",
  "alertRules", "alerts", "capacity", "close", "config", "drain", "drawOf", "ecoOf", "endNote", "fits", "floorOf", "get", "grantNumber", "grantPool", "grantSources", "headView", "room", "roomReport", "rooms", "startIn",
  "history", "holdView", "innerWaits", "jobs", "jobStarts", "leaseKeyRow", "leaseTree", "mcpServers", "nativeRefusalCounts", "note", "onCapHold", "onChange", "onSafeStop", "peaks", "peer", "processPeak", "poolTags", "ports", "powerEvent",
  "powerStatus", "predictMemory", "reapList", "reapLog", "reapRequestNotice", "reapShadow", "runEstimate", "runLeftEstimate", "safeStops", "services", "spawnClass", "startBudgetOf", "startCapNotice",
  "startCapStatus", "startPaceOf", "startSlowOf", "status", "suggest", "thermalStatus", "tick", "treeMb", "waitFor",
  "roomTrace", "diskTrends", "driveSpeeds", "leaseStartBudget", "onSafeStopList", "personHolders", "safeStopListChanges",
];

const dirs: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** A process that the safe stop of the full engine stops: its image is in the list, and it has too many handles. */
const bad: ProcessInfo = { pid: 500, ppid: 1, name: "bad.exe", privateMb: 10, workingMb: 10, startedAt: 1000, handles: 3_000_000 };

/** The first time of the clock of a test, in milliseconds. */
const START = 10_000_000;

/**
 * The folder with the store that an earlier full engine left: the list of the safe stop and a lease. The migrations of a new
 * file are the slow part of a test, so the tests make this file one time, and each engine gets a copy of it.
 */
let earlierDir = "";
beforeAll(() => {
  earlierDir = mkdtempSync(join(tmpdir(), "headroom-read-only-earlier-"));
  const store = new Store(join(earlierDir, "headroom.db"));
  // The store gets the program directly: the lock on the list of the safe stop has tests of its own.
  store.setConfig("safeStopImages", JSON.stringify(["bad.exe"]));
  const sampler: Sampler = { memory: () => ({ totalMb: 28_000, availableMb: 9000, commitMb: 79_900, commitLimitMb: 80_000, kernelPagedMb: 900, kernelNonpagedMb: 1000 }), processes: () => [], processStart: () => 1000, close: () => undefined };
  const earlier = new Engine({ sampler, store, now: () => START, sessionsDir: "/nowhere", stopProcess: () => undefined });
  earlier.request({ holder: "h", job: "held", amounts: { memory: 100 }, ttlMs: 86_400_000 });
  // The close writes the log of the database into its one file, so a copy of the file has the lease.
  earlier.close();
});
afterAll(() => {
  rmSync(earlierDir, { recursive: true, force: true });
});

/** This function gives an engine on a computer with a bad process, with a lease of an earlier full engine in its store. */
function engineOn(readOnly: boolean): { engine: Engine; stopProcess: ReturnType<typeof vi.fn<(pid: number) => void>>; keepAwake: ReturnType<typeof vi.fn<(reason: string | null) => void>>; step: () => void } {
  const dir = mkdtempSync(join(tmpdir(), "headroom-read-only-"));
  dirs.push(dir);
  const database = join(dir, "headroom.db");
  copyFileSync(join(earlierDir, "headroom.db"), database);
  let now = START;
  const keepAwake = vi.fn<(reason: string | null) => void>();
  const sampler: Sampler = {
    memory: () => ({ totalMb: 28_000, availableMb: 9000, commitMb: 79_900, commitLimitMb: 80_000, kernelPagedMb: 900, kernelNonpagedMb: 1000 }),
    processes: () => [bad],
    processStart: () => 1000,
    keepAwake,
    startTrace: () => {
      throw new Error("the engine started a trace");
    },
    close: () => undefined,
  };
  const stopProcess = vi.fn<(pid: number) => void>();
  const engine = new Engine({ sampler, store: new Store(database), now: () => now, sessionsDir: "/nowhere", stopProcess, readOnly, leaseEndsDir: join(dir, "ends"), largeFiles: () => [] });
  mkdirSync(join(dir, "ends"));
  writeFileSync(join(dir, "ends", "lease-of-test.json"), "{}");
  return { engine, stopProcess, keepAwake, step: () => {
    now += 11_000;
    engine.tick();
  } };
}

describe("the engine that only reads", () => {
  it("has each method of the engine in one of the two lists, so a new method needs a decision", () => {
    const methods = Object.getOwnPropertyNames(Engine.prototype).filter((name) => name !== "constructor");
    expect(methods.sort()).toEqual([...Object.keys(CHANGES), ...READS].sort());
  });

  it.each(Object.keys(CHANGES))("refuses %s", (name) => {
    const { engine } = engineOn(true);
    expect(() => CHANGES[name]?.(engine)).toThrow(ReadOnlyError);
    engine.close();
  });

  it("changes only the shares of its boxes with grantsRooms", () => {
    const dir = mkdtempSync(join(tmpdir(), "headroom-read-only-"));
    dirs.push(dir);
    const sampler: Sampler = { memory: () => ({ totalMb: 28_000, availableMb: 9000, commitMb: 0, commitLimitMb: 80_000, kernelPagedMb: 0, kernelNonpagedMb: 0 }), processes: () => [], close: () => undefined };
    const engine = new Engine({ sampler, store: new Store(join(dir, "headroom.db")), sessionsDir: "/nowhere", readOnly: true, grantsRooms: true, reserveMb: 1000 });
    const shares = ["reportRoom", "setBox", "moveRoom", "cancelRoomMove", "setRoomPolicy"];
    for (const [name, call] of Object.entries(CHANGES)) {
      if (shares.includes(name)) expect(() => call(engine), name).not.toThrow();
      else expect(() => call(engine), name).toThrow(ReadOnlyError);
    }
    expect(engine.rooms()).toMatchObject({ memoryMb: 27_000, countedMb: 1 });
    engine.close();
  });

  it("does not stop a process that the full engine stops on the same computer", () => {
    const full = engineOn(false);
    full.engine.setConfig({ startTrace: [] });
    full.step();
    // The control: without it, this test also passes on a computer with nothing to stop.
    expect(full.stopProcess).toHaveBeenCalledWith(500);
    full.engine.close();
    const only = engineOn(true);
    only.step();
    expect(only.stopProcess).not.toHaveBeenCalled();
    expect(only.engine.safeStops()).toEqual([]);
    only.engine.close();
  });

  it("gives the memory and the starts, and has no lease of an earlier engine", () => {
    const { engine, step } = engineOn(true);
    const copy = new Store(join(dirs.at(-1) ?? "", "headroom.db"));
    // The control: the file has the lease of the earlier engine, and the engine that only reads does not take it.
    expect(copy.activeLeases().map((lease) => lease.job)).toEqual(["held"]);
    copy.close();
    step();
    const status = engine.status();
    expect(status.memory).toMatchObject({ totalMb: 28_000, availableMb: 9000 });
    expect(status.starts.perMinute).toBeGreaterThanOrEqual(0);
    expect(status.leases).toEqual([]);
    engine.close();
  });

  it("calls no stop, no kill and no wake request in any order of calls (seeded property)", () => {
    const kill = vi.spyOn(process, "kill").mockImplementation(() => true);
    fc.assert(
      fc.property(fc.array(fc.constantFrom("tick", ...Object.keys(CHANGES)), { minLength: 1, maxLength: 25 }), (names) => {
        const { engine, stopProcess, keepAwake, step } = engineOn(true);
        kill.mockClear();
        for (const name of names) {
          if (name === "tick") step();
          else expect(() => CHANGES[name]?.(engine)).toThrow(ReadOnlyError);
        }
        expect(stopProcess).not.toHaveBeenCalled();
        expect(kill).not.toHaveBeenCalled();
        expect(keepAwake).not.toHaveBeenCalled();
        engine.close();
      }),
      { seed: seedOf("headroom read-only engine"), numRuns: 40 },
    );
  });
});
