import { spawn } from "node:child_process";
import { describe, expect, it } from "vitest";
import { jobMark, MARK_UNIT, markOf, OUTSIDE_MARK, outsideEnv, stopMarked } from "./job-mark.ts";
import { COUNT_STEP_MS, EARLY_STEP_MS, endedChildrenMs, treeJob, treeJobIo, type TreeJobIo } from "./tree-job.ts";

/** A process of the false table. */
interface Fake {
  children: number[];
  memoryMb?: number;
  cpuMs?: number;
  start?: number;
  ended?: boolean;
  mark?: string;
}

/** This function gives the reads of a false process table, and a step of the loop for the test. */
function table(rows: Record<number, Fake>) {
  const processes = new Map<number, Fake>(Object.entries(rows).map(([pid, row]) => [Number(pid), row]));
  const signals: string[] = [];
  let run = (): void => undefined;
  let everyMs = 0;
  let stopped = false;
  const io: TreeJobIo = {
    read: (pid) => {
      const row = processes.get(pid);
      return row === undefined ? null : { start: row.start ?? 1, memoryMb: row.memoryMb ?? 0, cpuMs: row.cpuMs ?? 0, ended: row.ended ?? false };
    },
    children: (pid) => processes.get(pid)?.children ?? null,
    mark: (pid) => processes.get(pid)?.mark ?? null,
    marked: (mark) => [...processes].filter(([, row]) => row.mark === mark).map(([pid]) => pid),
    childrenCpuMs: () => 0,
    signal: (pid, signal) => (signals.push(`${signal} ${pid}`), processes.has(pid)),
    every: (ms, step) => {
      everyMs = ms;
      run = step;
      return () => void (stopped = true);
    },
  };
  return { io, processes, signals, step: () => run(), everyMs: () => everyMs, stopped: () => stopped };
}

/** This function starts the job of the lease `a` on the command 10. */
function follow(io: TreeJobIo, keep: readonly number[] = []) {
  const job = treeJob({ lease: "a", keep: () => new Set(keep) }, io);
  job.follow(10);
  return job;
}

describe("the count of the tree of a command", () => {
  it("counts the command and each process below it one time", () => {
    const { io, step } = table({ 10: { children: [11, 12] }, 11: { children: [13] }, 12: { children: [] }, 13: { children: [] } });
    const job = follow(io);
    step();
    step();
    expect(job.processes()).toBe(4);
  });

  it("keeps the processes that ended, and finds new processes at each step", () => {
    const { io, step, processes, everyMs } = table({ 10: { children: [11] }, 11: { children: [] } });
    const job = follow(io);
    processes.delete(11);
    processes.set(10, { children: [12] }).set(12, { children: [] });
    step();
    processes.delete(12);
    processes.set(10, { children: [] });
    expect(job.processes()).toBe(3);
    expect(everyMs()).toBe(COUNT_STEP_MS);
  });

  it("follows a process after the end of its parent", () => {
    const { io, step, processes } = table({ 10: { children: [11] }, 11: { children: [12] }, 12: { children: [] } });
    const job = follow(io);
    // Process 11 ends, so process 12 has another parent. Then it starts process 13.
    processes.delete(11);
    processes.set(10, { children: [] }).set(12, { children: [13] }).set(13, { children: [] });
    step();
    expect(job.processes()).toBe(4);
    expect(job.pids().sort()).toEqual([10, 12, 13]);
  });

  it("ends with a table that has a circle, and with a command that is gone", () => {
    expect(follow(table({ 10: { children: [11] }, 11: { children: [10] } }).io).processes()).toBe(2);
    expect(follow(table({}).io).processes()).toBe(1);
  });

  it("does not take a new process with the ID of an ended process", () => {
    const { io, step, processes } = table({ 10: { children: [11] }, 11: { children: [] } });
    const job = follow(io);
    processes.set(10, { children: [] }).set(11, { children: [99], start: 7, memoryMb: 900 }).set(99, { children: [] });
    step();
    expect(job.processes()).toBe(2);
    expect(job.pids()).toEqual([10]);
    expect(job.peakMb()).toBe(0);
  });
});

