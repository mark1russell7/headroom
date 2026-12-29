import { seedOf } from "@mark1russell7/rigor-generators";
import { uniformDouble } from "@mark1russell7/rigor-testkit/arbitrary";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { Broker, HEAD_WAIT_DEFAULT_MS, HEAD_WAIT_UNKNOWN_RUN_MS, PERSON_PRIORITY, type Capacity, type Lease } from "./broker.ts";
import { GUESSED_START_DEFAULT, type GuessedStartRule } from "./guessed-start.ts";

const SECOND = 1000;
const MINUTE = 60_000;
const OLD_HEAD_WAIT_MS = 10 * MINUTE;
/** The room of the leases: 8000 MB available less the reserve of 1000 MB. */
const CAPACITY: Capacity = { totalMb: 16_000, availableMb: 8000, pools: {} };

/**
 * The overrun rule of the hold of the first request (H178, h316). A job can run past its expected run. Then the start of
 * the first request moves later, by the time that the job has left. The broker does not stop a lease that went first.
 */
describe("the hold of the first request after 1 minute of wait (h316)", () => {
  it("holds the place of the first request after 1 minute, moves its start after an overrun, and stops no lease that went first", () => {
    let now = 1_000_000;
    let next = 0;
    const runs: Record<string, number> = { build: 5 * MINUTE, short: 2 * MINUTE, other: 4 * MINUTE, tiny: 2 * MINUTE };
    const broker = new Broker({
      now: () => now,
      newId: () => `l${++next}`,
      isAlive: () => true,
      used: () => 0,
      reserveMb: 1000,
      runMs: (lease) => runs[lease.job] ?? null,
      // The time that an overdue job has left (H225): the build has 3 minutes, each other job 1 minute.
      runLeftMs: (lease) => (lease.job === "build" ? 3 * MINUTE : MINUTE),
    });
    expect(broker.head()).toEqual({ headWaitMs: MINUTE, held: null, backfills: 0, guessedStart: "hold", guessedPasses: 0 });
    const build = broker.request({ holder: "graph", job: "build", amounts: { memory: 5000 }, pid: 7 });
    broker.tick(CAPACITY);
    // The first request needs all the room: it starts at the end of the build, 5 minutes from now.
    const gate = broker.request({ holder: "assistant", job: "gate", amounts: { memory: 7000 }, pid: 8 });
    broker.tick(CAPACITY);
    expect(broker.head().held).toBeNull();

    // After 1 minute of wait, the first request keeps its place. A short job ends before its start, so it goes first.
    now += MINUTE + SECOND;
    const short = broker.request({ holder: "lag", job: "short", amounts: { memory: 1500 }, pid: 9 });
    broker.tick(CAPACITY);
    expect(broker.get(short.id)?.state).toBe("granted");
    expect(broker.head()).toEqual({ headWaitMs: MINUTE, held: gate.id, backfills: 1, guessedStart: "hold", guessedPasses: 0 });

    // The build and the short job run past their expected runs. The start of the first request moves to 3 minutes from
    // now, the end of the build. A job of 4 minutes would delay it, and a job of 2 minutes ends before it.
    now += 4 * MINUTE + 15 * SECOND;
    const other = broker.request({ holder: "lag", job: "other", amounts: { memory: 200 }, pid: 10 });
    const tiny = broker.request({ holder: "lag", job: "tiny", amounts: { memory: 200 }, pid: 11 });
    broker.tick(CAPACITY);
    expect(broker.get(other.id)).toMatchObject({ state: "waiting", reason: "waits for the first request (gate): its run of 4 min would delay that request" });
    expect(broker.get(tiny.id)?.state).toBe("granted");
    expect(broker.head()).toEqual({ headWaitMs: MINUTE, held: gate.id, backfills: 2, guessedStart: "hold", guessedPasses: 0 });
    // No lease that went first stops: each one runs to its own end.
    for (const lease of [build, short, tiny]) expect(broker.get(lease.id)?.state).toBe("granted");

    // The first request starts when the leases before it end.
    now += 2 * MINUTE;
    for (const lease of [build, short, tiny]) broker.release(lease.id);
    broker.tick(CAPACITY);
    expect(broker.get(gate.id)?.state).toBe("granted");
    expect(broker.head().held).toBeNull();
  });

  it("lets a job with no known run go first until the first request waited 10 minutes", () => {
    let now = 1_000_000;
    let next = 0;
    const broker = new Broker({ now: () => now, newId: () => `l${++next}`, isAlive: () => true, used: () => 0, reserveMb: 1000, runMs: (lease) => (lease.job === "build" ? 30 * MINUTE : null) });
    expect(HEAD_WAIT_UNKNOWN_RUN_MS).toBe(10 * MINUTE);
    broker.request({ holder: "graph", job: "build", amounts: { memory: 5000 }, pid: 7 });
    broker.tick(CAPACITY);
    const gate = broker.request({ holder: "assistant", job: "gate", amounts: { memory: 7000 }, pid: 8 });
    broker.tick(CAPACITY);

    // After 2 minutes, the first request keeps its place. The end of a job with no known run is not known, so it goes first.
    now += 2 * MINUTE;
    const probe = broker.request({ holder: "lag", job: "probe", amounts: { memory: 500 }, pid: 9 });
    broker.tick(CAPACITY);
    expect(broker.get(probe.id)?.state).toBe("granted");
    expect(broker.head()).toEqual({ headWaitMs: MINUTE, held: gate.id, backfills: 1, guessedStart: "hold", guessedPasses: 0 });

    // After 10 minutes of wait, a job with no known run waits for the first request too.
    now += 9 * MINUTE;
    const sweep = broker.request({ holder: "lag", job: "sweep", amounts: { memory: 500 }, pid: 10 });
    broker.tick(CAPACITY);
    expect(broker.get(sweep.id)).toMatchObject({ state: "waiting", reason: "waits for the first request (gate): the run time of this job is not known" });
    expect(broker.get(gate.id)?.state).toBe("waiting");
  });
});

