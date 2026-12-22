import { afterEach, describe, expect, it, vi } from "vitest";
import { Engine } from "./engine.ts";
import type { Sampler } from "./sampler.ts";
import { Store } from "./store.ts";

const sampler: Sampler = {
  memory: () => ({ totalMb: 28_000, availableMb: 5_000, commitMb: 30_000, commitLimitMb: 80_000, kernelPagedMb: 900, kernelNonpagedMb: 1000 }),
  processes: () => [],
  close: () => undefined,
};

afterEach(() => {
  vi.useRealTimers();
});

describe("the open wait of a lease with no process", () => {
  it("is a heartbeat for its whole time, and stops being one at its end", async () => {
    vi.useFakeTimers({ now: 1_000_000 });
    const engine = new Engine({ sampler, store: new Store(":memory:"), sessionsDir: "/nowhere", reserveMb: 1000 });
    const holder = engine.request({ holder: "other", job: "build", amounts: { memory: 3000 }, pid: process.pid });
    const lease = engine.request({ holder: "session", job: "vitest", amounts: { memory: 2000 }, ttlMs: 30_000 });
    expect([holder.state, lease.state]).toEqual(["granted", "waiting"]);
    const wait = engine.waitFor(lease.id, { timeoutMs: 600_000 });
    // 5 minutes: ten times the heartbeat limit of the lease.
    for (let step = 0; step < 60; step += 1) {
      await vi.advanceTimersByTimeAsync(5000);
      engine.tick();
    }
    expect(engine.jobs({ query: lease.id })[0]?.state).toBe("queued");
    engine.release(holder.id, "done");
    expect(await wait).toMatchObject({ id: lease.id, state: "granted" });
    // After the wait, only the client keeps the lease.
    for (let step = 0; step < 8; step += 1) {
      await vi.advanceTimersByTimeAsync(5000);
      engine.tick();
    }
    expect(engine.jobs({ query: lease.id })[0]).toMatchObject({ state: "exited" });
    engine.close();
  });
});
