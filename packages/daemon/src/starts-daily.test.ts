import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { msFiletime, StartLogWriter, type StartRow } from "@headroom/core";
import { errorKind } from "@mark1russell7/otel-ts/error-kind";
import { captureTelemetry } from "@mark1russell7/rigor-testkit/otel";
import { trace } from "@opentelemetry/api";
import { MeterProvider, MetricReader } from "@opentelemetry/sdk-metrics";
import { SimpleSpanProcessor } from "@opentelemetry/sdk-trace";
import type { AnyProcedure } from "@procedures/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { startsProcedures } from "./procedures.ts";
import { startsCommand } from "./starts-cli.ts";
import {
  readStartsDaily,
  readStartsDailyInWorker,
  STARTS_DAILY_DURATION_METRIC,
  STARTS_DAILY_READS_METRIC,
  STARTS_DAILY_SPAN,
  tracedStartsDaily,
  type StartsDailyAnswer,
} from "./starts-daily.ts";
import { startTelemetry } from "./telemetry.ts";

const DAY = 86_400_000;
const T0 = Date.UTC(2026, 10, 16, 7, 10, 16, 413);
/** The starts of each day before T0: the day of T0 is the first number. The day 3 has none, and the last day is out of the span of 7 days. */
const COUNTS = [1, 2, 3, 0, 5, 6, 7, 8];
const DAYS = ["2026-11-10", "2026-11-11", "2026-11-12", "2026-11-13", "2026-11-14", "2026-11-15", "2026-11-16"];
const STARTS = [7, 6, 5, 0, 3, 2, 1];

const row = (at: number, pid: number): StartRow => ({ at, key: 1, pid, ppid: 1, created: msFiletime(at - 30), image: "C:\\nodejs\\node.exe", command: "node secret-word.mjs", parentCommand: null, reuseMs: null });

const stops: (() => void | Promise<void>)[] = [];
let folder = "";
let path = "";
beforeEach(() => {
  folder = mkdtempSync(join(tmpdir(), "headroom-starts-daily-"));
  path = join(folder, "starts.db");
  const writer = new StartLogWriter(path, { now: () => T0 });
  writer.write(COUNTS.flatMap((count, back) => Array.from({ length: count }, (_, index) => row(T0 - back * DAY - index * 1000, 1000 + back * 100 + index))).reverse(), []);
  writer.close();
});
afterEach(async () => {
  for (const stop of stops.splice(0).reverse()) await stop();
  rmSync(folder, { recursive: true, force: true });
});

/** This function calls the procedure as the host does: the parse of the input, then the handler. */
async function call(procedures: readonly AnyProcedure[], input: unknown): Promise<StartsDailyAnswer | null> {
  const procedure = procedures.find((each) => each.path.join(".") === "starts.daily");
  if (procedure === undefined) throw new Error("no procedure starts.daily");
  const parsed = (procedure.input as unknown as { parse(value: unknown): unknown }).parse(input);
  return (procedure.handler as unknown as (value: unknown, context: unknown) => Promise<StartsDailyAnswer | null>)(parsed, {});
}

describe("the procedure starts.daily", () => {
  it("gives one entry for each of the last 7 days by default, also for a day with no start", async () => {
    const answer = await call(startsProcedures(path, undefined, () => T0), {});
    expect(answer?.days.map((day) => day.day)).toEqual(DAYS);
    expect(answer?.days.map((day) => day.starts)).toEqual(STARTS);
    expect(answer?.days[3]).toEqual({ day: "2026-11-13", starts: 0, rows: [] });
    expect(answer).toEqual(readStartsDaily({ path, days: 7, by: "program", now: T0 }));
  });

  it("names the first day of the log, so a day that was not measured is not a day with no start", async () => {
    const young = join(folder, "young.db");
    const writer = new StartLogWriter(young, { now: () => T0 });
    writer.write([row(T0 - 2 * DAY, 1), row(T0, 2)], []);
    writer.close();
    expect(await call(startsProcedures(young, undefined, () => T0, readStartsDaily), {})).toMatchObject({ firstDay: "2026-11-14" });
    const lines: string[] = [];
    const show = { out: (text: string) => lines.push(...text.split("\n")), err: (text: string) => lines.push(text) };
    expect(await startsCommand(["--daily"], young, show, { now: () => T0 })).toBe(0);
    expect(lines.filter((line) => /^2026-/.test(line))).toEqual([
      ...DAYS.slice(0, 4).map((day) => `${day}: not measured. The log starts on 2026-11-14.`),
      "2026-11-14: 1 starts.",
      "2026-11-15: no start in the log.",
      "2026-11-16: 1 starts.",
    ]);
    const empty = join(folder, "empty.db");
    new StartLogWriter(empty, { now: () => T0 }).close();
    expect(readStartsDaily({ path: empty, days: 1, by: "program", now: T0 })).toEqual({ by: "program", firstDay: null, days: [{ day: "2026-11-16", starts: 0, rows: [] }] });
  });

  it("groups by the holder, and refuses a count of days that the log does not keep", async () => {
    const procedures = startsProcedures(path, undefined, () => T0, readStartsDaily);
    expect(await call(procedures, { days: 1, by: "holder" })).toEqual({ by: "holder", firstDay: "2026-11-09", days: [{ day: "2026-11-16", starts: 1, rows: [{ day: "2026-11-16", holder: null, holderKind: null, starts: 1 }] }] });
    for (const input of [{ days: 0 }, { days: 401 }, { days: 1.5 }, { by: "image" }]) await expect(call(procedures, input), JSON.stringify(input)).rejects.toThrow();
  });

  it("gives null with no start log, and keeps the kind of an error of the worker thread", async () => {
    expect(await call(startsProcedures(join(folder, "none.db"), undefined, () => T0), {})).toBeNull();
    const file = join(folder, "broken.db");
    writeFileSync(file, "this text is not a database".repeat(400));
    const failure = await readStartsDailyInWorker({ path: file, days: 7, by: "program", now: T0 }).then(() => null, (error: unknown) => error);
    expect(failure).toMatchObject({ code: "ERR_SQLITE_ERROR", message: expect.stringContaining("not a database") });
    expect(errorKind(failure)).toEqual({ kind: "corrupt", action: "report" });
  });
});

