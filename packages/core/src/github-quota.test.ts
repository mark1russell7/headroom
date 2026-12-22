import { seedOf } from "@mark1russell7/rigor-generators";
import fc from "fast-check";
import { afterEach, describe, expect, it } from "vitest";
import type { Lease } from "./broker.ts";
import { conditionWait, isConditionWait, nextUnmet, unmetText, USAGE_UNSET, type ConditionFacts } from "./conditions.ts";
import { Engine } from "./engine.ts";
import { budgetLeft, GITHUB_FRESH_MS, GITHUB_NONE, GITHUB_READ_EVERY_MS, GithubQuotaReader, githubRoom, parseRateLimit, type GithubFacts } from "./github-quota.ts";
import type { Sampler } from "./sampler.ts";
import { Store } from "./store.ts";

const NOW = Date.parse("2026-12-22T10:00:00Z");
const MINUTE = 60_000;

/** The answer of GitHub, with the fields that headroom does not read. */
function answer(core: number, graphql: number, reset = NOW + 30 * MINUTE): string {
  const budget = (limit: number, remaining: number): Record<string, number> => ({ limit, used: limit - remaining, remaining, reset: reset / 1000 });
  return JSON.stringify({ resources: { core: budget(5000, core), search: budget(30, 30), graphql: budget(5000, graphql) }, rate: budget(5000, core) });
}

const ok = (core: number, graphql: number, at = NOW): GithubFacts => ({ state: "ok", at, budgets: parseRateLimit(answer(core, graphql)) });
const facts = (github: GithubFacts | undefined, now = NOW): ConditionFacts => ({ now, ac: true, percent: null, usage: USAGE_UNSET, starts: null, presence: null, github });
const lease = (fields: Partial<Lease> = {}): Lease => ({
  id: "a", holder: "shop", job: "pr sweep", amounts: {}, priority: 0, pid: null, ttlMs: 300_000, state: "waiting",
  requestedAt: 0, grantedAt: null, endedAt: null, heartbeatAt: 0, reason: null, peakMb: null, conditions: { when: ["github>=500"] }, ...fields,
});

describe("the read of the GitHub quota (H40)", () => {
  it("reads the two budgets, and names a missing field", () => {
    expect(parseRateLimit(answer(4990, 120))).toEqual({
      core: { limit: 5000, left: 4990, resetsAt: NOW + 30 * MINUTE },
      graphql: { limit: 5000, left: 120, resetsAt: NOW + 30 * MINUTE },
    });
    expect(() => parseRateLimit('{"resources":{"core":{"limit":5000,"remaining":1}}}')).toThrow("resources.core.reset");
    expect(() => parseRateLimit("[]")).toThrow("resources.core.limit");
    expect(() => parseRateLimit("not found")).toThrow();
  });

  it("the room is the lower budget, and a budget is full after the end of its window", () => {
    const count = fc.integer({ min: 0, max: 5000 });
    fc.assert(
      fc.property(count, count, fc.integer({ min: -60, max: 60 }), (core, graphql, minutes) => {
        const now = NOW + 30 * MINUTE + minutes * MINUTE;
        const budgets = parseRateLimit(answer(core, graphql));
        expect(githubRoom(budgets, now).left).toBe(minutes >= 0 ? 5000 : Math.min(core, graphql));
        expect(budgetLeft(budgets.core, now)).toBe(minutes >= 0 ? 5000 : core);
      }),
      { seed: seedOf("github-quota-room"), numRuns: 200 },
    );
  });
});

