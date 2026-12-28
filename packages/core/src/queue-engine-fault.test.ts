import { afterEach, describe, expect, it, vi } from "vitest";
import { Engine, type EngineFault } from "./engine.ts";
import type { Sampler } from "./sampler.ts";
import { Store } from "./store.ts";

// The scheduler package throws at each pick. The daemon must start each lease that the rules of the broker start.

const fault = { on: true };
vi.mock("@mark1russell7/scheduler", async (load) => {
  const real = await load<typeof import("@mark1russell7/scheduler")>();
  const tick: typeof real.tick = (...input) => {
    if (fault.on) throw new Error("the scheduler package is broken");
    return real.tick(...input);
  };
  return { ...real, tick };
});

afterEach(() => {
  fault.on = true;
});

const sampler: Sampler = {
  memory: () => ({ totalMb: 28_000, availableMb: 9000, commitMb: 30_000, commitLimitMb: 80_000, kernelPagedMb: 900, kernelNonpagedMb: 700 }),
  processes: () => [],
  close: () => undefined,
};

describe("a fault of the scheduler package in the engine of the daemon", () => {
  it("starts and keeps each lease by the rules of the broker, and tells the listeners each fault", () => {
    const store = new Store(":memory:");
    const engine = new Engine({ sampler, store, now: () => 10_000_000, sessionsDir: "/nowhere", reserveMb: 0 });
    const faults: EngineFault[] = [];
    const off = engine.onFault((event) => faults.push(event));
    engine.setConfig({ queueEngine: "scheduler" });
    const ask = (job: string, memory: number): { readonly id: string; readonly state: string } => engine.request({ holder: "shop", job, amounts: { memory } });

    const first = ask("first", 5000);
    const second = ask("second", 5000);
    expect([first.state, second.state]).toEqual(["granted", "waiting"]);
    // The end of the first lease gives the room, so the second one starts. The store has the grant too.
    engine.release(first.id);
    expect(engine.get(second.id)?.state).toBe("granted");
    expect(store.activeLeases().map((lease) => [lease.id, lease.state])).toEqual([[second.id, "granted"]]);
    expect(engine.queueEngineView()).toMatchObject({ engine: "scheduler", picks: "broker", starts: 0, faults: 3 });
    expect(faults.map((each) => [each.operation, String(each.error), each.repeat])).toEqual([false, true, true].map((repeat) => ["queue.pick", "Error: the scheduler package is broken", repeat]));

    // The engine picks again at the next tick after its fault.
    fault.on = false;
    expect(ask("third", 1000).state).toBe("granted");
    expect(engine.queueEngineView()).toMatchObject({ picks: "scheduler", starts: 1, faults: 3 });
    fault.on = true;
    expect(ask("fourth", 1000).state).toBe("granted");
    expect(faults.map((each) => each.repeat)).toEqual([false, true, true, false]);

    // A listener that left gets no event.
    off();
    fault.on = false;
    ask("fifth", 100);
    fault.on = true;
    expect(ask("sixth", 100).state).toBe("granted");
    expect(faults.length).toBe(4);
    engine.close();
  });
});
