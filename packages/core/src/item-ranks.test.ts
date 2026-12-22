import { mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import fc from "fast-check";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Broker, PERSON_PRIORITY, type Capacity, type Lease } from "./broker.ts";
import { Engine } from "./engine.ts";
import { itemClass, itemClassText, itemHoldWait, ItemRankBook, NO_ITEM_CLASS, NO_ITEM_RANKS, parseItemRanks, type ItemRanks } from "./item-ranks.ts";
import { Store } from "./store.ts";
import type { Sampler } from "./sampler.ts";

const PLAN = {
  items: { "docs/path": { priority: 0, critical: true }, "docs/urgent": { priority: 0 }, "docs/next": { priority: 1 }, "docs/loose": {}, "docs/held": { priority: 1 } },
  hold: { active: true, fromMb: 1024, exceptions: ["docs/path", "docs/next"] },
};
const ranksOf = (plan: unknown): ItemRanks => parseItemRanks(JSON.stringify(plan));

describe("the ranks of the work items", () => {
  it("gives the critical path first, then the priorities, then no priority, then no item", () => {
    const ranks = ranksOf(PLAN);
    const classes = ["docs/path", "docs/urgent", "docs/next", "docs/loose", "docs/unknown", undefined].map((item) => itemClass(item, ranks));
    expect(classes).toEqual([...classes].sort((a, b) => a - b));
    expect(classes.map(itemClassText)).toEqual(["critical", "priority 0", "priority 1", "no priority", "no item", "no item"]);
  });

  it("does not put an item of a lower priority on the critical path before a P0 item", () => {
    const ranks = ranksOf({ items: { "docs/a": { priority: 1, critical: true }, "docs/b": { priority: 0 } } });
    expect(itemClass("docs/a", ranks)).toBeGreaterThan(itemClass("docs/b", ranks));
  });

  it("drops the entries with a wrong form, and refuses a text that is not an object", () => {
    expect(ranksOf({ items: { nogroup: { priority: 0 }, "a/b": { priority: "0" } }, hold: { active: false } })).toEqual({ items: new Map([["a/b", { priority: null, critical: false }]]), hold: null });
    expect(() => parseItemRanks("[]")).toThrow("JSON object");
    expect(() => parseItemRanks("{")).toThrow();
  });

  it("keeps a large lease back in a hold, unless its item is an exception", () => {
    const ranks = ranksOf(PLAN);
    expect(itemHoldWait("docs/held", 1024, ranks, 0)).toContain("docs/held is not an exception");
    expect(itemHoldWait(undefined, 4000, ranks, 0)).toContain("this lease has no item");
    expect(itemHoldWait("docs/held", 1023, ranks, 0)).toBeNull();
    expect(itemHoldWait("docs/path", 4000, ranks, 0)).toBeNull();
    expect(itemHoldWait(undefined, 4000, NO_ITEM_RANKS, 0)).toBeNull();
  });

  it("ends a hold at its time", () => {
    const ranks = ranksOf({ hold: { active: true, until: 5000 } });
    expect(itemHoldWait(undefined, 4000, ranks, 4999)).not.toBeNull();
    expect(itemHoldWait(undefined, 4000, ranks, 5000)).toBeNull();
  });
});

