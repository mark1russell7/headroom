import { seedOf } from "@mark1russell7/rigor-generators";
import fc from "fast-check";
import { afterEach, describe, expect, it } from "vitest";
import { Engine } from "./engine.ts";
import {
  budgetWindow,
  checkOutsideBudgets,
  OUTSIDE_FRESH_MS,
  OUTSIDE_READ_EVERY_MS,
  OutsideBudgetReader,
  outsideBudgetsOf,
  outsideLine,
  outsideStatus,
  parseActionsMinutes,
  parseNpmPackages,
  parseNpmPublishes,
  type OutsideBudgetSettings,
  type OutsideFacts,
} from "./outside-budget.ts";
import type { Sampler } from "./sampler.ts";
import { Store } from "./store.ts";

const NOW = Date.parse("2026-12-22T10:00:00Z");
const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
const TODAY = budgetWindow("npm-publishes", NOW);

describe("the window of a budget (H10)", () => {
  it("is the day in UTC for the publishes and the month in UTC for the minutes", () => {
    expect(TODAY).toEqual({ from: Date.parse("2026-12-22T00:00:00Z"), to: Date.parse("2026-12-23T00:00:00Z") });
    expect(budgetWindow("actions-minutes", NOW)).toEqual({ from: Date.parse("2026-12-01T00:00:00Z"), to: Date.parse("2027-01-01T00:00:00Z") });
  });

  it("holds its time, and the next window starts at its end", () => {
    fc.assert(
      fc.property(fc.constantFrom("npm-publishes" as const, "actions-minutes" as const), fc.integer({ min: Date.UTC(2020, 0), max: Date.UTC(2040, 0) }), (name, now) => {
        const window = budgetWindow(name, now);
        expect(window.from <= now && now < window.to).toBe(true);
        expect(budgetWindow(name, window.to).from).toBe(window.to);
        expect(budgetWindow(name, window.from)).toEqual(window);
      }),
      { seed: seedOf("outside-budget-window"), numRuns: 300 },
    );
  });
});

describe("the answers of npm and GitHub (H10)", () => {
  it("gives the packages with a version in the window", () => {
    const page = { total: 3, objects: [{ package: { name: "@lab/a", date: "2026-12-22T00:00:00.000Z" } }, { package: { name: "b", date: "2026-12-21T23:59:59.999Z" } }] };
    expect(parseNpmPackages(JSON.stringify(page), TODAY.from)).toEqual({ total: 3, count: 2, changed: [{ name: "@lab/a", at: TODAY.from }] });
  });

  it("counts each version in the window, and not the fields created and modified", () => {
    const time = { created: "2026-12-22T01:00:00.000Z", modified: "2026-12-22T09:00:00.000Z", "1.0.0": "2026-12-21T23:59:59.999Z", "1.0.1": "2026-12-22T00:00:00.000Z", "1.1.0": "2026-12-22T09:00:00.000Z", "2.0.0": "2026-12-23T00:00:00.000Z" };
    expect(parseNpmPublishes(JSON.stringify({ time }), TODAY)).toBe(2);
  });

  it("adds the minutes of the private repositories, and not of the public ones, the storage or another product", () => {
    const item = (fields: object): object => ({ product: "Actions", unitType: "Minutes", quantity: 10, repositoryName: "lab/closed", ...fields });
    const usageItems = [item({}), item({ quantity: 2.5, repositoryName: "Closed" }), item({ repositoryName: "lab/open", quantity: 5000 }), item({ product: "Packages" }), item({ unitType: "GigabyteHours" }), item({ repositoryName: "", quantity: 1 }), item({ product: "actions", unitType: "minutes" })];
    expect(parseActionsMinutes(JSON.stringify({ usageItems }), ["lab/closed"])).toBe(24);
    expect(parseActionsMinutes(JSON.stringify({ usageItems: [] }), [])).toBe(0);
  });

  it("refuses an answer with a different form, so a change of a server does not count as no use", () => {
    expect(() => parseNpmPackages("{}", 0)).toThrow("The answer of npm has no list objects");
    expect(() => parseNpmPackages('{"objects":[]}', 0)).toThrow("The answer of npm has no number total");
    expect(() => parseNpmPackages('{"total":1,"objects":[{"package":{"name":"a"}}]}', 0)).toThrow(/no name or no date/);
    expect(() => parseNpmPublishes("{}", TODAY)).toThrow(/no field time/);
    expect(() => parseActionsMinutes('{"message":"Not Found"}', [])).toThrow("The answer of GitHub has no list usageItems");
    expect(() => parseActionsMinutes('{"usageItems":[{"product":"Actions"}]}', [])).toThrow(/no product or no unitType/);
    expect(() => parseActionsMinutes('{"usageItems":[{"product":"Actions","unitType":"minutes"}]}', [])).toThrow(/no quantity/);
  });
});

