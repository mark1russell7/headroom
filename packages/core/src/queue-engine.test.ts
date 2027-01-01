import { mulberry32 } from "@mark1russell7/rigor-generators";
import { describe, expect, it } from "vitest";
import { Broker, PERSON_PRIORITY, type BrokerOptions, type Capacity, type Lease, type LeaseRequest } from "./broker.ts";
import { comparePicks, replayPicks } from "./pick-replay.ts";
import { HOLDS_POLICY, POOLED_POLICY, ratioTable } from "./pool.ts";
import { poolReplay, type PoolLease, type PoolMemorySample, type PoolReplayOptions, type PoolReplayRun } from "./pool-replay.ts";
import { defaultQueueEngine, isQueueEngine, nextPick, queueEngineOf, type EnginePick, type EngineRun, type EngineState, type EngineWaiter } from "./queue-engine.ts";
import { MEMORY } from "./types.ts";

const SECOND = 1000;
const MINUTE = 60 * SECOND;
const START = Date.UTC(2026, 0, 5, 8);
const SAME = { refused: 0, passed: 0, kept: 0 };

const waiter = (id: string, needMb: number, more: Partial<EngineWaiter> = {}): EngineWaiter => ({ id, needs: { [MEMORY]: needMb }, since: START, priority: 50, person: false, itemClass: 0, runMs: null, ...more });
const run = (id: string, backMb: number, endAt: number | null, more: Partial<EngineRun> = {}): EngineRun => ({ id, start: START - MINUTE, endAt, back: { [MEMORY]: backMb }, ...more });
const state = (more: Partial<EngineState>): EngineState => ({
  now: START,
  free: { [MEMORY]: 1000 },
  waiting: [],
  running: [],
  placeTaken: false,
  agingMs: MINUTE,
  headWaitMs: MINUTE,
  backfillMs: 10 * MINUTE,
  headWaitUnknownRunMs: 10 * MINUTE,
  ...more,
});

describe("the names of the engines", () => {
  it("gives the scheduler on Linux and the broker on each other platform, for no setting and for an unknown name", () => {
    const on = (platform: NodeJS.Platform) => [undefined, "", "other", "broker", "scheduler"].map((value) => queueEngineOf(value, platform));
    expect(on("linux")).toEqual(["scheduler", "scheduler", "scheduler", "broker", "scheduler"]);
    expect(on("win32")).toEqual(["broker", "broker", "broker", "broker", "scheduler"]);
    expect([defaultQueueEngine("linux"), defaultQueueEngine("win32"), defaultQueueEngine("darwin")]).toEqual(["scheduler", "broker", "broker"]);
    expect([isQueueEngine("scheduler"), isQueueEngine("other"), isQueueEngine(undefined)]).toEqual([true, false, false]);
  });
});

/** This function gives the id of the next pick, or `null`. */
const idOf = (at: EngineState): string | null => nextPick(at)?.id ?? null;

