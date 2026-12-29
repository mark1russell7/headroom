import { Engine, LEASE_USE_ROW_BYTES, Store, type IoWindow, type ProcessInfo, type Sampler, type TreePeak } from "@headroom/core";
import { captureTelemetry, type TelemetryCapture } from "@mark1russell7/rigor-testkit/otel";
import { trace } from "@opentelemetry/api";
import { LoggerProvider, SimpleLogRecordProcessor } from "@opentelemetry/sdk-logs";
import { MeterProvider } from "@opentelemetry/sdk-metrics";
import { SimpleSpanProcessor } from "@opentelemetry/sdk-trace";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Connection } from "./client.ts";
import { OVERSIZED_AGE_METRIC, OVERSIZED_EVENT, OVERSIZED_LEASES_METRIC, OVERSIZED_UNUSED_METRIC, oversizedMetrics, recordOversized } from "./oversized-metrics.ts";
import { peaksCommand } from "./peaks-cli.ts";
import { resourceProcedures } from "./procedures.ts";
import { READ_FAILURES_METRIC, READ_SOURCE_ATTRIBUTE } from "./read-failures.ts";
import { startTelemetry } from "./telemetry.ts";
import { useCommand } from "./use-cli.ts";
import { USE_READING_SPAN, USE_READINGS_METRIC, useProcedures, type LeaseUseAnswer } from "./use-procedures.ts";

const row = (pid: number, ppid: number, workingMb: number, peakMb: number): ProcessInfo => ({ pid, ppid, name: `p${pid}`, privateMb: workingMb, workingMb, peakMb });

/** This function gives an engine over a fake table of processes and a fake clock. */
function engineOver(list: readonly ProcessInfo[], now: () => number = () => 1_000_000): Engine {
  const sampler: Sampler = {
    memory: () => ({ totalMb: 32_000, availableMb: 16_000, commitMb: 20_000, commitLimitMb: 64_000, kernelPagedMb: 0, kernelNonpagedMb: 0 }),
    processes: () => [...list],
    close: () => undefined,
  };
  const engine = new Engine({ sampler, store: new Store(":memory:"), now, sessionsDir: "/nowhere" });
  engine.tick();
  return engine;
}

/** This function calls a procedure of the daemon through its schema, in a span as the host gives it. */
async function call<T>(engine: Engine, path: string, input: unknown, clock?: () => number): Promise<T> {
  const procedure = (clock === undefined ? resourceProcedures(engine) : useProcedures(engine, clock)).find((each) => each.path.join(".") === path);
  if (procedure === undefined) throw new Error(`no procedure ${path}`);
  const parsed = (procedure.input as unknown as { parse(value: unknown): unknown }).parse(input);
  return trace.getTracer("test").startActiveSpan("caller", async (span) => {
    try {
      return await (procedure.handler as unknown as (value: unknown, context: unknown) => Promise<T>)(parsed, {});
    } finally {
      span.end();
    }
  });
}

