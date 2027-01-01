import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { EngineDifferenceEvent } from "./broker.ts";
import { Engine } from "./engine.ts";
import { HOLDS_POLICY } from "./pool.ts";
import type { Sampler } from "./sampler.ts";
import { defaultQueueEngine } from "./queue-engine.ts";
import { Store } from "./store.ts";

// The engine of the queue is a setting. The platform gives the default, and `broker` is the way back at each time.

const SAME = { refused: 0, passed: 0, kept: 0 };

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** This function gives the path of a new store file. */
function storePath(): string {
  const dir = mkdtempSync(join(tmpdir(), "headroom-queue-engine-"));
  dirs.push(dir);
  return join(dir, "headroom.db");
}

/** This function makes an engine on a computer with a free memory that the test sets. */
function start(store: Store, free: { mb: number }, clock: { now: number } = { now: 10_000_000 }, reserveMb = 0): Engine {
  const sampler: Sampler = {
    memory: () => ({ totalMb: 28_000, availableMb: free.mb, commitMb: 30_000, commitLimitMb: 80_000, kernelPagedMb: 900, kernelNonpagedMb: 700 }),
    processes: () => [],
    close: () => undefined,
  };
  return new Engine({ sampler, store, now: () => clock.now, sessionsDir: "/nowhere", reserveMb });
}

describe("the engine of the queue as a setting", () => {
  it("is the engine of the platform with no setting, and that engine picks", () => {
    const engine = start(new Store(":memory:"), { mb: 9000 });
    const byDefault = defaultQueueEngine();
    expect(engine.config().queueEngine).toBe(byDefault);
    expect(engine.request({ holder: "shop", job: "tests", amounts: { memory: 500 } }).state).toBe("granted");
    expect(engine.queueEngineView()).toEqual({ engine: byDefault, picks: byDefault, starts: byDefault === "scheduler" ? 1 : 0, differences: SAME, faults: 0 });
    engine.close();
  });

  it("is off with the setting broker: the broker picks, and the scheduler starts nothing", () => {
    const engine = start(new Store(":memory:"), { mb: 9000 });
    expect(engine.setConfig({ queueEngine: "broker" }).queueEngine).toBe("broker");
    expect(engine.request({ holder: "shop", job: "tests", amounts: { memory: 500 } }).state).toBe("granted");
    expect(engine.queueEngineView()).toEqual({ engine: "broker", picks: "broker", starts: 0, differences: SAME, faults: 0 });
    engine.close();
  });

  it("picks with the scheduler after the switch, keeps the setting after a restart, and gives the broker back on its name", () => {
    const path = storePath();
    const free = { mb: 9000 };
    const first = start(new Store(path), free);
    first.setConfig({ queueEngine: "broker" });
    const running = first.request({ holder: "shop", job: "before", amounts: { memory: 8000 } });
    const waits = first.request({ holder: "shop", job: "waits", amounts: { memory: 4000 } });
    expect([running.state, waits.state]).toEqual(["granted", "waiting"]);
    expect(first.setConfig({ queueEngine: "scheduler" }).queueEngine).toBe("scheduler");
    // The change of the engine changes no lease.
    expect([first.get(running.id)?.state, first.get(waits.id)?.state]).toEqual(["granted", "waiting"]);
    first.release(running.id);
    expect(first.get(waits.id)?.state).toBe("granted");
    expect(first.queueEngineView()).toEqual({ engine: "scheduler", picks: "scheduler", starts: 1, differences: SAME, faults: 0 });
    first.close();

    const second = start(new Store(path), free);
    expect(second.queueEngineView().engine).toBe("scheduler");
    expect(second.setConfig({ queueEngine: "broker" }).queueEngine).toBe("broker");
    // The way back keeps the lease that the scheduler started, and the broker picks the next one.
    expect(second.get(waits.id)?.state).toBe("granted");
    expect(second.request({ holder: "shop", job: "after", amounts: { memory: 500 } }).state).toBe("granted");
    expect(second.queueEngineView()).toMatchObject({ engine: "broker", picks: "broker", starts: 0 });
    second.close();
  });

  it("refuses an unknown engine and changes nothing, and reads an unknown text of the store as the default", () => {
    const store = new Store(":memory:");
    const engine = start(store, { mb: 9000 });
    expect(() => engine.setConfig({ queueEngine: "other" as never, grantPolicy: { mode: "pooled", level: 0.99 } })).toThrow("The engine of the queue must be one of broker, scheduler");
    expect(engine.config()).toMatchObject({ queueEngine: defaultQueueEngine(), grantPolicy: HOLDS_POLICY });
    store.setConfig("queueEngine", "other");
    expect(store.config().queueEngine).toBe(defaultQueueEngine());
    engine.close();
  });

  it("gives one event for the first difference of a lease, not one for each tick", () => {
    // The first request waits for other processes, and its start is not known. The cap of the broker counts the reserve for
    // a forced lease, and the cap of the scheduler does not.
    const clock = { now: 10_000_000 };
    const engine = start(new Store(":memory:"), { mb: 5000 }, clock, 1000);
    const events: EngineDifferenceEvent[] = [];
    const off = engine.onEngineDifference((event) => events.push(event));
    // Only a holder of a person can force a lease.
    engine.setConfig({ queueEngine: "scheduler", personHolders: ["shop"] });
    const first = engine.request({ holder: "shop", job: "large", amounts: { memory: 8000 } });
    clock.now += 120_000;
    engine.renew(first.id);
    engine.tick();
    expect(events).toEqual([]);
    const forced = engine.request({ holder: "shop", job: "forced", amounts: { memory: 3500 }, force: true });
    for (let count = 0; count < 3; count += 1) {
      clock.now += 1000;
      engine.tick();
    }
    expect([engine.get(first.id)?.state, engine.get(forced.id)?.state]).toEqual(["waiting", "granted"]);
    expect(events).toEqual([{ leaseId: forced.id, job: "forced", kind: "passed", at: 10_120_000 }]);
    expect(engine.queueEngineView().differences).toEqual({ refused: 0, passed: 1, kept: 0 });
    off();
    engine.close();
  });
});