/** One job of a generated queue. Its expected run is its real run times a factor, or `null` for a job with no known run. */
interface Job {
  readonly atS: number;
  readonly amountMb: number;
  readonly runS: number;
  readonly factor: number | null;
}

/** The record of one job in a run of a queue, in ms. */
interface JobRecord {
  readonly requestedAt: number;
  /** The first time that the job was the first request: the oldest request that waits. */
  firstAt: number | null;
  grantedAt: number | null;
  /** True when the broker ended the lease before the end of its job. */
  stopped: boolean;
}

const TICK_MS = 15 * SECOND;
/** The longest run of a generated job. */
const RUN_MAX_MS = 2 * MINUTE;
/**
 * The bound of the wait of a first request: the measured head wait of 1 minute, 3 times the longest run, and 2 ticks.
 * After the head wait, a job goes first only when its expected end comes before the start of the first request. Thus
 * the jobs that run, and the jobs that went first, end at most 2.5 times the longest run later, also after an overrun.
 * A job with no known run can go first for 10 minutes (`HEAD_WAIT_UNKNOWN_RUN_MS`). The property checks the bound for
 * these jobs too.
 */
const FIRST_WAIT_BOUND_MS = MINUTE + 3 * RUN_MAX_MS + 2 * TICK_MS;
/** The end of a run of a queue. Each job starts before it, also in a queue of 60 jobs that run one at a time. */
const QUEUE_END_MS = 6 * 60 * MINUTE;