describe("headroom starts --daily", () => {
  it("shows a line for each of the 7 days with the total of the procedure", async () => {
    const lines: string[] = [];
    expect(await startsCommand(["--daily"], path, { out: (text) => lines.push(text), err: (text) => lines.push(text) }, { now: () => T0 })).toBe(0);
    const text = lines.join("\n").split("\n");
    expect(text.filter((line) => /^2026-/.test(line))).toEqual(DAYS.map((day, index) => `${day}: ${STARTS[index] === 0 ? "no start in the log." : `${STARTS[index]} starts.`}`));
  });
});

/** A reader that collects when the test asks. */
class TestReader extends MetricReader {
  protected override async onShutdown(): Promise<void> {}
  protected override async onForceFlush(): Promise<void> {}
}

/** This function gives the value of each counter and the count of each histogram, by the metric and its attributes. */
async function collect(reader: TestReader): Promise<Record<string, number>> {
  const { resourceMetrics } = await reader.collect();
  const values: Record<string, number> = {};
  for (const scope of resourceMetrics.scopeMetrics) {
    for (const metric of scope.metrics) {
      for (const point of metric.dataPoints) {
        const value = point.value as number | { count: number };
        values[`${metric.descriptor.name} ${Object.values(point.attributes).join(" ")}`] = typeof value === "number" ? value : value.count;
      }
    }
  }
  return values;
}

describe("the telemetry of starts.daily", () => {
  it("has a span for each read of the procedure and of the command", async () => {
    const capture = captureTelemetry({ sdk: "external" });
    const context = startTelemetry({ version: "0.0.0-test", spanProcessors: [new SimpleSpanProcessor({ exporter: capture.spanExporter })], env: {} });
    stops.push(() => context.shutdown());
    const reads = async (): Promise<number> => (await capture.spans()).filter((span) => span.name === STARTS_DAILY_SPAN).length;
    await trace.getTracer("test").startActiveSpan("caller", async (span) => {
      try {
        await call(startsProcedures(path, undefined, () => T0, readStartsDaily), {});
        expect(await reads()).toBe(1);
        expect(await startsCommand(["--daily"], path, { out: () => undefined, err: () => undefined }, { now: () => T0 })).toBe(0);
        expect(await reads()).toBe(2);
      } finally {
        span.end();
      }
    });
  });

  it("makes a child span of each read with the counts and no program, and counts and times the reads by their outcome", async () => {
    const capture = captureTelemetry({ sdk: "external" });
    const context = startTelemetry({ version: "0.0.0-test", spanProcessors: [new SimpleSpanProcessor({ exporter: capture.spanExporter })], env: {} });
    stops.push(() => context.shutdown());
    const reader = new TestReader();
    const provider = new MeterProvider({ readers: [reader] });
    stops.push(() => provider.shutdown());
    const meter = provider.getMeter("test");
    const input = { path, days: 7, by: "program", now: T0 } as const;
    const caller = await trace.getTracer("test").startActiveSpan("caller", async (span) => {
      try {
        await tracedStartsDaily(input, readStartsDaily, meter);
        await tracedStartsDaily({ ...input, path: join(folder, "none.db") }, readStartsDaily, meter);
        await expect(tracedStartsDaily(input, () => { throw new Error("the file is locked"); }, meter)).rejects.toThrow("the file is locked");
        return span.spanContext().spanId;
      } finally {
        span.end();
      }
    });
    const reads = (await capture.spans()).filter((span) => span.name === STARTS_DAILY_SPAN);
    const asked = { "headroom.starts.daily.days": 7, "headroom.starts.daily.by": "program" };
    expect(reads.map((span) => span.parentSpanContext?.spanId)).toEqual([caller, caller, caller]);
    expect(reads[0]?.attributes).toEqual({ ...asked, "headroom.report.outcome": "pass", "headroom.starts.daily.days_with_starts": 6, "headroom.starts.daily.starts": 24 });
    expect(reads[1]?.attributes).toEqual({ ...asked, "headroom.report.outcome": "none" });
    expect(reads[2]?.attributes).toMatchObject({ ...asked, "headroom.report.outcome": "error" });
    expect(reads[2]?.status.code).toBe(2);
    expect(JSON.stringify(reads.map((span) => span.attributes))).not.toContain("node");
    expect(await collect(reader)).toEqual({
      [`${STARTS_DAILY_READS_METRIC} pass`]: 1,
      [`${STARTS_DAILY_READS_METRIC} none`]: 1,
      [`${STARTS_DAILY_READS_METRIC} error`]: 1,
      [`${STARTS_DAILY_DURATION_METRIC} pass`]: 1,
      [`${STARTS_DAILY_DURATION_METRIC} none`]: 1,
      [`${STARTS_DAILY_DURATION_METRIC} error`]: 1,
    });
  });
});