describe("the setting outsideBudgets (H10)", () => {
  it("keeps correct values, and refuses each wrong one", () => {
    const settings = { "npm-publishes": { account: "lab", limit: 50 }, "actions-minutes": { account: "lab-org", limit: 3000, organization: true } };
    expect(checkOutsideBudgets(settings)).toEqual(settings);
    expect(outsideBudgetsOf(JSON.stringify(settings))).toEqual(settings);
    expect(outsideBudgetsOf("{")).toEqual({});
    expect(outsideBudgetsOf(undefined)).toEqual({});
    expect(() => checkOutsideBudgets({ "npm-publishes": { account: "../x", limit: 5 } })).toThrow(/account of npm-publishes/);
    expect(() => checkOutsideBudgets({ "npm-publishes": { account: "lab", limit: 0 } })).toThrow(/limit of npm-publishes/);
    expect(() => checkOutsideBudgets({ "npm-publishes": { account: "lab", limit: 5, organization: true } })).toThrow(/has no organization/);
    expect(() => checkOutsideBudgets({ docker: { account: "lab", limit: 5 } } as OutsideBudgetSettings)).toThrow(/"docker" is not a budget/);
  });
});

describe("the reader of the budgets (H10)", () => {
  function setup(first: OutsideBudgetSettings) {
    const state = { now: NOW, settings: first, calls: [] as string[], fail: false };
    const reader = new OutsideBudgetReader(
      () => state.settings,
      (name, setting, now) => {
        state.calls.push(`${name} ${setting.account}`);
        return state.fail ? Promise.reject(new Error("offline")) : Promise.resolve({ used: 12, window: budgetWindow(name, now) });
      },
      () => state.now,
    );
    return { reader, state };
  }

  it("reads nothing with no setting, and one time in 10 minutes with a setting", async () => {
    const { reader, state } = setup({});
    expect(reader.read("npm-publishes")).toEqual({ state: "unset" });
    expect(await reader.fresh("npm-publishes")).toEqual({ state: "unset" });
    expect(state.calls).toEqual([]);
    state.settings = { "npm-publishes": { account: "lab", limit: 50 } };
    expect(reader.last("npm-publishes")).toEqual({ state: "none" });
    expect(state.calls).toEqual([]);
    expect(await reader.fresh("npm-publishes")).toEqual({ state: "ok", at: NOW, used: 12, limit: 50, window: TODAY });
    state.now += OUTSIDE_READ_EVERY_MS - 1;
    reader.read("npm-publishes");
    expect(state.calls).toHaveLength(1);
    state.now += 1;
    reader.read("npm-publishes");
    expect(state.calls).toHaveLength(2);
  });

  it("uses a new limit at once, and drops the read of an old account", async () => {
    const { reader, state } = setup({ "npm-publishes": { account: "lab", limit: 50 } });
    await reader.fresh("npm-publishes");
    state.settings = { "npm-publishes": { account: "lab", limit: 20 } };
    expect(reader.last("npm-publishes")).toMatchObject({ used: 12, limit: 20 });
    state.settings = { "npm-publishes": { account: "other", limit: 20 } };
    expect(reader.last("npm-publishes")).toEqual({ state: "none" });
    await reader.fresh("npm-publishes");
    expect(state.calls).toEqual(["npm-publishes lab", "npm-publishes other"]);
  });

  it("keeps a good read through a failure until it is too old", async () => {
    const { reader, state } = setup({ "actions-minutes": { account: "lab", limit: 2000 } });
    await reader.fresh("actions-minutes");
    state.fail = true;
    state.now += OUTSIDE_FRESH_MS;
    expect(await reader.fresh("actions-minutes")).toMatchObject({ state: "ok", at: NOW });
    state.now += OUTSIDE_READ_EVERY_MS;
    expect(await reader.fresh("actions-minutes")).toMatchObject({ state: "failed", error: "offline" });
  });
});

