import { spawn } from "node:child_process";
import { describe, expect, it } from "vitest";
import { COUNT_STEP_MS, countTree, treeCountIo, type TreeCountIo } from "./tree-count.ts";

/** This function gives the reads of a false process table, and a step of the loop for the test. */
function table(children: Map<number, number[]>): { io: TreeCountIo; step: () => void; stopped: () => boolean; everyMs: () => number } {
  let run = (): void => undefined;
  let done = false;
  let every = 0;
  return {
    io: {
      children: (pid) => children.get(pid) ?? null,
      every: (ms, step) => {
        every = ms;
        run = step;
        return () => {
          done = true;
        };
      },
    },
    step: () => run(),
    stopped: () => done,
    everyMs: () => every,
  };
}

describe("the count of the tree of a command", () => {
  it("counts the command and each process below it one time", () => {
    const { io, step } = table(new Map([[10, [11, 12]], [11, [13]], [12, []], [13, []]]));
    const count = countTree(10, io);
    step();
    step();
    expect(count.processes()).toBe(4);
  });

  it("keeps the processes that ended, and finds new processes at each step", () => {
    const children = new Map<number, number[]>([[10, [11]], [11, []]]);
    const { io, step, everyMs } = table(children);
    const count = countTree(10, io);
    children.delete(11);
    children.set(10, [12]).set(12, []);
    step();
    children.delete(12);
    children.set(10, []);
    expect(count.processes()).toBe(3);
    expect(everyMs()).toBe(COUNT_STEP_MS);
  });

  it("follows a process after the end of its parent", () => {
    const children = new Map<number, number[]>([[10, [11]], [11, [12]], [12, []]]);
    const { io, step } = table(children);
    const count = countTree(10, io);
    // Process 11 ends, so process 12 has another parent. Then it starts process 13.
    children.delete(11);
    children.set(10, []).set(12, [13]).set(13, []);
    step();
    expect(count.processes()).toBe(4);
  });

  it("ends with a table that has a circle, and with a command that is gone", () => {
    expect(countTree(10, table(new Map([[10, [11]], [11, [10]]])).io).processes()).toBe(2);
    expect(countTree(10, table(new Map()).io).processes()).toBe(1);
  });

  it("keeps the count after the stop of the reads", () => {
    const { io, stopped } = table(new Map([[10, [11]], [11, []]]));
    const count = countTree(10, io);
    count.stop();
    expect(stopped()).toBe(true);
    expect(count.processes()).toBe(2);
  });

  it("has no reads on a system with no lists of children", () => {
    expect(treeCountIo("win32")).toBeNull();
    expect(treeCountIo("darwin")).toBeNull();
  });
});

describe.runIf(process.platform === "linux" && treeCountIo() !== null)("the count of a real command", () => {
  it("finds the short children of a shell", async () => {
    const io = treeCountIo();
    if (io === null) return;
    const child = spawn("sh", ["-c", "for i in 1 2 3; do sleep 0.8; done"], { stdio: "ignore" });
    const count = countTree(child.pid ?? 0, io);
    await new Promise((resolve) => child.once("exit", resolve));
    count.stop();
    expect(count.processes()).toBe(4);
  }, 20_000);
});
