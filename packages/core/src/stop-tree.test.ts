import { describe, expect, it } from "vitest";
import { isChildOf, stopTree, treeOrder, type TreeStopParts } from "./stop-tree.ts";
import type { ProcessLink } from "./types.ts";

/** A process of a fake tree: its ID, its parent, its name and its start. */
const p = (pid: number, ppid: number, name: string, startedAt = 100 + pid): ProcessLink => ({ pid, ppid, name, startedAt });

/** The tree of a job: the client 10 runs a shell 11, which runs node 12 with two workers 13 and 14. 20 is another tree. */
const JOB: readonly ProcessLink[] = [p(1, 0, "explorer"), p(10, 1, "node"), p(11, 10, "sh"), p(12, 11, "node"), p(13, 12, "worker"), p(14, 12, "worker"), p(20, 1, "code")];

/** The parts of a stop over fake reads. Each stop removes the process from the next read. */
function fake(reads: (readonly ProcessLink[])[], options: { fail?: number; keep?: number[] } = {}): { parts: TreeStopParts; calls: number[] } {
  const calls: number[] = [];
  const gone = new Set<number>();
  let read = 0;
  const current = (): readonly ProcessLink[] => reads[Math.min(read, reads.length - 1)] ?? [];
  const parts: TreeStopParts = {
    read: () => {
      const links = current().filter((link) => !gone.has(link.pid));
      read += 1;
      return links;
    },
    start: (pid) => (gone.has(pid) ? undefined : reads.flat().find((link) => link.pid === pid)?.startedAt),
    stop: (pid) => {
      calls.push(pid);
      if (pid === options.fail) throw new Error("access is denied");
      gone.add(pid);
    },
    keep: new Set(options.keep ?? []),
  };
  return { parts, calls };
}

describe("treeOrder (H238)", () => {
  it("gives each child before its parent, the deepest first, with no root and no other tree", () => {
    const order = treeOrder(JOB, [p(10, 1, "node")]).map((link) => link.pid);
    expect(order).toHaveLength(4);
    expect(new Set(order)).toEqual(new Set([11, 12, 13, 14]));
    for (const [child, parent] of [[13, 12], [14, 12], [12, 11]] as const) expect(order.indexOf(child)).toBeLessThan(order.indexOf(parent));
  });

  it("does not take a process that started before its parent: its parent ID went to a new process", () => {
    const reused = [...JOB, p(15, 12, "old", 50)];
    expect(isChildOf(p(15, 12, "old", 50), p(12, 11, "node"))).toBe(false);
    expect(treeOrder(reused, [p(10, 1, "node")]).map((link) => link.pid)).not.toContain(15);
    // Without the starts, the parent ID decides.
    expect(isChildOf({ pid: 15, ppid: 12, name: "x" }, { pid: 12, ppid: 11, name: "node" })).toBe(true);
  });
});

describe("stopTree (H238)", () => {
  it("stops each process of the job in tree order and the client last, and no process of another tree", () => {
    const { parts, calls } = fake([JOB]);
    const stop = stopTree(10, parts);
    expect(stop.clientFound).toBe(true);
    expect(stop.missed).toEqual([]);
    expect(calls.at(-1)).toBe(10);
    expect(new Set(calls)).toEqual(new Set([10, 11, 12, 13, 14]));
    expect(calls.indexOf(13)).toBeLessThan(calls.indexOf(12));
    expect(calls.indexOf(12)).toBeLessThan(calls.indexOf(11));
    expect(stop.stopped).toEqual(calls);
  });

  it("stops at a second read a child that a process started during the stop", () => {
    // Between the reads, node 12 started worker 16 before its stop. The parent of 16 is gone at the second read.
    const { parts, calls } = fake([JOB, [...JOB, p(16, 12, "worker", 200)]]);
    const stop = stopTree(10, parts);
    expect(stop.stopped.at(-1)).toBe(16);
    expect(calls.filter((pid) => pid === 16)).toHaveLength(1);
  });

  it("does not stop a process whose ID went to a new process, nor a process that ended", () => {
    const { parts, calls } = fake([JOB]);
    const start = parts.start;
    const moved: TreeStopParts = { ...parts, start: (pid) => (pid === 13 ? 999 : pid === 14 ? undefined : start?.(pid)) };
    const stop = stopTree(10, moved);
    expect(calls).not.toContain(13);
    expect(calls).not.toContain(14);
    expect(stop.missed).toEqual([]);
  });

  it("names a kept process and a failed stop, and stops nothing below a kept process", () => {
    // A session runs as 12. A stop of 12 or of its workers can end the session.
    const kept = fake([JOB], { keep: [12] });
    const stop = stopTree(10, kept.parts);
    expect(kept.calls).toEqual([11, 10]);
    expect(stop.missed).toEqual([{ pid: 12, name: "node", reason: "a session, the daemon or the client of an active lease runs as this process" }]);
    const failed = fake([JOB], { fail: 11 });
    const second = stopTree(10, failed.parts);
    expect(second.missed).toEqual([{ pid: 11, name: "sh", reason: "access is denied" }]);
    expect(second.stopped.at(-1)).toBe(10);
  });

  it("stops nothing when the client does not run", () => {
    const { parts, calls } = fake([JOB.filter((link) => link.pid !== 10)]);
    expect(stopTree(10, parts)).toEqual({ stopped: [], missed: [], clientFound: false });
    expect(calls).toEqual([]);
  });
});