describe("the readings of the real use", () => {
  let capture: TelemetryCapture;
  let context: ReturnType<typeof startTelemetry>;
  beforeAll(() => {
    capture = captureTelemetry({ sdk: "external" });
    context = startTelemetry({
      version: "0.0.0-test",
      spanProcessors: [new SimpleSpanProcessor({ exporter: capture.spanExporter })],
      meterProvider: (resource) => new MeterProvider({ resource, readers: [capture.metricReader] }),
      loggerProvider: (resource) => new LoggerProvider({ resource, processors: [new SimpleLogRecordProcessor({ exporter: capture.logExporter })] }),
      env: {},
    });
  });
  afterAll(async () => context.shutdown());

  it("gives the peak of a tree through the schema, with one span and one count", async () => {
    const engine = engineOver([row(10, 1, 100, 480), row(11, 10, 50, 2700)]);
    try {
      const peak = await call<TreePeak | null>(engine, "resources.processPeak", { pid: 10 });
      expect(peak).toMatchObject({ root: { pid: 10, peakMb: 480 }, sumMb: 3180 });
      expect(await call(engine, "resources.processPeak", { pid: 99 })).toBeNull();
      await expect(call(engine, "resources.processPeak", { pid: 0 })).rejects.toThrow();
      const spans = (await capture.spans()).filter((each) => each.name === USE_READING_SPAN);
      expect(spans.map((each) => each.attributes)).toEqual([
        { "headroom.use.reading": "process_peak", "headroom.use.result": "found", "headroom.use.rows": 2 },
        { "headroom.use.reading": "process_peak", "headroom.use.result": "empty", "headroom.use.rows": 0 },
      ]);
      const counts = (await capture.metricPoints()).filter((point) => point.name === USE_READINGS_METRIC).map((point) => point.attributes["headroom.use.result"]);
      expect(counts.sort()).toEqual(["empty", "found"]);
    } finally {
      engine.close();
    }
  });

  it("gives the use of each lease now and at each minute, with the state oversized and its age", async () => {
    let now = 1_000_000;
    const engine = engineOver([row(process.pid, 1, 480, 2600)], () => now);
    const metric = oversizedMetrics(() => engine.leaseUseNow());
    const off = engine.onOversized((event) => recordOversized(event));
    try {
      const lease = engine.request({ holder: "worker", job: "report", amounts: { memory: 2700 }, ttlMs: 3_600_000, pid: process.pid });
      for (let minute = 0; minute < 40; minute += 1) {
        now += 60_000;
        engine.tick();
        engine.renew(lease.id);
      }
      const answer = await call<LeaseUseAnswer>(engine, "resources.leaseUse", { minutes: 5, limit: 3 }, () => now);
      expect(answer.now).toEqual([expect.objectContaining({ id: lease.id, statedMb: 2700, usedMb: 480, oversized: { since: 1_060_000, ageMs: 39 * 60_000, unusedMb: 2220 } })]);
      expect(answer.rows).toHaveLength(3);
      expect(answer.rows[0]).toEqual({ at: now, lease: lease.id, holder: "worker", job: "report", grantedMb: 2700, usedMb: 480 });
      expect(answer.table).toMatchObject({ rows: 40, lawBytes: 40 * LEASE_USE_ROW_BYTES });
      expect((await call<LeaseUseAnswer>(engine, "resources.leaseUse", { holder: "other" }, () => now)).now).toEqual([]);
      await expect(call(engine, "resources.leaseUse", { minutes: 0 })).rejects.toThrow();

      const values = Object.fromEntries(
        (await capture.metricReader.collect()).resourceMetrics.scopeMetrics
          .flatMap((scope) => scope.metrics)
          .filter((each) => each.descriptor.name.startsWith(OVERSIZED_LEASES_METRIC))
          .map((each) => [each.descriptor.name, each.dataPoints[0]?.value]),
      );
      expect(values).toEqual({ [OVERSIZED_LEASES_METRIC]: 1, [OVERSIZED_UNUSED_METRIC]: 2220, [OVERSIZED_AGE_METRIC]: 39 * 60 });
      const records = (await capture.logRecords()).filter((record) => record.eventName === OVERSIZED_EVENT);
      expect(records.map((record) => [record.severityText, record.attributes["headroom.lease.id"]])).toEqual([["WARN", lease.id]]);
      expect(String(records[0]?.body)).toBe(`The lease ${lease.id.slice(0, 8)} (report of worker) is oversized: it states 2.6 GB and used at most half of that for 30 min, 480 MB now. headroom does not stop it.`);

      const out: string[] = [];
      const output = { out: (text: string) => out.push(text), err: (text: string) => out.push(text) };
      const calls: unknown[][] = [];
      const connection = { call: async (...args: unknown[]) => (calls.push(args), answer) } as unknown as Connection;
      expect(await useCommand(["--minutes", "5", "--holder", "worker"], connection, output)).toBe(0);
      expect(calls).toEqual([[["resources", "leaseUse"], { minutes: 5, limit: 100, lease: undefined, holder: "worker" }]]);
      expect(out[1]).toBe(`  ${lease.id.slice(0, 8)}  report of worker: states 2.6 GB, uses 480 MB, peak 480 MB, holds 600 MB of 2.6 GB, oversized for 39 min: 2.2 GB with no use`);
      expect(out[4]).toMatch(/^ {2}\d\d:\d\d UTC {4}480 MB {4}2\.6 GB {2}[0-9a-f]{8} {2}report$/);
      expect(out[2]).toBe("The rows of the last 5 minutes, the newest first.");
      // A limit that can cut the rows shows in the title of the rows.
      out.length = 0;
      expect(await useCommand(["--minutes", "5", "--limit", String(answer.rows.length)], connection, output)).toBe(0);
      expect(out[2]).toBe(`The newest ${answer.rows.length} rows of the last 5 minutes. There can be more: --limit <n> gives them.`);
      expect(await useCommand(["--minutes", "x"], connection, output)).toBe(2);
      expect(await useCommand([], null, output)).toBe(1);
    } finally {
      off();
      metric.stop();
      engine.close();
    }
  });

  it("writes the end of the state as an info record, with its age and the last use", async () => {
    const before = (await capture.logRecords()).length;
    recordOversized({ change: "ended", lease: "0123456789", holder: "worker", job: "report", statedMb: 2700, usedMb: 2000, since: 0, ageMs: 3_600_000, unusedMb: 700 });
    const [record, ...rest] = (await capture.logRecords()).slice(before);
    expect(rest).toEqual([]);
    expect(record).toMatchObject({ eventName: OVERSIZED_EVENT, severityText: "INFO", attributes: { "headroom.lease.oversized.change": "ended", "headroom.lease.oversized.age_s": 3600 } });
    expect(record?.body).toBe("The lease 01234567 (report of worker) is not oversized now. The state had an age of 1 h, and the last use was 2 GB of 2.6 GB.");
  });

  it("counts a failed read of the gauges, and gives no value for it", async () => {
    const metric = oversizedMetrics(() => {
      throw new Error("the read failed");
    });
    try {
      // The callback counts the failure during a collection, so the next collection has the count.
      await capture.metricReader.collect();
      const all = (await capture.metricReader.collect()).resourceMetrics.scopeMetrics.flatMap((scope) => scope.metrics);
      const points = (name: string) => all.filter((each) => each.descriptor.name === name).flatMap((each) => [...each.dataPoints]);
      expect(points(READ_FAILURES_METRIC).map((point) => point.attributes[READ_SOURCE_ATTRIBUTE])).toEqual(["oversized leases"]);
      expect(points(OVERSIZED_LEASES_METRIC)).toEqual([]);
    } finally {
      metric.stop();
    }
  });

  it("gives the bytes of a window with no owner, for a daemon that has no sample too", async () => {
    const engine = engineOver([row(10, 1, 100, 480)]);
    const WINDOW: IoWindow = { since: 5, minutes: 1428, readMb: 122_880, writeMb: 56_320, read: 0.0004, write: 0, unowned: 0.0003, owners: [{ owner: "session:a", readMb: 122_830, writeMb: 56_320 }], mostFiles: { at: 0, holder: "session:a", files: 939, processes: 8 } };
    const out: string[] = [];
    const output = { out: (text: string) => out.push(text), err: (text: string) => out.push(text) };
    const calls: unknown[][] = [];
    const connection = { call: async (...args: unknown[]) => (calls.push(args), WINDOW) } as unknown as Connection;
    try {
      expect(await call<IoWindow>(engine, "resources.ioShare", {}, () => 100 * 3_600_000)).toMatchObject({ since: 76 * 3_600_000, unowned: null, mostFiles: null });
      await expect(call(engine, "resources.ioShare", { hours: 169 })).rejects.toThrow();
      const last = (await capture.spans()).filter((each) => each.name === USE_READING_SPAN).at(-1);
      expect(last?.attributes["headroom.use.reading"]).toBe("io_share");
      expect(await useCommand(["io"], connection, output)).toBe(0);
      expect(calls).toEqual([[["resources", "ioShare"], { hours: 24 }]]);
      expect(out).toEqual([
        "The bytes with no owner in the last 24 hours: 0.03 % of all, 0.00 % of 55 GB written, 0.04 % of 120 GB read.",
        "The store has 1428 of the 1440 minutes.",
        "     55 GB written    120 GB read  session:a",
        "The most open files at one time: session:a, with 939 files in 8 processes at 00:00 UTC.",
      ]);
      expect(await useCommand(["io", "--hours", "0"], connection, output)).toBe(2);
      expect(await useCommand(["io"], null, output)).toBe(1);
    } finally {
      engine.close();
    }
  });

  it("marks a reading that fails on its span, and gives its error to the caller", async () => {
    const engine = engineOver([row(10, 1, 100, 480)]);
    engine.processPeak = () => {
      throw new Error("the read failed");
    };
    try {
      await expect(call(engine, "resources.processPeak", { pid: 10 })).rejects.toThrow("the read failed");
      const last = (await capture.spans()).filter((each) => each.name === USE_READING_SPAN).at(-1);
      expect(last?.status.code).toBe(2);
    } finally {
      engine.close();
    }
  });
});