describe("one pick of the scheduler engine", () => {
  it("gives no lease for an empty queue, and none that does not fit", () => {
    expect(idOf(state({}))).toBeNull();
    expect(idOf(state({ waiting: [waiter("large", 1001)] }))).toBeNull();
    expect(idOf(state({ waiting: [waiter("exact", 1000)] }))).toBe("exact");
  });

  it("gives the first lease that fits, and the order of the queue breaks a tie", () => {
    expect(idOf(state({ waiting: [waiter("large", 2000), waiter("z", 500), waiter("a", 500)] }))).toBe("z");
  });

  it("puts a lease of a person first, then the class of the item, then the priority with its age", () => {
    const old = waiter("old", 600, { since: START - 30 * MINUTE });
    expect(idOf(state({ waiting: [old, waiter("high", 600, { priority: 90 })] }))).toBe("high");
    expect(idOf(state({ waiting: [old, waiter("high", 600, { priority: 70 })] }))).toBe("old");
    expect(idOf(state({ waiting: [waiter("late", 600, { priority: 1000, itemClass: 1 }), old] }))).toBe("old");
    expect(idOf(state({ waiting: [old, waiter("person", 600, { person: true, itemClass: 9 })] }))).toBe("person");
  });

  it("keeps the place of a first request after its wait, and lets a lease pass that ends before its start", () => {
    const head = waiter("head", 3000, { since: START - 2 * MINUTE });
    const running = [run("big", 3000, START + 5 * MINUTE)];
    expect(idOf(state({ running, waiting: [head, waiter("short", 500, { runMs: 4 * MINUTE })] }))).toBe("short");
    expect(idOf(state({ running, waiting: [head, waiter("long", 500, { runMs: 6 * MINUTE })] }))).toBe("long");
    expect(idOf(state({ running, waiting: [head, waiter("long", 1000, { runMs: 6 * MINUTE })] }))).toBe("long");
    expect(idOf(state({ running, waiting: [{ ...head, needs: { [MEMORY]: 3500 } }, waiter("long", 1000, { runMs: 6 * MINUTE })] }))).toBeNull();
    // Before its wait of a minute the first request keeps no place.
    expect(idOf(state({ running, waiting: [{ ...head, since: START, needs: { [MEMORY]: 3500 } }, waiter("long", 1000, { runMs: 6 * MINUTE })] }))).toBe("long");
  });

  it("uses the backfill limit when no end gives the room of the first request", () => {
    const head = waiter("head", 1500, { since: START - 2 * MINUTE });
    const ask = (runMs: number, needMb = 600, start = START - 5 * MINUTE): string | null => idOf(state({ running: [run("server", 6000, null, { start })], waiting: [head, waiter("next", needMb, { runMs })] }));
    expect([ask(10 * MINUTE), ask(11 * MINUTE)]).toEqual(["next", null]);
    // The first request waits for 500 MB of others, so a later lease can go in the cap of that room.
    expect(ask(11 * MINUTE, 500)).toBe("next");
    // A server that passed the first request took that cap.
    expect(ask(11 * MINUTE, 500, START - MINUTE)).toBeNull();
  });

  it("keeps the place of a first request behind a gate", () => {
    const head = waiter("head", 500, { since: START - 2 * MINUTE, gate: { opener: "other" } });
    const ask = (runMs: number, needMb = 800): string | null => idOf(state({ running: [run("other", 0, START + 5 * MINUTE)], waiting: [head, waiter("next", needMb, { runMs })] }));
    expect([ask(4 * MINUTE), ask(6 * MINUTE), ask(6 * MINUTE, 500)]).toEqual(["next", null, "next"]);
  });

  it("pays a free room below 0 with the first end", () => {
    const head = waiter("head", 1000, { since: START - 2 * MINUTE });
    const running = [run("first", 1000, START + MINUTE), run("second", 1000, START + 9 * MINUTE)];
    const small = (runMs: number): EngineWaiter => waiter("small", 0, { needs: { gpu: 1 }, runMs });
    // The room of the first request comes with the second end, so the lease of 8 minutes cannot delay it.
    expect(idOf(state({ free: { [MEMORY]: -500, gpu: 1 }, running, waiting: [{ ...head, needs: { [MEMORY]: 1000, gpu: 1 } }, small(8 * MINUTE)] }))).toBe("small");
    expect(idOf(state({ free: { [MEMORY]: 0, gpu: 1 }, running, waiting: [{ ...head, needs: { [MEMORY]: 1000, gpu: 1 } }, small(8 * MINUTE)] }))).toBeNull();
  });
});

