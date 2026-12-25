/**
 * The fault tests of the listener of the tailnet (H337). A seeded plan of rigor-chaos is data, and rigor-proxy applies it to
 * the connections between a caller and the listener. Under each plan, a call gives the exact readings or fails, and the
 * daemon keeps its local face, its listener and its free connections.
 */
import { DEFAULT_FAULT_RANGES, faultPlan, faultPlanOf, type FaultKind, type FaultPlan } from "@mark1russell7/rigor-chaos";
import { startFaultProxy, type FaultProxy } from "@mark1russell7/rigor-proxy";
import { afterEach, describe, expect, it, vi } from "vitest";
import { call, LOCAL_TOKEN, READINGS, startTailnetHost, TAILNET_TOKEN, type TailnetHost } from "./fixtures/tailnet-host.ts";
import type { Readings } from "./readings.ts";
import { TAILNET_BASE_PATH, TAILNET_LIMITS, type TailnetLimits } from "./tailnet.ts";

const READ = ["readings", "status"] as const;
/** The calls of each plan. Each call opens a connection of its own. */
const CALLS = 6;
/** The limits of the tests: the limits of the daemon with shorter times, so a test does not wait 10 seconds. */
const LIMITS: TailnetLimits = { ...TAILNET_LIMITS, headersTimeoutMs: 300, requestTimeoutMs: 600, checkEveryMs: 25 };

const stops: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const stop of stops.splice(0).reverse()) await stop();
});

/** This function starts the host and a proxy with the plan before its listener of the tailnet. */
async function startWith(plan: FaultPlan, limits: TailnetLimits = LIMITS): Promise<{ host: TailnetHost; proxy: FaultProxy; direct: string; faulty: string }> {
  const host = await startTailnetHost({ address: "127.0.0.1", port: 0, token: TAILNET_TOKEN }, { limits });
  stops.push(host.stop);
  const direct = host.tailnet?.endpoint() ?? "";
  const proxy = await startFaultProxy({ target: { port: Number(new URL(direct).port) }, plan, protocol: "tcp" });
  stops.push(() => proxy.close());
  return { host, proxy, direct, faulty: `http://127.0.0.1:${proxy.port}${TAILNET_BASE_PATH}` };
}

/** This function makes one call through the proxy, on a connection of its own. It gives the readings, or the error of the call. */
async function faultyCall(url: string): Promise<{ readonly readings: Readings } | { readonly error: unknown }> {
  try {
    const response = await fetch(`${url}/readings/status`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${TAILNET_TOKEN}`, connection: "close" },
      body: "{}",
      signal: AbortSignal.timeout(5_000),
    });
    const text = await response.text();
    if (!response.ok) return { error: new Error(`${response.status}: ${text}`) };
    return { readings: (JSON.parse(text) as { data?: Readings }).data ?? (JSON.parse(text) as Readings) };
  } catch (error) {
    return { error };
  }
}

/** A plan of each kind: one fault in each connection, inside the first 200 bytes, so each fault occurs in the request or in the answer. */
const planOf = (kind: FaultKind): FaultPlan =>
  faultPlan(
    {
      connections: CALLS,
      perConnection: 1,
      kinds: { [kind]: 1 },
      within: { byte: 200 },
      ranges: { ...DEFAULT_FAULT_RANGES, delayMs: [5, 40], delayForMs: [50, 100], stallMs: [20, 100], splitPieces: [2, 8], splitGapMs: [1, 10] },
    },
    `headroom tailnet ${kind}`,
  );

describe("the listener of the tailnet under a fault plan", () => {
  it.each([
    ["delay", true],
    ["split", true],
    ["stall", true],
    ["cut", false],
    ["reset", false],
  ] as const)("keeps its readings and the local face under %s", async (kind, survives) => {
    const { host, proxy, direct, faulty } = await startWith(planOf(kind));
    const results = await Promise.all(Array.from({ length: CALLS }, () => faultyCall(faulty)));
    // The plan occurred: a run with no fault shows nothing.
    expect(proxy.records.length).toBeGreaterThan(0);
    // A call gives the exact readings or an error. It never gives a part of the readings.
    for (const result of results) if ("readings" in result) expect(result.readings).toEqual(READINGS);
    // A slow network loses no call. A cut or a reset loses the calls that it hits.
    if (survives) expect(results.filter((each) => "error" in each)).toEqual([]);
    else expect(results.some((each) => "error" in each)).toBe(true);
    expect(await call<Readings>(host.local, LOCAL_TOKEN, READ)).toEqual(READINGS);
    expect(await call<Readings>(direct, TAILNET_TOKEN, READ)).toEqual(READINGS);
    expect(host.exits).toEqual([]);
  });

  it("frees the connections of callers that stop in the middle of a request, so the next caller gets its readings", async () => {
    // Each connection stalls in its headers for much longer than the limits, and the callers use all the connections.
    const held = 2;
    const plan = faultPlanOf(Array.from({ length: held }, (_, connection) => ({ connection, direction: "up" as const, at: { byte: 40 }, kind: "stall" as const, ms: 30_000 })));
    const { host, proxy, direct, faulty } = await startWith(plan, { ...LIMITS, maxConnections: held });
    const slow = Array.from({ length: held }, () => faultyCall(faulty));
    await vi.waitFor(() => expect(proxy.records).toHaveLength(held));
    // The local face has a listener of its own, so it answers while the callers hold the listener of the tailnet.
    expect(await call<Readings>(host.local, LOCAL_TOKEN, READ)).toEqual(READINGS);
    await vi.waitFor(async () => expect(await call<Readings>(direct, TAILNET_TOKEN, READ)).toEqual(READINGS), { timeout: 4_000, interval: 50 });
    // The listener answered 408 or closed the connection. No held call got readings.
    for (const result of await Promise.all(slow)) expect("error" in result).toBe(true);
  }, 15_000);
});
