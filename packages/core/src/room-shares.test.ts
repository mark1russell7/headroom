import { describe, expect, it } from "vitest";
import { Broker, type Capacity } from "./broker.ts";
import { Engine } from "./engine.ts";
import { applyRoomOrder, attachedRoom, roomReport, settleRoom, type RoomOrder, type RoomReport } from "./room-grant.ts";
import { RoomShares } from "./room-shares.ts";
import type { Sampler } from "./sampler.ts";
import { Store } from "./store.ts";

// The rules of the two sides of a room, one at a time. `room-model.test.ts` runs them together on a bad network.

const report = (box: string, attach: string, order: RoomOrder | null, limitMb: number): RoomReport => ({ box, attach, kind: order === null ? "attach" : "settled", number: order?.number ?? null, limitMb, heldMb: limitMb });

/** A parent of 10000 MB with the boxes `a` (6000 MB) and `b` (4000 MB, a limit of 1000 MB). Both have their last order. */
function settled(): RoomShares {
  const shares = new RoomShares({ memoryMb: 10_000, epoch: 1 });
  expect(shares.expect("a", 6000)).toEqual({ ok: true });
  expect(shares.expect("b", 4000)).toEqual({ ok: true });
  for (const box of ["a", "b"]) {
    const { order } = shares.report(report(box, `${box}-1`, null, 0), 1);
    expect(shares.report(report(box, `${box}-1`, order, order?.limitMb ?? 0), 2).verdict).toBe("settled");
  }
  expect(shares.limit("b", 1000)).toEqual({ ok: true });
  shares.report(report("b", "b-1", shares.order("b"), 1000), 3);
  return shares;
}

const boxOf = (shares: RoomShares, name: string) => shares.view().boxes.find((box) => box.box === name);

describe("the shares of a host", () => {
  it("counts a new box at its full size, and refuses a box that does not fit", () => {
    const shares = new RoomShares({ memoryMb: 10_000, epoch: 1 });
    expect(shares.expect("a", 6000)).toEqual({ ok: true });
    expect(shares.view()).toMatchObject({ countedMb: 6000, freeMb: 4000 });
    expect(shares.expect("b", 4001)).toMatchObject({ ok: false, reason: "the host has 4000 MB free, and the change needs 4001 MB" });
  });

  it("counts a shrink only at the report of the box, and a grow at once", () => {
    const shares = settled();
    expect(shares.limit("a", 2000)).toEqual({ ok: true });
    expect(boxOf(shares, "a")).toMatchObject({ targetMb: 2000, countedMb: 6000, answered: false });
    // The box has the order, and its leases still hold 4500 MB.
    expect(shares.report(report("a", "a-1", shares.order("a"), 4500), 4)).toMatchObject({ verdict: "shrinking", order: null });
    expect(boxOf(shares, "a")?.countedMb).toBe(4500);
    expect(shares.limit("a", 5000)).toEqual({ ok: true });
    expect(boxOf(shares, "a")?.countedMb).toBe(5000);
  });

  it("gives a silent box its last order again, and sends no copy to a box that has it", () => {
    const shares = settled();
    const old = shares.order("a");
    shares.limit("a", 3000);
    expect(shares.report(report("a", "a-1", old, 6000), 4)).toMatchObject({ verdict: "behind", order: { limitMb: 3000, kind: "shrink" } });
    expect(shares.report(report("a", "a-1", shares.order("a"), 3000), 5)).toMatchObject({ verdict: "settled", order: null });
  });

  it("hears a box that lost its store as a new life, and no late report of the old life", () => {
    const shares = settled();
    expect(shares.report(report("a", "a-2", null, 0), 5)).toMatchObject({ verdict: "attached", order: { attach: "a-2", limitMb: 6000 } });
    expect(shares.report(report("a", "a-1", null, 0), 6)).toEqual({ box: "a", verdict: "old-life", order: null, moved: [] });
    expect(boxOf(shares, "a")?.attach).toBe("a-2");
    expect(shares.report(report("c", "c-1", null, 0), 6).verdict).toBe("unknown");
  });

  it("sends a newer order to a box that is ahead of a parent with a lost store", () => {
    const shares = settled();
    const ahead: RoomOrder = { box: "a", attach: "a-1", number: { epoch: 4, seq: 2 }, kind: "grow", limitMb: 6000 };
    const answer = shares.report(report("a", "a-1", ahead, 6000), 9);
    expect(answer).toMatchObject({ verdict: "ahead", order: { number: { epoch: 4, seq: 3 } } });
  });
});