describe("the readings of the tree of a command", () => {
  it("keeps the largest sum of the memory at one read", () => {
    const { io, step, processes } = table({ 10: { children: [11], memoryMb: 100 }, 11: { children: [], memoryMb: 300 } });
    const job = follow(io);
    processes.set(11, { children: [], memoryMb: 50 });
    step();
    processes.delete(11);
    expect(job.peakMb()).toBe(400);
  });

  it("has the peak of a job that ends before the first step of 250 ms, and then stops the early reads", () => {
    const { io, processes } = table({ 10: { children: [], memoryMb: 0 } });
    const loops = new Map<number, { step: () => void; running: boolean }>();
    const every: TreeJobIo["every"] = (ms, step) => {
      const loop = { step, running: true };
      loops.set(ms, loop);
      return () => void (loop.running = false);
    };
    const job = follow({ ...io, every });
    const early = loops.get(EARLY_STEP_MS);
    processes.set(10, { children: [], memoryMb: 120 });
    early?.step();
    processes.delete(10);
    expect(job.peakMb()).toBe(120);
    let reads = 1;
    for (; early?.running === true && reads < 100; reads++) early.step();
    expect(reads * EARLY_STEP_MS).toBeLessThan(COUNT_STEP_MS);
    expect(loops.get(COUNT_STEP_MS)?.running).toBe(true);
  });

  it("adds the processor time of the live and the ended processes, and takes a larger time of the kernel", () => {
    const { io, step, processes } = table({ 10: { children: [11], cpuMs: 20 }, 11: { children: [], cpuMs: 500 } });
    const job = follow(io);
    processes.delete(11);
    processes.set(10, { children: [], cpuMs: 30 });
    step();
    step();
    expect(job.cpuMs()).toBe(530);
    let kernelMs = 1000;
    const other = treeJob({ lease: null }, { ...io, childrenCpuMs: () => kernelMs });
    other.follow(10);
    kernelMs = 3000;
    expect(other.cpuMs()).toBe(2000);
  });

  it("reads the time of the ended children after a name with a space and a bracket", () => {
    expect(endedChildrenMs("7 (a ) b) S 1 7 7 0 -1 0 1 2 3 4 5 6 70 30 20 0 1 0 99")).toBe(1000);
  });

  it("has no limit, and stops its reads", () => {
    const { io, stopped } = table({ 10: { children: [] } });
    const job = follow(io);
    expect([job.limitMb, job.cpu, job.disk, job.limitKills(), job.eco(true), job.capCpu(100)]).toEqual([null, null, null, null, 0, false]);
    job.rest();
    expect(stopped()).toBe(true);
  });
});

describe("the processes that a tree job stops", () => {
  it("leaves a detached client, an inner job with --keep and the processes below them, and takes a normal inner job", () => {
    const { io } = table({
      10: { children: [11, 12, 13], memoryMb: 1, mark: "a:stop" },
      11: { children: [21], memoryMb: 100, mark: OUTSIDE_MARK },
      12: { children: [22], memoryMb: 100, mark: jobMark("keeps", true) },
      13: { children: [23], memoryMb: 1, mark: "a:stop" },
      21: { children: [], memoryMb: 100, mark: "detached:stop" },
      22: { children: [], memoryMb: 100 },
      23: { children: [], memoryMb: 1, mark: "inner:stop" },
    });
    const job = follow(io);
    expect(job.pids().sort()).toEqual([10, 13, 23]);
    expect(job.processes()).toBe(3);
    expect(job.peakMb()).toBe(3);
  });

  it("finds a process by its mark when its parent ended between two reads, and never the daemon or a zombie", () => {
    const { io } = table({
      10: { children: [], ended: true },
      31: { children: [], mark: "a:stop" },
      32: { children: [], mark: "a:stop" },
      33: { children: [], mark: "a:stop", ended: true },
      34: { children: [], mark: "b:stop" },
    });
    expect(follow(io, [32]).pids()).toEqual([31]);
  });

  it("does not take the command of a run with --keep as outside", () => {
    const { io } = table({ 10: { children: [11], mark: jobMark("a", true) }, 11: { children: [], mark: jobMark("a", true) } });
    expect(follow(io).processes()).toBe(2);
  });

  it("suspends each process one time, and resumes only the processes that it suspended", () => {
    const { io, processes, signals } = table({ 10: { children: [11, 12] }, 11: { children: [] }, 12: { children: [] } });
    const job = follow(io);
    expect(job.suspend(true)).toBe(3);
    expect(job.suspend(true)).toBe(0);
    processes.set(12, { children: [], start: 9 });
    expect(job.suspend(false)).toBe(2);
    expect(signals.filter((each) => each.startsWith("SIGCONT")).sort()).toEqual(["SIGCONT 10", "SIGCONT 11"]);
  });
});