describe("the line of headroom status (H10)", () => {
  const facts: OutsideFacts = { state: "ok", at: NOW - 3 * MINUTE, used: 12, limit: 50, window: TODAY };

  it("gives the use, the limit, the age and the time of the reset", () => {
    const status = outsideStatus("npm-publishes", facts, 50, NOW);
    expect(status).toEqual({ name: "npm-publishes", limit: 50, used: 12, left: 38, at: NOW - 3 * MINUTE, resetsAt: TODAY.to, error: null });
    expect(status && outsideLine(status, NOW)).toBe("npm publishes of today: 12 of 50 (read 3 minutes ago, all free at 00:00 UTC)");
    const month = outsideStatus("actions-minutes", { ...facts, at: NOW, window: budgetWindow("actions-minutes", NOW) }, 50, NOW);
    expect(month && outsideLine(month, NOW)).toBe("Actions minutes of this month: 12 of 50 (read less than a minute ago, all free at 2027-01-01)");
  });

  it("gives the limit and the reason with no read, and nothing with no setting", () => {
    const failed = outsideStatus("npm-publishes", { state: "failed", at: NOW, error: "offline" }, 50, NOW);
    expect(failed && outsideLine(failed, NOW)).toBe("npm publishes of today: not known, limit 50 (offline)");
    const none = outsideStatus("npm-publishes", { state: "none" }, 50, NOW);
    expect(none && outsideLine(none, NOW)).toBe("npm publishes of today: not known, limit 50 (no read yet)");
    expect(outsideStatus("npm-publishes", { state: "unset" }, undefined, NOW)).toBeNull();
  });

  it("gives no use after the end of the window of the read", () => {
    expect(outsideStatus("npm-publishes", { ...facts, at: TODAY.to - MINUTE }, 50, TODAY.to)).toMatchObject({ used: 0, left: 50, resetsAt: TODAY.to + DAY });
  });
});

describe("a job that waits for room in a budget (H10)", () => {
  const engines: Engine[] = [];
  afterEach(() => {
    for (const engine of engines.splice(0)) engine.close();
  });
  const sampler: Sampler = {
    memory: () => ({ totalMb: 28_000, availableMb: 20_000, commitMb: 30_000, commitLimitMb: 80_000, kernelPagedMb: 900, kernelNonpagedMb: 700 }),
    processes: () => [],
    close: () => undefined,
  };

  it("starts when the budget has room, and the status has the budgets with a setting", () => {
    let now = NOW;
    let facts: OutsideFacts = { state: "none" };
    const engine = new Engine({ sampler, store: new Store(":memory:"), now: () => now, sessionsDir: "/nowhere", outsideBudget: () => facts });
    engines.push(engine);
    expect(engine.status().outside).toEqual([]);
    engine.setConfig({ outsideBudgets: { "npm-publishes": { account: "lab", limit: 50 } } });
    expect(engine.config().outsideBudgets).toEqual({ "npm-publishes": { account: "lab", limit: 50 } });
    expect(engine.status().outside).toMatchObject([{ name: "npm-publishes", limit: 50, used: null, error: "no read yet" }]);
    const release = engine.request({ holder: "shop", job: "npm publish", amounts: {}, when: ["npm-publishes>=5"], ttlMs: 3_600_000 });
    now += 1000;
    engine.tick();
    expect(engine.get(release.id)).toMatchObject({ state: "waiting", reason: "waits until the npm publishes of today are known" });
    facts = { state: "ok", at: now, used: 48, limit: 50, window: TODAY };
    now += 1000;
    engine.tick();
    expect(engine.get(release.id)).toMatchObject({ state: "waiting", reason: expect.stringContaining("now 2 of 50") as unknown });
    facts = { ...facts, used: 45 };
    now += 1000;
    engine.tick();
    expect(engine.get(release.id)?.state).toBe("granted");
    engine.setConfig({ outsideBudgets: null });
    expect(engine.config().outsideBudgets).toEqual({});
    expect(engine.status().outside).toEqual([]);
  });

  it("an engine with no reader holds the job", () => {
    const engine = new Engine({ sampler, store: new Store(":memory:"), now: () => NOW, sessionsDir: "/nowhere" });
    engines.push(engine);
    const lease = engine.request({ holder: "shop", job: "ci", amounts: {}, when: ["actions-minutes>=1"], ttlMs: 3_600_000 });
    engine.tick();
    expect(engine.get(lease.id)?.state).toBe("waiting");
  });
});
