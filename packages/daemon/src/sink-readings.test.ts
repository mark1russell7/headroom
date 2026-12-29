import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MB, type Status, type SystemMemory } from "@headroom/core";
import { seedOf } from "@mark1russell7/rigor-generators";
import { captureTelemetry, type TelemetryCapture } from "@mark1russell7/rigor-testkit/otel";
import { SpanStatusCode, trace } from "@opentelemetry/api";
import { LoggerProvider, SimpleLogRecordProcessor } from "@opentelemetry/sdk-logs";
import { MeterProvider } from "@opentelemetry/sdk-metrics";
import { SimpleSpanProcessor } from "@opentelemetry/sdk-trace";
import { invokeProcedure } from "@procedures/client";
import fc from "fast-check";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Connection } from "./client.ts";
import { sendReadings, startRealSink, type RealSink } from "./fixtures/real-sink.ts";
import { hostReadingsLines, hostsCommand } from "./hosts-cli.ts";
import { LEASES_METRIC, MEMORY_COMMIT_METRIC, MEMORY_PRESSURE_METRIC, MEMORY_TOTAL_METRIC, readingMetrics, readingsOf, STARTS_METRIC, type Readings } from "./readings.ts";
import {
  HOST_METRICS,
  HOST_READINGS_FORMAT,
  hostReadingsOf,
  hostReadingsProcedure,
  resultOf,
  wholeCollections,
  SINK_READINGS_FAILED,
  SINK_READINGS_HOSTS_ATTRIBUTE,
  SINK_READINGS_METRIC,
  SINK_READINGS_RESULT_ATTRIBUTE,
  SINK_READINGS_SPAN,
  sinkReadings,
  type HostPoint,
  type HostReadingsAnswer,
} from "./sink-readings.ts";
import { HOST_NAME_ATTRIBUTE, startTelemetry } from "./telemetry.ts";

const memory: SystemMemory = { totalMb: 32_000, availableMb: 12_000, commitMb: 20_000, commitLimitMb: 40_000, kernelPagedMb: 0, kernelNonpagedMb: 0 };
const base: Pick<Status, "at" | "memory" | "starts" | "disks" | "leases"> = {
  at: 0,
  memory: { ...memory, pressure: { someAvg10: 1.5, someAvg60: 0.75, fullAvg10: 0.25, fullAvg60: 0.125 } },
  starts: { perMinute: 42, exact: true, spanMs: 600_000, owners: [], jobs: [] },
  disks: [],
  leases: [],
};

/** The readings of a Linux computer with two drives, and of a computer with no memory stalls and other values. */
const FIRST: Readings = {
  ...readingsOf(base, "host-a"),
  disks: [
    { mount: "/", freeMb: 50_000, totalMb: 100_000, dropMbPerHour: 12 },
    { mount: "home", freeMb: 7_000, totalMb: 9_000, dropMbPerHour: 0 },
  ],
  leases: { granted: 3, waiting: 2, waitingForCondition: 1 },
  waits: { oldestMs: 90_000 },
};
const SECOND: Readings = {
  ...readingsOf({ ...base, memory: { ...memory, totalMb: 64_000, availableMb: 1_000 }, starts: { ...base.starts, perMinute: 7, exact: false } }, "host-b"),
  disks: [{ mount: "C:", freeMb: 1_000, totalMb: 2_000, dropMbPerHour: 300 }],
};

/** This function gives the part of the readings that the query gives for a computer. */
const partOf = ({ host, memory: ram, pressure, starts, disks, leases, waits }: Readings) => ({ host, memory: ram, pressure, starts, disks, leases, waits });
const seen = ({ at: _at, missing: _missing, ...part }: HostReadingsAnswer["hosts"][number]) => part;

