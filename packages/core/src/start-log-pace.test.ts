import { random, seedOf } from "@mark1russell7/rigor-generators";
import { quantile } from "@mark1russell7/rigor-statistics";
import { describe, expect, it } from "vitest";
import { START_LOG_LAG_P99_MS } from "./start-log-limits.ts";
import { START_LOG_STEP_SHARE, StartLogPace, type PaceOptions, type PaceWork } from "./start-log-pace.ts";

const S = 1000;
const MIN = 60 * S;
const T0 = Date.UTC(2026, 11, 28, 6);
const RULES = { writeEveryMs: 100, checkpointEveryMs: 10 * S, pruneEveryMs: 10 * MIN, adoptMs: S } as const;

/** A test clock with a pace. Each work adds its time to the clock and its name to the list. */
function bench(cost: { commit?: number; checkpoint?: number; prune?: number; parts?: number } = {}, options: Partial<PaceOptions> = {}) {
  const state = { now: T0, done: [] as { readonly work: keyof PaceWork; readonly begin: number }[], parts: cost.parts ?? 1 };
  const run = (work: keyof PaceWork, ms: number): void => {
    state.done.push({ work, begin: state.now });
    state.now += ms;
  };
  const pace = new StartLogPace(
    {
      commit: () => run("commit", cost.commit ?? 10),
      checkpoint: () => run("checkpoint", cost.checkpoint ?? 20),
      prune: () => {
        run("prune", cost.prune ?? 20);
        return --state.parts > 0;
      },
    },
    { now: () => state.now, ...RULES, ...options },
  );
  return { state, pace, names: () => state.done.map((each) => each.work) };
}

describe("the pace of the start log (H199)", () => {
  it("starts the commit 100 ms after the creation of the process, not after its message", () => {
    const { state, pace, names } = bench();
    pace.turn();
    state.done.length = 0;
    expect(pace.waitMs(2000)).toBe(2000);
    const at = state.now;
    pace.row(at, at - 60);
    expect(pace.waitMs(2000)).toBe(40);
    state.now += 39;
    pace.poll();
    expect(names()).toEqual([]);
    state.now += 1;
    pace.poll();
    expect(names()).toEqual(["commit"]);
    // An adopted process and a process with no creation time count from the message.
    pace.row(state.now, state.now - 5 * MIN);
    pace.row(state.now, null);
    expect(pace.waitMs(2000)).toBe(100);
  });

  it("commits the rows that waited behind a slow copy at once, and starts no second step while a row waits", () => {
    const { state, pace, names } = bench({ checkpoint: 400 });
    pace.turn();
    state.now = T0 + 11 * S;
    pace.turn();
    expect(names()).toEqual(["prune", "checkpoint"]);
    // The process started at the start of the copy. Its message waited in the port for 400 ms.
    pace.row(state.now, state.now - 400);
    expect(pace.waitMs(2000)).toBe(0);
    pace.turn();
    expect(names()).toEqual(["prune", "checkpoint", "commit"]);
  });

  it("commits between the reads of a large packet set, so the first rows do not wait for the last ones", () => {
    const { state, pace } = bench({ commit: 10 });
    pace.turn();
    const waiting: number[] = [];
    let worst = 0;
    let commits = 0;
    const at = state.now;
    for (let each = 0; each < 128; each++) {
      state.now += 5;
      pace.row(at, at);
      waiting.push(at);
      const before = state.done.length;
      pace.poll();
      if (state.done.length === before) continue;
      if (commits++ === 0) worst = state.now - at;
      waiting.length = 0;
    }
    expect(worst).toBeLessThanOrEqual(RULES.writeEveryMs + 5 + 10);
    // Late rows do not make one commit each: 25 ms are between two commits.
    expect(commits).toBeGreaterThan(5);
    expect(commits).toBeLessThanOrEqual((state.now - at) / 35);
  });

  it("commits all rows at a stop, and starts no copy and no prune", () => {
    const { state, pace, names } = bench();
    state.now += MIN;
    pace.row(state.now, state.now);
    pace.turn(true);
    pace.turn(true);
    expect(names()).toEqual(["commit"]);
  });

  it("gives the copies a place between the parts of a long prune, and waits for the next prune after the last part", () => {
    const { state, pace, names } = bench({ prune: 100, checkpoint: 100, parts: 4 });
    for (; state.now < T0 + 9 * MIN; state.now += 100) pace.turn();
    // The first copy is due after 10 s, so the second part waits longer than it. Then the two take turns.
    expect(names().slice(0, 7)).toEqual(["prune", "prune", "checkpoint", "prune", "checkpoint", "prune", "checkpoint"]);
    expect(names().filter((name) => name === "prune")).toHaveLength(4);
    for (; state.now < T0 + 14 * MIN; state.now += 100) pace.turn();
    expect(names().filter((name) => name === "prune")).toHaveLength(5);
  });

  it("commits in time and continues the steps after the clock went back, and does not wait for the old time", () => {
    const { state, pace, names } = bench({ prune: 0, checkpoint: 0 });
    pace.row(state.now);
    state.now += 100;
    pace.turn();
    pace.turn();
    expect(names()).toEqual(["commit", "prune"]);
    // The clock goes back 5 minutes just after the commit. A new row waits 100 ms, and not 5 minutes.
    state.now -= 5 * MIN;
    const back = state.now;
    pace.row(back);
    expect(pace.waitMs(2000)).toBe(100);
    state.now += 100;
    pace.turn();
    expect(state.done.at(-1)).toEqual({ work: "commit", begin: back + 100 });
    // The copy keeps its 10 s from the start, and the next prune its 10 minutes.
    for (; state.now < back + 10 * MIN + 10 * S; state.now += 100) pace.turn();
    expect(state.done.find((each) => each.work === "checkpoint")?.begin).toBeLessThanOrEqual(back + 10 * S);
    expect(names().filter((name) => name === "prune")).toHaveLength(2);
  });

  it("gives the steps at most their share of the time, also with an equal clock before and after a step", () => {
    const { state, pace } = bench({ prune: 300, checkpoint: 300, parts: 100 });
    for (; state.now < T0 + 120 * MIN; state.now += 100) pace.turn();
    const used = state.done.length * 300;
    expect(state.done.length).toBeGreaterThan(60);
    // The first step has no pause before it.
    expect((used - 300) / (state.now - T0)).toBeLessThanOrEqual(START_LOG_STEP_SHARE);
    const free = bench({ prune: 0, checkpoint: 0 });
    free.pace.turn();
    free.state.now += 10 * S;
    free.pace.turn();
    expect(free.names()).toEqual(["prune", "checkpoint"]);
  });
});

