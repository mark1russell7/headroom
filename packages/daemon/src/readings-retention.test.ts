import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { msFiletime, StartLogWriter, type DiskStatus, type Status } from "@headroom/core";
import { captureTelemetry } from "@mark1russell7/rigor-testkit/otel";
import { describe, expect, it } from "vitest";
import { readingMetrics, readingsOf } from "./readings.ts";
import { POINT_BASE_BYTES, READING_SERIES, READINGS_AGE_MS, READINGS_DRIVES, readingsRetention, retentionFile, retentionText } from "./readings-retention.ts";
import { SERVICE_NAME } from "./spans.ts";
import { startLagCheck } from "./start-lag-check.ts";

const AT = 1_800_000_000_000;
const MIN = 60_000;
/** The largest sum of all rules of a sink (`HARD_LIMIT_BYTES` of `@mark1russell7/otel-sink`). */
const SINK_LIMIT_BYTES = 1024 * 1024 * 1024;

/** The status of a computer with the full number of drives and with memory stalls: each series of the readings has a point. */
const status: Pick<Status, "at" | "memory" | "starts" | "disks" | "leases"> = {
  at: AT,
  memory: {
    totalMb: 32_000,
    availableMb: 12_000,
    commitMb: 20_000,
    commitLimitMb: 40_000,
    kernelPagedMb: 500,
    kernelNonpagedMb: 300,
    pressure: { someAvg10: 1.5, someAvg60: 0.75, fullAvg10: 0.25, fullAvg60: 0.125 },
  },
  starts: { perMinute: 42, exact: false, spanMs: 600_000, owners: [], jobs: [] },
  disks: Array.from(
    { length: READINGS_DRIVES },
    (_, each): DiskStatus => ({ mount: `/mnt/drive-${each}`, freeMb: 50_000, totalMb: 200_000, dropMbPerHour: 12, dropSpread: null, droppedMb: 0, windowMinutes: 60, trend: null, swing: null }),
  ),
  leases: [],
};

/** A point of the capture: its metric and its attributes. */
interface Sent {
  readonly name: string;
  readonly attributes: Readonly<Record<string, unknown>>;
}

/** This function gives the points of one export of the daemon, on a computer with a start log. */
async function pointsOfOneExport(): Promise<readonly Sent[]> {
  const capture = captureTelemetry();
  const meter = capture.meterProvider.getMeter("test");
  const folder = mkdtempSync(join(tmpdir(), "headroom-retention-"));
  const path = join(folder, "starts.db");
  let now = AT - 60 * MIN;
  const writer = new StartLogWriter(path, { now: () => now });
  for (; now <= AT; now += 10 * MIN) {
    writer.write([{ at: now, key: 1, pid: 4, ppid: null, created: msFiletime(now - 60), image: "C:\\a.exe", command: "a", parentCommand: null, reuseMs: null }], []);
  }
  writer.close();
  now = AT;
  const lag = startLagCheck({ path, samples: () => null, log: () => {}, now: () => now, meter });
  now += 10 * MIN;
  lag.poll();
  const metrics = readingMetrics(() => readingsOf(status, "host-a"), meter);
  const points = await capture.metricPoints();
  metrics.stop();
  lag.stop();
  rmSync(folder, { recursive: true, force: true });
  await capture.shutdown();
  return points;
}

describe("the retention rule of the readings", () => {
  it("has one rule of 30 days for each metric that the daemon sends", async () => {
    const sent = new Set((await pointsOfOneExport()).map((point) => point.name));
    const rules = readingsRetention();
    expect(rules.map((rule) => rule.pattern).sort()).toEqual([...sent].sort());
    for (const rule of rules) expect(rule.maxAgeMs).toBe(2_592_000_000);
    expect(READINGS_AGE_MS).toBe(2_592_000_000);
  });

  it("has room for each series of a host, and for the bytes of its points", async () => {
    const points = await pointsOfOneExport();
    for (const { metric, series, attributeBytes } of READING_SERIES) {
      const ours = points.filter((point) => point.name === metric);
      expect({ metric, series: ours.length }).toEqual({ metric, series });
      for (const point of ours) expect({ metric, fits: Buffer.byteLength(JSON.stringify(point.attributes)) <= attributeBytes }).toEqual({ metric, fits: true });
    }
    // The sink counts 32 bytes for the row, 32 for the times and the two contexts, then the service and the unit.
    expect(32 + 32 + SERVICE_NAME.length + "{process}/min".length).toBeLessThanOrEqual(POINT_BASE_BYTES);
  });

  it("grows with the number of hosts, and the sizes of two hosts are below 30 % of the limit of the sink", () => {
    const sum = (hosts: number): number => readingsRetention(hosts).reduce((total, rule) => total + rule.maxBytes, 0);
    expect(sum(2)).toBe(2 * sum(1));
    expect(sum(2)).toBeLessThan(0.3 * SINK_LIMIT_BYTES);
    expect(retentionFile(3)).toMatchObject({ hosts: 3, bytes: sum(3) });
    for (const rule of readingsRetention()) expect(Number.isSafeInteger(rule.maxBytes)).toBe(true);
  });

  it("is the same in docs/data/readings-retention.json", () => {
    const text = readFileSync(join(import.meta.dirname, "../../../docs/data/readings-retention.json"), "utf8");
    expect(text).toBe(`${retentionText(retentionFile())}\n`);
    expect(JSON.parse(text)).toEqual(retentionFile());
  });
});