describe("the readings of each computer from a store file of the sink", () => {
  const folder = mkdtempSync(join(tmpdir(), "headroom-sink-"));
  let sink: RealSink;
  let capture: TelemetryCapture;
  let context: ReturnType<typeof startTelemetry>;

  beforeAll(async () => {
    // The telemetry of the test starts first, so the sink in this process uses it and starts none.
    capture = captureTelemetry({ sdk: "external" });
    context = startTelemetry({
      version: "0.0.0-test",
      spanProcessors: [new SimpleSpanProcessor({ exporter: capture.spanExporter })],
      meterProvider: (resource) => new MeterProvider({ resource, readers: [capture.metricReader] }),
      loggerProvider: (resource) => new LoggerProvider({ resource, processors: [new SimpleLogRecordProcessor({ exporter: capture.logExporter })] }),
      env: {},
    });
    sink = await startRealSink(join(folder, "sink.db"));
    // An old collection of host-a: a drive that is gone, and other values. The newest collection replaces it.
    await sendReadings(sink.endpoint, "host-a", () => ({ ...FIRST, disks: [{ mount: "/old", freeMb: 1, totalMb: 2, dropMbPerHour: 0 }], leases: { granted: 9, waiting: 9, waitingForCondition: 9 } }));
    await new Promise((resolve) => setTimeout(resolve, 5));
    await sendReadings(sink.endpoint, "host-a", () => FIRST);
    await sendReadings(sink.endpoint, "host-b", () => SECOND);
    // Another service with the same metric names is no computer of headroom.
    await sendReadings(sink.endpoint, "host-c", () => FIRST, "another-service");
  });
  afterAll(async () => {
    await sink.stop();
    await context.shutdown();
    rmSync(folder, { recursive: true, force: true });
  });

  it("gives the memory, the memory stalls, the process starts, the drives, the leases and the waits of each computer, apart", async () => {
    expect(statSync(join(folder, "sink.db")).size).toBeGreaterThan(0);
    const output = await invokeProcedure(hostReadingsProcedure(() => sink.endpoint), {});
    const answer = (output as { readonly value: HostReadingsAnswer }).value;
    expect(answer).toMatchObject({ format: HOST_READINGS_FORMAT, unnamed: 0, cut: [], failed: [] });
    expect(answer.hosts.map(seen)).toEqual([partOf(FIRST), partOf(SECOND)]);
    expect(answer.hosts.map((host) => host.missing)).toEqual([[], [MEMORY_PRESSURE_METRIC]]);
    for (const host of answer.hosts) expect(host.at).toBeGreaterThan(answer.since);
  });

  it("asks for each metric that the daemon sends as a reading", async () => {
    const daemon = captureTelemetry();
    const metrics = readingMetrics(() => FIRST, daemon.meterProvider.getMeter("test"));
    expect([...new Set((await daemon.metricPoints()).map((point) => point.name))].sort()).toEqual([...HOST_METRICS].sort());
    metrics.stop();
    await daemon.shutdown();
  });

  it("gives no computer for a window before the readings", async () => {
    const answer = await sinkReadings({ baseUrl: sink.endpoint, minutes: 1, now: () => Date.now() + 3_600_000 });
    expect(answer.hosts).toEqual([]);
  });

  it("counts the points with no name of a computer, and gives them to no computer", async () => {
    const folderOfOne = mkdtempSync(join(tmpdir(), "headroom-sink-"));
    const one = await startRealSink(join(folderOfOne, "sink.db"));
    try {
      await sendReadings(one.endpoint, null, () => SECOND);
      const answer = await sinkReadings({ baseUrl: one.endpoint });
      expect(answer.hosts).toEqual([]);
      // Four of the memory, one of the starts, three of the drive, three of the leases and one of the wait.
      expect(answer.unnamed).toBe(12);
    } finally {
      await one.stop();
      rmSync(folderOfOne, { recursive: true, force: true });
    }
  });

  it("gives a span, the client spans of the sink and a count for each query, and an error span for a sink that does not answer", async () => {
    await capture.reset();
    await trace.getTracer("test").startActiveSpan("caller", async (caller) => {
      await sinkReadings({ baseUrl: sink.endpoint });
      await expect(sinkReadings({ baseUrl: "http://127.0.0.1:9" })).rejects.toThrow("The sink at http://127.0.0.1:9 did not answer");
      caller.end();
    });
    const spans = await capture.spans();
    const [good, bad] = spans.filter((span) => span.name === SINK_READINGS_SPAN);
    expect(good?.attributes).toMatchObject({ [SINK_READINGS_RESULT_ATTRIBUTE]: "found", [SINK_READINGS_HOSTS_ATTRIBUTE]: 2 });
    expect(spans.filter((span) => span.name === "GET /api/points" && span.parentSpanContext?.spanId === good?.spanContext().spanId)).toHaveLength(HOST_METRICS.length);
    expect(bad?.status.code).toBe(SpanStatusCode.ERROR);
    const { resourceMetrics } = await capture.metricReader.collect();
    const counts = resourceMetrics.scopeMetrics.flatMap((scope) => scope.metrics).find((metric) => metric.descriptor.name === SINK_READINGS_METRIC);
    expect(counts?.dataPoints.map((point) => [point.attributes[SINK_READINGS_RESULT_ATTRIBUTE], point.value]).sort()).toEqual([
      ["failed", 1],
      ["found", 1],
    ]);
    // The failure is a log record too, with the span of the query.
    const records = await capture.logRecords();
    expect(records.some((record) => record.body === SINK_READINGS_FAILED && record.spanContext?.spanId === bad?.spanContext().spanId)).toBe(true);
  });
});

