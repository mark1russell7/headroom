import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { retentionOf } from "@mark1russell7/otel-sink";
import { captureTelemetry, type TelemetryCapture } from "@mark1russell7/rigor-testkit/otel";
import { trace } from "@opentelemetry/api";
import { LoggerProvider, SimpleLogRecordProcessor } from "@opentelemetry/sdk-logs";
import { MeterProvider } from "@opentelemetry/sdk-metrics";
import { SimpleSpanProcessor } from "@opentelemetry/sdk-trace";
import { invokeProcedure } from "@procedures/client";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { Connection } from "./client.ts";
import { sendReadings, startRealSink, type RealSink } from "./fixtures/real-sink.ts";
import { hostsCommand } from "./hosts-cli.ts";
import { MEMORY_COMMIT_METRIC, MEMORY_PRESSURE_METRIC, MEMORY_TOTAL_METRIC, readingsOf, type Readings } from "./readings.ts";
import { READING_SERIES } from "./readings-retention.ts";
import {
  KEPT_READINGS_GAP,
  KEPT_READINGS_GAPS_ATTRIBUTE,
  KEPT_READINGS_METRIC,
  KEPT_READINGS_RESULT_ATTRIBUTE,
  KEPT_READINGS_SPAN,
  keptReadings,
  keptReadingsProcedure,
  retentionCheckProcedure,
  type KeptReadingsAnswer,
} from "./sink-kept.ts";
import { checkSinkRetention, retentionCheckLines, type RetentionCheck } from "./sink-retention-check.ts";
import { startTelemetry } from "./telemetry.ts";

const DAY = 24 * 60 * 60 * 1000;
const METRICS = READING_SERIES.map(({ metric }) => metric);
const FILE = JSON.parse(readFileSync(join(import.meta.dirname, "../../../docs/data/readings-retention.json"), "utf8")) as { readonly metrics: readonly { readonly pattern: string; readonly maxAgeMs: number; readonly maxBytes: number }[] };
/** A retention file of a sink with other rules, and with the given metric rules. */
const sinkFile = (metrics?: readonly unknown[]): string => JSON.stringify({ events: [{ pattern: "deploy.*", maxAgeMs: 30 * DAY, maxBytes: 16_777_216 }], ...(metrics === undefined ? {} : { metrics }) });

describe("the check of a retention file of the sink", () => {
  it("finds each reading in a file with no metric rule", () => {
    expect(checkSinkRetention(sinkFile()).gaps).toEqual(METRICS.map((metric) => ({ metric, cause: "no rule" })));
  });

  it("finds no gap with the rules of docs/data/readings-retention.json", () => {
    const check = checkSinkRetention(sinkFile(FILE.metrics));
    expect(check).toMatchObject({ gaps: [], problems: [] });
    expect(retentionCheckLines(check, 2)[0]).toBe("The file keeps each reading of 2 computers for 30 days.");
  });

  it.each(METRICS)("finds %s when its rule is gone, too short or too small", (metric) => {
    const change = (edit: (rule: (typeof FILE.metrics)[number]) => unknown[]) => checkSinkRetention(sinkFile(FILE.metrics.flatMap((rule) => (rule.pattern === metric ? edit(rule) : [rule])))).gaps;
    expect(change(() => [])).toEqual([{ metric, cause: "no rule" }]);
    expect(change((rule) => [{ ...rule, maxAgeMs: rule.maxAgeMs - 1 }])).toEqual([{ metric, cause: "age" }]);
    expect(change((rule) => [{ ...rule, maxBytes: rule.maxBytes - 1 }])).toEqual([{ metric, cause: "size" }]);
  });

  it("compares a rule of more than one reading with the sum of their sizes", () => {
    const sum = FILE.metrics.reduce((total, rule) => total + rule.maxBytes, 0);
    const one = (maxBytes: number) => checkSinkRetention(sinkFile([{ pattern: "*", maxAgeMs: 30 * DAY, maxBytes }])).gaps;
    expect(one(sum)).toEqual([]);
    expect(one(sum - 1)).toEqual(METRICS.map((metric) => ({ metric, cause: "size" })));
  });

  it("finds the rules that are too small for one more computer, and a sum that the sink refuses", () => {
    expect(checkSinkRetention(sinkFile(FILE.metrics), 3).gaps).toEqual(METRICS.map((metric) => ({ metric, cause: "size" })));
    const large = checkSinkRetention(sinkFile([...FILE.metrics, { pattern: "other.*", maxAgeMs: DAY, maxBytes: 1024 * 1024 * 1024 }]));
    expect(large.problems).toEqual([expect.stringContaining("more than the hard limit")]);
    expect(large.profileBytes).toBe(0);
    expect(retentionCheckLines(large, 2)[0]).toMatch(/^The sink refuses the file: /);
  });

  it("gives the problems of a file with a rule that has no pattern or no size", async () => {
    const broken = sinkFile([{ maxAgeMs: 1, maxBytes: 1 }, { pattern: MEMORY_TOTAL_METRIC, maxAgeMs: 30 * DAY }]);
    const { value } = (await invokeProcedure(retentionCheckProcedure(), { rules: broken })) as { readonly value: RetentionCheck };
    expect(value.problems).toEqual([expect.stringContaining("metrics[0]: pattern"), expect.stringContaining("metrics[1]: maxBytes")]);
    expect(value.gaps[0]).toEqual({ metric: MEMORY_TOTAL_METRIC, cause: "size" });
    expect(value.gaps).toHaveLength(METRICS.length);
  });

  it("is a procedure that gets the text of the file", async () => {
    const output = (await invokeProcedure(retentionCheckProcedure(), { rules: sinkFile() })) as { readonly value: RetentionCheck };
    expect(output.value).toEqual(checkSinkRetention(sinkFile()));
  });
});