describe("the reader of the GitHub quota (H40)", () => {
  function setup() {
    let now = NOW;
    let calls = 0;
    let give: () => Promise<string> = () => Promise.resolve(answer(4000, 4000));
    const reader = new GithubQuotaReader(() => (calls++, give()), () => now);
    return { reader, calls: () => calls, advance: (ms: number) => (now += ms), give: (next: () => Promise<string>) => (give = next) };
  }

  it("starts no read before the first ask, and gives the last facts at once", async () => {
    const { reader, calls } = setup();
    expect(reader.last).toBe(GITHUB_NONE);
    expect(calls()).toBe(0);
    expect(reader.read()).toBe(GITHUB_NONE);
    expect(await reader.fresh()).toMatchObject({ state: "ok", at: NOW });
    expect(reader.read()).toMatchObject({ state: "ok" });
    expect(calls()).toBe(1);
  });

  it("makes at most one read in a minute, also after a failed one, and one at a time", async () => {
    const { reader, calls, advance, give } = setup();
    let finish = (_text: string): void => undefined;
    give(() => new Promise((resolve) => (finish = resolve)));
    for (let tick = 0; tick < 50; tick++) {
      reader.read();
      advance(GITHUB_READ_EVERY_MS / 10);
    }
    expect(calls()).toBe(1);
    const first = reader.fresh();
    finish("{}");
    expect(await first).toMatchObject({ state: "failed" });
    give(() => Promise.reject(new Error("no login")));
    expect(await reader.fresh()).toMatchObject({ state: "failed", error: "no login" });
    advance(GITHUB_READ_EVERY_MS - 1);
    reader.read();
    expect(calls()).toBe(2);
  });

  it("keeps the last good read through a failure until it is too old", async () => {
    const { reader, advance, give } = setup();
    await reader.fresh();
    give(() => Promise.reject(new Error("offline")));
    advance(GITHUB_FRESH_MS);
    expect(await reader.fresh()).toMatchObject({ state: "ok", at: NOW });
    advance(GITHUB_READ_EVERY_MS);
    expect(await reader.fresh()).toMatchObject({ state: "failed", error: "offline" });
  });
});

describe("the condition github>=N (H40)", () => {
  it("compares the lower budget, and names it with its reset time", () => {
    expect(conditionWait(lease(), facts(ok(4000, 500)), null)).toBeNull();
    const reason = conditionWait(lease(), facts(ok(4000, 120)), null);
    expect(reason).toMatch(/^waits until the GitHub quota has 500 calls or more \(now 120 of 5.?000 GraphQL points left, all at /);
    expect(isConditionWait(reason)).toBe(true);
    expect(conditionWait(lease(), facts(ok(499, 4000)), null)).toContain("REST calls");
  });

  it("holds the job with no read, a failed read and an old read", () => {
    const wait = (github: GithubFacts | undefined, now = NOW): string | null => conditionWait(lease(), facts(github, now), null);
    expect(wait(undefined)).toBe("waits until the GitHub quota is known");
    expect(wait(GITHUB_NONE)).toBe("waits until the GitHub quota is known");
    expect(wait({ state: "failed", at: NOW, error: "no login" })).toBe("waits until the GitHub quota is known (no login)");
    expect(wait(ok(5000, 5000), NOW + GITHUB_FRESH_MS)).toBeNull();
    const old = wait(ok(5000, 5000), NOW + GITHUB_FRESH_MS + 1);
    expect(old).toBe("waits until the GitHub quota is known (the last read is 5 minutes old)");
    expect(isConditionWait(old)).toBe(true);
  });

  it("tells the state of a job that runs with no room left", () => {
    const unmet = nextUnmet(lease({ state: "granted" }), facts(ok(10, 4000)));
    expect(unmetText(unmet)).toMatch(/^runs without its condition: the GitHub quota at 10 of 5.?000 REST calls left/);
  });
});

describe("a job that waits for room in the GitHub quota (H40)", () => {
  const engines: Engine[] = [];
  afterEach(() => {
    for (const engine of engines.splice(0)) engine.close();
  });
  const sampler: Sampler = {
    memory: () => ({ totalMb: 28_000, availableMb: 20_000, commitMb: 30_000, commitLimitMb: 80_000, kernelPagedMb: 900, kernelNonpagedMb: 700 }),
    processes: () => [],
    close: () => undefined,
  };

  it("starts when the quota has room, and an engine with no such lease reads no quota", () => {
    let now = NOW;
    let reads = 0;
    let left = 100;
    const engine = new Engine({ sampler, store: new Store(":memory:"), now: () => now, sessionsDir: "/nowhere", githubQuota: () => (reads++, ok(left, 5000, now)) });
    engines.push(engine);
    const plain = engine.request({ holder: "shop", job: "pnpm test", amounts: {}, ttlMs: 3_600_000 });
    engine.tick();
    expect(engine.get(plain.id)?.state).toBe("granted");
    expect(reads).toBe(0);
    const sweep = engine.request({ holder: "shop", job: "pr sweep", amounts: {}, when: ["github>=500"], ttlMs: 3_600_000 });
    now += 1000;
    engine.tick();
    expect(engine.get(sweep.id)).toMatchObject({ state: "waiting", reason: expect.stringContaining("now 100 of 5") as unknown });
    left = 500;
    now += 1000;
    engine.tick();
    expect(engine.get(sweep.id)?.state).toBe("granted");
  });
});