describe("the loans, the reserve and the claim in one pick", () => {
  const long = run("long", 3000, null);
  const loaned = (id: string, needMb: number, more: Partial<EngineWaiter> = {}): EngineWaiter => waiter(id, needMb, { runMs: MINUTE, loanMs: MINUTE, ...more });

  it("starts a lease on a loan only when it can borrow and the long leases lend the room", () => {
    const ask = (lease: EngineWaiter, lendMb?: number): EnginePick | null => nextPick(state({ running: [long], waiting: [lease], ...(lendMb === undefined ? {} : { lendable: { [MEMORY]: lendMb } }) }));
    expect(ask(loaned("fits", 1000), 500)).toEqual({ id: "fits", loan: false });
    expect(ask(loaned("short", 1500), 500)).toEqual({ id: "short", loan: true });
    expect([ask(loaned("large", 1501), 500), ask(loaned("none", 1500)), ask(waiter("whole", 1500), 500)]).toEqual([null, null, null]);
  });

  it("gives no loan that delays the first request, and none behind a gate of the host", () => {
    const head = waiter("head", 2000, { since: START - 2 * MINUTE });
    const running = [run("big", 3000, START + 5 * MINUTE)];
    const ask = (loanMs: number): EnginePick | null => nextPick(state({ running, lendable: { [MEMORY]: 2000 }, waiting: [head, loaned("next", 2500, { runMs: loanMs, loanMs })] }));
    expect([ask(4 * MINUTE), ask(6 * MINUTE)]).toEqual([{ id: "next", loan: true }, null]);
    expect(nextPick(state({ running, lendable: { [MEMORY]: 2000 }, waiting: [loaned("gated", 2500, { gate: { opener: "big" } })] }))).toBeNull();
  });

  it("pays a free room below 0 from the room to lend and from the reserve", () => {
    const ask = (lease: EngineWaiter): EnginePick | null => nextPick(state({ free: { [MEMORY]: -300 }, lendable: { [MEMORY]: 1000 }, running: [long], waiting: [lease] }));
    expect([ask(loaned("loan", 700)), ask(loaned("loan", 701))]).toEqual([{ id: "loan", loan: true }, null]);
    const forced = (needMb: number): EngineWaiter => waiter("force", needMb, { reserve: { [MEMORY]: 1000 } });
    expect([ask(forced(700)), ask(forced(701))]).toEqual([{ id: "force", loan: false }, null]);
  });

  it("starts a lease whose needs fit below its claim, and keeps the claim of a first request that waits", () => {
    expect(nextPick(state({ waiting: [waiter("grows", 900, { claim: { [MEMORY]: 9000 } })] }))).toEqual({ id: "grows", loan: false });
    const head = (claimMb: number): EngineWaiter => waiter("head", 1100, { since: START - 2 * MINUTE, claim: { [MEMORY]: claimMb } });
    const ask = (claimMb: number): string | null => idOf(state({ running: [run("big", 1000, START + 5 * MINUTE)], waiting: [head(claimMb), waiter("next", 500, { runMs: 6 * MINUTE })] }));
    expect([ask(1500), ask(1501)]).toEqual(["next", null]);
  });

  it("starts no later lease in the room of a lease that this tick granted", () => {
    const granted = run("now", 4200, START + 3 * MINUTE, { start: START, place: { since: START - MINUTE, priority: 50, person: false, itemClass: 2, runMs: 3 * MINUTE } });
    const waiting = [waiter("head", 7000, { since: START - 20 * MINUTE }), waiter("small", 100, { runMs: MINUTE })];
    expect(idOf(state({ free: { [MEMORY]: 73 }, running: [granted], waiting }))).toBeNull();
    expect(idOf(state({ free: { [MEMORY]: 100 }, running: [granted], waiting }))).toBe("small");
  });
});

/** One request of a history, with its times. */
interface Step {
  readonly at: number;
  readonly runMs: number;
  readonly request: LeaseRequest;
  readonly known: number | null;
}

/** The rows that two brokers must have the same. */
const rowOf = ({ id, state: at, grantedAt, endedAt, loan }: Lease): unknown => [id, at, grantedAt, endedAt, loan ?? null];

