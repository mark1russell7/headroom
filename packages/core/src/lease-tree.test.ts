import { seedOf } from "@mark1russell7/rigor-generators";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { blocksItself, deadlockStep, drawnOf, drawOf, footOf, heldNodes, isStuck, unusedOf, type TreeFacts, type Waiter, type WaitNode } from "@mark1russell7/scheduler/lease-tree";

/** A node of a test tree: its parent, hold, use and lent room. */
interface Node {
  readonly id: string;
  readonly parent: string | null;
  readonly hold: number;
  readonly used: number;
  readonly lent: number;
}

/** This function gives the facts of a forest of test nodes. */
function factsOf(nodes: readonly Node[]): TreeFacts {
  const byId = new Map(nodes.map((node) => [node.id, node]));
  return {
    children: (id) => nodes.filter((node) => node.parent === id).map((node) => node.id),
    hold: (id) => byId.get(id)?.hold ?? 0,
    used: (id) => byId.get(id)?.used ?? 0,
    lent: (id) => byId.get(id)?.lent ?? 0,
  };
}

describe("the room of a lease tree (h243)", () => {
  // A driver of 3000 MB that uses 500 MB. A worker of 1000 MB inside it uses 400 MB. A test of 1500 MB inside the worker uses 1200 MB.
  const nodes: Node[] = [
    { id: "driver", parent: null, hold: 3000, used: 500, lent: 0 },
    { id: "worker", parent: "driver", hold: 1000, used: 400, lent: 0 },
    { id: "test", parent: "worker", hold: 1500, used: 1200, lent: 0 },
  ];
  const facts = factsOf(nodes);

  it("gives the room of each subtree and the unused hold of each node", () => {
    expect([footOf("test", facts), footOf("worker", facts), footOf("driver", facts)]).toEqual([1500, 1900, 3000]);
    // The worker uses 400 MB, and its test takes 1500 MB: it holds 1000 MB, so it takes 900 MB from the driver.
    expect([drawnOf("worker", facts), drawnOf("driver", facts)]).toEqual([1500, 1900]);
    expect([unusedOf("test", facts), unusedOf("worker", facts), unusedOf("driver", facts)]).toEqual([300, 0, 600]);
  });

  it("keeps the lent room in the tree of the borrower, also when the lender grows", () => {
    const lender: Node[] = [{ id: "lender", parent: null, hold: 1000, used: 400, lent: 450 }];
    expect([footOf("lender", factsOf(lender)), unusedOf("lender", factsOf(lender))]).toEqual([1000, 150]);
    // The lender grows to 700 MB. Its room is 700 + 450 = 1150 MB, above its hold.
    const grown: Node[] = [{ id: "lender", parent: null, hold: 1000, used: 700, lent: 450 }];
    expect([footOf("lender", factsOf(grown)), unusedOf("lender", factsOf(grown))]).toEqual([1150, 0]);
  });

  it("stops at a loop of parents", () => {
    const loop: Node[] = [
      { id: "a", parent: "b", hold: 100, used: 10, lent: 0 },
      { id: "b", parent: "a", hold: 100, used: 10, lent: 0 },
    ];
    expect(footOf("a", factsOf(loop))).toBe(110);
    expect(unusedOf("a", factsOf(loop))).toBe(0);
  });

  it("counts each tree one time: the unused holds of a tree are the room of its root less the uses and the lent rooms", () => {
    const forest = fc
      .array(fc.record({ parent: fc.nat(), root: fc.boolean(), hold: fc.integer({ min: 0, max: 4000 }), used: fc.integer({ min: 0, max: 6000 }), lent: fc.integer({ min: 0, max: 1000 }) }), { minLength: 1, maxLength: 20 })
      .map((rows) => rows.map((row, i): Node => ({ id: `n${i}`, parent: i === 0 || row.root ? null : `n${row.parent % i}`, hold: row.hold, used: row.used, lent: row.lent })));
    fc.assert(
      fc.property(forest, (nodes) => {
        const facts = factsOf(nodes);
        const unused = nodes.reduce((sum, node) => sum + unusedOf(node.id, facts), 0);
        const rooms = nodes.filter((node) => node.parent === null).reduce((sum, root) => sum + footOf(root.id, facts), 0);
        const taken = nodes.reduce((sum, node) => sum + node.used + node.lent, 0);
        return unused === rooms - taken && nodes.every((node) => unusedOf(node.id, facts) >= 0 && footOf(node.id, facts) >= node.hold);
      }),
      { seed: seedOf("h243 lease tree rooms"), numRuns: 300 },
    );
  });
});