describe("headroom peaks --pid", () => {
  const PEAK: TreePeak = {
    root: { pid: 10, name: "node", peakMb: 480, workingMb: 100 },
    processes: [{ pid: 11, name: "tsc", peakMb: 2700, workingMb: 50 }, { pid: 10, name: "node", peakMb: 480, workingMb: 100 }, { pid: 12, name: "sh", peakMb: null, workingMb: 1 }],
    sumMb: 3180,
    unknown: 1,
  };

  it("writes the peak of the process and of each process below it", async () => {
    const calls: unknown[][] = [];
    const out: string[] = [];
    const err: string[] = [];
    const output = { out: (text: string) => out.push(text), err: (text: string) => err.push(text) };
    const connection = (answer: TreePeak | null): Connection => ({ call: async (...args: unknown[]) => (calls.push(args), answer) }) as unknown as Connection;
    expect(await peaksCommand(["--pid", "10"], connection(PEAK), output)).toBe(0);
    expect(calls).toEqual([[["resources", "processPeak"], { pid: 10 }]]);
    expect(out).toEqual([
      "The process 10 (node) used up to 480 MB in RAM since its start.",
      "Its tree has 3 live processes, and the sum of the peaks is 3.1 GB. 1 of them gave no peak.",
      "      PEAK       NOW       PID  NAME",
      "    2.6 GB     50 MB        11  tsc",
      "    480 MB    100 MB        10  node",
      "         -      1 MB        12  sh",
    ]);
    expect(await peaksCommand(["--pid", "99"], connection(null), output)).toBe(1);
    expect(await peaksCommand(["--pid", "x"], connection(PEAK), output)).toBe(1);
    expect(err).toEqual(["No process 99 runs.", "Not a process ID: x"]);
    expect(calls).toHaveLength(2);
  });
});
