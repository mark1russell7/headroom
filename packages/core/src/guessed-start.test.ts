import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { Broker, PERSON_PRIORITY, type Capacity } from "./broker.ts";
import { Engine } from "./engine.ts";
import { GUESSED_START_DEFAULT, GUESSED_START_RULES, guessedStartOf, isGuessedStartRule, type GuessedStartRule } from "./guessed-start.ts";
import { defaultQueueEngine, nextPick, type EnginePick, type EngineState, type QueueEngine } from "./queue-engine.ts";
import type { Sampler } from "./sampler.ts";
import { Store } from "./store.ts";

const MINUTE = 60_000;
/** The room of the leases: 8000 MB available less the reserve of 1000 MB. */
const CAPACITY: Capacity = { totalMb: 16_000, availableMb: 8000, pools: {} };
/** The jobs with a known run. Each other job has no known run. */
const RUNS: Readonly<Record<string, number>> = { push: MINUTE, limit: 10 * MINUTE, long: 11 * MINUTE, build: 5 * MINUTE };

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** This function makes a queue: `running` has 5000 MB, and a first request of 7000 MB waited `waitedMs`. */
function queueOf(guessedStart: GuessedStartRule | undefined, options: { readonly running?: string; readonly priority?: number; readonly waitedMs?: number; readonly queueEngine?: QueueEngine; readonly pickNext?: (state: EngineState) => EnginePick | null } = {}) {
  let now = 1_000_000;
  let next = 0;
  const broker = new Broker({ now: () => now, newId: () => `l${++next}`, isAlive: () => true, used: () => 0, reserveMb: 1000, runMs: (lease) => RUNS[lease.job] ?? null, guessedStart, queueEngine: options.queueEngine, pickNext: options.pickNext });
  broker.request({ holder: "shop", job: options.running ?? "service", amounts: { memory: 5000 }, pid: 7 });
  broker.tick(CAPACITY);
  const first = broker.request({ holder: "shop", job: "gate", amounts: { memory: 7000 }, pid: 8, ...(options.priority === undefined ? {} : { priority: options.priority }) });
  broker.tick(CAPACITY);
  now += options.waitedMs ?? 2 * MINUTE;
  /** This function asks for a later lease of 500 MB, and gives its state after the tick. */
  const ask = (job: string): string => {
    const lease = broker.request({ holder: "shop", job, amounts: { memory: 500 }, pid: 20 + next });
    broker.tick(CAPACITY);
    return broker.get(lease.id)?.state ?? "none";
  };
  return { broker, first, ask };
}

