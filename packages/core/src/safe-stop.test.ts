import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { seedOf } from "@mark1russell7/rigor-generators";
import fc from "fast-check";
import { afterEach, describe, expect, it } from "vitest";
import { Engine } from "./engine.ts";
import {
  checkSafeStopImages,
  decide,
  isSafeStopImage,
  SAFE_STOP_COMMIT_RATIO,
  SAFE_STOP_HANDLES,
  SAFE_STOP_IMAGES_DEFAULT,
  SAFE_STOP_NOTICE_MS,
  safeStopImagesOf,
  type SafeStopEvent,
  type SafeStopRecord,
  type SafeStopSnapshot,
} from "./safe-stop.ts";
import type { Sampler } from "./sampler.ts";
import { Store } from "./store.ts";
import type { ProcessInfo } from "./types.ts";

const LIMIT = 80_000;
const config = { images: SAFE_STOP_IMAGES_DEFAULT };
const full: SafeStopSnapshot = { image: "SystemSettings.exe", pid: 9120, handles: 8_500_000, commitMb: LIMIT - 9, commitLimitMb: LIMIT };

describe("the decision of the safe stop", () => {
  it("stops the Settings app with the numbers of 2026-12-17: 8.5 million handles and 9 MB of free commit", () => {
    expect(decide(full, config)).toEqual({
      action: "stop",
      basis: "all",
      reason: "it holds 8,500,000 handles, more than 2,000,000, and 9 MB of 78.1 GB of the commit is free",
    });
  });

  it("ships with one image in the list", () => {
    expect(SAFE_STOP_IMAGES_DEFAULT).toEqual(["SystemSettings.exe"]);
  });

  it("keeps a process at 2,000,000 handles, and stops it at one more", () => {
    expect(decide({ ...full, handles: 2_000_000 }, config)).toMatchObject({ action: "keep", basis: "handles" });
    expect(decide({ ...full, handles: 2_000_001 }, config)).toMatchObject({ action: "stop", basis: "all" });
  });

  it("keeps an image that is not in the list, and compares the full name without case", () => {
    for (const image of ["explorer.exe", "SystemSettings", "SystemSettings.exe.bak", "MySystemSettings.exe", "SystemSettingsAdminFlows.exe", ""]) {
      expect(decide({ ...full, image }, config)).toMatchObject({ action: "keep", basis: "image" });
    }
    expect(decide({ ...full, image: "SYSTEMSETTINGS.EXE" }, config).action).toBe("stop");
    expect(decide(full, { images: [] })).toMatchObject({ action: "keep", basis: "image" });
  });

  it("keeps a process while more than 10 % of the commit is free, and stops it at the line", () => {
    expect(decide({ ...full, commitMb: 0.9 * LIMIT - 1 }, config)).toMatchObject({ action: "keep", basis: "commit" });
    expect(decide({ ...full, commitMb: 0.9 * LIMIT }, config).action).toBe("stop");
    // A commit above the limit is full.
    expect(decide({ ...full, commitMb: LIMIT + 500 }, config).action).toBe("stop");
  });

  it("keeps a process when the read proves nothing", () => {
    expect(decide({ ...full, handles: null }, config)).toMatchObject({ action: "keep", basis: "handles" });
    expect(decide({ ...full, handles: Number.NaN }, config)).toMatchObject({ action: "keep", basis: "handles" });
    expect(decide({ ...full, commitLimitMb: 0 }, config)).toMatchObject({ action: "keep", basis: "commit" });
    expect(decide({ ...full, commitMb: Number.NaN }, config)).toMatchObject({ action: "keep", basis: "commit" });
  });

  it("stops if and only if the three conditions are true (a property)", () => {
    const image = fc.constantFrom("SystemSettings.exe", "systemsettings.EXE", "explorer.exe", "node.exe", "SystemSettings");
    const handles = fc.oneof(fc.integer({ min: SAFE_STOP_HANDLES - 2, max: SAFE_STOP_HANDLES + 2 }), fc.integer({ min: 0, max: 20_000_000 }), fc.constant(null));
    const limit = fc.oneof(fc.constant(0), fc.integer({ min: 1000, max: 500_000 }));
    const part = fc.oneof(fc.constantFrom(0.9, 1), fc.double({ min: 0.85, max: 1.1, noNaN: true }), fc.double({ min: 0, max: 1.1, noNaN: true }));
    let stops = 0;
    fc.assert(
      fc.property(image, handles, limit, part, fc.subarray(["SystemSettings.exe", "explorer.exe"]), (name, count, commitLimitMb, used, images) => {
        const commitMb = used * commitLimitMb;
        const listed = images.map((each) => each.toLowerCase()).includes(name.toLowerCase());
        const expected = listed && count !== null && count > 2_000_000 && commitLimitMb > 0 && commitMb >= 0.9 * commitLimitMb;
        const decision = decide({ image: name, pid: 1, handles: count, commitMb, commitLimitMb }, { images });
        if (expected) stops += 1;
        return decision.action === (expected ? "stop" : "keep") && (decision.basis === "all") === expected && decision.reason !== "";
      }),
      { seed: seedOf("safe-stop/decide"), numRuns: 2000 },
    );
    // The family has stops too, so the property does not pass on keeps only.
    expect(stops).toBeGreaterThan(20);
    expect(SAFE_STOP_COMMIT_RATIO).toBe(0.9);
  });
});