/** This function runs a queue on a broker with a head wait. The jobs arrive, run and end on a simulated clock. */
function runQueue(jobs: readonly Job[], headWaitMs: number, guessedStart: GuessedStartRule = GUESSED_START_DEFAULT): JobRecord[] {
  let now = 0;
  let next = 0;
  const indexOf = new Map<string, number>();
  const expected = (lease: Lease): number | null => {
    const job = jobs[indexOf.get(lease.id) ?? -1];
    return job === undefined || job.factor === null ? null : Math.round(job.runS * SECOND * job.factor);
  };
  const broker = new Broker({ now: () => now, newId: () => `j${next++}`, isAlive: () => true, used: () => 0, reserveMb: 1000, headWaitMs, guessedStart, runMs: expected });
  const order = jobs.map((job, index) => ({ job, index })).sort((a, b) => a.job.atS - b.job.atS || a.index - b.index);
  const records: JobRecord[] = jobs.map((job) => ({ requestedAt: job.atS * SECOND, firstAt: null, grantedAt: null, stopped: false }));
  const ends = new Map<string, number>();
  let arrived = 0;
  while (now <= QUEUE_END_MS) {
    for (; arrived < order.length && (order[arrived]?.job.atS ?? 0) * SECOND <= now; arrived += 1) {
      const { job, index } = order[arrived] as { job: Job; index: number };
      const lease = broker.request({ holder: "queue", job: `job ${index}`, amounts: { memory: job.amountMb }, pid: index + 1 });
      indexOf.set(lease.id, index);
    }
    for (const [id, end] of ends) {
      if (end > now) continue;
      broker.release(id);
      ends.delete(id);
    }
    for (const lease of broker.tick(CAPACITY)) {
      const index = indexOf.get(lease.id) ?? -1;
      const record = records[index];
      const job = jobs[index];
      if (record === undefined || job === undefined) continue;
      if (lease.state === "granted" && record.grantedAt === null) {
        record.grantedAt = now;
        ends.set(lease.id, now + job.runS * SECOND);
      } else if (lease.state !== "granted" && lease.state !== "waiting") record.stopped = true;
    }
    const waiting = broker.leases().filter((lease) => lease.state === "waiting");
    const first = waiting.reduce<Lease | undefined>((oldest, lease) => (oldest === undefined || lease.requestedAt < oldest.requestedAt ? lease : oldest), undefined);
    const record = first === undefined ? undefined : records[indexOf.get(first.id) ?? -1];
    if (record !== undefined && record.firstAt === null) record.firstAt = now;
    if (arrived === order.length && ends.size === 0 && waiting.length === 0) break;
    const arrival = arrived < order.length ? (order[arrived]?.job.atS ?? 0) * SECOND : Number.POSITIVE_INFINITY;
    now = Math.min(arrival, ...ends.values(), now + TICK_MS);
  }
  return records;
}

/** This function tells why a run of a queue breaks the rule of no starvation, or gives `null`. */
function starvation(records: readonly JobRecord[]): string | null {
  for (const [index, record] of records.entries()) {
    if (record.stopped) return `job ${index} stopped before its end`;
    if (record.grantedAt === null) return `job ${index} did not start`;
    const firstWait = record.grantedAt - (record.firstAt ?? record.grantedAt);
    if (firstWait > FIRST_WAIT_BOUND_MS) return `job ${index} waited ${firstWait / SECOND} s as the first request`;
  }
  return null;
}

/**
 * The generated queues: up to 60 jobs in 20 minutes. A small job takes 200 to 1500 MB, and a large job 3000 to 7000 MB of
 * the room of 7000 MB. A run takes 10 s to 2 minutes. The expected run is the real run times 0.3 to 1.5, so a job can
 * run 3 times longer than its expected run. One job in 6 has no known run.
 */
const queues = fc.array(
  fc.record({
    atS: fc.integer({ min: 0, max: 20 * 60 }),
    amountMb: fc.oneof(fc.integer({ min: 200, max: 1500 }), fc.integer({ min: 3000, max: 7000 })),
    runS: fc.integer({ min: 10, max: RUN_MAX_MS / SECOND }),
    factor: fc.option(uniformDouble({ min: 0.3, max: 1.5 }), { nil: null, freq: 6 }),
  }),
  { minLength: 1, maxLength: 60, size: "max" },
);
const SEED = seedOf("h316 no starvation");

describe("no starvation in the queue (h316)", () => {
  it("starts each request, stops no lease that went first, and starts each first request in the bound, under each arrival order", () => {
    fc.assert(
      fc.property(queues, (jobs) => starvation(runQueue(jobs, HEAD_WAIT_DEFAULT_MS)) === null),
      { seed: SEED, numRuns: 300 },
    );
  });

  it("finds a first request that waits past the bound with the old head wait of 10 minutes (the flip)", () => {
    const result = fc.check(
      fc.property(queues, (jobs) => starvation(runQueue(jobs, OLD_HEAD_WAIT_MS)) === null),
      // The first failure is the flip. A shrink of the queue is not necessary.
      { seed: SEED, numRuns: 300, endOnFailure: true },
    );
    expect(result.failed).toBe(true);
    const counterexample = result.counterexample?.[0];
    expect(counterexample === undefined ? null : starvation(runQueue(counterexample, OLD_HEAD_WAIT_MS))).toMatch(/waited .* s as the first request/);
  });
});

/**
 * The cost of the rule `pass` of a guessed start. A job with a known run goes before a first request whose start is a
 * guess, so a first request can wait past the bound. This is the reason for the default `hold`.
 */