describe("the rule of a guessed start of the first request", () => {
  it.each<QueueEngine>(["broker", "scheduler"])("lets a job with a known run go first with pass, and keeps it back with hold, on the engine %s", (queueEngine) => {
    const on = queueOf("pass", { queueEngine });
    expect([on.ask("push"), on.ask("probe")]).toEqual(["granted", "granted"]);
    expect(on.broker.head()).toEqual({ headWaitMs: MINUTE, held: on.first.id, backfills: 2, guessedStart: "pass", guessedPasses: 1 });
    // The job with no known run goes first with the two rules. So a known run makes a job wait only with hold.
    const off = queueOf("hold", { queueEngine });
    expect([off.ask("push"), off.ask("probe")]).toEqual(["waiting", "granted"]);
    expect(off.broker.head()).toEqual({ headWaitMs: MINUTE, held: off.first.id, backfills: 1, guessedStart: "hold", guessedPasses: 0 });
    for (const { broker } of [on, off]) expect(broker.queueEngine().differences).toEqual({ refused: 0, passed: 0, kept: 0 });
  });

  it("hides the known run of a job from the scheduler only while the first request keeps its place", () => {
    /** The run of the push in the questions for the scheduler. */
    const runs = (rule: GuessedStartRule, waitedMs: number): (number | null)[] => {
      const seen = new Set<number | null>();
      const pickNext = (state: EngineState): EnginePick | null => {
        for (const each of state.waiting) if (each.id === "l3") seen.add(each.runMs);
        return nextPick(state);
      };
      expect(queueOf(rule, { queueEngine: "scheduler", waitedMs, pickNext }).ask("push")).toBe(rule === "hold" && waitedMs > MINUTE ? "waiting" : "granted");
      return [...seen];
    };
    for (const rule of GUESSED_START_RULES) expect(runs(rule, 20_000), rule).toEqual([MINUTE]);
    expect([runs("hold", 2 * MINUTE), runs("pass", 2 * MINUTE)]).toEqual([[MINUTE], [null]]);
  });

  it("counts only the starts that the rule hold refuses", () => {
    // The first request also waits for a build with a known run of 5 minutes. A job of 1 minute ends before it with each rule.
    for (const rule of GUESSED_START_RULES) {
      let now = 1_000_000;
      let next = 0;
      const broker = new Broker({ now: () => now, newId: () => `l${++next}`, isAlive: () => true, used: () => 0, reserveMb: 1000, runMs: (lease) => RUNS[lease.job] ?? null, guessedStart: rule });
      const lease = (job: string, memory: number): string => broker.request({ holder: "shop", job, amounts: { memory }, pid: 7 + next }).id;
      const state = (id: string): string | undefined => broker.get(id)?.state;
      lease("service", 2000);
      lease("build", 3000);
      broker.tick(CAPACITY);
      lease("gate", 7000);
      broker.tick(CAPACITY);
      now += 2 * MINUTE;
      const push = lease("push", 500);
      broker.tick(CAPACITY);
      expect([state(push), broker.head().guessedPasses], rule).toEqual(["granted", 0]);
      const limit = lease("limit", 500);
      broker.tick(CAPACITY);
      expect([state(limit), broker.head().guessedPasses], rule).toEqual(rule === "pass" ? ["granted", 1] : ["waiting", 0]);
    }
  });

  it("is hold with no option", () => {
    expect(queueOf(undefined).ask("push")).toBe("waiting");
  });

  it("lets a run of 10 minutes go first, and no longer run", () => {
    const { ask } = queueOf("pass");
    expect([ask("limit"), ask("long")]).toEqual(["granted", "waiting"]);
  });

  it("keeps the place of the first request after 10 minutes of its wait", () => {
    expect(queueOf("pass", { waitedMs: 10 * MINUTE }).ask("push")).toBe("granted");
    expect(queueOf("pass", { waitedMs: 10 * MINUTE + 1 }).ask("push")).toBe("waiting");
  });

  it("lets no job go before a request that a person waits on", () => {
    expect(queueOf("pass", { priority: PERSON_PRIORITY }).ask("push")).toBe("waiting");
  });

  it("does not change the backfill rule when the start comes from a known run", () => {
    // The build ends in 3 minutes, so a job of 1 minute goes first and a job of 10 minutes waits, with each rule.
    for (const rule of GUESSED_START_RULES) {
      const { broker, ask } = queueOf(rule, { running: "build" });
      expect([ask("push"), ask("limit")], rule).toEqual(["granted", "waiting"]);
      expect(broker.head().guessedPasses, rule).toBe(0);
    }
  });

  it("acts at the next tick after a change, in the two directions, and changes no granted lease", () => {
    const { broker, ask } = queueOf("hold");
    expect(ask("push")).toBe("waiting");
    broker.setGuessedStart("pass");
    broker.tick(CAPACITY);
    const push = broker.leases().find((lease) => lease.job === "push");
    expect(push?.state).toBe("granted");
    broker.setGuessedStart("hold");
    broker.tick(CAPACITY);
    expect(broker.get(push?.id ?? "")?.state).toBe("granted");
    // The start of the first request is now the end of the push, so a longer job waits.
    expect(ask("limit")).toBe("waiting");
  });
});

describe("the setting of a guessed start", () => {
  const sampler: Sampler = {
    memory: () => ({ totalMb: 28_000, availableMb: 9000, commitMb: 30_000, commitLimitMb: 80_000, kernelPagedMb: 900, kernelNonpagedMb: 700 }),
    processes: () => [],
    close: () => undefined,
  };
  const start = (store: Store): Engine => new Engine({ sampler, store, now: () => 10_000_000, sessionsDir: "/nowhere", reserveMb: 0 });

  it("gives the default for no setting and for an unknown name", () => {
    expect(["hold", "pass", "other", undefined].map(guessedStartOf)).toEqual(["hold", "pass", GUESSED_START_DEFAULT, GUESSED_START_DEFAULT]);
    expect([isGuessedStartRule("hold"), isGuessedStartRule("other"), isGuessedStartRule(undefined)]).toEqual([true, false, false]);
  });

  it("stays after a restart, and null gives the default back", () => {
    const dir = mkdtempSync(join(tmpdir(), "headroom-guessed-start-"));
    dirs.push(dir);
    const path = join(dir, "headroom.db");
    const first = start(new Store(path));
    expect([first.config().guessedStart, first.headView().guessedStart]).toEqual(["hold", "hold"]);
    expect(first.setConfig({ guessedStart: "pass" }).guessedStart).toBe("pass");
    expect(first.headView().guessedStart).toBe("pass");
    first.close();
    const second = start(new Store(path));
    expect(second.headView().guessedStart).toBe("pass");
    expect(second.setConfig({ guessedStart: null }).guessedStart).toBe("hold");
    expect(second.headView().guessedStart).toBe("hold");
    second.close();
  });

  it("refuses an unknown rule, and changes nothing", () => {
    const engine = start(new Store(":memory:"));
    expect(() => engine.setConfig({ guessedStart: "other" as never, queueEngine: "scheduler" })).toThrow("The rule of a guessed start must be one of hold, pass");
    expect(engine.config()).toMatchObject({ guessedStart: "hold", queueEngine: defaultQueueEngine() });
    engine.close();
  });
});