describe("the readings of the points", () => {
  const point = (metric: string, value: number | null, timeMs = 10, attributes: HostPoint["attributes"] = {}, host = "host-a"): HostPoint => ({
    timeMs,
    metric,
    attributes,
    value,
    resource: { [HOST_NAME_ATTRIBUTE]: host },
  });

  it("names each metric that is gone, and gives null for its part", () => {
    const [host] = hostReadingsOf([point(MEMORY_TOTAL_METRIC, 100 * MB), point(STARTS_METRIC, 5)]).hosts;
    expect(host).toMatchObject({ memory: null, pressure: null, starts: { perMinute: 5, exact: false }, disks: [], leases: null, waits: null });
    expect(host?.missing).toEqual(HOST_METRICS.filter((metric) => metric !== MEMORY_TOTAL_METRIC && metric !== STARTS_METRIC));
  });

  it("gives the result partial for a missing metric other than the memory stalls", () => {
    const all = { unnamed: 0, failed: [] };
    expect(resultOf({ ...all, hosts: [] })).toBe("empty");
    expect(resultOf({ ...all, hosts: [{ missing: [MEMORY_PRESSURE_METRIC] }] })).toBe("found");
    expect(resultOf({ ...all, hosts: [{ missing: [] }, { missing: [LEASES_METRIC] }] })).toBe("partial");
    // A sink that does not send the resource has readings, so the result is not empty.
    expect(resultOf({ ...all, hosts: [], unnamed: 12 })).toBe("unnamed");
    expect(resultOf({ ...all, hosts: [], failed: [LEASES_METRIC] })).toBe("partial");
  });

  it("drops the oldest collection of a cut answer, because the cut can go through it", () => {
    const states = ["granted", "waiting", "condition"].map((state) => ({ "headroom.lease.state": state }));
    const whole = states.map((attributes, value) => point(LEASES_METRIC, value, 20, attributes, "host-b"));
    const part = [point(LEASES_METRIC, 1, 10, states[0])];
    expect(wholeCollections([...whole, ...part], 4)).toEqual(whole);
    expect(wholeCollections([...whole, ...part], 5)).toEqual([...whole, ...part]);
    // With the part, host-a has a metric that is not in `missing` and leases that are null.
    expect(hostReadingsOf([...whole, ...part]).hosts[0]).toMatchObject({ host: "host-a", leases: null });
  });

  it("gives the smaller rate as a lower bound when the SDK sends the series of before and after a change of exact", () => {
    const two = [point(STARTS_METRIC, 40, 10, { "headroom.starts.exact": true }), point(STARTS_METRIC, 25, 10, { "headroom.starts.exact": false })];
    expect(hostReadingsOf(two).hosts[0]?.starts).toEqual({ perMinute: 25, exact: false });
    expect(hostReadingsOf(two.slice(0, 1)).hosts[0]?.starts).toEqual({ perMinute: 40, exact: true });
  });

  it("gives the newest collection of each computer for each order of the points", () => {
    const pointOf = fc.record({
      host: fc.constantFrom("host-a", "host-b", "host-c"),
      metric: fc.constantFrom(MEMORY_COMMIT_METRIC, STARTS_METRIC),
      timeMs: fc.integer({ min: 1, max: 20 }),
      value: fc.integer({ min: 0, max: 1_000 }),
    });
    fc.assert(
      fc.property(fc.uniqueArray(pointOf, { selector: (each) => `${each.host} ${each.metric} ${each.timeMs}`, maxLength: 40 }), fc.infiniteStream(fc.nat()), (points, keys) => {
        const list = points.map((each) => point(each.metric, each.value, each.timeMs, {}, each.host));
        const shuffled = list.map((each) => [keys.next().value as number, each] as const).sort(([a], [b]) => a - b).map(([, each]) => each);
        const answer = hostReadingsOf(shuffled);
        expect(answer).toEqual(hostReadingsOf(list));
        expect(answer.hosts.map((host) => host.host)).toEqual([...new Set(points.map((each) => each.host))].sort());
        for (const host of answer.hosts) {
          const starts = points.filter((each) => each.host === host.host && each.metric === STARTS_METRIC).sort((a, b) => b.timeMs - a.timeMs)[0];
          expect(host.starts?.perMinute).toBe(starts?.value);
        }
      }),
      { seed: seedOf("sink-readings"), numRuns: 200 },
    );
  });
});

