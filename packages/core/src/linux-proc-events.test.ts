import { describe, expect, it } from "vitest";
import { exitCodeOf, EXEC_WAIT_MS, parseProcEvent, ProcTree, procRequest, type ProcEvent, type ProcFacts } from "./linux-proc-events.ts";
import type { TraceEvent } from "./trace.ts";

/** This function gives one message of the kernel: the two headers, the kind of the event and its numbers. */
function message(what: number, numbers: readonly number[], ack = 0): DataView {
  const view = new DataView(new ArrayBuffer(76));
  view.setUint32(28, ack, true);
  view.setUint32(36, what, true);
  view.setBigUint64(44, 1_000_000n, true);
  numbers.forEach((value, index) => view.setUint32(52 + index * 4, value, true));
  return view;
}
const read = (view: DataView, length = view.byteLength): ProcEvent | null => parseProcEvent(view, length);

describe("the messages of the process connector", () => {
  it("reads a fork, an exec, an exit and the answer of the kernel", () => {
    expect(read(message(1, [11, 10, 13, 12]))).toEqual({ type: "fork", ppid: 10, task: 13, pid: 12 });
    expect(read(message(2, [12, 12]))).toEqual({ type: "exec", pid: 12 });
    expect(read(message(0x8000_0000, [12, 12, 0x300, 17]))).toEqual({ type: "exit", task: 12, pid: 12, status: 0x300 });
    expect(read(message(0, [1], 77))).toEqual({ type: "ack", ack: 77, error: 1 });
    // A change of the user ID and a short message are no part of the trace.
    expect(read(message(4, [12, 12]))).toBeNull();
    expect(read(message(1, [11, 10, 13, 12]), 60)).toBeNull();
    expect(read(message(1, []), 20)).toBeNull();
  });

  it("writes the request in the form of the kernel", () => {
    const view = new DataView(procRequest("listen", 77).buffer);
    expect([0, 16, 20, 28, 36].map((at) => view.getUint32(at, true))).toEqual([40, 1, 1, 77, 1]);
    expect([view.getUint16(4, true), view.getUint16(32, true)]).toEqual([3, 4]);
    expect(new DataView(procRequest("ignore", 1).buffer).getUint32(36, true)).toBe(2);
  });

  it("gives the exit code of a shell", () => {
    expect([0, 0x300, 9, 0x8b].map(exitCodeOf)).toEqual([0, 3, 137, 139]);
  });
});

/** A computer of fixture processes. `live` has the facts that a read of /proc gives. */
function computer(): { live: Map<number, ProcFacts>; events: TraceEvent[]; tree: ProcTree; run: (pid: number, name: string, created?: number, ended?: boolean) => void; take: () => TraceEvent[] } {
  const live = new Map<number, ProcFacts>();
  const events: TraceEvent[] = [];
  const tree = new ProcTree((pid) => live.get(pid) ?? null, (event) => events.push(event));
  return { live, events, tree, run: (pid, name, created = pid, ended = false) => void live.set(pid, { name, created, ended }), take: () => events.splice(0) };
}
const fork = (ppid: number, pid: number, task = pid): ProcEvent => ({ type: "fork", ppid, task, pid });
const exec = (pid: number): ProcEvent => ({ type: "exec", pid });
const exit = (pid: number, status = 0, task = pid): ProcEvent => ({ type: "exit", task, pid, status });

