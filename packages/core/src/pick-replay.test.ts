import { describe, expect, it } from "vitest";
import { Broker, type Capacity, type Lease } from "./broker.ts";
import { comparePicks, recordedPicks, replayPicks, type LeasePick } from "./pick-replay.ts";
import { HOLDS_POLICY } from "./pool.ts";
import { poolReplay, REPLAY_TICK_MS, type PoolLease, type PoolMemorySample, type PoolReplayOptions, type PoolReplayRun } from "./pool-replay.ts";

const MINUTE = 60_000;
const START = Date.UTC(2026, 0, 5, 8);
const STOP = START + 60 * MINUTE;

const pick = (id: string, requested: number, picked: number | null): LeasePick => ({ id, requestedAt: START + requested * MINUTE, pickedAt: picked === null ? null : START + picked * MINUTE });

/** A lease of the history, with its times in minutes after the start. */
const lease = (id: string, requested: number, granted: number, ended: number, priority = 0): PoolLease => ({
  id,
  job: id,
  kind: null,
  amountMb: 4000,
  peakMb: 2900,
  priority,
  loanMs: null,
  requestedAt: START + requested * MINUTE,
  grantedAt: START + granted * MINUTE,
  endedAt: START + ended * MINUTE,
});

// The computer has room for one of these leases at a time. Thus each pick of the queue changes the later picks.
const leases = [lease("a", 0, 0, 10), lease("b", 1, 10, 20), lease("c", 2, 20, 30), lease("d", 3, 30, 40)];
const memory: PoolMemorySample[] = Array.from({ length: 60 }, (_, minute) => ({ at: START + minute * MINUTE, totalMb: 8192, availableMb: minute < 40 ? 4192 : 7092 }));

const replay = (options: Partial<PoolReplayOptions> = {}): PoolReplayRun => poolReplay(leases, memory, { policy: HOLDS_POLICY, ramp: 0, reserveMb: 1024, folds: [START, STOP], drainMs: 30 * MINUTE, ...options });

/** A queue with a fault: it gives the room to the lease `c` and never starts it. Thus `d` waits for that room with no end. */
class StarvingBroker extends Broker {
  override tick(capacity: Capacity): Lease[] {
    return super.tick(capacity).filter((changed) => changed.id !== "c");
  }
}

describe("the comparison of the picks of two queues", () => {
  it("puts each lease in one count, with the waits and the first difference", () => {
    const before = [pick("same", 0, 1), pick("later", 0, 2), pick("earlier", 0, 9), pick("lost", 0, 5), pick("gained", 0, null), pick("neither", 0, null)];
    const after = [pick("same", 0, 1.2), pick("later", 0, 6), pick("earlier", 0, 3), pick("gained", 0, 8), pick("neither", 0, null)];
    expect(comparePicks(before, after)).toEqual({
      leases: 6,
      same: 1,
      earlier: 1,
      later: 1,
      lost: 1,
      gained: 1,
      neither: 1,
      waited: 6,
      toleranceMs: REPLAY_TICK_MS,
      before: { totalMs: 12 * MINUTE, p50Ms: 2 * MINUTE, p90Ms: expect.closeTo(7.6 * MINUTE, 3) },
      after: { totalMs: expect.closeTo(10.2 * MINUTE, 3), p50Ms: 3 * MINUTE, p90Ms: expect.closeTo(5.4 * MINUTE, 3) },
      mostLaterMs: 4 * MINUTE,
      mostEarlierMs: 6 * MINUTE,
      first: { id: "later", beforeAt: START + 2 * MINUTE, afterAt: START + 6 * MINUTE },
      passed: false,
    });
  });

  it("has a tolerance, and no read for an empty history", () => {
    const before = [pick("a", 0, 1)];
    const after = [pick("a", 0, 1.2)];
    // With no wait, the history tests no pick. A lost lease fails the gate in each history.
    expect(comparePicks([pick("a", 0, 0)], [pick("a", 0, 0)])).toMatchObject({ leases: 1, same: 1, waited: 0, passed: null });
    expect(comparePicks([pick("a", 0, 0)], [])).toMatchObject({ lost: 1, passed: false });
    expect(comparePicks(before, after)).toMatchObject({ same: 1, first: null, passed: true });
    expect(comparePicks(before, after, { toleranceMs: 0 })).toMatchObject({ same: 0, later: 1, passed: true });
    expect(comparePicks([], [])).toMatchObject({ leases: 0, before: null, after: null, passed: null });
    expect(() => comparePicks([], [], { toleranceMs: -1 })).toThrow(RangeError);
  });

  it("finds no difference between the history and the replay of a queue with the same rules", () => {
    const real = recordedPicks(leases, START, STOP);
    expect(real.map((each) => each.id)).toEqual(["a", "b", "c", "d"]);
    expect(recordedPicks(leases, START + MINUTE, START + 3 * MINUTE).map((each) => each.id)).toEqual(["b", "c"]);
    // Each pick comes at the first tick after the end of the job before it, so the third pick is 2 ticks late.
    expect(comparePicks(real, replayPicks(leases, replay()), { toleranceMs: MINUTE })).toMatchObject({ leases: 4, same: 4, waited: 3, first: null, passed: true });
  });

  it("finds the first different pick of a queue with another order", () => {
    const before = replayPicks(leases, replay());
    // The second queue gives the lease `d` the highest priority, so `d` goes before `b`.
    const run = replay({
      makeBroker: (options) => {
        const broker = new Broker(options);
        const request = broker.request.bind(broker);
        broker.request = (input, ...others) => request(input.job === "d" ? { ...input, priority: 100 } : input, ...others);
        return broker;
      },
    });
    const compared = comparePicks(before, replayPicks(leases, run));
    expect(compared).toMatchObject({ same: 1, earlier: 1, later: 2, lost: 0, first: { id: "b" }, passed: true });
  });

  it("fails the gate for a queue that leaves a lease with no start (the flip)", () => {
    const run = replay({ makeBroker: (options) => new StarvingBroker(options) });
    expect(comparePicks(replayPicks(leases, replay()), replayPicks(leases, run))).toMatchObject({ lost: 2, first: { id: "c", afterAt: null }, passed: false });
  });
});