describe("headroom hosts", () => {
  const answer: HostReadingsAnswer = {
    format: HOST_READINGS_FORMAT,
    since: 0,
    hosts: [{ ...partOf(FIRST), at: 0, missing: [] }, { ...partOf(SECOND), memory: null, at: 0, missing: [MEMORY_TOTAL_METRIC] }],
    unnamed: 2,
    cut: [LEASES_METRIC],
    failed: [MEMORY_TOTAL_METRIC],
  };
  const run = async (args: readonly string[], connected = true) => {
    const out: string[] = [];
    const err: string[] = [];
    const calls: unknown[] = [];
    const connection: Connection = {
      endpoint: "test",
      call: async <T>(path: readonly string[], input: unknown): Promise<T> => {
        calls.push([path.join("."), input]);
        return answer as T;
      },
    };
    const code = await hostsCommand(args, connected ? connection : null, { out: (text) => out.push(text), err: (text) => err.push(text) });
    return { code, out, err, calls };
  };

  it("gives a block for each computer, with the metrics that are missing", async () => {
    const { code, out, calls } = await run(["--minutes", "5"]);
    expect(code).toBe(0);
    expect(calls).toEqual([["readings.hosts", { minutes: 5 }]]);
    expect(out.filter((line) => !line.startsWith(" "))).toEqual([expect.stringMatching(/^host-a at /), expect.stringMatching(/^host-b at /), "2 points have no name of a computer. An old sink does not send the name.", `The sink gave no answer for ${MEMORY_TOTAL_METRIC}.`, expect.stringContaining(LEASES_METRIC)]);
    expect(out).toContain("  Leases: 3 granted, 2 wait for room, 1 wait for a condition");
    expect(out).toContain("  Longest wait: 90 s");
    expect(out).toContain("  Process starts: at least 7 in a minute");
    expect(out).toContain(`  Not in the sink: ${MEMORY_TOTAL_METRIC}`);
    expect(hostReadingsLines({ ...answer, hosts: [], unnamed: 0, cut: [], failed: [] }, 5)).toEqual(["The sink has no readings of the last 5 minutes."]);
    expect(hostReadingsLines({ ...answer, hosts: [], cut: [], failed: [] }, 5)).toEqual([expect.stringContaining("2 points have no name")]);
  });

  it("gives the answer as JSON, and refuses a bad window and a daemon that does not run", async () => {
    expect(JSON.parse((await run(["--json"])).out.join(""))).toEqual(answer);
    for (const minutes of ["0", "x", "1441"]) expect(await run(["--minutes", minutes])).toMatchObject({ code: 2, calls: [] });
    expect(await run([], false)).toMatchObject({ code: 1, err: ["headroom does not run."] });
  });
});
