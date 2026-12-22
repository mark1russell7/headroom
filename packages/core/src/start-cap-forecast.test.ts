import { random } from "@mark1russell7/rigor-generators";
import { describe, expect, it } from "vitest";
import { Engine } from "./engine.ts";
import type { Sampler } from "./sampler.ts";
import { START_CAP_BOUND_MS, START_CAP_PASS_GAP_MS, START_CAP_SHORT_WAIT_REASON, startCapForecast, type StartCapForecastFacts, type StartCapWait } from "./start-cap.ts";
import { Store } from "./store.ts";

const MINUTE = 60_000;
const NOW = 60 * MINUTE;
const OVER = { cap: 1000, machine: 1049, unseen: 0, own: 74 };

function facts(fields: Partial<StartCapForecastFacts> = {}): StartCapForecastFacts {
  return { id: "a", now: NOW, waits: [{ id: "a", since: NOW, requestedAt: NOW }], lastPassAt: null, forecast: null, boundMs: START_CAP_BOUND_MS, gapMs: START_CAP_PASS_GAP_MS, windowMs: 2 * MINUTE, sum: OVER, rates: new Map(), ...fields };
}

/** This function gives `count` waits of one start each, the oldest first. */
const line = (count: number): StartCapWait[] => Array.from({ length: count }, (_, at) => ({ id: `w${String(at).padStart(2, "0")}`, since: NOW - (count - at), requestedAt: NOW - (count - at) }));

describe("the forecast of the wait for the start cap", () => {
  it("gives the time of the pass of the lease while the computer alone is over the cap", () => {
    expect(startCapForecast(facts())).toEqual({ waitMs: 5 * MINUTE, place: 1, waiting: 1 });
    // 15 leases are ahead: 5 minutes for the first pass, then 15 gaps of 2 minutes.
    const waits = [...line(15), { id: "a", since: NOW, requestedAt: NOW }];
    const forecast = startCapForecast(facts({ waits }));
    expect(forecast).toMatchObject({ place: 16, waiting: 16 });
    expect(Math.round((forecast?.waitMs ?? 0) / MINUTE)).toBe(35);
    // The last pass of 1 minute ago holds the next one, and an old wait gets its pass at the end of the gap.
    expect(startCapForecast(facts({ waits: [{ id: "a", since: NOW - 9 * MINUTE, requestedAt: 0 }], lastPassAt: NOW - MINUTE }))?.waitMs).toBe(MINUTE);
    // A clock that went back does not hold a pass.
    expect(startCapForecast(facts({ waits: [{ id: "a", since: NOW - 9 * MINUTE, requestedAt: 0 }], lastPassAt: NOW + MINUTE }))?.waitMs).toBe(0);
  });

  it("gives a short time when the computer alone is under the cap", () => {
    const sum = { cap: 1000, machine: 600, unseen: 300, own: 200 };
    expect(startCapForecast(facts({ sum }))?.waitMs).toBe(4 * MINUTE);
    // The starts of the lease ahead count too, but the pass is the bound.
    const waits = [{ id: "b", since: 0, requestedAt: 0 }, { id: "a", since: NOW, requestedAt: NOW }];
    expect(startCapForecast(facts({ sum, waits, rates: new Map([["b", 900]]) }))).toEqual({ waitMs: 5 * MINUTE, place: 2, waiting: 2 });
  });

  it("gives no forecast with no read, with no wait for the cap and with the kernel pools at the drain level", () => {
    expect(startCapForecast(facts({ sum: null }))).toBeNull();
    expect(startCapForecast(facts({ id: "unknown" }))).toBeNull();
    expect(startCapForecast(facts({ forecast: 0 }))).toBeNull();
    expect(startCapForecast(facts({ forecast: 1 }))).not.toBeNull();
  });

  it.each(Array.from({ length: 20 }, (_, at) => at + 1))("is never shorter for a later place in the line (seed %i)", (seed) => {
    const draw = random(`start-cap-forecast-${seed}`);
    const waits = line(draw.int(2, 20)).map((wait) => ({ ...wait, since: wait.since - draw.int(0, 10) * MINUTE }));
    const lastPassAt = draw.int(0, 1) === 0 ? null : NOW - draw.int(0, 5) * MINUTE;
    const sum = { cap: 1000, machine: draw.int(500, 1500), unseen: draw.int(0, 500), own: 100 };
    const all = waits.map((wait) => startCapForecast(facts({ waits, lastPassAt, sum, id: wait.id, rates: new Map(waits.map((each) => [each.id, 100])) })));
    const ordered = [...all].sort((a, b) => (a?.place ?? 0) - (b?.place ?? 0));
    expect(ordered.map((each) => each?.place), `seed ${draw.seed}`).toEqual(waits.map((_, at) => at + 1));
    for (const [at, each] of ordered.entries()) expect(each?.waitMs, `seed ${draw.seed}`).toBeGreaterThanOrEqual(ordered[at - 1]?.waitMs ?? 0);
  });
});

describe("the forecast in the engine", () => {
  it("agrees with the grant of each lease, and keeps the outcome refused of a run that did not wait", () => {
    let now = 50_000_000;
    let sequence = 10_000;
    const sampler: Sampler = {
      memory: () => ({ totalMb: 28_000, availableMb: 20_000, commitMb: 30_000, commitLimitMb: 80_000, kernelPagedMb: 900, kernelNonpagedMb: 1000 }),
      processes: () => [],
      processSequence: () => sequence,
      bootedAt: () => now - 3 * 3_600_000,
      close: () => undefined,
    };
    const store = new Store(":memory:");
    const engine = new Engine({ sampler, store, now: () => now, sessionsDir: "/nowhere" });
    engine.setConfig({ startCap: [{ afterMs: 0, perMinute: 1000 }] });
    const reads = (count: number): void => {
      for (let read = 0; read < count; read += 1) {
        now += 10_000;
        sequence += 200;
        engine.tick();
      }
    };
    engine.tick();
    reads(12);
    const ttl = { ttlMs: 3_600_000 };
    const leases = ["pnpm e2e", "pnpm build", "tsc -b"].map((job) => engine.request({ holder: "shop", job, amounts: {}, ...ttl }));
    const forecasts = leases.map((lease) => engine.startCapForecast(lease.id));
    // The three leases came at the same time, so the ids give their order.
    expect(forecasts.map((each) => each?.waitMs).sort((a, b) => (a ?? 0) - (b ?? 0))).toEqual([300_000, 420_000, 540_000]);
    expect(engine.startCapForecast("unknown")).toBeNull();
    const short = engine.request({ holder: "shop", job: "pnpm lint", amounts: {}, ...ttl });
    engine.release(short.id, START_CAP_SHORT_WAIT_REASON);
    const from = now;
    reads(54);
    expect(leases.map((lease) => (engine.get(lease.id)?.grantedAt ?? 0) - from)).toEqual(forecasts.map((each) => each?.waitMs));
    expect(store.capHoldsSince(0).find((hold) => hold.leaseId === short.id)?.outcome).toBe("refused");
    engine.close();
  });
});