describe("the first request under the rule pass of a guessed start", () => {
  /** The facts of the queues: the queues over the bound, the longest wait of a first request in s, and the sum of all waits in minutes. */
  const costOf = (rule: GuessedStartRule): { over: number; firstS: number; allMin: number } => {
    const runs = fc.sample(queues, { seed: SEED, numRuns: 300 }).map((jobs) => runQueue(jobs, HEAD_WAIT_DEFAULT_MS, rule));
    const waits = runs.flat().map((record) => ({ first: (record.grantedAt ?? Number.NaN) - (record.firstAt ?? record.grantedAt ?? 0), all: (record.grantedAt ?? Number.NaN) - record.requestedAt }));
    return { over: runs.filter((run) => starvation(run) !== null).length, firstS: Math.max(...waits.map((wait) => wait.first)) / SECOND, allMin: Math.round(waits.reduce((sum, wait) => sum + wait.all, 0) / MINUTE) };
  };

  it("makes the sum of all waits smaller, but some first requests wait past the bound, and each one starts in a longer bound", () => {
    const [hold, pass] = [costOf("hold"), costOf("pass")];
    expect(hold.over).toBe(0);
    expect(pass.allMin).toBeLessThan(hold.allMin);
    expect(pass.over).toBeGreaterThan(0);
    // The doc comment of the rule states these numbers for 1500 queues. These queues are the first 300 of them, so no number is higher.
    expect(pass.over).toBeLessThanOrEqual(14);
    expect(hold.firstS).toBeLessThanOrEqual(437);
    expect(pass.firstS).toBeLessThanOrEqual(651);
    // The jobs go first for 10 minutes, and then the jobs that run end: at most 2.5 times the longest run.
    expect(pass.firstS * SECOND).toBeLessThanOrEqual(HEAD_WAIT_UNKNOWN_RUN_MS + 2.5 * RUN_MAX_MS + 2 * TICK_MS);
  }, 120_000);
});

describe("a lease that a person waits on", () => {
  function setup(runMs: number | null = null) {
    let now = 1_000_000;
    let next = 0;
    const broker = new Broker({ now: () => now, newId: () => `p${next++}`, isAlive: () => true, used: () => 0, reserveMb: 1000, runMs: () => runMs });
    const ask = (job: string, memory: number, priority = 0): Lease => broker.request({ holder: "site", job, amounts: { memory }, pid: 7, priority });
    const stateOf = (lease: Lease): string | undefined => broker.get(lease.id)?.state;
    return { broker, ask, stateOf, advance: (ms: number): void => void (now += ms) };
  }

  it("keeps its place from its first tick, so a smaller lease with no known run does not go before it", () => {
    for (const [priority, state] of [
      [PERSON_PRIORITY, "waiting"],
      [PERSON_PRIORITY - 1, "granted"],
    ] as const) {
      const { broker, ask, stateOf } = setup();
      ask("build", 5000);
      broker.tick(CAPACITY);
      const first = ask("first", 7000, priority);
      const small = ask("small", 1500);
      broker.tick(CAPACITY);
      expect(stateOf(first)).toBe("waiting");
      expect(stateOf(small), `the priority ${priority}`).toBe(state);
    }
  });

  it("goes before a lease that waited for 5 hours", () => {
    const { broker, ask, stateOf, advance } = setup();
    const build = ask("build", 7000);
    broker.tick(CAPACITY);
    const old = ask("old", 4000);
    advance(5 * 60 * MINUTE);
    const person = ask("person", 4000, PERSON_PRIORITY);
    broker.tick(CAPACITY);
    broker.release(build.id);
    broker.tick(CAPACITY);
    expect(stateOf(person)).toBe("granted");
    expect(stateOf(old)).toBe("waiting");
  });

  it("can get its priority while it waits, and it keeps the time of its request", () => {
    const { broker, ask, stateOf, advance } = setup();
    const build = ask("build", 7000);
    broker.tick(CAPACITY);
    const other = ask("other", 4000, 50);
    const person = ask("person", 4000);
    advance(MINUTE);
    expect(broker.raise(person.id, PERSON_PRIORITY)).toMatchObject({ priority: PERSON_PRIORITY, requestedAt: person.requestedAt, state: "waiting" });
    // A lower priority changes nothing, and a granted lease does not change.
    expect(broker.raise(person.id, 3)?.priority).toBe(PERSON_PRIORITY);
    expect(broker.raise(build.id, PERSON_PRIORITY)?.priority).toBe(0);
    expect(broker.raise("no-lease", PERSON_PRIORITY)).toBeUndefined();
    broker.release(build.id);
    broker.tick(CAPACITY);
    expect(stateOf(person)).toBe("granted");
    expect(stateOf(other)).toBe("waiting");
  });
});