describe("the stop of the processes of an ended lease", () => {
  /** This function stops the lease `a` in a table, and gives the processes that got the signal. */
  function stop(rows: Record<number, Fake>, keep: readonly number[] = []) {
    const { io, processes } = table(rows);
    const stops = stopMarked("a", new Set(keep), {
      marked: io.marked,
      mark: io.mark,
      children: io.children,
      kill: (pid) => processes.delete(pid),
    });
    return { stops, left: [...processes.keys()] };
  }

  it("stops each process with the mark of the lease, and a child with no mark", () => {
    const { stops, left } = stop({ 5: { children: [6], mark: "a:stop" }, 6: { children: [] }, 7: { children: [], mark: "a:stop" }, 8: { children: [] } });
    expect(stops.map((each) => [each.unit, [...each.pids].sort()])).toEqual([[MARK_UNIT, [5, 6, 7]]]);
    expect(left).toEqual([8]);
  });

  it("leaves the daemon, a job with --keep, a detached client and another lease", () => {
    const rows = { 1: { children: [2], mark: "a:stop" }, 2: { children: [], mark: OUTSIDE_MARK }, 3: { children: [], mark: "a:stop" }, 4: { children: [], mark: "a:keep" }, 5: { children: [], mark: "b:stop" } };
    expect(stop(rows, [3]).left).toEqual([2, 3, 4, 5]);
    expect(stop({ 4: { children: [], mark: "a:keep" } }).stops).toEqual([]);
  });

  it("reads the mark from an environment", () => {
    expect(markOf("PATH=/bin\0HEADROOM_JOB=a:stop\0X=1\0")).toBe("a:stop");
    expect(markOf("MY_HEADROOM_JOB=a:stop\0")).toBeNull();
    expect(outsideEnv({ HEADROOM_JOB: "a:stop", X: "1" })).toEqual({ HEADROOM_JOB: "outside", X: "1" });
  });
});

describe("the reads of a system", () => {
  it("has none on a system with no lists of children", () => {
    expect(treeJobIo("win32")).toBeNull();
    expect(treeJobIo("darwin")).toBeNull();
  });
});

describe.runIf(process.platform === "linux" && treeJobIo() !== null)("the tree job of a real command", () => {
  it("finds the short children of a shell", async () => {
    const io = treeJobIo();
    if (io === null) return;
    const job = treeJob({ lease: null }, io);
    const child = spawn("sh", ["-c", "for i in 1 2 3; do sleep 0.8; done"], { stdio: "ignore" });
    job.follow(child.pid ?? 0);
    await new Promise((resolve) => child.once("exit", resolve));
    job.rest();
    expect(job.processes()).toBe(4);
  }, 20_000);

  it("reads the memory and the processor time of a process that uses both", async () => {
    const io = treeJobIo();
    if (io === null) return;
    const job = treeJob({ lease: null }, io);
    const child = spawn(process.execPath, ["-e", "const held = Buffer.alloc(200 * 1024 * 1024, 1); const end = Date.now() + 1500; while (Date.now() < end); process.exit(held[5] - 1);"], { stdio: "ignore" });
    job.follow(child.pid ?? 0);
    expect(await new Promise((resolve) => child.once("exit", resolve))).toBe(0);
    job.rest();
    expect(job.peakMb()).toBeGreaterThan(200);
    expect(job.peakMb()).toBeLessThan(400);
    expect(job.cpuMs()).toBeGreaterThan(800);
  }, 20_000);
});