describe("a move of room between two boxes", () => {
  it("grows no share when the answer of the first box is lost", () => {
    const shares = settled();
    expect(shares.move("a", "b", 2000, 10)).toEqual({ ok: true });
    // The answer of `a` never arrives. `b` reports again and again, and nothing moves.
    for (let now = 11; now < 20; now += 1) expect(shares.report(report("b", "b-1", shares.order("b"), 1000), now)).toMatchObject({ verdict: "settled", moved: [] });
    expect(boxOf(shares, "b")).toMatchObject({ targetMb: 1000, countedMb: 1000 });
    expect(shares.view()).toMatchObject({ countedMb: 7000, moves: [{ from: "a", to: "b", mb: 2000, phase: "shrink", startedAt: 10 }] });
  });

  it("grows the second box after the first one shrank to its target, and then ends", () => {
    const shares = settled();
    shares.move("a", "b", 2000, 10);
    const shrink = shares.order("a");
    expect(shrink).toMatchObject({ kind: "shrink", limitMb: 4000 });
    // The leases of `a` still hold 5000 MB, so `b` waits, although the host has 3000 MB free.
    shares.report(report("a", "a-1", shrink, 5000), 11);
    expect(shares.order("b")?.limitMb).toBe(1000);
    shares.report(report("a", "a-1", shrink, 4000), 12);
    expect(shares.order("b")).toMatchObject({ kind: "grow", limitMb: 3000 });
    const { moved } = shares.report(report("b", "b-1", shares.order("b"), 3000), 13);
    expect(moved).toMatchObject([{ from: "a", to: "b", mb: 2000, phase: "grow" }]);
    expect(shares.view().moves).toEqual([]);
  });

  it("goes on when the host stops the first box, and refuses the next start until its memory is free", () => {
    const shares = settled();
    shares.limit("b", 4000);
    shares.report(report("b", "b-1", shares.order("b"), 4000), 9);
    shares.limit("b", 1000);
    shares.report(report("b", "b-1", shares.order("b"), 1000), 9);
    shares.move("a", "b", 3000, 10);
    shares.stopped("a");
    expect(shares.order("b")).toMatchObject({ kind: "grow", limitMb: 4000 });
    // The store of `a` can still have its old limit of 6000 MB, so `a` counts at 6000 MB at its start.
    expect(shares.started("a")).toEqual({ ok: true });
    expect(shares.view().countedMb).toBe(10_000);
    shares.stopped("a");
    expect(shares.expect("c", 1000)).toEqual({ ok: true });
    expect(shares.started("a")).toMatchObject({ ok: false });
  });

  it("gives the room back at a cancel before the grow, and refuses the cancel after it", () => {
    const shares = settled();
    shares.move("a", "b", 2000, 10);
    expect(shares.limit("a", 1000)).toMatchObject({ ok: false });
    expect(shares.move("b", "a", 100, 10)).toMatchObject({ ok: false });
    expect(shares.cancelMove("a")).toEqual({ ok: true });
    expect(boxOf(shares, "a")).toMatchObject({ targetMb: 6000, countedMb: 6000 });
    shares.move("a", "b", 2000, 11);
    shares.report(report("a", "a-1", shares.order("a"), 4000), 12);
    expect(shares.cancelMove("a")).toEqual({ ok: false, reason: "the room of the move is at b already" });
  });

  it.each([
    ["the same box", "a", "a", 100, "a move needs two boxes"],
    ["a box with no share", "a", "c", 100, "no box has the name c"],
    ["more than the first box has", "b", "a", 2000, "the limit of b is 1000 MB, less than the move"],
    ["more than the size of the second box", "a", "b", 3500, "the size of b is 4000 MB, less than its limit after the move"],
  ])("refuses a move with %s", (_name, from, to, mb, reason) => {
    expect(settled().move(from, to, mb, 1)).toEqual({ ok: false, reason });
  });
});

