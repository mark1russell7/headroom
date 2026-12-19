import type { DiskStatus, Lease, LeaseState, ProcessStarts, Status, SystemMemory } from "@headroom/core";
import { captureTelemetry } from "@mark1russell7/rigor-testkit/otel";
import { seedOf } from "@mark1russell7/rigor-generators";
import { MeterProvider, MetricReader } from "@opentelemetry/sdk-metrics";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  DISK_DROP_METRIC,
  DISK_FREE_METRIC,
  DISK_TOTAL_METRIC,
  LEASES_METRIC,
  MEMORY_AVAILABLE_METRIC,
  MEMORY_COMMIT_LIMIT_METRIC,
  MEMORY_COMMIT_METRIC,
  MEMORY_PRESSURE_METRIC,
  MEMORY_TOTAL_METRIC,
  MOUNTPOINT_ATTRIBUTE,
  OLDEST_WAIT_METRIC,
  readingMetrics,
  readingsOf,
  STARTS_METRIC,
  type Readings,
} from "./readings.ts";

type StatusPart = Pick<Status, "at" | "memory" | "starts" | "disks" | "leases">;

const AT = 1_800_000_000_000;

/** This function gives a lease with the state `state`, the reason `reason` and a request `ageMs` before `AT`. */
function lease(id: string, state: LeaseState, ageMs: number, reason: string | null = null): Lease {
  return {
    id,
    holder: "test",
    job: "pnpm test",
    amounts: { memory: 512 },
    priority: 0,
    pid: null,
    ttlMs: 60_000,
    state,
    requestedAt: AT - ageMs,
    grantedAt: state === "granted" ? AT - ageMs : null,
    endedAt: null,
    heartbeatAt: AT,
    reason,
    peakMb: null,
  };
}

const memory: SystemMemory = {
  totalMb: 32_000,
  availableMb: 12_000,
  commitMb: 20_000,
  commitLimitMb: 40_000,
  kernelPagedMb: 500,
  kernelNonpagedMb: 300,
  pressure: { someAvg10: 1.5, someAvg60: 0.75, fullAvg10: 0.25, fullAvg60: 0.125 },
};
const starts: ProcessStarts = { perMinute: 42, exact: false, spanMs: 600_000, owners: [], jobs: [] };
const disks: DiskStatus[] = [
  { mount: "/", freeMb: 50_000, totalMb: 200_000, dropMbPerHour: 12 },
  { mount: "/data", freeMb: 900_000, totalMb: 1_000_000, dropMbPerHour: 0 },
];

const status: StatusPart = {
  at: AT,
  memory,
  starts,
  disks,
  leases: [
    lease("a", "granted", 60_000),
    lease("b", "waiting", 90_000, "waits for memory: 2048 MB free of 4096 MB"),
    lease("c", "waiting", 30_000, "waits for memory: 2048 MB free of 4096 MB"),
    lease("d", "waiting", 600_000, "waits until ac"),
  ],
};

describe("the readings of the computer", () => {
  it("gives the memory, the stalls, the starts, the drives, the leases and the waits of a status", () => {
    expect(readingsOf(status, "host-a")).toEqual({
      host: "host-a",
      at: AT,
      memory: { totalMb: 32_000, availableMb: 12_000, commitMb: 20_000, commitLimitMb: 40_000 },
      pressure: { someAvg10: 1.5, someAvg60: 0.75, fullAvg10: 0.25, fullAvg60: 0.125 },
      starts: { perMinute: 42, exact: false },
      disks: [
        { mount: "/", freeMb: 50_000, totalMb: 200_000, dropMbPerHour: 12 },
        { mount: "/data", freeMb: 900_000, totalMb: 1_000_000, dropMbPerHour: 0 },
      ],
      // The lease that waits for a condition is not in the waits for room, so its long wait is not the oldest wait.
      leases: { granted: 1, waiting: 2, waitingForCondition: 1 },
      waits: { oldestMs: 90_000 },
      guests: null,
      book: null,
    } satisfies Readings);
  });

  it("gives no stalls on a computer with no PSI, and a wait of 0 with no lease that waits for room", () => {
    const { pressure: _pressure, ...windows } = memory;
    const readings = readingsOf({ ...status, memory: windows, leases: [lease("a", "granted", 1000)] }, "host-b");
    expect(readings.pressure).toBeNull();
    expect(readings.waits.oldestMs).toBe(0);
  });

  it("counts each active lease one time, and the oldest wait is the wait of a lease that waits for room (seeded property)", () => {
    const states = fc.constantFrom<LeaseState>("granted", "waiting", "released", "expired", "cancelled");
    const leases = fc.array(
      fc.record({ state: states, ageMs: fc.integer({ min: 0, max: 86_400_000 }), condition: fc.boolean() }),
      { maxLength: 40 },
    );
    fc.assert(
      fc.property(leases, (rows) => {
        const list = rows.map((row, index) => lease(String(index), row.state, row.ageMs, row.condition ? "waits until ac" : "waits for memory"));
        const readings = readingsOf({ ...status, leases: list }, "host-c");
        const active = list.filter((each) => each.state === "granted" || each.state === "waiting").length;
        expect(readings.leases.granted + readings.leases.waiting + readings.leases.waitingForCondition).toBe(active);
        const roomWaits = rows.filter((row) => row.state === "waiting" && !row.condition).map((row) => row.ageMs);
        expect(readings.waits.oldestMs).toBe(roomWaits.length === 0 ? 0 : Math.max(...roomWaits));
      }),
      { seed: seedOf("headroom readings lease counts"), numRuns: 300 },
    );
  });
});