/** The history of one seed: priorities, persons, items, slots, inner leases, loans, earlier waits, and known and unknown runs. `forced` also gives forced leases. */
function historyOf(seed: number, forced: boolean, count = 60): { readonly steps: Step[]; readonly loadMb: (at: number) => number } {
  const random = mulberry32(seed);
  const pick = <T>(values: readonly T[]): T => values[Math.floor(random() * values.length)] as T;
  const steps = Array.from({ length: count }, (_, index): Step => {
    const runMs = Math.ceil(random() * 12 * 60) * SECOND;
    const amountMb = 100 * (1 + Math.floor(random() ** 2 * 70));
    return {
      at: START + Math.floor(random() * 90 * 60) * SECOND,
      runMs,
      known: pick([null, runMs, runMs, runMs * 2, runMs / 2, Number.POSITIVE_INFINITY]),
      request: {
        holder: pick(["one", "two", "three"]),
        job: pick(["build", "test", "bench", "serve"]),
        amounts: { [MEMORY]: amountMb, ...(random() < 0.2 ? { gpu: 1 } : {}), ...(random() < 0.1 ? { lock: 1 } : {}) },
        priority: random() < 0.05 ? PERSON_PRIORITY : pick([10, 50, 50, 50, 90, 99]),
        ...(random() < 0.15 ? { loanMs: 5 * MINUTE } : {}),
        ...(index > 5 && random() < 0.1 ? { parent: `l${1 + Math.floor(random() * index)}` } : {}),
        ...(random() < 0.1 && forced ? { force: true } : {}),
        ...(random() < 0.1 ? { waitedMs: Math.floor(random() * 30) * MINUTE } : {}),
        ...(random() < 0.2 ? { item: pick(["work/first", "work/second"]) } : {}),
        ttlMs: 600 * MINUTE,
      },
    };
  }).sort((a, b) => a.at - b.at);
  const loads = Array.from({ length: 400 }, () => Math.floor(random() * 2500));
  return { steps, loadMb: (at) => loads[Math.floor((at - START) / (2 * MINUTE)) % loads.length] as number };
}

/** The rules of the host: two benches do not run at the same time, and at most three builds run. */
const HOST: Partial<BrokerOptions> = {
  conflict: (lease, other) => (lease.job === "bench" && other.job === "bench" ? "waits for the other bench" : null),
  groupConflict: (lease, granted) => (lease.job === "build" && granted.filter((each) => each.job === "build").length >= 3 ? "waits for the builds" : null),
  itemClass: (lease) => (lease.item === undefined ? 1 : lease.item === "work/first" ? 0 : 2),
};

/** This function gives one history to a broker on a simulated clock. After each tick it gives the rows of the leases. */
function play(seed: number, options: Partial<BrokerOptions>, { forced = false, useOf = () => 0.8, before }: { readonly forced?: boolean; readonly useOf?: (ageMs: number) => number; readonly before?: (broker: Broker, at: number) => void } = {}): { readonly rows: unknown[][]; readonly broker: Broker; readonly waited: number } {
  const { steps, loadMb } = historyOf(seed, forced);
  let now = START;
  let id = 0;
  const known = new Map<string, number | null>();
  const runs = new Map<string, number>();
  const usedMb = (lease: Lease): number => (lease.state === "granted" ? (lease.amounts[MEMORY] ?? 0) * useOf(now - (lease.grantedAt ?? now)) : 0);
  const broker = new Broker({ now: () => now, newId: () => `l${(id += 1)}`, reserveMb: 1024, usedMb, runMs: (lease) => known.get(lease.id) ?? null, runLeftMs: () => null, ...HOST, ...options });
  const all = (): Lease[] => broker.leases().filter((lease) => known.has(lease.id));
  const ends = (): number[] => all().filter((lease) => lease.state === "granted").map((lease) => (lease.grantedAt ?? 0) + (runs.get(lease.id) ?? 0));
  const rows: unknown[][] = [];
  let next = 0;
  while (next < steps.length || all().some((lease) => lease.state === "granted" || lease.state === "waiting")) {
    if (now > START + 24 * 60 * MINUTE) break;
    now = Math.min(steps[next]?.at ?? Number.POSITIVE_INFINITY, now + 30 * SECOND, ...ends().filter((end) => end > now));
    for (const lease of all()) if (lease.state === "granted" && (lease.grantedAt ?? 0) + (runs.get(lease.id) ?? 0) <= now) broker.release(lease.id);
    for (; (steps[next]?.at ?? Number.POSITIVE_INFINITY) <= now; next += 1) {
      const step = steps[next] as Step;
      const lease = broker.request(step.request);
      known.set(lease.id, step.known);
      runs.set(lease.id, step.runMs);
    }
    before?.(broker, now);
    const usedNow = all().reduce((sum, lease) => sum + usedMb(lease), 0);
    const capacity: Capacity = { totalMb: 9216, availableMb: 9216 - usedNow - loadMb(now), pools: { gpu: 2 } };
    broker.tick(capacity);
    rows.push([now, ...all().map(rowOf)]);
  }
  return { rows, broker, waited: all().filter((lease) => (lease.grantedAt ?? 0) > lease.requestedAt).length };
}