describe("the room of a box", () => {
  const order = (seq: number, limitMb: number, attach = "a-1"): RoomOrder => ({ box: "a", attach, number: { epoch: 1, seq }, kind: "grow", limitMb });

  it("starts with the held memory, and applies only a newer order of its own life", () => {
    let room = attachedRoom("host", "a", "a-1", 700);
    expect(roomReport(room, 700)).toMatchObject({ kind: "attach", number: null, limitMb: 700 });
    ({ state: room } = applyRoomOrder(room, order(5, 4000), 700));
    expect(room).toMatchObject({ targetMb: 4000, limitMb: 4000 });
    expect(applyRoomOrder(room, order(4, 9000), 700)).toEqual({ state: room, verdict: "older" });
    expect(applyRoomOrder(room, order(5, 4000), 700)).toEqual({ state: room, verdict: "same" });
    expect(applyRoomOrder(room, order(9, 9000, "a-0"), 700)).toEqual({ state: room, verdict: "other" });
    expect(() => applyRoomOrder(room, order(9, Number.NaN), 700)).toThrow(RangeError);
  });

  it("brings the limit down with its leases during a shrink, and never up again", () => {
    let { state: room } = applyRoomOrder(attachedRoom("host", "a", "a-1", 0), order(1, 4000), 0);
    ({ state: room } = applyRoomOrder(room, order(2, 1000), 3000));
    expect(roomReport(room, 3000)).toMatchObject({ kind: "shrinking", limitMb: 3000 });
    room = settleRoom(room, 1800);
    expect(settleRoom(room, 2500)).toBe(room);
    expect(room.limitMb).toBe(1800);
    expect(settleRoom(room, 200)).toMatchObject({ limitMb: 1000, targetMb: 1000 });
  });
});

