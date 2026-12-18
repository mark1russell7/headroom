import { describe, expect, it } from "vitest";
import type { Lease } from "./broker.ts";
import { LEASELESS_GRACE_MS, LeaselessProcesses, NO_LEASELESS } from "./leaseless.ts";
import type { ProcessInfo } from "./types.ts";

const info = (pid: number, ppid: number, privateMb = 10, startedAt: number | undefined = 100 + pid): ProcessInfo => ({ pid, ppid, name: "node", privateMb, workingMb: privateMb, startedAt });
const lease = (id: string, pid: number | null, endedAt: number | null = null): Lease => ({ id, job: `job ${id}`, holder: "tests", pid, state: endedAt === null ? "granted" : "released", endedAt }) as unknown as Lease;
const NONE: ReadonlySet<number> = new Set();
const ENDED = 1000;
const LATER = ENDED + LEASELESS_GRACE_MS;

describe("LeaselessProcesses", () => {
  it("counts a process of an ended lease, and no process that never had a lease", () => {
    const tracker = new LeaselessProcesses();
    const processes = [info(1, 0), info(2, 1, 30.4), info(3, 0)];
    expect(tracker.observe(0, processes, new Map([[1, "a"], [2, "a"]]), [lease("a", 1)], NONE)).toBe(NO_LEASELESS);
    const left = tracker.observe(LATER, processes, new Map(), [lease("a", 1, ENDED)], NONE);
    expect(left).toEqual({ processes: 2, mb: 40, jobs: [{ lease: "a", job: "job a", holder: "tests", processes: 2, mb: 40 }] });
    // The broker forgets an ended lease after a time. The process still counts.
    expect(tracker.observe(LATER * 2, processes, new Map(), [], NONE)).toEqual(left);
    expect(tracker.observe(LATER * 3, [info(3, 0)], new Map(), [], NONE)).toBe(NO_LEASELESS);
  });

  it("does not count the client of a job that just ended", () => {
    const tracker = new LeaselessProcesses();
    const processes = [info(1, 0)];
    tracker.observe(0, processes, new Map([[1, "a"]]), [lease("a", 1)], NONE);
    expect(tracker.observe(LATER - 1, processes, new Map(), [lease("a", 1, ENDED)], NONE).processes).toBe(0);
    expect(tracker.observe(LATER, processes, new Map(), [lease("a", 1, ENDED)], NONE).processes).toBe(1);
  });

  it("does not count a process that has a lease again, nor its children", () => {
    const tracker = new LeaselessProcesses();
    const processes = [info(1, 0), info(2, 1), info(3, 2)];
    tracker.observe(0, processes, new Map([[1, "a"], [2, "a"], [3, "a"]]), [lease("a", 1)], NONE);
    const now = tracker.observe(LATER, processes, new Map([[2, "b"], [3, "b"]]), [lease("a", 1, ENDED), lease("b", 2)], NONE);
    expect(now).toMatchObject({ processes: 1, jobs: [{ lease: "a", processes: 1 }] });
  });

  it("counts a child that started after the end of the lease one time", () => {
    const tracker = new LeaselessProcesses();
    tracker.observe(0, [info(1, 0), info(2, 1)], new Map([[1, "a"], [2, "a"]]), [lease("a", 1)], NONE);
    const now = tracker.observe(LATER, [info(1, 0), info(2, 1), info(7, 2, 5)], new Map(), [lease("a", 1, ENDED)], NONE);
    expect(now).toMatchObject({ processes: 3, mb: 25 });
  });

  it("does not count a new process with the ID of a job process, nor a process with no start", () => {
    const tracker = new LeaselessProcesses();
    const bare: ProcessInfo = { pid: 5, ppid: 0, name: "node", privateMb: 10, workingMb: 10 };
    tracker.observe(0, [info(1, 0), bare], new Map([[1, "a"], [5, "a"]]), [lease("a", 1)], NONE);
    expect(tracker.observe(LATER, [info(1, 0, 10, 9999), bare], new Map(), [lease("a", 1, ENDED)], NONE)).toBe(NO_LEASELESS);
  });

  it("does not count the processes of a lease whose client is a session or the daemon", () => {
    const tracker = new LeaselessProcesses();
    const processes = [info(1, 0), info(2, 1)];
    tracker.observe(0, processes, new Map([[1, "a"], [2, "a"]]), [lease("a", 1)], new Set([1]));
    expect(tracker.observe(LATER, processes, new Map(), [lease("a", 1, ENDED)], NONE)).toBe(NO_LEASELESS);
  });
});
