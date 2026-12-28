import type { DiskStatus, Lease, LeaseState, ProcessStarts, Status, SystemMemory } from "@headroom/core";
import { captureTelemetry } from "@mark1russell7/rigor-testkit/otel";
import { seedOf } from "@mark1russell7/rigor-generators";
import { MB } from "@headroom/core";
import { NO_NODE } from "./node-watch.ts";
import { invokeProcedure } from "@procedures/client";
import { homedir } from "node:os";
import { MeterProvider, MetricReader } from "@opentelemetry/sdk-metrics";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  DISK_DROP_METRIC,
  DISK_TOTAL_METRIC,
  DISK_USAGE_METRIC,
  FILESYSTEM_STATE_ATTRIBUTE,
  HOME_LABEL,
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
  readingsProcedure,
  readingsSchema,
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
/** The parts of the rate of a drive that the readings do not use. */
const FLAT = { dropSpread: null, droppedMb: 0, windowMinutes: 60, trend: null, swing: null } as const;
const disks: DiskStatus[] = [
  { mount: "/", freeMb: 50_000, totalMb: 200_000, dropMbPerHour: 12, ...FLAT },
  { mount: "/data", freeMb: 900_000, totalMb: 1_000_000, dropMbPerHour: 0, ...FLAT },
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
      format: "headroom-readings/1",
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
      tree: [
        { id: "a", parent: null, state: "granted", memoryMb: 512, requestedAt: AT - 60_000, grantedAt: AT - 60_000 },
        { id: "b", parent: null, state: "waiting", memoryMb: 512, requestedAt: AT - 90_000, grantedAt: null },
        { id: "c", parent: null, state: "waiting", memoryMb: 512, requestedAt: AT - 30_000, grantedAt: null },
        { id: "d", parent: null, state: "condition", memoryMb: 512, requestedAt: AT - 600_000, grantedAt: null },
      ],
      waits: { oldestMs: 90_000 },
      startLog: null,
      guests: null,
      guestsAt: null,
      book: null,
    } satisfies Readings);
  });

  it("gives the label home to the drive of the home folder, in the readings and in the mount point of the metrics", async () => {
    const homeStatus: StatusPart = { ...status, disks: [{ mount: "/", freeMb: 1, totalMb: 2, dropMbPerHour: 0, ...FLAT }, { mount: "/srv/homes/someone", freeMb: 3, totalMb: 4, dropMbPerHour: 0, ...FLAT }] };
    const readings = readingsOf(homeStatus, "host-a", NO_NODE, { home: "/srv/homes/someone" });
    expect(readings.disks.map((disk) => disk.mount)).toEqual(["/", HOME_LABEL]);
    expect(JSON.stringify(readings)).not.toContain("someone");
    const reader = new TestReader();
    const provider = new MeterProvider({ readers: [reader] });
    const metrics = readingMetrics(() => readings, provider.getMeter("test"));
    const points = await collect(reader);
    expect(JSON.stringify(points)).not.toContain("someone");
    expect(points.some((point) => point.attributes[MOUNTPOINT_ATTRIBUTE] === "home")).toBe(true);
    metrics.stop();
    await provider.shutdown();
    // A trailing slash and the default home folder of the process give the same label.
    expect(readingsOf(homeStatus, "host-a", NO_NODE, { home: "/srv/homes/someone/" }).disks[1]?.mount).toBe("home");
    expect(readingsOf({ ...status, disks: [{ mount: homedir(), freeMb: 1, totalMb: 2, dropMbPerHour: 0, ...FLAT }] }, "host-a").disks[0]?.mount).toBe("home");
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

describe("the lease tree of the readings", () => {
  const inner = (id: string, parent: string, state: LeaseState = "granted"): Lease => ({ ...lease(id, state, 1000), parent });

  it("puts an inner lease after its outer lease, and an inner lease of an ended lease is a root", () => {
    const leases = [inner("c", "b"), inner("b", "a"), lease("a", "granted", 5000), lease("gone", "released", 9000), inner("d", "gone")];
    const { tree } = readingsOf({ ...status, leases }, "host-a");
    const order = tree.map((row) => row.id);
    expect(order.indexOf("a")).toBeLessThan(order.indexOf("b"));
    expect(order.indexOf("b")).toBeLessThan(order.indexOf("c"));
    expect(tree.map((row) => [row.id, row.parent]).sort()).toEqual([["a", null], ["b", "a"], ["c", "b"], ["d", null]]);
  });

  it("gives no job, no holder and no reason, and a lease with no memory gives 0", () => {
    const secret = "deploy --to private-place";
    const row: Lease = { ...lease("a", "waiting", 1000, `waits for memory after ${secret}`), job: secret, holder: "someone", amounts: { cpu: 1 } };
    const readings = readingsOf({ ...status, leases: [row] }, "host-a");
    expect(readings.tree).toEqual([{ id: "a", parent: null, state: "waiting", memoryMb: 0, requestedAt: AT - 1000, grantedAt: null }]);
    expect(JSON.stringify(readings.tree)).not.toMatch(/private-place|someone/);
  });

  it("agrees with the counts, names only parents in the tree, and has each parent first (seeded property)", () => {
    const row = fc.record({ state: fc.constantFrom<LeaseState>("granted", "waiting", "released", "expired", "cancelled"), condition: fc.boolean(), outer: fc.option(fc.nat({ max: 30 })) });
    fc.assert(
      fc.property(fc.array(row, { maxLength: 30 }), (rows) => {
        // An outer lease has a smaller number, so the tree has no loop. The list has the inner leases first.
        const leases = rows
          .map((one, index): Lease => ({
            ...lease(`l${index}`, one.state, 1000 * index, one.condition ? "waits until ac" : "waits for memory"),
            ...(one.outer !== null && one.outer < index ? { parent: `l${one.outer}` } : {}),
          }))
          .reverse();
        const readings = readingsOf({ ...status, leases }, "host-a");
        const seen = new Set<string>();
        for (const each of readings.tree) {
          if (each.parent !== null) expect(seen.has(each.parent)).toBe(true);
          expect(seen.has(each.id)).toBe(false);
          seen.add(each.id);
        }
        const of = (state: string): number => readings.tree.filter((each) => each.state === state).length;
        expect({ granted: of("granted"), waiting: of("waiting"), waitingForCondition: of("condition") }).toEqual(readings.leases);
        expect(readingsSchema.safeParse(readings).success).toBe(true);
      }),
      { seed: seedOf("headroom readings lease tree"), numRuns: 300 },
    );
  });
});

describe("the output schema of readings.status", () => {
  const readings = readingsOf(status, "host-a", NO_NODE, { home: "/srv/homes/none" });
  it("accepts the readings of a status, with or without stalls", () => {
    expect(readingsSchema.safeParse(readings).success).toBe(true);
    expect(readingsSchema.safeParse({ ...readings, pressure: null }).success).toBe(true);
  });

  it("has the format and the guests of a node: the format is checked, and a guest has no unknown field", () => {
    expect(readings.format).toBe("headroom-readings/1");
    const guest = { id: 100, kind: "vm", name: "build-1", memoryMb: 1024, running: true, usedMb: 512 };
    const node = {
      ...readings,
      guests: [guest],
      guestsAt: 1234,
      book: { checkedAt: 1234, differences: [{ kind: "guest-size", subject: "vm 100", book: 1, actual: 2, text: "The vm 100 differs.", since: 1000 }] },
    };
    expect(readingsSchema.safeParse(node).success).toBe(true);
    expect(readingsSchema.safeParse({ ...node, format: "headroom-readings/2" }).success).toBe(false);
    expect(readingsSchema.safeParse({ ...node, guests: [{ ...guest, config: "/etc/pve/x" }] }).success).toBe(false);
    expect(readingsSchema.safeParse({ ...node, book: { checkedAt: 1, differences: [{ kind: "other", subject: "", book: null, actual: null, text: "", since: 1 }] } }).success).toBe(false);
  });

  it("gives the lag of the start log: the median, the p99 and the largest lag of 24 hours, with the state of the gate", async () => {
    const startLog = { state: "above", limitMs: 250, p50Ms: 62.5, p99Ms: 310, maxMs: 2327, covered: 0.98 } as const;
    const read = readingsOf(status, "host-a", NO_NODE, { home: "/srv/homes/none", startLog });
    expect(read.startLog).toEqual({ p50Ms: 62.5, p99Ms: 310, maxMs: 2327, covered: 0.98, state: "above" });
    expect(await invokeProcedure(readingsProcedure(() => read), {})).toEqual({ kind: "value", value: read });
    // A clock that goes back gives a lag below 0. It does not stop the other readings.
    expect(readingsSchema.safeParse({ ...read, startLog: { ...read.startLog, p50Ms: -4 } }).success).toBe(true);
    expect(readingsSchema.safeParse({ ...read, startLog: { ...read.startLog, state: "ok" } }).success).toBe(false);
    expect(readings.startLog).toBeNull();
  });

  it("refuses an unknown field, a missing field and a wrong type, at each level", () => {
    expect(readingsSchema.safeParse({ ...readings, extra: 1 }).success).toBe(false);
    expect(readingsSchema.safeParse({ ...readings, memory: { ...readings.memory, extra: 1 } }).success).toBe(false);
    expect(readingsSchema.safeParse({ ...readings, disks: [{ ...readings.disks[0], path: "/home/x" }] }).success).toBe(false);
    expect(readingsSchema.safeParse({ ...readings, tree: [{ ...readings.tree[0], job: "pnpm test" }] }).success).toBe(false);
    const { leases: _leases, ...noLeases } = readings;
    expect(readingsSchema.safeParse(noLeases).success).toBe(false);
    expect(readingsSchema.safeParse({ ...readings, at: "now" }).success).toBe(false);
    expect(readingsSchema.safeParse({ ...readings, starts: { perMinute: 1, exact: "yes" } }).success).toBe(false);
  });

  it("is the output of the procedure readings.status: a handler that gives a wrong shape fails the call", async () => {
    const good = await invokeProcedure(readingsProcedure(() => readings), {});
    expect(good).toEqual({ kind: "value", value: readings });
    const bad = readingsProcedure(() => ({ ...readings, disks: [{ ...readings.disks[0], path: "/home/x" }] }) as unknown as Readings);
    await expect(invokeProcedure(bad, {})).rejects.toThrow(/Output validation failed for readings/);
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
  readonly unit: string;
}

/** This function gives each data point of one collection of `reader`. */
async function collect(reader: TestReader): Promise<Point[]> {
  const { resourceMetrics } = await reader.collect();
  return resourceMetrics.scopeMetrics.flatMap((scope) =>
    scope.metrics.flatMap((metric) => metric.dataPoints.map((point) => ({ name: metric.descriptor.name, attributes: point.attributes, value: point.value, unit: metric.descriptor.unit }))),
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
    // The names are from the semantic conventions, and the values are in bytes.
    expect([MEMORY_TOTAL_METRIC, MEMORY_AVAILABLE_METRIC, DISK_USAGE_METRIC, DISK_TOTAL_METRIC]).toEqual([
      "system.memory.limit",
      "system.memory.linux.available",
      "system.filesystem.usage",
      "system.filesystem.limit",
    ]);
    expect(value(MEMORY_TOTAL_METRIC)).toBe(32_000 * MB);
    expect(value(MEMORY_AVAILABLE_METRIC)).toBe(12_000 * MB);
    expect(value(MEMORY_COMMIT_METRIC)).toBe(20_000);
    expect(value(MEMORY_COMMIT_LIMIT_METRIC)).toBe(40_000);
    expect(value(MEMORY_PRESSURE_METRIC, { "headroom.pressure.kind": "some", "headroom.pressure.window": "10s" })).toBe(1.5);
    expect(value(MEMORY_PRESSURE_METRIC, { "headroom.pressure.kind": "full", "headroom.pressure.window": "60s" })).toBe(0.125);
    expect(value(STARTS_METRIC, { "headroom.starts.exact": false })).toBe(42);
    expect(value(DISK_USAGE_METRIC, { [MOUNTPOINT_ATTRIBUTE]: "/data", [FILESYSTEM_STATE_ATTRIBUTE]: "free" })).toBe(900_000 * MB);
    expect(value(DISK_TOTAL_METRIC, { [MOUNTPOINT_ATTRIBUTE]: "/" })).toBe(200_000 * MB);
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

  it("gives each metric the unit of its value: bytes for the names of the semantic conventions, MiBy for the other amounts", async () => {
    const reader = new TestReader();
    const provider = new MeterProvider({ readers: [reader] });
    const metrics = readingMetrics(() => readingsOf(status, "host-a"), provider.getMeter("test"));
    const points = await collect(reader);
    const unit = (name: string): unknown => points.find((point) => point.name === name)?.unit;
    for (const name of [MEMORY_TOTAL_METRIC, MEMORY_AVAILABLE_METRIC, DISK_USAGE_METRIC, DISK_TOTAL_METRIC]) expect(unit(name)).toBe("By");
    for (const name of [MEMORY_COMMIT_METRIC, MEMORY_COMMIT_LIMIT_METRIC]) expect(unit(name)).toBe("MiBy");
    expect(unit(DISK_DROP_METRIC)).toBe("MiBy/h");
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
        DISK_USAGE_METRIC,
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
