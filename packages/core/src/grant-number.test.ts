import { copyFileSync, mkdtempSync, renameSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { seedOf } from "@mark1russell7/rigor-generators";
import { runModel, step } from "@mark1russell7/rigor-testkit/model";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { Broker, type Capacity, type Lease } from "./broker.ts";
import { Engine } from "./engine.ts";
import { compareGrantNumbers, GrantGate, grantNumberText, grantVerdict, isGrantNumber, newerGrantNumber, nextGrantNumber, PAST_STORES_KEPT, type GrantGateEntry, type GrantNumber } from "./grant-number.ts";
import type { Sampler } from "./sampler.ts";
import { Store } from "./store.ts";

// The numbers of the decisions of a broker: an epoch that goes up at each start of the daemon, and a sequence that goes
// up at each decision. A box applies only a newer number, so a late or doubled message cannot undo a newer decision.

const cap = (availableMb: number): Capacity => ({ totalMb: 16_000, availableMb, pools: {} });
const n = (epoch: number, seq: number): GrantNumber => ({ epoch, seq });
/** A number with the id of the store of its source. */
const of = (store: string, epoch: number, seq: number): GrantNumber => ({ epoch, seq, store });
const kept = (source: string, number: GrantNumber): GrantGateEntry => ({ source, number, pastStores: [] });

/** A broker with a test clock, ids l1, l2 and on, and processes that run. */
function broker(epoch: number, first = 0): { b: Broker; advance: (ms: number) => void } {
  let now = 1_000_000;
  let next = first;
  const b = new Broker({ now: () => now, newId: () => `l${++next}`, isAlive: () => true, reserveMb: 1000, epoch });
  return { b, advance: (ms) => (now += ms) };
}

/** This function gives each permutation of a list. */
function permutations<T>(items: readonly T[]): T[][] {
  if (items.length <= 1) return [items.slice()];
  return items.flatMap((item, i) => permutations([...items.slice(0, i), ...items.slice(i + 1)]).map((rest) => [item, ...rest]));
}

describe("the order of the numbers", () => {
  it("compares the epoch first, then the sequence", () => {
    expect(compareGrantNumbers(n(1, 9), n(2, 1))).toBeLessThan(0);
    expect(compareGrantNumbers(n(2, 3), n(2, 2))).toBeGreaterThan(0);
    expect(compareGrantNumbers(n(2, 3), n(2, 3))).toBe(0);
    expect(newerGrantNumber(null, n(0, 1))).toEqual(n(0, 1));
    expect(newerGrantNumber(n(3, 1), n(2, 8))).toEqual(n(3, 1));
    expect(grantNumberText(n(3, 17))).toBe("3.17");
  });

  it("starts each epoch at 1, and gives a newer number also when the epoch of the start is not above the last number", () => {
    expect(nextGrantNumber(null, 4)).toEqual(n(4, 1));
    expect(nextGrantNumber(n(3, 50), 4)).toEqual(n(4, 1));
    expect(nextGrantNumber(n(4, 7), 4)).toEqual(n(4, 8));
    expect(nextGrantNumber(n(5, 2), 4)).toEqual(n(5, 3));
  });

  it("refuses a number that is not two whole numbers of 0 or more", () => {
    for (const bad of [null, 3, {}, { epoch: 1 }, { epoch: -1, seq: 1 }, { epoch: 1, seq: -1 }, { epoch: 1, seq: 1.5 }, { epoch: Number.NaN, seq: 0 }, { epoch: "1", seq: 0 }]) {
      expect(isGrantNumber(bad), JSON.stringify(bad)).toBe(false);
    }
    expect(isGrantNumber(n(0, 0))).toBe(true);
    expect(() => new GrantGate().admit("parent", { epoch: -1, seq: 0 })).toThrow(RangeError);
  });

  it("gives the verdict newer, same or older", () => {
    expect(grantVerdict(null, n(0, 0))).toBe("newer");
    expect(grantVerdict(n(2, 5), n(2, 6))).toBe("newer");
    expect(grantVerdict(n(2, 5), n(3, 1))).toBe("newer");
    expect(grantVerdict(n(2, 5), n(2, 5))).toBe("same");
    expect(grantVerdict(n(2, 5), n(2, 4))).toBe("older");
    expect(grantVerdict(n(2, 5), n(1, 99))).toBe("older");
  });
});

describe("the gate of a box", () => {
  it("refuses an older number in each order of five messages of two epochs (all 120 orders)", () => {
    const sent = [n(1, 1), n(1, 2), n(1, 3), n(2, 1), n(2, 2)];
    for (const order of permutations(sent)) {
      const gate = new GrantGate();
      let newest: GrantNumber | null = null;
      for (const number of order) {
        const admission = gate.admit("parent", number);
        const older = newest !== null && compareGrantNumbers(number, newest) < 0;
        expect(admission.verdict === "older", order.map(grantNumberText).join(" ")).toBe(older);
        expect(admission.applied).toBe(newest === null || compareGrantNumbers(number, newest) > 0);
        newest = newerGrantNumber(newest, number);
      }
      expect(gate.last("parent")).toEqual(n(2, 2));
    }
  });

  it("applies only a number above each applied number, for each order with copies and losses (property)", () => {
    const message = fc.record({ source: fc.constantFrom("rack", "host"), number: fc.record({ epoch: fc.integer({ min: 0, max: 3 }), seq: fc.integer({ min: 0, max: 6 }) }) });
    fc.assert(
      fc.property(fc.array(message, { maxLength: 40 }), (messages) => {
        const gate = new GrantGate();
        const applied = new Map<string, GrantNumber[]>();
        for (const { source, number } of messages) {
          const before = gate.last(source);
          const admission = gate.admit(source, number);
          // A refused message changes nothing, and an applied message is above each number that the source applied before.
          if (!admission.applied) expect(gate.last(source)).toEqual(before);
          const list = applied.get(source) ?? [];
          if (admission.applied) {
            for (const earlier of list) expect(compareGrantNumbers(number, earlier)).toBeGreaterThan(0);
            list.push(number);
            applied.set(source, list);
          }
          expect(admission.verdict === "older").toBe(list.some((earlier) => compareGrantNumbers(earlier, number) > 0));
        }
        // The last applied number of each source is the newest number that came from it.
        for (const source of ["rack", "host"]) {
          const sent = messages.filter((each) => each.source === source).map((each) => each.number);
          expect(gate.last(source)).toEqual(sent.reduce<GrantNumber | null>((newest, number) => newerGrantNumber(newest, number), null));
        }
      }),
      { seed: seedOf("grant gate orders"), numRuns: 300 },
    );
  });

  it("keeps the order after a restart of the box from its restored numbers", () => {
    const gate = new GrantGate();
    gate.restore([kept("parent", n(4, 2))]);
    expect(gate.admit("parent", n(4, 1)).verdict).toBe("older");
    expect(gate.admit("parent", n(4, 2)).verdict).toBe("same");
    expect(gate.admit("parent", n(4, 3))).toEqual({ source: "parent", number: n(4, 3), verdict: "newer", applied: true, before: n(4, 2), newStore: false });
    expect(gate.entries()).toEqual([kept("parent", n(4, 3))]);
  });

  it("gives a verdict with no change, and keeps the number only at the apply of a newer admission", () => {
    const gate = new GrantGate();
    gate.restore([kept("parent", n(2, 5))]);
    const newer = gate.verdict("parent", n(2, 6));
    expect(newer).toEqual({ source: "parent", number: n(2, 6), verdict: "newer", applied: true, before: n(2, 5), newStore: false });
    expect(gate.last("parent")).toEqual(n(2, 5));
    gate.apply(gate.verdict("parent", n(2, 4)));
    expect(gate.last("parent")).toEqual(n(2, 5));
    gate.apply(newer);
    expect(gate.last("parent")).toEqual(n(2, 6));
    // A late apply of an admission that is older than the last number does not lower the gate.
    const late = gate.verdict("host", n(1, 1));
    gate.apply(gate.verdict("host", n(1, 3)));
    gate.apply(late);
    expect(gate.last("host")).toEqual(n(1, 3));
    expect(() => gate.verdict("parent", { epoch: -1, seq: 0 })).toThrow(RangeError);
  });
});

describe("the id of the store of a source", () => {
  it("applies the first number of a new store, also with a small epoch, and refuses each late number of the store before it", () => {
    const gate = new GrantGate();
    gate.admit("parent", of("a", 9, 40));
    expect(gate.admit("parent", of("b", 1, 1))).toMatchObject({ verdict: "newer", newStore: true, before: of("a", 9, 40) });
    expect(gate.admit("parent", of("a", 9, 41))).toMatchObject({ verdict: "older", newStore: false });
    expect(gate.admit("parent", of("b", 1, 1)).verdict).toBe("same");
    expect(gate.admit("parent", of("b", 1, 2))).toMatchObject({ verdict: "newer", newStore: false });
    expect(gate.entries()).toEqual([{ source: "parent", number: of("b", 1, 2), pastStores: ["a"] }]);
  });

  it("compares the numbers of a source with no id as before, and takes the first id as newer", () => {
    const gate = new GrantGate();
    gate.admit("parent", n(5, 2));
    expect(gate.admit("parent", n(1, 1)).verdict).toBe("older");
    expect(gate.admit("parent", of("a", 1, 1))).toMatchObject({ verdict: "newer", newStore: false });
    // A message with no id comes from a version before the ids, so only its number counts.
    expect(gate.admit("parent", n(1, 1)).verdict).toBe("same");
    expect(isGrantNumber({ epoch: 1, seq: 1, store: "" })).toBe(false);
    expect(isGrantNumber({ epoch: 1, seq: 1, store: 4 })).toBe(false);
  });

  it("keeps the last replaced stores only", () => {
    const gate = new GrantGate();
    for (let i = 0; i <= PAST_STORES_KEPT + 1; i++) gate.admit("parent", of(`s${i}`, 1, 1));
    const past = gate.entries()[0]?.pastStores;
    expect(past).toHaveLength(PAST_STORES_KEPT);
    expect(past?.[0]).toBe("s1");
  });
});

describe("the numbers of the decisions of the broker", () => {
  it("gives a new number at a request, a grant and an end, and keeps it at a heartbeat or a measure", () => {
    const { b, advance } = broker(3);
    expect(b.grantNumber()).toEqual({ epoch: 3, last: null });
    const lease = b.request({ holder: "a", job: "test", amounts: { memory: 500 }, pid: 10 });
    expect(lease.number).toEqual(n(3, 1));
    b.tick(cap(8000));
    expect(b.get(lease.id)?.number).toEqual(n(3, 2));
    advance(1000);
    b.renew(lease.id, 4);
    b.update(lease.id, { peakCores: 2 });
    expect(b.get(lease.id)?.number).toEqual(n(3, 2));
    b.release(lease.id);
    expect(b.get(lease.id)?.number).toEqual(n(3, 3));
    expect(b.grantNumber()).toEqual({ epoch: 3, last: n(3, 3) });
  });

  it("gives no number to the decisions of a dry tick", () => {
    const { b } = broker(1);
    b.request({ holder: "a", job: "test", amounts: { memory: 500 }, pid: 10 });
    b.fits({ holder: "b", job: "build", amounts: { memory: 500 } }, cap(8000));
    expect(b.grantNumber().last).toEqual(n(1, 1));
  });

  it("keeps the order after a restart with the same epoch: the next number is above each restored number", () => {
    const { b } = broker(5);
    const lease = b.request({ holder: "a", job: "test", amounts: { memory: 500 }, pid: 10 });
    b.tick(cap(8000));
    // A start that did not raise the epoch: the restored numbers still give the order.
    const again = broker(5, 1).b;
    again.restore(b.leases());
    const other = again.request({ holder: "b", job: "build", amounts: { memory: 500 }, pid: 11 });
    expect(other.number).toEqual(n(5, 3));
    expect(again.get(lease.id)?.number).toEqual(n(5, 2));
  });

  it("gives each decision a number above each number before it, across restarts with a new epoch (model test)", () => {
    type Sut = { b: Broker; epoch: number; ids: string[]; advance: (ms: number) => void; first: number };
    type Model = { last: GrantNumber | null; decisions: number };
    /** This function checks each lease number against the last number, and records the newest. */
    const seen = (sut: Sut, model: Model, before: Map<string, GrantNumber | undefined>): void => {
      for (const lease of sut.b.leases()) {
        const was = before.get(lease.id);
        if (lease.number === undefined) throw new Error(`the lease ${lease.id} has no number`);
        if (was !== undefined && compareGrantNumbers(lease.number, was) === 0) continue;
        // A new number is above each number of each decision before it.
        if (model.last !== null) expect(compareGrantNumbers(lease.number, model.last)).toBeGreaterThan(0);
        model.decisions++;
      }
      const newest = sut.b.leases().reduce<GrantNumber | null>((last, lease) => newerGrantNumber(last, lease.number ?? null), null);
      model.last = newerGrantNumber(model.last, newest);
    };
    const act = (label: string, run: (sut: Sut) => void) =>
      step<Sut, Model>(label, (sut, model) => {
        const before = new Map(sut.b.leases().map((lease) => [lease.id, lease.number]));
        run(sut);
        seen(sut, model, before);
      });
    const pick = (sut: Sut, i: number): string | undefined => sut.ids[i % Math.max(1, sut.ids.length)];
    runModel<Sut, Model>({
      create: () => {
        const made = broker(1);
        return { sut: { b: made.b, epoch: 1, ids: [], advance: made.advance, first: 0 }, model: { last: null, decisions: 0 } };
      },
      steps: fc.oneof(
        fc.integer({ min: 100, max: 4000 }).map((mb) => act(`request ${mb}`, (sut) => sut.ids.push(sut.b.request({ holder: "h", job: "j", amounts: { memory: mb }, pid: 10 }).id))),
        fc.integer({ min: 0, max: 12_000 }).map((free) => act(`tick ${free}`, (sut) => sut.b.tick(cap(free)))),
        fc.nat().map((i) => act(`release ${i}`, (sut) => void (pick(sut, i) === undefined ? 0 : sut.b.release(pick(sut, i) as string)))),
        fc.nat().map((i) => act(`renew ${i}`, (sut) => void (pick(sut, i) === undefined ? 0 : sut.b.renew(pick(sut, i) as string)))),
        fc.nat().map((i) => act(`cancel ${i}`, (sut) => void (pick(sut, i) === undefined ? 0 : sut.b.cancel(pick(sut, i) as string, "cli")))),
        fc.boolean().map((raise) =>
          act(raise ? "restart" : "restart with the same epoch", (sut) => {
            sut.epoch += raise ? 1 : 0;
            sut.first += 1000;
            const made = broker(sut.epoch, sut.first);
            made.b.restore(sut.b.leases());
            sut.b = made.b;
            sut.advance = made.advance;
          }),
        ),
      ),
      check: (sut, model) => {
        const last = sut.b.grantNumber().last;
        expect(last).toEqual(model.last);
      },
      maxSteps: 60,
      numRuns: 150,
      parameters: { seed: seedOf("grant numbers of the broker") },
    });
  });
});

describe("the numbers in the store", () => {
  it("raises the epoch at each start, keeps the number of each lease and the gate of the box", () => {
    const folder = mkdtempSync(join(tmpdir(), "headroom-grant-"));
    try {
      const path = join(folder, "headroom.db");
      let store = new Store(path);
      expect(store.epoch()).toBe(0);
      expect([store.nextEpoch(), store.nextEpoch()]).toEqual([1, 2]);
      const { b } = broker(2);
      const lease = b.request({ holder: "a", job: "test", amounts: { memory: 500 }, pid: 10 });
      b.tick(cap(8000));
      store.saveLease(b.get(lease.id) as Lease);
      store.saveGrantGate(kept("parent", n(7, 4)));
      store.saveGrantGate({ ...kept("parent", { ...n(7, 5), store: "b" }), pastStores: ["a"] });
      store.close();
      store = new Store(path);
      expect(store.epoch()).toBe(2);
      expect(store.nextEpoch()).toBe(3);
      expect(store.lease(lease.id)?.number).toEqual(n(2, 2));
      expect(store.grantGate()).toEqual([{ source: "parent", number: { epoch: 7, seq: 5, store: "b" }, pastStores: ["a"] }]);
      store.close();
    } finally {
      rmSync(folder, { recursive: true, force: true });
    }
  });

  it("keeps no number in the gate when the write of the store throws, so the retry of the message applies it", () => {
    const store = new Store(":memory:");
    const sampler: Sampler = {
      memory: () => ({ totalMb: 28_000, availableMb: 9000, commitMb: 30_000, commitLimitMb: 80_000, kernelPagedMb: 900, kernelNonpagedMb: 1000 }),
      processes: () => [],
      close: () => undefined,
    };
    const engine = new Engine({ sampler, store, now: () => 1_000_000, sessionsDir: "/nowhere" });
    const save = store.saveGrantGate.bind(store);
    let fails = 1;
    store.saveGrantGate = (entry) => {
      if (fails-- > 0) throw new Error("disk full");
      save(entry);
    };
    expect(() => engine.admitGrant("parent", n(4, 2))).toThrow("disk full");
    expect(engine.grantSources()).toEqual([]);
    const retry = engine.admitGrant("parent", n(4, 2));
    expect(retry).toMatchObject({ verdict: "newer", applied: true, before: null });
    expect(engine.grantSources()).toEqual([kept("parent", n(4, 2))]);
    expect(store.grantGate()).toEqual([kept("parent", n(4, 2))]);
    engine.close();
  });

  it("keeps the id of the store across starts and writes, and gives a new id to a new file and to a restored copy", () => {
    const folder = mkdtempSync(join(tmpdir(), "headroom-store-id-"));
    try {
      const path = join(folder, "headroom.db");
      const copy = join(folder, "copy.db");
      let next = 0;
      const start = (): { store: Store; id: string; start: string } => {
        const store = new Store(path);
        return { store, ...store.identity(() => `id${++next}`) };
      };
      const first = start();
      expect(first).toMatchObject({ id: "id1", start: "new" });
      first.store.nextEpoch();
      first.store.saveRoom({ parent: "host", box: "vm", attach: "life-1", number: n(1, 4), targetMb: 500, limitMb: 500 });
      first.store.close();
      copyFileSync(path, copy);
      const second = start();
      expect(second).toMatchObject({ id: "id1", start: "kept" });
      second.store.nextEpoch();
      second.store.close();
      renameSync(copy, path);
      const third = start();
      expect(third).toMatchObject({ id: "id2", start: "restored" });
      // The room of a restored box has no attach name, so the engine starts a new life.
      expect(third.store.room()).toMatchObject({ box: "vm", attach: "" });
      third.store.close();
      const fourth = start();
      expect(fourth).toMatchObject({ id: "id2", start: "kept" });
      fourth.store.close();
    } finally {
      rmSync(folder, { recursive: true, force: true });
    }
  });

  it("attaches the room of a restored box again, with a new name and no number", () => {
    const folder = mkdtempSync(join(tmpdir(), "headroom-restored-box-"));
    const path = join(folder, "headroom.db");
    const sampler: Sampler = {
      memory: () => ({ totalMb: 28_000, availableMb: 9000, commitMb: 30_000, commitLimitMb: 80_000, kernelPagedMb: 900, kernelNonpagedMb: 1000 }),
      processes: () => [],
      close: () => undefined,
    };
    const start = (): Engine => new Engine({ sampler, store: new Store(path), now: () => 1_000_000, sessionsDir: "/nowhere" });
    try {
      const first = start();
      const report = first.attachRoom("host", "vm");
      first.applyRoom({ box: "vm", attach: report.attach, number: of("p", 3, 1), kind: "grow", limitMb: 4000 });
      first.close();
      copyFileSync(path, join(folder, "copy.db"));
      renameSync(join(folder, "copy.db"), path);
      const second = start();
      expect(second.grantNumber().storeStart).toBe("restored");
      const after = second.roomReport();
      expect(after).toMatchObject({ box: "vm", kind: "attach", number: null, limitMb: 0 });
      expect(after?.attach).not.toBe(report.attach);
      expect(after?.attach).not.toBe("");
      second.close();
      const third = start();
      expect(third.roomReport()?.attach).toBe(after?.attach);
      third.close();
    } finally {
      rmSync(folder, { recursive: true, force: true });
    }
  });

  it("reads a lease of a version before the numbers with no number", () => {
    const store = new Store(":memory:");
    const lease: Lease = { id: "old", holder: "a", job: "test", amounts: { memory: 1 }, priority: 0, pid: null, ttlMs: 1000, state: "waiting", requestedAt: 1, grantedAt: null, endedAt: null, heartbeatAt: 1, reason: null, peakMb: null };
    store.saveLease(lease);
    expect(store.lease("old")).toEqual(lease);
    store.close();
  });
});