describe("a broker with a parent", () => {
  const machine: Capacity = { totalMb: 64_000, availableMb: 64_000, pools: {} };
  const brokerOf = (): Broker => {
    let ids = 0;
    return new Broker({ now: () => 1_000_000, newId: () => `l${++ids}`, isAlive: () => true, reserveMb: 0, epoch: 1 });
  };
  const ask = (broker: Broker, mb: number, more: object = {}) => {
    const lease = broker.request({ holder: "h", job: `j${mb}`, amounts: { memory: mb }, pid: 10, ...more });
    broker.tick(machine);
    return broker.leases().find((each) => each.id === lease.id);
  };
  const order = (seq: number, limitMb: number): RoomOrder => ({ box: "a", attach: "a-1", number: { epoch: 1, seq }, kind: "grow", limitMb });

  it("keeps the leases of the attach, starts nothing new before the first order, and then starts in its room", () => {
    const broker = brokerOf();
    expect(ask(broker, 2000)?.state).toBe("granted");
    expect(broker.attachRoom("host", "a", "a-1")).toMatchObject({ kind: "attach", limitMb: 2000 });
    const second = ask(broker, 500);
    expect(second).toMatchObject({ state: "waiting", reason: "waits for room of host: needs 500 MB, the leases hold 2000 MB, and the limit of this broker is 2000 MB" });
    broker.applyRoom(order(1, 2600));
    broker.tick(machine);
    expect(broker.leases().find((each) => each.id === second?.id)?.state).toBe("granted");
    expect(broker.roomHeldMb()).toBe(2500);
  });

  it("does not hold the queue for a lease that is larger than the whole room", () => {
    const broker = brokerOf();
    broker.attachRoom("host", "a", "a-1");
    broker.applyRoom(order(1, 1000));
    expect(ask(broker, 5000)?.state).toBe("waiting");
    expect(ask(broker, 800)?.state).toBe("granted");
  });

  it("stops no job for a shrink, and gives no force lease more than the room", () => {
    const broker = brokerOf();
    broker.attachRoom("host", "a", "a-1");
    broker.applyRoom(order(1, 4000));
    const first = ask(broker, 3000);
    broker.applyRoom(order(2, 1000));
    broker.tick(machine);
    expect(broker.leases().find((each) => each.id === first?.id)?.state).toBe("granted");
    expect(broker.roomReport()).toMatchObject({ kind: "shrinking", limitMb: 3000 });
    expect(ask(broker, 100, { priority: 100, conditions: { force: true } })?.state).toBe("waiting");
    broker.release(first?.id as string);
    broker.tick(machine);
    expect(broker.roomReport()).toMatchObject({ kind: "settled", limitMb: 1000 });
  });

  it("uses the memory of its computer again after a detach", () => {
    const broker = brokerOf();
    broker.attachRoom("host", "a", "a-1");
    expect(ask(broker, 5000)?.state).toBe("waiting");
    broker.detachRoom();
    broker.tick(machine);
    expect(broker.leases()[0]?.state).toBe("granted");
    expect(() => broker.applyRoom(order(1, 1))).toThrow(RangeError);
  });
});

describe("the room in the store", () => {
  const sampler: Sampler = { memory: () => ({ totalMb: 28_000, availableMb: 20_000, commitMb: 30_000, commitLimitMb: 80_000, kernelPagedMb: 900, kernelNonpagedMb: 700 }), processes: () => [], close: () => undefined };
  const engineOn = (store: Store): Engine => new Engine({ sampler, store, now: () => 10_000_000, sessionsDir: "/nowhere" });

  it("keeps the last grant and the shares across a restart, with no word of the parent", () => {
    const store = new Store(":memory:");
    const first = engineOn(store);
    const attach = first.attachRoom("host", "a");
    expect(first.attachRoom("host", "a").attach).toBe(attach.attach);
    expect(() => first.attachRoom("other", "a")).toThrow(RangeError);
    const order: RoomOrder = { box: "a", attach: attach.attach, number: { epoch: 1, seq: 3 }, kind: "grow", limitMb: 4000 };
    expect(first.applyRoom(order)).toMatchObject({ applied: true, report: { kind: "settled", limitMb: 4000 } });
    expect(first.setBox({ do: "expect", box: "inner", mb: 2000 })).toEqual({ ok: true });
    const second = engineOn(store);
    expect(second.room()).toEqual(first.room());
    expect(second.applyRoom(order).verdict).toBe("same");
    expect(second.rooms().boxes).toEqual(first.rooms().boxes);
    second.detachRoom();
    expect(engineOn(store).room()).toBeNull();
    second.close();
  });

  it("applies nothing when the write to the store fails, so a second try applies the order", () => {
    const store = new Store(":memory:");
    const engine = engineOn(store);
    const { attach } = engine.attachRoom("host", "a");
    const order: RoomOrder = { box: "a", attach, number: { epoch: 1, seq: 3 }, kind: "grow", limitMb: 4000 };
    const save = store.saveRoom.bind(store);
    store.saveRoom = () => {
      throw new Error("the disk is full");
    };
    expect(() => engine.applyRoom(order)).toThrow("the disk is full");
    expect(engine.room()?.targetMb).toBe(0);
    store.saveRoom = save;
    expect(engine.applyRoom(order).applied).toBe(true);
    engine.close();
  });
});