/** A reader that collects when the test asks. */
class TestReader extends MetricReader {
  protected override async onShutdown(): Promise<void> {}
  protected override async onForceFlush(): Promise<void> {}
}

/** One data point of a collection: the name of its metric, its attributes and its value. */
interface Point {
  readonly name: string;
  readonly attributes: Readonly<Record<string, unknown>>;
  readonly value: unknown;
}

/** This function gives each data point of one collection of `reader`. */
async function collect(reader: TestReader): Promise<Point[]> {
  const { resourceMetrics } = await reader.collect();
  return resourceMetrics.scopeMetrics.flatMap((scope) =>
    scope.metrics.flatMap((metric) => metric.dataPoints.map((point) => ({ name: metric.descriptor.name, attributes: point.attributes, value: point.value }))),
  );
}

describe("the metrics of the readings", () => {
  it("observes each reading with the attributes of the stalls, the drives and the lease states", async () => {
    const reader = new TestReader();
    const provider = new MeterProvider({ readers: [reader] });
    const metrics = readingMetrics(() => readingsOf(status, "host-a"), provider.getMeter("test"));
    const points = await collect(reader);
    const value = (name: string, attributes: Record<string, unknown> = {}): unknown =>
      points.find((point) => point.name === name && Object.entries(attributes).every(([key, wanted]) => point.attributes[key] === wanted))?.value;
    expect(value(MEMORY_TOTAL_METRIC)).toBe(32_000);
    expect(value(MEMORY_AVAILABLE_METRIC)).toBe(12_000);
    expect(value(MEMORY_COMMIT_METRIC)).toBe(20_000);
    expect(value(MEMORY_COMMIT_LIMIT_METRIC)).toBe(40_000);
    expect(value(MEMORY_PRESSURE_METRIC, { "headroom.pressure.kind": "some", "headroom.pressure.window": "10s" })).toBe(1.5);
    expect(value(MEMORY_PRESSURE_METRIC, { "headroom.pressure.kind": "full", "headroom.pressure.window": "60s" })).toBe(0.125);
    expect(value(STARTS_METRIC, { "headroom.starts.exact": false })).toBe(42);
    expect(value(DISK_FREE_METRIC, { [MOUNTPOINT_ATTRIBUTE]: "/data" })).toBe(900_000);
    expect(value(DISK_TOTAL_METRIC, { [MOUNTPOINT_ATTRIBUTE]: "/" })).toBe(200_000);
    expect(value(DISK_DROP_METRIC, { [MOUNTPOINT_ATTRIBUTE]: "/" })).toBe(12);
    expect(value(LEASES_METRIC, { "headroom.lease.state": "granted" })).toBe(1);
    expect(value(LEASES_METRIC, { "headroom.lease.state": "waiting" })).toBe(2);
    expect(value(LEASES_METRIC, { "headroom.lease.state": "condition" })).toBe(1);
    expect(value(OLDEST_WAIT_METRIC)).toBe(90);
    // A lease id is high cardinality: no point has it as an attribute.
    expect(points.some((point) => Object.keys(point.attributes).some((key) => key.includes("lease.id")))).toBe(false);
    metrics.stop();
    await provider.shutdown();
  });

  it("gives the metrics of each reading to the capture of the telemetry", async () => {
    const capture = captureTelemetry();
    const metrics = readingMetrics(() => readingsOf(status, "host-a"), capture.meterProvider.getMeter("test"));
    const names = new Set((await capture.metricPoints()).map((point) => point.name));
    expect([...names].sort()).toEqual(
      [
        MEMORY_TOTAL_METRIC,
        MEMORY_AVAILABLE_METRIC,
        MEMORY_COMMIT_METRIC,
        MEMORY_COMMIT_LIMIT_METRIC,
        MEMORY_PRESSURE_METRIC,
        STARTS_METRIC,
        DISK_FREE_METRIC,
        DISK_TOTAL_METRIC,
        DISK_DROP_METRIC,
        LEASES_METRIC,
        OLDEST_WAIT_METRIC,
      ].sort(),
    );
    metrics.stop();
    await capture.shutdown();
  });

  it("gives no observation after the stop or from a read that throws, and no stall points with no PSI", async () => {
    const capture = captureTelemetry();
    readingMetrics(() => readingsOf(status, "host-a"), capture.meterProvider.getMeter("stopped")).stop();
    const failing = readingMetrics(() => {
      throw new Error("no engine");
    }, capture.meterProvider.getMeter("failing"));
    const { pressure: _pressure, ...windows } = memory;
    const metrics = readingMetrics(() => readingsOf({ ...status, memory: windows }, "host-b"), capture.meterProvider.getMeter("test"));
    const points = await capture.metricPoints();
    expect(points.filter((point) => point.name === MEMORY_TOTAL_METRIC)).toHaveLength(1);
    expect(points.some((point) => point.name === MEMORY_PRESSURE_METRIC)).toBe(false);
    failing.stop();
    metrics.stop();
    await capture.shutdown();
  });
});