describe("the readings that are older than the default time of the sink", () => {
  const folder = mkdtempSync(join(tmpdir(), "headroom-kept-"));
  const pressure = { someAvg10: 1, someAvg60: 1, fullAvg10: 1, fullAvg60: 1 };
  const memory = { totalMb: 32_000, availableMb: 12_000, commitMb: 20_000, commitLimitMb: 40_000, kernelPagedMb: 0, kernelNonpagedMb: 0, pressure };
  const readings: Readings = {
    ...readingsOf({ at: 0, memory, starts: { perMinute: 1, exact: true, spanMs: 1, owners: [], jobs: [] }, disks: [], leases: [] }, "host-a"),
    disks: [{ mount: "/", freeMb: 1, totalMb: 2, dropMbPerHour: 0 }],
  };
  // `readingMetrics` does not send the lag of the start log, so no computer of this sink sends these metrics.
  const lag = METRICS.filter((metric) => metric.startsWith("headroom.start_log."));
  const sent = METRICS.filter((metric) => !lag.includes(metric));
  /** This function sends the readings of a computer with a clock that is `days` behind. */
  const send = async (host: string, days: number, read: Readings = readings): Promise<void> => {
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() - days * DAY });
    try {
      await sendReadings(sink.endpoint, host, () => read);
    } finally {
      vi.useRealTimers();
    }
  };
  let sink: RealSink;
  let capture: TelemetryCapture;
  let context: ReturnType<typeof startTelemetry>;

  beforeAll(async () => {
    capture = captureTelemetry({ sdk: "external" });
    context = startTelemetry({
      version: "0.0.0-test",
      spanProcessors: [new SimpleSpanProcessor({ exporter: capture.spanExporter })],
      meterProvider: (resource) => new MeterProvider({ resource, readers: [capture.metricReader] }),
      loggerProvider: (resource) => new LoggerProvider({ resource, processors: [new SimpleLogRecordProcessor({ exporter: capture.logExporter })] }),
      env: {},
    });
    // The file of this sink has each rule but one. The points of that one metric have the default time.
    const rules = retentionOf(sinkFile(FILE.metrics.filter(({ pattern }) => pattern !== MEMORY_TOTAL_METRIC)));
    sink = await startRealSink(join(folder, "sink.db"), { rules, pruneEverySeconds: 1 });
    await send("host-a", 10);
    await send("host-a", 0);
  });
  afterAll(async () => {
    await sink.stop();
    await context.shutdown();
    rmSync(folder, { recursive: true, force: true });
  });

  it("stay in the sink with their rule, and the one with no rule goes at the next prune", async () => {
    let answer: KeptReadingsAnswer = await keptReadings({ baseUrl: sink.endpoint });
    const gapsOf = ({ metrics }: KeptReadingsAnswer) => metrics.flatMap(({ metric, hosts }) => hosts.filter(({ at }) => at === null).map(({ host }) => [metric, host]));
    for (let round = 0; round < 40 && gapsOf(answer).length === 0; round += 1) {
      await new Promise((resolve) => setTimeout(resolve, 250));
      answer = await keptReadings({ baseUrl: sink.endpoint });
    }
    expect(gapsOf(answer)).toEqual([[MEMORY_TOTAL_METRIC, "host-a"]]);
    expect(answer).toMatchObject({ result: "partial", unsent: lag, failed: [] });
    expect(answer.metrics.map(({ metric }) => metric)).toEqual(sent);
    // The query is a child span of its caller, for example of the call of the procedure.
    await trace.getTracer("test").startActiveSpan("caller", async (caller) => {
      await keptReadings({ baseUrl: sink.endpoint });
      caller.end();
    });
    const span = (await capture.spans()).find((each) => each.name === KEPT_READINGS_SPAN);
    expect(span?.attributes).toMatchObject({ [KEPT_READINGS_RESULT_ATTRIBUTE]: "partial", [KEPT_READINGS_GAPS_ATTRIBUTE]: MEMORY_TOTAL_METRIC });
    expect((await capture.logRecords()).some((record) => record.body === KEPT_READINGS_GAP)).toBe(true);
    expect((await capture.metricPoints()).some((point) => point.name === KEPT_READINGS_METRIC && point.attributes[KEPT_READINGS_RESULT_ATTRIBUTE] === "partial")).toBe(true);
  }, 30_000);

  it("show the gap of one computer, and no gap for a metric that the computer does not send", async () => {
    await send("host-b", 0, { ...readings, pressure: null });
    const output = (await invokeProcedure(keptReadingsProcedure(() => sink.endpoint), {})) as { readonly value: KeptReadingsAnswer };
    expect(output.value.result).toBe("partial");
    const hosts = Object.fromEntries(output.value.metrics.map((each) => [each.metric, each.hosts]));
    expect(hosts[MEMORY_COMMIT_METRIC]).toEqual([{ host: "host-a", at: expect.any(Number) }, { host: "host-b", at: null }]);
    expect(hosts[MEMORY_PRESSURE_METRIC]).toEqual([{ host: "host-a", at: expect.any(Number) }]);
  });

  it("are all there with each rule, and the metrics that no computer sends do not fail the check", async () => {
    const full = await startRealSink(join(folder, "full.db"), { rules: retentionOf(sinkFile(FILE.metrics)), pruneEverySeconds: 1 });
    const first = sink;
    sink = full;
    try {
      expect(await keptReadings({ baseUrl: full.endpoint })).toMatchObject({ result: "absent", metrics: [], unsent: METRICS });
      await send("host-a", 0);
      expect((await keptReadings({ baseUrl: full.endpoint })).result).toBe("absent");
      await send("host-a", 10);
      expect(await keptReadings({ baseUrl: full.endpoint })).toMatchObject({ result: "kept", unsent: lag, failed: [] });
    } finally {
      sink = first;
      await full.stop();
    }
  });

  it("give an error when the sink does not answer", async () => {
    await expect(keptReadings({ baseUrl: "http://127.0.0.1:1", timeoutMs: 1000 })).rejects.toThrow();
    expect((await capture.metricPoints()).some((point) => point.name === KEPT_READINGS_METRIC && point.attributes[KEPT_READINGS_RESULT_ATTRIBUTE] === "failed")).toBe(true);
  });
});

