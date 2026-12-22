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

describe("a restored store of the parent", () => {
  /** A parent of store `s2` with the state of a copy that store `s1` wrote. `a` has 6000 MB and `b` has 1000 MB in it. */
  function restored(): RoomShares {
    const before = new RoomShares({ memoryMb: 10_000, epoch: 5, store: "s1", state: { ...settled().state(), store: "s1" } });
    return new RoomShares({ memoryMb: 10_000, epoch: 2, store: "s2", state: before.state() });
  }

  it("counts each box at its full size, and grows no box before the other one told its limit", () => {
    const shares = restored();
    expect(shares.view()).toMatchObject({ countedMb: 10_000, freeMb: 0 });
    // The box `b` got 4000 MB, and `a` went down to 1000 MB, after the copy. The parent does not know it.
    const first = shares.report({ ...report("a", "a-1", null, 1000), number: { epoch: 5, seq: 90, store: "s1" } }, 10);
    expect(first).toMatchObject({ verdict: "ahead", order: { kind: "shrink", limitMb: 0, number: { store: "s2" } } });
    expect(shares.report(report("a", "a-1", first.order, 500), 11).verdict).toBe("shrinking");
    // `a` told its limit. `b` still counts 4000 MB, so the 6000 MB of `a` fit.
    expect(boxOf(shares, "a")).toMatchObject({ targetMb: 6000, countedMb: 6000 });
    expect(boxOf(shares, "b")).toMatchObject({ targetMb: 0, countedMb: 4000, regainMb: 1000 });
    const second = shares.report({ ...report("b", "b-1", null, 4000), number: { epoch: 5, seq: 91, store: "s1" } }, 12);
    shares.report(report("b", "b-1", second.order, 3500), 13);
    expect(boxOf(shares, "b")).toMatchObject({ targetMb: 1000, countedMb: 3500 });
    expect(boxOf(shares, "b")?.regainMb).toBeUndefined();
    shares.report(report("b", "b-1", shares.order("b"), 1000), 14);
    expect(shares.view()).toMatchObject({ countedMb: 7000, freeMb: 3000 });
  });

  it("refuses a change of a box that did not get its limit back, and tells the cause", () => {
    const shares = restored();
    const reason = "the store of the host is a restored one, and a did not get its limit back yet";
    expect(shares.limit("a", 100)).toEqual({ ok: false, reason });
    expect(shares.move("a", "b", 100, 1)).toEqual({ ok: false, reason });
  });

  it("ends a move of the copy: the room goes to its second box", () => {
    const before = new RoomShares({ memoryMb: 10_000, epoch: 5, store: "s1", state: { ...settled().state(), store: "s1" } });
    expect(before.move("a", "b", 2000, 5)).toEqual({ ok: true });
    const shares = new RoomShares({ memoryMb: 10_000, epoch: 2, store: "s2", state: before.state() });
    expect(shares.state().moves).toEqual([]);
    expect([boxOf(shares, "a")?.regainMb, boxOf(shares, "b")?.regainMb]).toEqual([4000, 3000]);
  });

  it("changes nothing for the same store, and for a state of a version before the ids", () => {
    const state = settled().state();
    expect(new RoomShares({ memoryMb: 10_000, epoch: 2, store: "s1", state }).state()).toEqual({ ...state, store: "s1" });
    expect(new RoomShares({ memoryMb: 10_000, epoch: 2, store: "s1", state: { ...state, store: "s1" } }).state()).toEqual({ ...state, store: "s1" });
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

describe("the refusals of the two sides", () => {
  it.each([
    ["the memory of the host", () => new RoomShares({ memoryMb: -1, epoch: 1 }), "The memory of the host must be a number of 0 or more"],
    ["a box with no name", () => settled().expect("  ", 1), "A box needs a name"],
    ["the size of a box", () => settled().expect("c", Number.NaN), "The size of a box must be a number of MB of 0 or more"],
    ["the limit of a box", () => settled().limit("a", -1), "The limit of a box must be a number of MB of 0 or more"],
    ["a move of nothing", () => settled().move("a", "b", 0, 1), "A move needs an amount of MB above 0"],
    ["a move of a wrong amount", () => settled().move("a", "b", Number.NaN, 1), "A move needs an amount of MB above 0"],
    ["the number of a report", () => settled().report({ ...report("a", "a-1", null, 0), number: { epoch: 1, seq: -1 } }, 1), "The number of a report has an epoch and a sequence of 0 or more"],
    ["the limit of a report", () => settled().report(report("a", "a-1", null, Number.POSITIVE_INFINITY), 1), "The limit of a report must be a number of MB of 0 or more"],
    ["a room with no parent", () => attachedRoom(" ", "a", "a-1", 0), "A room needs the name of its parent, of its box and of its attach"],
    ["a room with no box", () => attachedRoom("host", " ", "a-1", 0), "A room needs the name of its parent, of its box and of its attach"],
    ["a room with no attach", () => attachedRoom("host", "a", "", 0), "A room needs the name of its parent, of its box and of its attach"],
    ["the held memory", () => attachedRoom("host", "a", "a-1", -1), "The held memory of a box must be a number of 0 or more"],
    ["the number of an order", () => applyRoomOrder(attachedRoom("host", "a", "a-1", 0), { box: "a", attach: "a-1", number: { epoch: -1, seq: 1 }, kind: "grow", limitMb: 1 }, 0), "The number of an order has an epoch and a sequence of 0 or more"],
    ["the limit of an order", () => applyRoomOrder(attachedRoom("host", "a", "a-1", 0), { box: "a", attach: "a-1", number: { epoch: 1, seq: 1 }, kind: "grow", limitMb: -1 }, 0), "The limit of an order must be a number of MB of 0 or more"],
  ])("throws for %s", (_name, call, message) => {
    expect(call).toThrow(new RangeError(message));
  });

  it("names the cause of a refused change, and changes nothing", () => {
    const shares = settled();
    const before = shares.view();
    const none = { ok: false, reason: "no box has the name c" };
    expect(shares.limit("c", 1)).toEqual(none);
    expect(shares.stopped("c")).toEqual(none);
    expect(shares.started("c")).toEqual(none);
    expect(shares.move("c", "a", 1, 1)).toEqual(none);
    expect(shares.cancelMove("a")).toEqual({ ok: false, reason: "no move takes room from a" });
    expect(shares.limit("a", 6001)).toEqual({ ok: false, reason: "the size of a is 6000 MB" });
    expect(shares.expect("a", 5999)).toEqual({ ok: false, reason: "the limit of a is 6000 MB, above the new size" });
    expect(shares.order("c")).toBeNull();
    expect(shares.view()).toEqual(before);
  });

  it("refuses a grow that does not fit in the free memory of the host", () => {
    const shares = settled();
    shares.limit("a", 2000);
    shares.report(report("a", "a-1", shares.order("a"), 2000), 4);
    expect(shares.expect("c", 4000)).toEqual({ ok: true });
    expect(shares.limit("a", 6000)).toEqual({ ok: false, reason: "the host has 3000 MB free, and the change needs 4000 MB" });
    expect(shares.limit("a", 5000)).toEqual({ ok: true });
    expect(shares.view()).toMatchObject({ countedMb: 10_000, freeMb: 0 });
  });

  it("does not apply the order of another box", () => {
    const room = attachedRoom("host", "a", "a-1", 100);
    expect(applyRoomOrder(room, { box: "b", attach: "a-1", number: { epoch: 1, seq: 1 }, kind: "grow", limitMb: 900 }, 100)).toEqual({ state: room, verdict: "other" });
  });
});

describe("the state of a share", () => {
  it("changes the size of a box, also down to its limit", () => {
    const shares = settled();
    expect(shares.expect("b", 1000)).toEqual({ ok: true });
    expect(boxOf(shares, "b")).toMatchObject({ sizeMb: 1000, targetMb: 1000, countedMb: 1000, attach: "b-1" });
    expect(shares.expect("a", 9000)).toEqual({ ok: true });
    expect(boxOf(shares, "a")).toMatchObject({ sizeMb: 9000, countedMb: 6000 });
  });

  it("starts a box with no order, and keeps the state across a restart of the parent", () => {
    const shares = new RoomShares({ memoryMb: 10_000, epoch: 1 });
    expect(shares.state()).toEqual({ last: null, boxes: [], moves: [] });
    shares.expect("a", 6000);
    expect(shares.state().boxes).toEqual([{ box: "a", sizeMb: 6000, attach: null, pastAttaches: [], number: null, kind: "grow", targetMb: 6000, countedMb: 6000, answered: false, stoppedMb: null, heardAt: null }]);
    expect(shares.order("a")).toBeNull();
    // A new limit before the first report has a number and no life of the box, so there is no order to send.
    shares.limit("a", 5000);
    expect(shares.order("a")).toBeNull();
    const moving = settled();
    moving.move("a", "b", 2000, 10);
    expect(new RoomShares({ memoryMb: 10_000, epoch: 2, state: moving.state() }).view()).toEqual(moving.view());
  });

  it("names an order a shrink while the count is above its limit", () => {
    const shares = settled();
    shares.limit("a", 6000);
    expect(shares.order("a")?.kind).toBe("grow");
    shares.limit("a", 2000);
    // The limit goes up again, and the leases of the box can still hold 6000 MB.
    shares.limit("a", 3000);
    expect(shares.order("a")).toMatchObject({ kind: "shrink", limitMb: 3000 });
    shares.stopped("b");
    shares.limit("b", 500);
    expect(boxOf(shares, "b")).toMatchObject({ kind: "shrink", countedMb: 0, stoppedMb: 1000 });
  });

  it("counts nothing for a stopped box, and hears no late report of it", () => {
    const shares = settled();
    expect(shares.started("a")).toEqual({ ok: true });
    expect(boxOf(shares, "a")?.countedMb).toBe(6000);
    shares.stopped("a");
    expect(shares.stopped("a")).toEqual({ ok: true });
    expect(boxOf(shares, "a")).toMatchObject({ countedMb: 0, stoppedMb: 6000 });
    expect(shares.order("a")).toBeNull();
    expect(shares.report(report("a", "a-1", null, 6000), 5)).toEqual({ box: "a", verdict: "stopped", order: null, moved: [] });
    expect(shares.report(report("c", "c-1", null, 0), 5)).toEqual({ box: "c", verdict: "unknown", order: null, moved: [] });
    expect(shares.view().countedMb).toBe(1000);
    // A limit of a stopped box counts at its next start: the larger of its old count and its new limit.
    expect(shares.limit("a", 2000)).toEqual({ ok: true });
    expect(shares.view().countedMb).toBe(1000);
    expect(shares.started("a")).toEqual({ ok: true });
    expect(boxOf(shares, "a")).toMatchObject({ targetMb: 2000, countedMb: 6000, stoppedMb: null });
  });

  it("counts the larger limit of a box that is ahead, and keeps the time of each report", () => {
    const shares = settled();
    const old = shares.order("b");
    shares.limit("b", 900);
    expect(shares.report(report("b", "b-1", old, 1000), 77)).toEqual({ box: "b", verdict: "behind", order: shares.order("b"), moved: [] });
    expect(boxOf(shares, "b")?.heardAt).toBe(77);
    const ahead: RoomOrder = { box: "b", attach: "b-1", number: { epoch: 4, seq: 2 }, kind: "grow", limitMb: 3000 };
    shares.report(report("b", "b-1", ahead, 3000), 78);
    expect(boxOf(shares, "b")).toMatchObject({ countedMb: 3000, targetMb: 900, heardAt: 78 });
  });

  it("sends the same order again for a report with no number and for a late report", () => {
    const shares = settled();
    const order = shares.order("a");
    // The order did not arrive: the box reports with no number again. The parent makes no new number for it.
    expect(shares.report(report("a", "a-1", null, 0), 5)).toEqual({ box: "a", verdict: "behind", order, moved: [] });
    const first = shares.order("b");
    shares.limit("b", 900);
    shares.report(report("b", "b-1", shares.order("b"), 900), 6);
    // The box has the last order, and an older report comes late.
    expect(shares.report(report("b", "b-1", first, 1000), 7)).toEqual({ box: "b", verdict: "behind", order: shares.order("b"), moved: [] });
    expect(boxOf(shares, "b")).toMatchObject({ countedMb: 900, answered: true });
  });

  it("keeps the last 32 lives of a box, and no empty first life", () => {
    const shares = settled();
    expect(boxOf(shares, "a")?.pastAttaches).toEqual([]);
    for (let life = 2; life <= 40; life++) shares.report(report("a", `a-${life}`, null, 0), life);
    expect(boxOf(shares, "a")?.pastAttaches).toEqual(Array.from({ length: 32 }, (_, index) => `a-${index + 8}`));
  });
});

describe("two moves at the same time", () => {
  /** A parent with four boxes of 2000 MB. Each box has a limit of 1000 MB. */
  function four(): RoomShares {
    const shares = new RoomShares({ memoryMb: 8000, epoch: 1 });
    for (const box of ["a", "b", "c", "d"]) {
      shares.expect(box, 2000);
      shares.report(report(box, box, null, 0), 1);
      shares.limit(box, 1000);
      shares.report(report(box, box, shares.order(box), 1000), 2);
    }
    return shares;
  }

  it("cancels only the named move, and refuses a second move of a box", () => {
    const shares = four();
    expect(shares.move("a", "b", 1000, 3)).toEqual({ ok: true });
    expect(shares.move("c", "d", 500, 4)).toEqual({ ok: true });
    const busy = { ok: false, reason: "one of the boxes is in a move at this time" };
    expect(shares.move("a", "c", 1, 5)).toEqual(busy);
    const other = four();
    other.move("a", "b", 100, 3);
    expect(other.move("b", "c", 1, 5)).toEqual(busy);
    expect(other.move("c", "b", 1, 5)).toEqual(busy);
    expect(other.limit("b", 900)).toEqual({ ok: false, reason: "a move of room changes b at this time" });
    expect(other.limit("c", 900)).toEqual({ ok: true });
    expect(shares.cancelMove("c")).toEqual({ ok: true });
    expect(shares.view().moves).toMatchObject([{ from: "a", to: "b", mb: 1000, phase: "shrink" }]);
    expect(boxOf(shares, "c")?.targetMb).toBe(1000);
    expect(boxOf(shares, "a")?.targetMb).toBe(0);
  });

  it("grows the second box at once when the host stopped the first one", () => {
    const shares = four();
    shares.stopped("a");
    expect(shares.move("a", "b", 600, 3)).toEqual({ ok: true });
    expect(shares.order("b")).toMatchObject({ kind: "grow", limitMb: 1600 });
    expect(shares.view().moves).toMatchObject([{ phase: "grow" }]);
  });

  it("does not end a move before the second box reports the order", () => {
    const shares = four();
    shares.move("a", "b", 600, 3);
    shares.report(report("a", "a", shares.order("a"), 400), 4);
    // A report of a box that is not in the move changes nothing in it.
    expect(shares.report(report("c", "c", shares.order("c"), 1000), 5).moved).toEqual([]);
    expect(shares.view().moves).toMatchObject([{ from: "a", to: "b", phase: "grow" }]);
    expect(shares.report(report("b", "b", shares.order("b"), 1600), 6).moved).toHaveLength(1);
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

  it("counts an inner lease in the hold of its outer lease also after a restart", () => {
    const store = new Store(":memory:");
    let next = 0;
    const box = (): Broker => new Broker({ now: () => 1000, newId: () => `l${++next}`, isAlive: () => true, reserveMb: 0, epoch: 1 });
    const machine: Capacity = { totalMb: 64_000, availableMb: 64_000, pools: {} };
    const first = box();
    const outer = first.request({ holder: "h", job: "outer", amounts: { memory: 400 }, pid: 10 });
    first.tick(machine);
    first.request({ holder: "h", job: "inner", amounts: { memory: 300 }, pid: 10, parent: outer.id });
    first.tick(machine);
    expect(first.roomHeldMb()).toBe(400);
    for (const lease of first.leases()) store.saveLease(lease);
    const second = box();
    second.restore(store.activeLeases());
    expect(second.leases()).toEqual(first.leases());
    expect(second.roomHeldMb()).toBe(400);
    store.close();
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