describe("the queue with work items", () => {
  const capacity = (availableMb: number): Capacity => ({ totalMb: 16_000, availableMb, pools: {} });
  const setup = (ranks: ItemRanks) => {
    let now = 1_000_000;
    let next = 0;
    const broker = new Broker({
      now: () => now,
      newId: () => `l${++next}`,
      isAlive: () => true,
      used: () => 0,
      reserveMb: 0,
      agingMs: 60_000,
      headWaitMs: 60_000,
      defaultTtlMs: 36_000_000,
      itemClass: (lease) => itemClass(lease.item, ranks),
      condition: (lease) => itemHoldWait(lease.item, lease.amounts["memory"] ?? 0, ranks, now),
    });
    return { broker, advance: (ms: number) => (now += ms) };
  };

  /** This function gives the order in which the leases start when each lease needs all the memory. */
  const startOrder = (broker: Broker): string[] => {
    const order: string[] = [];
    for (;;) {
      const [granted] = broker.tick(capacity(2000)).filter((lease) => lease.state === "granted");
      if (granted === undefined) return order;
      order.push(granted.job);
      broker.release(granted.id);
    }
  };

  it("starts a critical-path lease, then a P1 lease, then a lease with no item, and keeps the held lease", () => {
    // The lease with no item is small enough for the hold, and a slot makes the leases start one at a time.
    const { broker, advance } = setup(ranksOf(PLAN));
    const ask = (job: string, memory: number, item?: string): Lease => broker.request({ holder: "shop", job, amounts: { memory, turn: 1 }, item });
    ask("no-item", 900);
    advance(1000);
    const held = ask("held", 2000, "docs/held");
    advance(1000);
    ask("p1", 2000, "docs/next");
    advance(1000);
    ask("critical", 2000, "docs/path");
    expect(startOrder(broker)).toEqual(["critical", "p1", "no-item"]);
    expect(broker.get(held.id)).toMatchObject({ state: "waiting", reason: expect.stringContaining("memory hold") as string });
  });

  it("gives the next free start to a critical-path lease before an older lease off the path", () => {
    const { broker, advance } = setup(ranksOf({ items: PLAN.items }));
    const running = broker.request({ holder: "shop", job: "running", amounts: { memory: 2000 } });
    broker.tick(capacity(2000));
    // The older lease waits past the head wait and has a higher priority of its own, so without the items it starts first.
    const old = broker.request({ holder: "shop", job: "old", amounts: { memory: 2000 }, priority: 50, item: "docs/next" });
    advance(600_000);
    broker.tick(capacity(0));
    const critical = broker.request({ holder: "shop", job: "critical", amounts: { memory: 2000 }, item: "docs/path" });
    broker.release(running.id);
    broker.tick(capacity(2000));
    expect([broker.get(critical.id)?.state, broker.get(old.id)?.state]).toEqual(["granted", "waiting"]);
  });

  it("gives the item of the outer lease to an inner lease with no item, and refuses a wrong item", () => {
    const { broker } = setup(NO_ITEM_RANKS);
    const outer = broker.request({ holder: "shop", job: "outer", amounts: {}, item: "docs/next" });
    expect(broker.request({ holder: "shop", job: "inner", amounts: {}, parent: outer.id }).item).toBe("docs/next");
    expect(broker.request({ holder: "shop", job: "inner", amounts: {}, parent: outer.id, item: "docs/path" }).item).toBe("docs/path");
    expect(() => broker.request({ holder: "shop", job: "wrong", amounts: {}, item: "docs" })).toThrow("<group>/<id>");
  });

  it("starts a lease that a person waits on before the critical path", () => {
    const { broker } = setup(ranksOf({ items: PLAN.items }));
    broker.request({ holder: "shop", job: "critical", amounts: { memory: 2000 }, item: "docs/path" });
    broker.request({ holder: "shop", job: "person", amounts: { memory: 2000 }, priority: PERSON_PRIORITY });
    expect(startOrder(broker)).toEqual(["person", "critical"]);
  });

  // A lease that a person waits on goes before each item, so the property has no such lease.
  it("starts no lease before a waiting lease of a smaller class", () => {
    const requestsOf = fc.array(fc.record({ item: fc.constantFrom(undefined, "docs/path", "docs/urgent", "docs/next", "docs/loose"), priority: fc.integer({ min: -100, max: PERSON_PRIORITY - 1 }), waitMs: fc.integer({ min: 0, max: 600_000 }) }), { maxLength: 12 });
    fc.assert(fc.property(requestsOf, (requests) => {
      const ranks = ranksOf({ items: PLAN.items });
      const { broker, advance } = setup(ranks);
      const classes = new Map<string, number>();
      for (const [index, each] of requests.entries()) {
        broker.request({ holder: "shop", job: `j${index}`, amounts: { memory: 2000 }, priority: each.priority, item: each.item });
        classes.set(`j${index}`, itemClass(each.item, ranks));
        advance(each.waitMs);
      }
      const order = startOrder(broker).map((job) => classes.get(job) ?? NO_ITEM_CLASS);
      expect(order).toHaveLength(requests.length);
      expect(order).toEqual([...order].sort((a, b) => a - b));
    }), { numRuns: 100 });
  });
});

