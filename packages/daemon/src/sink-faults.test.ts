/**
 * The fault tests of the query of the readings. A plan of rigor-chaos is data, and rigor-proxy applies it to the connections
 * between the query and a real sink. Under each plan, the readings of a computer are exact or their metric is in `failed`.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_FAULT_RANGES, faultPlan, faultPlanOf, type FaultKind, type FaultPlan } from "@mark1russell7/rigor-chaos";
import { startFaultProxy, type FaultProxy } from "@mark1russell7/rigor-proxy";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { sendReadings, startRealSink, type RealSink } from "./fixtures/real-sink.ts";
import { readingsOf, type Readings } from "./readings.ts";
import { HOST_METRICS, sinkReadings, type HostReadingsAnswer } from "./sink-readings.ts";

const READINGS: Readings = {
  ...readingsOf(
    {
      at: 0,
      memory: { totalMb: 32_000, availableMb: 12_000, commitMb: 20_000, commitLimitMb: 40_000, kernelPagedMb: 0, kernelNonpagedMb: 0, pressure: { someAvg10: 1.5, someAvg60: 0.75, fullAvg10: 0.25, fullAvg60: 0.125 } },
      starts: { perMinute: 42, exact: true, spanMs: 600_000, owners: [], jobs: [] },
      disks: [],
      leases: [],
    },
    "host-a",
  ),
  disks: [{ mount: "/", freeMb: 50_000, totalMb: 100_000, dropMbPerHour: 12 }],
  leases: { granted: 3, waiting: 2, waitingForCondition: 1 },
  waits: { oldestMs: 90_000 },
};

const folder = mkdtempSync(join(tmpdir(), "headroom-sink-faults-"));
let sink: RealSink;
beforeAll(async () => {
  sink = await startRealSink(join(folder, "sink.db"));
  await sendReadings(sink.endpoint, "host-a", () => READINGS);
});
afterAll(async () => {
  await sink.stop();
  rmSync(folder, { recursive: true, force: true });
});

const proxies: FaultProxy[] = [];
afterEach(async () => {
  for (const proxy of proxies.splice(0)) await proxy.close();
});

/** This function asks the sink through a proxy with the plan. */
async function askWith(plan: FaultPlan, timeoutMs = 5_000): Promise<{ readonly proxy: FaultProxy; readonly answer: HostReadingsAnswer | Error }> {
  const proxy = await startFaultProxy({ target: { port: Number(new URL(sink.endpoint).port) }, plan, protocol: "tcp" });
  proxies.push(proxy);
  const answer = await sinkReadings({ baseUrl: `http://127.0.0.1:${proxy.port}`, timeoutMs }).catch((error: unknown) => error as Error);
  return { proxy, answer };
}

/** This function examines an answer: each part of the computer is exact, or it is `null` and a metric of it is in `failed`. */
function examine(answer: HostReadingsAnswer): void {
  expect(answer.hosts.map((host) => host.host)).toEqual(["host-a"]);
  const [host] = answer.hosts;
  expect(host?.missing).toEqual(answer.failed);
  for (const part of ["memory", "pressure", "starts", "leases", "waits"] as const) {
    if (host?.[part] === null) expect(answer.failed.length).toBeGreaterThan(0);
    else expect(host?.[part]).toEqual(READINGS[part]);
  }
  if (host?.disks.length === 0) expect(answer.failed.some((metric) => metric.includes("disk") || metric.includes("filesystem"))).toBe(true);
  else expect(host?.disks).toEqual(READINGS.disks);
}

describe("the query of the readings under a fault plan", () => {
  it.each(["delay", "split", "stall"] as const)("gives the exact readings under %s in each connection", async (kind: FaultKind) => {
    const plan = faultPlan(
      {
        connections: HOST_METRICS.length,
        perConnection: 1,
        kinds: { [kind]: 1 },
        within: { byte: 200 },
        ranges: { ...DEFAULT_FAULT_RANGES, delayMs: [5, 40], delayForMs: [50, 100], stallMs: [20, 100], splitPieces: [2, 8], splitGapMs: [1, 10] },
      },
      `headroom sink readings ${kind}`,
    );
    const { proxy, answer } = await askWith(plan);
    expect(proxy.records.length).toBeGreaterThan(0);
    if (answer instanceof Error) throw answer;
    expect(answer.failed).toEqual([]);
    examine(answer);
  });

  it.each([
    ["cut", { kind: "cut" }],
    ["reset", { kind: "reset" }],
    ["stall", { kind: "stall", ms: 30_000 }],
  ] as const)("gives the other metrics when a %s stops three of the requests, and names the three", async (_name, fault) => {
    const plan = faultPlanOf([0, 4, 7].map((connection) => ({ connection, direction: "down" as const, at: { byte: 60 }, ...fault })));
    const { proxy, answer } = await askWith(plan, 1_000);
    expect(proxy.records).toHaveLength(3);
    if (answer instanceof Error) throw answer;
    expect(answer.failed).toHaveLength(3);
    examine(answer);
  });

  it("fails when each request fails", async () => {
    const { answer } = await askWith(faultPlanOf(HOST_METRICS.map((_, connection) => ({ connection, direction: "down" as const, at: { byte: 60 }, kind: "reset" as const }))));
    expect(answer).toBeInstanceOf(Error);
  });
});