describe("the list of images", () => {
  it("removes a double name, and refuses an empty name, a path and a wildcard", () => {
    expect(checkSafeStopImages([" SystemSettings.exe ", "systemsettings.exe", "Widgets.exe"])).toEqual(["SystemSettings.exe", "Widgets.exe"]);
    for (const bad of ["", "  ", "C:\\Windows\\a.exe", "a/b.exe", "*.exe", "a?.exe"]) expect(() => checkSafeStopImages([bad])).toThrow(RangeError);
    expect(() => checkSafeStopImages(Array.from({ length: 21 }, (_, index) => `a${index}.exe`))).toThrow(/at most 20/);
    expect(isSafeStopImage("a.exe", ["A.EXE"])).toBe(true);
  });

  it("gives the default with no setting, and an empty list for a text that is not a list", () => {
    expect(safeStopImagesOf(undefined)).toEqual(["SystemSettings.exe"]);
    expect(safeStopImagesOf("[]")).toEqual([]);
    expect(safeStopImagesOf('["a.exe"]')).toEqual(["a.exe"]);
    for (const bad of ["not json", "{}", "[1]", '["*"]']) expect(safeStopImagesOf(bad)).toEqual([]);
  });
});

const T0 = 1_800_000_000_000;
const SECOND = 1000;

/** A computer with one Settings app. Each test changes the fields. */
interface Computer {
  now: number;
  freeMb: number;
  processes: ProcessInfo[];
  start: (pid: number) => number | undefined;
}

const settings = (handles: number, startedAt = T0 - 3_600_000): ProcessInfo => ({ pid: 9120, ppid: 800, name: "SystemSettings.exe", privateMb: 60, workingMb: 60, startedAt, handles });

function computerWith(processes: ProcessInfo[] = [settings(1500)]): Computer {
  const computer: Computer = { now: T0, freeMb: 50_000, processes, start: () => undefined };
  computer.start = (pid) => computer.processes.find((info) => info.pid === pid)?.startedAt;
  return computer;
}

const closers: (() => void)[] = [];
afterEach(() => {
  for (const close of closers.splice(0).reverse()) close();
});

/** This function makes an engine on a computer. `stop` is the call that stops a process. */
function engineOn(computer: Computer, options: { readonly store?: Store; readonly stop?: (pid: number) => void } = {}) {
  const stops: number[] = [];
  const events: SafeStopEvent[] = [];
  const sampler: Sampler = {
    memory: () => ({ totalMb: 32_000, availableMb: 9000, commitMb: LIMIT - computer.freeMb, commitLimitMb: LIMIT, kernelPagedMb: 900, kernelNonpagedMb: 1000 }),
    processes: () => computer.processes,
    processStart: (pid) => computer.start(pid),
    close: () => undefined,
  };
  const stopProcess = options.stop ?? ((pid: number) => void stops.push(pid));
  const engine = new Engine({ sampler, store: options.store ?? new Store(":memory:"), now: () => computer.now, sessionsDir: "/nowhere", stopProcess });
  closers.push(() => engine.close());
  engine.onSafeStop((event) => events.push(event));
  /** This function sets the handles and the free commit, and runs the tick of the next read of the processes. */
  const read = (handles: number, freeMb: number): void => {
    computer.now += 10 * SECOND;
    computer.freeMb = freeMb;
    computer.processes = computer.processes.map((info) => (info.pid === 9120 ? { ...info, handles } : info));
    engine.tick();
  };
  return { engine, stops, events, read };
}

