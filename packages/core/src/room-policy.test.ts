import { seedOf } from "@mark1russell7/rigor-generators";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { applyRoomOrder, attachedRoom, roomReport, settleRoom } from "./room-grant.ts";
import { fairLimits, WANT_STEP_MB } from "./room-policy.ts";
import { RoomShares } from "./room-shares.ts";

// The policy `fair` of a host: the division alone, and then the limits that the shares give after the reports.

const box = (name: string, sizeMb: number, wantMb: number) => ({ box: name, sizeMb, wantMb });

describe("the fair division of the memory", () => {
  it("gives each box its floor, and the rest in equal parts to the boxes that want more", () => {
    expect(fairLimits(9000, 1000, [box("a", 9000, 0), box("b", 9000, 9000), box("c", 9000, 9000)])).toEqual([1000, 4000, 4000]);
    // A box that wants less leaves its part to the other ones.
    expect(fairLimits(9000, 0, [box("a", 9000, 640), box("b", 9000, 9000)])).toEqual([640, 8360]);
    // A size is a hard limit, and the free rest stays at the host.
    expect(fairLimits(9000, 500, [box("a", 2000, 9000), box("b", 300, 0)])).toEqual([2000, 300]);
    expect(fairLimits(0, 500, [box("a", 2000, 9000)])).toEqual([0]);
  });

  it("gives one box the memory of its first lease when the equal parts are too small for all", () => {
    const waits = (name: string, needMb: number, waitedMs: number, sizeMb = 10_000) => ({ ...box(name, sizeMb, needMb), first: { needMb, waitedMs } });
    // The lease of `b` waited the longest. Without this rule, each box gets 5,000 MB and no job starts.
    expect(fairLimits(10_000, 0, [waits("a", 6000, 10), waits("b", 6000, 20)])).toEqual([4000, 6000]);
    expect(fairLimits(10_000, 1000, [waits("a", 9000, 30), waits("b", 9000, 20)])).toEqual([9000, 1000]);
    // A lease that fits in the equal part, or that can never fit, changes nothing.
    expect(fairLimits(10_000, 0, [waits("a", 4992, 99), waits("b", 6000, 1)])).toEqual([4000, 6000]);
    expect(fairLimits(10_000, 0, [waits("a", 6000, 99, 5500), waits("b", 11_000, 99)])).toEqual([5000, 5000]);
  });

  it("holds the sum, the sizes and the floors, and no box can get more without a smaller box", () => {
    const boxes = fc.array(fc.record({ box: fc.constant("x"), sizeMb: fc.nat(20_000), wantMb: fc.nat(40_000) }), { maxLength: 6 });
    fc.assert(
      fc.property(fc.nat(30_000), fc.nat(3000), boxes, (memoryMb, floorMb, all) => {
        const limits = fairLimits(memoryMb, floorMb, all);
        const sum = limits.reduce((total, limit) => total + limit, 0);
        expect(sum).toBeLessThanOrEqual(memoryMb);
        const floors = all.map((each) => Math.min(floorMb, each.sizeMb));
        const fits = floors.reduce((total, floor) => total + floor, 0) <= memoryMb;
        const extras = limits.map((limit, index) => limit - (floors[index] as number));
        for (const [index, each] of all.entries()) {
          const limit = limits[index] as number;
          expect(limit).toBeLessThanOrEqual(each.sizeMb);
          if (!fits) continue;
          expect(limit).toBeGreaterThanOrEqual(floors[index] as number);
          const wish = Math.max(floors[index] as number, Math.min(each.sizeMb, each.wantMb));
          // A box below its wish has the largest extra part, to the rounding of one MB for each box, and the memory is used.
          if (limit < wish) {
            expect(Math.max(...extras) - (extras[index] as number)).toBeLessThanOrEqual(all.length);
            expect(memoryMb - sum).toBeLessThanOrEqual(all.length);
          }
        }
      }),
      { seed: seedOf("headroom/room-policy"), numRuns: 300 },
    );
  });
});