describe("the tree of the process events", () => {
  it("names each start at its exec, follows the grandchildren, and tells the end of a root", () => {
    const { tree, run, take } = computer();
    run(10, "claude");
    tree.cover(1, 10, 0);
    expect(take()).toEqual([]);
    // Between the fork and the exec, the child has the name of its parent. The trace waits for the exec.
    run(11, "claude");
    tree.add(fork(10, 11), 100);
    expect(take()).toEqual([]);
    run(11, "bash");
    tree.add(exec(11), 101);
    run(12, "git");
    tree.add(fork(11, 12), 102);
    tree.add(exec(12), 103);
    tree.add(exit(12, 0x100), 104);
    expect(take()).toEqual([
      { type: "start", key: 1, pid: 11, ppid: 10, name: "bash", at: 100, created: 11 },
      { type: "start", key: 1, pid: 12, ppid: 11, name: "git", at: 102, created: 12 },
      { type: "exit", key: 1, pid: 12, exitCode: 1, at: 104 },
    ]);
    // A second exec of a process is no new start.
    tree.add(exec(11), 105);
    tree.add(exit(10), 106);
    tree.add(exit(11), 107);
    expect(take()).toEqual([
      { type: "exit", key: 1, pid: 10, exitCode: 0, at: 106 },
      { type: "exit", key: 1, pid: 11, exitCode: 0, at: 107 },
      { type: "empty", key: 1, at: 107 },
    ]);
  });

  it("counts each process start of the computer, and no thread", () => {
    const { tree, run, take } = computer();
    run(10, "node");
    tree.cover(1, 10, 0);
    tree.add(fork(10, 10, 21), 1);
    tree.add(fork(500, 501), 2);
    tree.add(fork(500, 500, 502), 3);
    // The end of a thread is no end of its process.
    tree.add(exit(10, 0, 21), 4);
    expect(tree.starts).toBe(1);
    expect(take()).toEqual([]);
    tree.add(exit(10), 5);
    expect(take().map((event) => event.type)).toEqual(["exit", "empty"]);
  });

  it("gives a process with no exec the name of its parent, at its end or after the wait", () => {
    const { tree, run, take } = computer();
    run(10, "make");
    tree.cover(1, 10, 0);
    // It ended before each read, with no exec.
    tree.add(fork(10, 11), 100);
    tree.add(exit(11), 101);
    expect(take()).toEqual([
      { type: "start", key: 1, pid: 11, ppid: 10, name: "make", at: 100, created: null },
      { type: "exit", key: 1, pid: 11, exitCode: 0, at: 101 },
    ]);
    // It ended after its exec and before the read of its name. The name of the parent is wrong, so there is none.
    tree.add(fork(10, 12), 110);
    tree.add(exec(12), 111);
    expect(take()).toMatchObject([{ type: "start", pid: 12, name: null }]);
    run(13, "make");
    tree.add(fork(10, 13), 200);
    tree.flush(200 + EXEC_WAIT_MS - 1);
    expect(take()).toEqual([]);
    tree.flush(200 + EXEC_WAIT_MS);
    expect(take()).toMatchObject([{ type: "start", pid: 13, name: "make", at: 200, created: 13 }]);
  });

  it("gives no root for an ended process or a zombie", () => {
    const { tree, run, take } = computer();
    tree.cover(1, 10, 5);
    run(11, "zombie", 11, true);
    tree.cover(2, 11, 6);
    expect(take()).toEqual([{ type: "empty", key: 1, at: 5 }, { type: "empty", key: 2, at: 6 }]);
  });

  it("moves a process of one root to a root of its own, with no exit", () => {
    const { tree, run, take } = computer();
    run(10, "bash");
    run(11, "node");
    tree.cover(1, 10, 0);
    tree.add(fork(10, 11), 1);
    tree.add(exec(11), 2);
    take();
    tree.cover(2, 11, 3);
    expect(take()).toEqual([]);
    tree.add(exit(10), 4);
    expect(take()).toEqual([{ type: "exit", key: 1, pid: 10, exitCode: 0, at: 4 }, { type: "empty", key: 1, at: 4 }]);
    tree.add(exit(11), 5);
    expect(take().at(-1)).toEqual({ type: "empty", key: 2, at: 5 });
  });

  it("removes the ended and the changed processes after a loss of events", () => {
    const { live, tree, run, take } = computer();
    run(10, "bash");
    run(11, "node");
    run(12, "git");
    tree.cover(1, 10, 0);
    for (const pid of [11, 12]) {
      tree.add(fork(10, pid), 1);
      tree.add(exec(pid), 1);
    }
    take();
    live.delete(11);
    // A new process has the ID 12.
    run(12, "sshd", 9000);
    tree.resync(50);
    expect(take()).toEqual([{ type: "exit", key: 1, pid: 11, exitCode: null, at: 50 }, { type: "exit", key: 1, pid: 12, exitCode: null, at: 50 }]);
    // A fork that gives a known ID shows an exit that was lost too.
    run(13, "node");
    tree.add(fork(10, 13), 60);
    tree.add(fork(10, 13), 70);
    expect(take()).toMatchObject([{ type: "start", pid: 13, at: 60 }, { type: "exit", pid: 13, exitCode: null, at: 70 }]);
  });
});
