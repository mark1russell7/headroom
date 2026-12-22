import { describe, expect, it } from "vitest";
import { stuckNodes, waitCycles, type WaitGraphNode } from "./wait-graph.ts";

/** A granted job that waits for its inner jobs, and gives back its room at its end. */
const job = (id: string, waitsFor: string[], gives: Record<string, number>): WaitGraphNode => ({ id, waitsFor, gives });
/** A waiting inner job of `outer`. It needs an amount, and `room` is free. */
const inner = (id: string, outer: string, needs: Record<string, number>, room: Record<string, number>): WaitGraphNode => ({ id, waitsFor: [], needs, room, gives: {}, counted: new Set([outer]) });

describe("the graph of the waits", () => {
  it("finds the cycle of two jobs that each hold what the other one waits for", () => {
    const nodes = [job("a", ["a1"], { memory: 800 }), inner("a1", "a", { lock: 1 }, { lock: 0 }), job("b", ["b1"], { lock: 1 }), inner("b1", "b", { memory: 500 }, { memory: 200 })];
    expect([...stuckNodes(nodes)].sort()).toEqual(["a", "a1", "b", "b1"]);
    const cycles = waitCycles(nodes);
    expect(cycles).toHaveLength(1);
    expect([...(cycles[0]?.nodes ?? [])].sort()).toEqual(["a", "a1", "b", "b1"]);
    expect([...(cycles[0]?.short ?? [])].sort()).toEqual(["lock", "memory"]);
  });

  it("finds no cycle when a job outside the waits can end and give the room", () => {
    const nodes = [job("a", ["a1"], { memory: 800 }), inner("a1", "a", { lock: 1 }, { lock: 0 }), job("b", ["b1"], { lock: 1 }), inner("b1", "b", { memory: 500 }, { memory: 200 }), job("c", [], { memory: 400 })];
    expect(stuckNodes(nodes).size).toBe(0);
    expect(waitCycles(nodes)).toEqual([]);
  });

  it("does not count the room of the outer job two times", () => {
    // `room` has the hold of the outer job already. So its end does not add it again.
    const nodes = [job("a", ["a1"], { memory: 800 }), inner("a1", "a", { memory: 900 }, { memory: 800 })];
    expect([...stuckNodes(nodes)].sort()).toEqual(["a", "a1"]);
    expect(waitCycles(nodes)).toEqual([]);
  });

  it("gives no cycle for a chain that waits for a cycle", () => {
    const nodes = [
      job("a", ["a1"], { x: 1 }), inner("a1", "a", { y: 1 }, {}), job("b", ["b1"], { y: 1 }), inner("b1", "b", { x: 1 }, {}),
      job("c", ["c1"], { z: 1 }), inner("c1", "c", { x: 1 }, {}),
    ];
    expect(stuckNodes(nodes).size).toBe(6);
    expect(waitCycles(nodes).map((cycle) => [...cycle.nodes].sort())).toEqual([["a", "a1", "b", "b1"]]);
  });
});