/**
 * This function runs the loop of the reader over seeded starts on a test clock, and gives the p99 of the lag: the time from
 * each creation to the end of the commit of its row. The disk is slow: a copy of the WAL and a part of a prune take 300 to
 * 500 ms, and a commit takes 8 to 30 ms.
 */
function p99Of(name: string, options: Partial<PaceOptions>): number {
  const draw = random(seedOf(name));
  let now = T0;
  let parts = 20;
  let rows: number[] = [];
  const lags: number[] = [];
  const pace = new StartLogPace(
    {
      commit: () => {
        now += draw.range(8, 30);
        for (const created of rows) lags.push(now - created);
        rows = [];
      },
      checkpoint: () => void (now += draw.range(300, 500)),
      prune: () => {
        now += draw.range(300, 500);
        if (--parts > 0) return true;
        parts = 20;
        return false;
      },
    },
    { now: () => now, ...RULES, ...options },
  );
  // Twenty starts a second in two hours, in the order of time. Each message comes 1 to 20 ms after the creation.
  const port: { readonly created: number; readonly at: number }[] = [];
  for (let created = T0; created < T0 + 120 * MIN; created += draw.range(0, 100)) port.push({ created, at: created + draw.range(1, 20) });
  for (let next = 0; next < port.length; ) {
    now = Math.max(now, Math.min(port[next]?.at ?? now, now + pace.waitMs(2000)));
    const at = now;
    for (let taken = 0; taken < 128 && (port[next]?.at ?? Infinity) <= at; taken++, next++) {
      const created = port[next]?.created ?? at;
      now += draw.range(1, 4);
      rows.push(created);
      pace.row(at, created);
      pace.poll();
    }
    pace.turn();
  }
  return quantile(lags, 0.99);
}

describe("the p99 of the lag on a slow disk (H199)", () => {
  it("stays at or below its limit with the share of the steps, and is above the limit with no share", () => {
    for (const name of ["start log 1", "start log 2", "start log 3"]) {
      expect(p99Of(name, {})).toBeLessThanOrEqual(START_LOG_LAG_P99_MS);
      // With a share of 1, a copy comes each 10 s and the parts of a prune come one after the other, as before the pace.
      expect(p99Of(name, { share: 1 })).toBeGreaterThan(START_LOG_LAG_P99_MS);
    }
  });
});