describe("the draw of an inner lease (h243)", () => {
  it("takes from the chain first, the nearest node first, then from the free room", () => {
    expect(drawOf(1500, [{ id: "worker", unused: 600 }, { id: "driver", unused: 1500 }], 0)).toEqual({
      room: 2100,
      lentRoom: 0,
      fits: true,
      chain: [{ id: "worker", amount: 600 }, { id: "driver", amount: 900 }],
      free: 0,
      lent: [],
    });
    const draw = drawOf(2500, [{ id: "worker", unused: 600 }, { id: "driver", unused: 1500 }], 1000);
    expect([draw.room, draw.fits, draw.free]).toEqual([3100, true, 400]);
  });

  it("takes the lent room last, and the lent room first fills a free room below 0", () => {
    const draw = drawOf(1000, [{ id: "worker", unused: 100 }], -300, [{ id: "idle", unused: 500 }]);
    // The pool promised 300 MB more than it has, so only 200 MB of the idle hold is real room.
    expect(draw).toEqual({ room: 300, lentRoom: 200, fits: false, chain: [{ id: "worker", amount: 100 }], free: 0, lent: [{ id: "idle", amount: 200 }] });
    const fits = drawOf(700, [{ id: "worker", unused: 100 }], 400, [{ id: "a", unused: 150 }, { id: "b", unused: 300 }]);
    expect(fits).toMatchObject({ room: 950, fits: true, free: 400, lent: [{ id: "a", amount: 150 }, { id: "b", amount: 50 }] });
  });

  it("gives parts that sum to the need when it fits, and to the room when it does not", () => {
    const sources = fc.array(fc.integer({ min: -500, max: 3000 }), { maxLength: 4 }).map((amounts) => amounts.map((unused, i) => ({ id: `s${i}`, unused })));
    fc.assert(
      fc.property(fc.integer({ min: 0, max: 8000 }), sources, fc.integer({ min: -3000, max: 3000 }), sources, (need, chain, free, lenders) => {
        const draw = drawOf(need, chain, free, lenders);
        const parts = [...draw.chain, ...draw.lent];
        const total = parts.reduce((sum, part) => sum + part.amount, 0) + draw.free;
        const within = (list: readonly { id: string; unused: number }[], taken: readonly { id: string; amount: number }[]): boolean =>
          taken.every((part) => part.amount > 0 && part.amount <= (list.find((each) => each.id === part.id)?.unused ?? 0));
        return total === Math.min(need, draw.room) && draw.fits === need <= draw.room && draw.free <= Math.max(0, free) && within(chain, draw.chain) && within(lenders, draw.lent);
      }),
      { seed: seedOf("h243 draws"), numRuns: 500 },
    );
  });
});

describe("the held nodes and the end of a cycle of waits (h243)", () => {
  it("holds a granted node with a waiting child, a node with no end, and each node above a held node", () => {
    const nodes: WaitNode[] = [
      { id: "a", state: "granted" },
      { id: "a1", parent: "a", state: "waiting" },
      { id: "c", state: "granted" },
      { id: "d", parent: "c", state: "granted" },
      { id: "e", parent: "d", state: "waiting" },
      { id: "server", state: "granted", endless: true },
      { id: "g", state: "granted" },
      { id: "h", parent: "g", state: "granted" },
      { id: "x", parent: "y", state: "granted" },
      { id: "y", parent: "x", state: "granted" },
    ];
    expect([...heldNodes(nodes)].sort()).toEqual(["a", "c", "d", "server"]);
  });

  const waiter = (id: string, requestedAt: number, afterEnds: number, afterAll: number): Waiter => ({ id, requestedAt, need: { memory: 1000 }, roomAfterEnds: { memory: afterEnds }, roomAfterAll: { memory: afterAll } });

  it("tells a stuck lease and a lease that its own tree blocks", () => {
    expect([isStuck(waiter("a", 0, 999, 2000)), blocksItself(waiter("a", 0, 999, 2000))]).toEqual([true, false]);
    expect([isStuck(waiter("a", 0, 1000, 1000)), blocksItself(waiter("a", 0, 500, 999))]).toEqual([false, true]);
  });

  it("cancels after the grace time the youngest lease that its own tree blocks, then gives the others a new grace time", () => {
    const leases = [waiter("old", 0, 0, 500), waiter("young", 10, 0, 5000), waiter("free", 20, 2000, 2000)];
    const first = deadlockStep(leases, new Map(), 100, 60);
    expect(first).toEqual({ since: new Map([["old", 100], ["young", 100]]), victim: null, stuck: ["old", "young"] });
    const early = deadlockStep(leases, first.since, 159, 60);
    expect(early.victim).toBeNull();
    // The old lease does not fit also after the end of each other tree, so it goes first, though it is older.
    const late = deadlockStep(leases, early.since, 160, 60);
    expect(late).toEqual({ since: new Map([["young", 160]]), victim: "old", stuck: ["old", "young"] });
    // With no lease that its own tree blocks, the youngest stuck lease goes.
    const open = [waiter("old", 0, 0, 5000), waiter("young", 10, 0, 5000)];
    expect(deadlockStep(open, new Map([["old", 0], ["young", 0]]), 60, 60).victim).toBe("young");
    // A lease that is no longer stuck loses its time.
    expect(deadlockStep([waiter("old", 0, 5000, 5000)], new Map([["old", 0]]), 60, 60)).toEqual({ since: new Map(), victim: null, stuck: [] });
  });
});