describe("the safe stop of the engine", () => {
  // The case of 2026-12-17: approximately 28,000 handles a second for 5 minutes, up to 8.5 million. The free commit fell to
  // 9 MB after 4 minutes. Only the ends are measured. The points between are a straight line.
  const incident = Array.from({ length: 31 }, (_, index) => ({
    handles: Math.round((8_500_000 * index) / 30),
    freeMb: Math.max(9, Math.round(50_000 - (49_991 * index) / 24)),
  }));

  it("stops the Settings app one time in the case of 2026-12-17, with a record, an alert and a status", () => {
    const { engine, stops, events, read } = engineOn(computerWith());
    for (const sample of incident) read(sample.handles, sample.freeMb);
    expect(stops).toEqual([9120]);
    const records = engine.safeStops();
    expect(records).toHaveLength(1);
    // The stop comes at the first read with the commit at the line: 8,000 MB of 80,000 MB.
    const index = incident.findIndex((sample) => sample.handles > 2_000_000 && sample.freeMb <= 8000);
    expect(records[0]).toMatchObject({
      at: T0 + (index + 1) * 10 * SECOND,
      image: "SystemSettings.exe",
      pid: 9120,
      created: T0 - 3_600_000,
      handles: incident[index]?.handles,
      freeCommitMb: incident[index]?.freeMb,
      commitLimitMb: LIMIT,
      outcome: "stopped",
    });
    expect(records[0]?.handlesPerSecond).toBeGreaterThan(28_000);
    expect(records[0]?.handlesPerSecond).toBeLessThan(29_000);
    const status = engine.status();
    expect(status.safeStop).toEqual({ images: ["SystemSettings.exe"], dryRun: false, handles: 2_000_000, commitRatio: 0.9, last: records });
    const alerts = status.alerts.filter((alert) => alert.kind === "safe-stop");
    expect(alerts).toMatchObject([{ id: `safe-stop:9120:${T0 - 3_600_000}`, pid: 9120, severity: "warning" }]);
    expect(alerts[0]?.message).toContain("headroom stopped it.");
    // One event for each new decision: the count of handles keeps it, then the commit keeps it, then the stop.
    expect(events.map((event) => [event.decision.basis, event.record?.outcome ?? null])).toEqual([["handles", null], ["commit", null], ["all", "stopped"]]);
    expect(events.at(-1)?.call).not.toBeNull();
  });

  it("does nothing for a flat count of 150,000 handles, also with a full commit", () => {
    const { engine, stops, read } = engineOn(computerWith());
    for (let index = 0; index < 60; index += 1) read(150_000, 9);
    expect(stops).toEqual([]);
    expect(engine.safeStops()).toEqual([]);
    expect(engine.status().alerts.filter((alert) => alert.kind === "safe-stop")).toEqual([]);
  });

  it("stops no other program with the same numbers, and gives no event for it", () => {
    const { engine, stops, events, read } = engineOn(computerWith([{ ...settings(0), name: "explorer.exe" }]));
    read(8_500_000, 9);
    expect(stops).toEqual([]);
    expect(events).toEqual([]);
    expect(engine.safeStops()).toEqual([]);
  });

  it("writes one record and stops nothing in a dry run, and stops the process after the dry run ends", () => {
    const { engine, stops, read } = engineOn(computerWith());
    expect(engine.setConfig({ safeStopDryRun: true }).safeStopDryRun).toBe(true);
    read(8_500_000, 9);
    read(8_600_000, 9);
    expect(stops).toEqual([]);
    expect(engine.safeStops()).toMatchObject([{ outcome: "would-stop" }]);
    expect(engine.status().safeStop?.dryRun).toBe(true);
    engine.setConfig({ safeStopDryRun: null });
    read(8_700_000, 9);
    expect(stops).toEqual([9120]);
    expect(engine.safeStops().map((record) => record.outcome)).toEqual(["stopped", "would-stop"]);
  });

  it("uses a changed list at the next read, and an empty list turns the rule off", () => {
    const { engine, stops, read } = engineOn(computerWith());
    expect(engine.setConfig({ safeStopImages: [] }).safeStopImages).toEqual([]);
    read(8_500_000, 9);
    expect(stops).toEqual([]);
    expect(() => engine.setConfig({ safeStopImages: ["*.exe"] })).toThrow(RangeError);
    expect(() => engine.setConfig({ safeStopDryRun: "on" as unknown as boolean })).toThrow(RangeError);
    expect(engine.setConfig({ safeStopImages: null }).safeStopImages).toEqual(["SystemSettings.exe"]);
    read(8_500_000, 9);
    expect(stops).toEqual([9120]);
  });

  it("stops nothing when the process ID belongs to a new process, or when the start is not readable", () => {
    for (const start of [T0 + 5, undefined]) {
      const computer = computerWith();
      const { engine, stops, read } = engineOn(computer);
      computer.start = () => start;
      read(8_500_000, 9);
      read(8_500_000, 9);
      expect(stops).toEqual([]);
      expect(engine.safeStops()).toMatchObject([{ outcome: "kept" }]);
    }
  });

  it("stops no process with a session program or the daemon below it", () => {
    const child = (pid: number, name: string): ProcessInfo => ({ pid, ppid: 9120, name, privateMb: 1, workingMb: 1, startedAt: T0 });
    for (const below of [child(9200, "claude.exe"), child(process.pid, "node.exe")]) {
      const { engine, stops, read } = engineOn(computerWith([settings(0), below]));
      read(8_500_000, 9);
      expect(stops).toEqual([]);
      expect(engine.safeStops()).toMatchObject([{ outcome: "kept" }]);
    }
  });

  it("tries a failed stop again at the next read, with one record of the failure", () => {
    let refusals = 2;
    const tries: number[] = [];
    const { engine, read } = engineOn(computerWith(), {
      stop: (pid) => {
        tries.push(pid);
        if (refusals-- > 0) throw new Error("access denied");
      },
    });
    for (let index = 0; index < 5; index += 1) read(8_500_000, 9);
    expect(tries).toEqual([9120, 9120, 9120]);
    expect(engine.safeStops().map((record) => record.outcome)).toEqual(["stopped", "failed"]);
    expect(engine.safeStops()[1]?.reason).toContain("access denied");
  });

  it("stops a new process of the same image again", () => {
    const computer = computerWith();
    const { engine, stops, read } = engineOn(computer);
    read(8_500_000, 9);
    computer.processes = [settings(0, T0 + 5 * SECOND)];
    read(8_500_000, 9);
    expect(stops).toEqual([9120, 9120]);
    expect(engine.safeStops()).toHaveLength(2);
  });

  it("stops the process and keeps the record when the store cannot write, and writes the record later", () => {
    let storeFull = true;
    class FullStore extends Store {
      override saveSafeStop(record: SafeStopRecord): void {
        if (storeFull) throw new Error("database or disk is full");
        super.saveSafeStop(record);
      }
    }
    const store = new FullStore(":memory:");
    const { engine, stops, read } = engineOn(computerWith(), { store });
    read(8_500_000, 9);
    expect(stops).toEqual([9120]);
    expect(store.safeStops()).toEqual([]);
    expect(engine.safeStops()).toMatchObject([{ outcome: "stopped" }]);
    storeFull = false;
    read(0, 50_000);
    expect(store.safeStops()).toMatchObject([{ outcome: "stopped" }]);
    expect(engine.safeStops()).toHaveLength(1);
  });

  it("removes the old records from the store with the time of the reap log", () => {
    const store = new Store(":memory:");
    closers.push(() => store.close());
    const record: SafeStopRecord = { at: 1000, image: "SystemSettings.exe", pid: 1, created: 5, handles: 3_000_000, handlesPerSecond: null, freeCommitMb: 9, commitLimitMb: LIMIT, outcome: "stopped", reason: "the text" };
    store.saveSafeStop(record);
    store.saveSafeStop({ ...record, at: 2000, handlesPerSecond: 24_000 });
    expect(store.safeStops()).toEqual([{ ...record, at: 2000, handlesPerSecond: 24_000 }, record]);
    store.prune(5000, 5000, 2000);
    expect(store.safeStops().map((each) => each.at)).toEqual([2000]);
  });

  it("keeps the record and its alert after a restart, and makes no second record of the same process", () => {
    const dir = mkdtempSync(join(tmpdir(), "headroom-safe-stop-"));
    closers.push(() => rmSync(dir, { recursive: true, force: true }));
    const computer = computerWith();
    const first = engineOn(computer, { store: new Store(join(dir, "a.db")) });
    first.read(8_500_000, 9);
    const at = computer.now;
    const second = engineOn(computer, { store: new Store(join(dir, "a.db")) });
    second.read(8_500_000, 9);
    expect(second.stops).toEqual([]);
    expect(second.engine.status().safeStop?.last).toMatchObject([{ at, outcome: "stopped" }]);
    expect(second.engine.status().alerts.find((alert) => alert.kind === "safe-stop")).toMatchObject({ since: at });
    // The alert ends 24 hours after the stop.
    computer.now = at + SAFE_STOP_NOTICE_MS;
    second.read(0, 50_000);
    expect(second.engine.status().alerts.find((alert) => alert.kind === "safe-stop")).toBeUndefined();
  });
});