/** The seeds of the histories, in groups of 10. Each group is one test, so a slow computer keeps each test in its time limit. */
const GROUPS = [0, 10, 20, 30].map((from) => ({ from: from + 1, seeds: Array.from({ length: 10 }, (_, index) => from + index + 1) }));
const SOME_SEEDS = GROUPS.slice(0, 2).flatMap((group) => group.seeds);

/** The histories on the rules of the broker. More than one test compares with them. */
const plain = new Map<number, ReturnType<typeof play>>();
function brokerPlay(seed: number): ReturnType<typeof play> {
  const kept = plain.get(seed) ?? play(seed, {});
  plain.set(seed, kept);
  return kept;
}

describe("the queue on the scheduler engine", () => {
  it.each(GROUPS)("gives equal grants for the 10 histories from seed $from, and no rule of the broker differs", ({ seeds }) => {
    let waited = 0;
    let starts = 0;
    for (const seed of seeds) {
      const real = brokerPlay(seed);
      const engine = play(seed, { queueEngine: "scheduler" });
      expect(engine.rows, `seed ${seed}`).toEqual(real.rows);
      expect(engine.broker.queueEngine(), `seed ${seed}`).toMatchObject({ engine: "scheduler", picks: "scheduler", differences: SAME, faults: 0 });
      waited += real.waited;
      starts += engine.broker.queueEngine().starts;
    }
    expect(waited).toBeGreaterThan(250);
    expect(starts).toBeGreaterThan(500);
  });

  it("fails the comparison when the engine gets another head wait", () => {
    const differs = SOME_SEEDS.filter((seed) => JSON.stringify(play(seed, { queueEngine: "scheduler", headWaitMs: 60 * MINUTE }).rows) !== JSON.stringify(brokerPlay(seed).rows));
    expect(differs.length).toBeGreaterThan(5);
  });

  it("goes back to the rules of the broker in the middle of a history, and each lease stays", () => {
    for (const seed of SOME_SEEDS.slice(0, 10)) {
      const back = play(seed, { queueEngine: "scheduler" }, { before: (broker, at) => broker.setQueueEngine(at < START + 45 * MINUTE ? "scheduler" : "broker") });
      expect(back.rows, `seed ${seed}`).toEqual(brokerPlay(seed).rows);
      expect(back.broker.queueEngine(), `seed ${seed}`).toMatchObject({ engine: "broker", picks: "broker" });
      expect(back.broker.queueEngine().starts, `seed ${seed}`).toBeGreaterThan(0);
    }
  });

  it("ends each history with forced leases, with few differences", () => {
    let differences = 0;
    for (const seed of SOME_SEEDS) {
      const real = play(seed, {}, { forced: true });
      const engine = play(seed, { queueEngine: "scheduler" }, { forced: true });
      const released = (rows: unknown[][]): number => (rows.at(-1) ?? []).filter((row) => Array.isArray(row) && row[1] === "released").length;
      expect(released(engine.rows), `seed ${seed}`).toBe(released(real.rows));
      const own = Object.values(engine.broker.queueEngine().differences).reduce((sum, count) => sum + count, 0);
      // The broker has at least one event for a history with a difference, and not more events than differences.
      const events = engine.broker.takeEngineDifferences().length;
      expect(events > 0, `seed ${seed}`).toBe(own > 0);
      expect(events, `seed ${seed}`).toBeLessThanOrEqual(own);
      expect(engine.broker.takeEngineDifferences()).toEqual([]);
      differences += own;
    }
    // A forced lease sees the reserve as free room. The cap of a first request with no expected start does not count it here.
    expect(differences).toBeLessThan(30);
  });

  /** The options of a history in which the long leases lend: a job uses 80% of its amount for 3 minutes, and then 20%. */
  const LENDS: Partial<BrokerOptions> = { longRunMs: 5 * MINUTE, loanMaxMs: 10 * MINUTE };
  const useOf = (ageMs: number): number => (ageMs < 3 * MINUTE ? 0.8 : 0.2);
  /** The options of the pooled policy, with one table of the peaks for all the kinds. */
  const peaks = ratioTable(Array.from({ length: 100 }, (_, index) => 0.3 + index / 200));
  const POOLED: Partial<BrokerOptions> = { grant: POOLED_POLICY, ratios: () => peaks };

  it.each(GROUPS)("gives each loan of the 10 histories from seed $from, with no start by the rules of the broker", ({ seeds }) => {
    let loans = 0;
    for (const seed of seeds) {
      const real = play(seed, LENDS, { useOf });
      const engine = play(seed, { ...LENDS, queueEngine: "scheduler" }, { useOf });
      expect(engine.rows, `seed ${seed}`).toEqual(real.rows);
      expect(engine.broker.queueEngine(), `seed ${seed}`).toMatchObject({ picks: "scheduler", differences: SAME, faults: 0 });
      expect(engine.broker.leaseTree().loans, `seed ${seed}`).toBe(real.broker.leaseTree().loans);
      loans += real.broker.leaseTree().loans;
    }
    expect(loans).toBeGreaterThan(10);
  });

  it.each(GROUPS)("picks under the pooled policy for the 10 histories from seed $from", ({ seeds }) => {
    let starts = 0;
    let differs = 0;
    let kept = 0;
    for (const seed of seeds) {
      const real = play(seed, POOLED);
      const engine = play(seed, { ...POOLED, queueEngine: "scheduler" });
      expect(engine.rows, `seed ${seed}`).toEqual(real.rows);
      expect(engine.broker.queueEngine(), `seed ${seed}`).toMatchObject({ engine: "scheduler", picks: "scheduler", differences: { refused: 0, passed: 0 }, faults: 0 });
      starts += engine.broker.queueEngine().starts;
      kept += engine.broker.queueEngine().differences.kept;
      if (JSON.stringify(real.rows) !== JSON.stringify(brokerPlay(seed).rows)) differs += 1;
    }
    expect(starts).toBeGreaterThan(300);
    // The two engines count a lease that the same tick granted in two ways: its growth, and its expected use. So the cap of
    // a first request with no expected start can differ. It differs for 1 start of these 40 histories, and no grant changes.
    expect(kept).toBeLessThanOrEqual(1);
    // The pooled policy gives other grants than the holds, so the histories test it.
    expect(differs).toBeGreaterThan(5);
  });
});