describe("headroom hosts --kept", () => {
  const answer: KeptReadingsAnswer = {
    format: "headroom-readings-kept/1",
    now: 30 * DAY,
    until: 22 * DAY,
    result: "partial",
    metrics: [{ metric: MEMORY_TOTAL_METRIC, hosts: [{ host: "host-a", at: 20 * DAY }, { host: "host-b", at: null }] }],
    unsent: [MEMORY_PRESSURE_METRIC],
    failed: ["other"],
  };
  const run = async (args: readonly string[], given: KeptReadingsAnswer = answer) => {
    const out: string[] = [];
    const err: string[] = [];
    const calls: string[] = [];
    const connection: Connection = {
      endpoint: "test",
      call: async <T>(path: readonly string[]): Promise<T> => {
        calls.push(path.join("."));
        return given as T;
      },
    };
    const code = await hostsCommand(args, connection, { out: (text) => out.push(text), err: (text) => err.push(text) });
    return { code, out, err, calls };
  };

  it("gives a line for each reading with an old point, and fails when one is missing", async () => {
    expect(await run(["--kept"])).toEqual({
      code: 1,
      out: [`${MEMORY_TOTAL_METRIC}: host-a has a point that is 10 days old, host-b has no point older than 8 days`, `No computer sends ${MEMORY_PRESSURE_METRIC}.`, "The sink gave no answer for other."],
      err: [],
      calls: ["readings.kept"],
    });
    expect((await run(["--kept"], { ...answer, result: "kept", failed: [] })).code).toBe(0);
    expect(JSON.parse((await run(["--kept", "--json"])).out.join(""))).toEqual(answer);
  });

  it("refuses --kept with --minutes", async () => {
    expect(await run(["--kept", "--minutes", "5"])).toMatchObject({ code: 2, calls: [] });
  });
});