describe("the policy in the shares of a host", () => {
  /** A host of 10,000 MB with two boxes that start at 5,000 MB and can grow to 10,000 MB. */
  const made = () => {
    const shares = new RoomShares({ memoryMb: 10_000, epoch: 1 });
    for (const name of ["a", "b"]) for (const size of [5000, 10_000]) expect(shares.expect(name, size).ok).toBe(true);
    // A box that did each order, with its held and its wanted memory.
    const hear = (name: string, heldMb: number, wantMb: number | undefined, now = 1) => {
      const { order } = shares.report({ ...roomReport(attachedRoom("host", name, `${name}-1`, heldMb), heldMb), wantMb }, now);
      if (order === null) return shares.report({ box: name, attach: `${name}-1`, kind: "settled", number: shares.order(name)?.number ?? null, limitMb: Math.max(heldMb, shares.order(name)?.limitMb ?? 0), heldMb, wantMb }, now);
      return shares.report({ box: name, attach: `${name}-1`, kind: "settled", number: order.number, limitMb: Math.max(heldMb, order.limitMb), heldMb, wantMb }, now);
    };
    const limits = () => Object.fromEntries(shares.view().boxes.map((share) => [share.box, share.targetMb]));
    return { shares, hear, limits };
  };

  it("grows a box only after the report of the shrink of the other one", () => {
    const { shares, hear, limits } = made();
    hear("a", 0, 0);
    hear("b", 0, 0);
    expect(limits()).toEqual({ a: 5000, b: 5000 });
    expect(shares.setPolicy({ kind: "fair", floorMb: 1000 })).toEqual({ ok: true });
    // `a` holds 4,000 MB and wants no more, so its limit comes down to its wish. `b` wants all.
    hear("b", 0, 10_000);
    expect(limits()).toMatchObject({ a: 1000, b: 5000 });
    expect(shares.view().countedMb).toBe(10_000);
    hear("a", 4000, 4000);
    hear("b", 0, 10_000);
    hear("a", 4000, 4000);
    hear("b", 0, 10_000);
    expect(limits()).toEqual({ a: 4032, b: 5968 });
    expect(4032 % WANT_STEP_MB).toBe(0);
    expect(shares.view().countedMb).toBeLessThanOrEqual(10_000);
  });

  it("does not change a box with no wish, and keeps the memory of a stopped box for its next start", () => {
    const { shares, hear, limits } = made();
    hear("a", 0, undefined);
    hear("b", 0, 0);
    shares.setPolicy({ kind: "fair", floorMb: 0 });
    hear("b", 0, 10_000);
    expect(limits()).toEqual({ a: 5000, b: 5000 });
    expect(shares.stopped("a")).toEqual({ ok: true });
    hear("b", 0, 10_000);
    expect(limits()).toEqual({ a: 5000, b: 5000 });
    expect(shares.started("a")).toEqual({ ok: true });
  });

  it("gives each of two large leases its start, one after the other", () => {
    const { shares } = made();
    shares.setPolicy({ kind: "fair", floorMb: 0 });
    const names = ["a", "b"] as const;
    const jobs = { a: { heldMb: 0, left: 3 }, b: { heldMb: 0, left: 3 } };
    const rooms = { a: attachedRoom("host", "a", "a-1", 0), b: attachedRoom("host", "b", "b-1", 0) };
    for (let round = 0; round < 20; round += 1) {
      for (const name of names) {
        const job = jobs[name];
        if (job.heldMb > 0 && (job.left -= 1) === 0) job.heldMb = 0;
        if (job.heldMb === 0 && job.left > 0 && rooms[name].targetMb >= 6000) job.heldMb = 6000;
        const waits = job.heldMb === 0 && job.left > 0;
        const wish = { wantMb: job.left > 0 ? 6000 : 0, ...(waits ? { first: { needMb: 6000, waitedMs: round } } : {}) };
        rooms[name] = settleRoom(rooms[name], job.heldMb);
        const { order } = shares.report(roomReport(rooms[name], job.heldMb, wish), round);
        if (order !== null) rooms[name] = applyRoomOrder(rooms[name], order, job.heldMb).state;
        expect(rooms.a.limitMb + rooms.b.limitMb).toBeLessThanOrEqual(10_000);
      }
    }
    expect([jobs.a.left, jobs.b.left]).toEqual([0, 0]);
  });

  it("brings a host back under its memory after the memory got smaller", () => {
    const { shares, hear } = made();
    hear("a", 0, 0);
    hear("b", 0, 0);
    const smaller = new RoomShares({ memoryMb: 8000, epoch: 1, state: { ...shares.state(), policy: { kind: "fair", floorMb: 1000 } } });
    const settled = (name: string) => smaller.report({ box: name, attach: `${name}-1`, kind: "settled", number: smaller.order(name)?.number ?? null, limitMb: smaller.order(name)?.limitMb ?? 0, heldMb: 0, wantMb: 0 }, 2);
    for (const name of ["a", "b", "a", "b"]) settled(name);
    expect(smaller.view()).toMatchObject({ countedMb: 2000, freeMb: 6000 });
  });

  it("refuses a limit and a move by hand until the policy goes, and keeps the policy in the state", () => {
    const { shares, hear } = made();
    hear("a", 0, 0);
    shares.setPolicy({ kind: "fair", floorMb: 500 });
    const reason = "the policy of the host sets the limits";
    expect([shares.limit("a", 100), shares.move("a", "b", 100, 1)]).toEqual([
      { ok: false, reason },
      { ok: false, reason },
    ]);
    expect(new RoomShares({ memoryMb: 10_000, epoch: 2, state: shares.state() }).view().policy).toEqual({ kind: "fair", floorMb: 500 });
    shares.setPolicy(null);
    expect(shares.view().policy).toBeUndefined();
    expect(shares.limit("a", 100)).toEqual({ ok: true });
    expect(() => shares.setPolicy({ kind: "fair", floorMb: -1 })).toThrow("The floor of the policy must be a number of MB of 0 or more");
  });
});