describe("a fault of the scheduler engine", () => {
  const broken = (): never => {
    throw new RangeError("the engine is broken");
  };

  it("starts each lease at the time of the rules of the broker when the engine throws at each pick", () => {
    for (const seed of SOME_SEEDS.slice(0, 10)) {
      const engine = play(seed, { queueEngine: "scheduler", pickNext: broken });
      expect(engine.rows, `seed ${seed}`).toEqual(brokerPlay(seed).rows);
      expect(engine.broker.queueEngine(), `seed ${seed}`).toMatchObject({ engine: "scheduler", starts: 0, differences: SAME });
      expect(engine.broker.queueEngine().faults, `seed ${seed}`).toBeGreaterThan(10);
    }
  });

  it("starts each lease at the same time when the engine throws at some picks, also in the middle of a tick", () => {
    let faults = 0;
    let starts = 0;
    for (const seed of SOME_SEEDS.slice(0, 10)) {
      let calls = 0;
      const pickNext = (state: EngineState): EnginePick | null => ((calls += 1) % 3 === 0 ? broken() : nextPick(state));
      const engine = play(seed, { queueEngine: "scheduler", pickNext });
      expect(engine.rows, `seed ${seed}`).toEqual(brokerPlay(seed).rows);
      expect(engine.broker.queueEngine().differences, `seed ${seed}`).toEqual(SAME);
      faults += engine.broker.queueEngine().faults;
      starts += engine.broker.queueEngine().starts;
    }
    expect(faults).toBeGreaterThan(100);
    expect(starts).toBeGreaterThan(100);
  });

  it("starts each lease when the engine gives no pick, and counts each one as a difference", () => {
    for (const seed of SOME_SEEDS.slice(0, 10)) {
      const engine = play(seed, { queueEngine: "scheduler", pickNext: () => null });
      expect(engine.rows, `seed ${seed}`).toEqual(brokerPlay(seed).rows);
      const { starts, differences, faults } = engine.broker.queueEngine();
      expect({ starts, faults, refused: differences.refused, passed: differences.passed }, `seed ${seed}`).toEqual({ starts: 0, faults: 0, refused: 0, passed: 0 });
      expect(differences.kept, `seed ${seed}`).toBeGreaterThan(10);
    }
  });

  it("takes a pick that is not in the queue as a fault, and tells a repeated fault", () => {
    let now = START;
    let id = 0;
    let fault = true;
    const broker = new Broker({ queueEngine: "scheduler", now: () => now, newId: () => `l${(id += 1)}`, reserveMb: 0, pickNext: (state) => (fault ? { id: "nobody", loan: false } : nextPick(state)) });
    const tick = (): string | undefined => {
      const { id: own } = broker.request({ holder: "test", job: "a", amounts: { [MEMORY]: 100 } });
      now += SECOND;
      broker.tick({ totalMb: 8192, availableMb: 8192, pools: {} });
      return broker.leases().find((each) => each.id === own)?.state;
    };
    expect([tick(), tick()]).toEqual(["granted", "granted"]);
    expect(broker.queueEngine()).toEqual({ engine: "scheduler", picks: "broker", starts: 0, differences: SAME, faults: 2 });
    const text = "Error: The scheduler engine picked nobody, and no waiting lease has this id.";
    expect(broker.takePickFaults().map((each) => [String(each.error), each.repeat])).toEqual([[text, false], [text, true]]);
    expect(broker.takePickFaults()).toEqual([]);
    // The next tick asks the engine again. A fault after it is not a repeated fault.
    fault = false;
    expect(tick()).toBe("granted");
    expect(broker.queueEngine()).toMatchObject({ picks: "scheduler", starts: 1, faults: 2 });
    fault = true;
    expect(tick()).toBe("granted");
    expect(broker.takePickFaults().map((each) => each.repeat)).toEqual([false]);
  });

  it("tells one row of faults across the ticks with no waiting lease", () => {
    let now = START;
    let id = 0;
    const broker = new Broker({ queueEngine: "scheduler", now: () => now, newId: () => `l${(id += 1)}`, reserveMb: 0, pickNext: (state) => (state.waiting.length === 0 ? null : broken()) });
    const tick = (): void => {
      now += SECOND;
      broker.tick({ totalMb: 8192, availableMb: 8192, pools: {} });
    };
    for (let round = 0; round < 3; round += 1) {
      broker.request({ holder: "test", job: "a", amounts: { [MEMORY]: 100 } });
      tick();
      tick();
    }
    expect(broker.takePickFaults().map((each) => each.repeat)).toEqual([false, true, true]);
  });

  it("names a fault of the question apart from a fault of the engine", () => {
    let now = START;
    let id = 0;
    let picks = 0;
    // The rules of a group run for the question first. Their second run is the check of the broker, and it is good.
    let calls = 0;
    const groupConflict = (): string | null => ((calls += 1) === 1 ? broken() : null);
    const broker = new Broker({ queueEngine: "scheduler", now: () => now, newId: () => `l${(id += 1)}`, reserveMb: 0, groupConflict, pickNext: (state) => ((picks += 1), nextPick(state)) });
    const lease = broker.request({ holder: "test", job: "a", amounts: { [MEMORY]: 100 } });
    now += SECOND;
    broker.tick({ totalMb: 8192, availableMb: 8192, pools: {} });
    expect(broker.leases().find((each) => each.id === lease.id)?.state).toBe("granted");
    expect(broker.takePickFaults()).toMatchObject([{ operation: "queue.ask", repeat: false }]);
    expect(picks).toBe(0);
  });
});