describe("the rank file", () => {
  let dir: string;
  let file: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "headroom-ranks-"));
    file = join(dir, "ranks.json");
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));
  let tick = 1;
  const write = (text: string): void => {
    writeFileSync(file, text);
    tick += 1;
    utimesSync(file, tick, tick);
  };

  it("reads a change, keeps the last good read of a broken file, and gives no ranks for a missing file", () => {
    const book = new ItemRankBook(file);
    expect([book.state(), book.ranks()]).toEqual(["no read", NO_ITEM_RANKS]);
    write(JSON.stringify(PLAN));
    expect([book.state(), itemClass("docs/path", book.ranks())]).toEqual(["read", 0]);
    write("{");
    expect([book.state(), itemClass("docs/path", book.ranks())]).toEqual(["no read", 0]);
    write(JSON.stringify({ items: { "docs/path": { priority: 2 } } }));
    expect(itemClassText(itemClass("docs/path", book.ranks()))).toBe("priority 2");
    rmSync(file);
    expect(book.ranks()).toEqual(NO_ITEM_RANKS);
    expect(new ItemRankBook(null).state()).toBe("not set");
  });

  it("orders the queue of the engine, and a changed file changes the order with no command", () => {
    const sampler: Sampler = { memory: () => ({ totalMb: 28_000, availableMb: 9000, commitMb: 30_000, commitLimitMb: 80_000, kernelPagedMb: 900, kernelNonpagedMb: 1000 }), processes: () => [], close: () => undefined };
    const store = new Store(":memory:");
    const engine = new Engine({ sampler, store, sessionsDir: "/nowhere" });
    const ttl = { ttlMs: 3_600_000 };
    const turn = engine.request({ holder: "shop", job: "running", amounts: { turn: 1 }, ...ttl });
    const old = engine.request({ holder: "shop", job: "old", amounts: { turn: 1 }, item: "docs/next", ...ttl });
    const late = engine.request({ holder: "shop", job: "late", amounts: { turn: 1 }, item: "docs/path", ...ttl });
    const large = engine.request({ holder: "shop", job: "large", amounts: { memory: 1500 }, ...ttl });
    expect([engine.itemClassOf(late), large.state]).toEqual([null, "granted"]);
    expect(() => engine.setConfig({ itemsFile: "ranks.json" })).toThrow("absolute path");
    write(JSON.stringify({ items: { "docs/path": { priority: 2 }, "docs/next": { priority: 1 } } }));
    expect(engine.setConfig({ itemsFile: file }).itemsFile).toBe(file);
    expect(engine.itemClassOf(late)).toBe(3);
    write(JSON.stringify(PLAN));
    engine.release(turn.id);
    expect([engine.get(late.id)?.state, engine.get(old.id)?.state]).toEqual(["granted", "waiting"]);
    // The hold keeps a large lease back. The inner lease of a granted large lease goes on, because a wait frees no memory.
    expect(engine.request({ holder: "shop", job: "large 2", amounts: { memory: 1500 }, ...ttl })).toMatchObject({ state: "waiting", reason: expect.stringContaining("memory hold") as string });
    expect(engine.request({ holder: "shop", job: "inner", amounts: { memory: 1200 }, parent: large.id, ...ttl }).state).toBe("granted");
    // The store keeps the item, so a restart keeps the class of the lease.
    expect(store.activeLeases().find((lease) => lease.id === late.id)?.item).toBe("docs/path");
    engine.close();
  });
});