describe("a pick of the engine and the limits of the host", () => {
  const room: Capacity = { totalMb: 8192, availableMb: 8192, pools: {} };
  const ask = (broker: Broker, job: string, amountMb: number, more: Partial<LeaseRequest> = {}): Lease => broker.request({ holder: "test", job, amounts: { [MEMORY]: amountMb }, ...more });

  it("obeys a conflict of the host, and tells it as the reason of the wait", () => {
    let id = 0;
    const broker = new Broker({ queueEngine: "scheduler", now: () => START, newId: () => `l${(id += 1)}`, groupConflict: (_, granted) => (granted.length > 0 ? "waits for the host" : null) });
    for (const job of ["a", "b"]) ask(broker, job, 100);
    broker.tick(room);
    expect(broker.leases().map((each) => [each.id, each.state, each.reason]).sort()).toEqual([
      ["l1", "granted", null],
      ["l2", "waiting", "waits for the host"],
    ]);
  });

  it("cancels a lease above the memory, and starts an inner lease in the room of its outer lease", () => {
    let id = 0;
    const broker = new Broker({ queueEngine: "scheduler", now: () => START, newId: () => `l${(id += 1)}`, reserveMb: 1024 });
    ask(broker, "large", 9000);
    ask(broker, "outer", 7000);
    ask(broker, "inner", 1000, { parent: "l2" });
    broker.tick(room);
    expect(broker.leases().map((each) => [each.id, each.state]).sort()).toEqual([
      ["l1", "cancelled"],
      ["l2", "granted"],
      ["l3", "granted"],
    ]);
  });

  it("does not count the picks of a dry tick", () => {
    const broker = new Broker({ queueEngine: "scheduler", now: () => START });
    expect(broker.fits({ holder: "test", job: "a", amounts: { [MEMORY]: 100 } }, room)).toMatchObject({ fits: true });
    expect(broker.queueEngine().starts).toBe(0);
  });
});

describe("the replay of a history on the two engines", () => {
  const STOP = START + 120 * MINUTE;
  const lease = (id: string, requested: number, minutes: number, more: Partial<PoolLease> = {}): PoolLease => ({
    id,
    job: id,
    kind: null,
    amountMb: 3000,
    peakMb: 2900,
    priority: 0,
    loanMs: null,
    requestedAt: START + requested * MINUTE,
    grantedAt: START + requested * MINUTE,
    endedAt: START + (requested + minutes) * MINUTE,
    ...more,
  });
  const memory: PoolMemorySample[] = Array.from({ length: 120 }, (_, minute) => ({ at: START + minute * MINUTE, totalMb: 8192, availableMb: 8192 }));
  const replay = (leases: readonly PoolLease[], options: Partial<PoolReplayOptions> = {}): PoolReplayRun =>
    poolReplay(leases, memory, { policy: HOLDS_POLICY, ramp: 0, reserveMb: 1024, folds: [START, STOP], drainMs: 600 * MINUTE, ...options });
  const onEngine = (leases: readonly PoolLease[]): PoolReplayRun => replay(leases, { makeBroker: (own) => new Broker({ ...own, queueEngine: "scheduler" }) });

  it("gives the same picks, with inner leases", () => {
    for (let seed = 1; seed <= 20; seed += 1) {
      const random = mulberry32(seed);
      const leases = Array.from({ length: 40 }, (_, index) => {
        const amountMb = 500 + Math.floor(random() * 6000);
        const minutes = 1 + Math.floor(random() * 10);
        const parent = index > 0 && random() < 0.1 ? { parent: `l${index - 1}` } : {};
        return lease(`l${index}`, Math.floor(random() * 100), minutes, { amountMb, peakMb: amountMb, priority: Math.floor(random() * 100), runMs: random() < 0.3 ? null : minutes * MINUTE, ...parent });
      });
      const compared = comparePicks(replayPicks(leases, replay(leases)), replayPicks(leases, onEngine(leases)), { toleranceMs: 0 });
      expect(compared, `seed ${seed}`).toMatchObject({ leases: 40, earlier: 0, later: 0, lost: 0, gained: 0, mostLaterMs: 0, passed: true });
      expect(compared.same, `seed ${seed}`).toBeGreaterThan(35);
    }
  });
});
