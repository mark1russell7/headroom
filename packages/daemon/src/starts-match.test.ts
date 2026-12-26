import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { msFiletime, StartLogWriter, type StartRow } from "@headroom/core";
import { errorKind } from "@mark1russell7/otel-ts/error-kind";
import { captureTelemetry, type TelemetryCapture } from "@mark1russell7/rigor-testkit/otel";
import { trace } from "@opentelemetry/api";
import { MeterProvider, MetricReader } from "@opentelemetry/sdk-metrics";
import { SimpleSpanProcessor } from "@opentelemetry/sdk-trace";
import type { AnyProcedure } from "@procedures/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { startsProcedures } from "./procedures.ts";
import { startsCommand, STARTS_USAGE, type StartsOutput } from "./starts-cli.ts";
import {
  readStartsMatch,
  readStartsMatchInWorker,
  STARTS_MATCH_DURATION_METRIC,
  STARTS_MATCH_READS_METRIC,
  STARTS_MATCH_SPAN,
  tracedStartsMatch,
  type StartsMatchAnswer,
} from "./starts-match.ts";
import { startTelemetry } from "./telemetry.ts";

const S = 1000;
const H = 3_600_000;
const T0 = Date.UTC(2026, 10, 16, 7, 10, 16, 413);
const TEXT = "wrap-cli";

function row(at: number, pid: number, image: string, command: string, extra: Partial<StartRow> = {}): StartRow {
  return { at, key: 1, pid, ppid: 1, created: msFiletime(at - 30), image, command, parentCommand: null, reuseMs: null, ...extra };
}

function output(): StartsOutput & { readonly lines: string[]; readonly errors: string[] } {
  const lines: string[] = [];
  const errors: string[] = [];
  return { lines, errors, out: (text) => lines.push(text), err: (text) => errors.push(text) };
}

const stops: (() => void | Promise<void>)[] = [];
let folder = "";
let path = "";
beforeEach(() => {
  folder = mkdtempSync(join(tmpdir(), "headroom-starts-match-"));
  path = join(folder, "starts.db");
  const writer = new StartLogWriter(path, { now: () => T0 });
  writer.write(
    [
      // Older than the span of --hours 1, so only the span of 24 hours counts it.
      row(T0 - 2 * H, 2000, "C:\\nodejs\\node.exe", "node C:\\tools\\wrap-cli\\bin.mjs status"),
      // Two command lines that hold the text: a node start and a bash start.
      row(T0 - 30 * 60 * S, 2100, "C:\\nodejs\\node.exe", "node C:\\tools\\wrap-cli\\bin.mjs list --json"),
      row(T0 - 20 * 60 * S, 2200, "C:\\Program Files\\Git\\usr\\bin\\bash.exe", "bash -c 'wrap-cli list'"),
      // A command line that does not hold the text, and one that holds it in another case.
      row(T0 - 10 * 60 * S, 2300, "C:\\nodejs\\node.exe", "node other.mjs"),
      row(T0 - 9 * 60 * S, 2400, "C:\\nodejs\\node.exe", "node WRAP-CLI.mjs"),
      // An adoption: it ran for 3 hours before the trace put it in a job, so it is no start.
      row(T0 - 5 * 60 * S, 2500, "C:\\nodejs\\node.exe", "node C:\\tools\\wrap-cli\\daemon.mjs", { created: msFiletime(T0 - 3 * H) }),
    ],
    [],
  );
  writer.close();
});
afterEach(async () => {
  for (const stop of stops.splice(0).reverse()) await stop();
  rmSync(folder, { recursive: true, force: true });
});

describe("headroom starts --match", () => {
  it("counts the node starts and all the starts whose command line holds the text, over the last 24 hours by default", async () => {
    const out = output();
    expect(await startsCommand(["--match", TEXT, "--json"], path, out, { now: () => T0 })).toBe(0);
    const answer = JSON.parse(out.lines.join("\n")) as StartsMatchAnswer;
    // The span starts at the oldest row of the log, because the log is younger than 24 hours.
    expect(answer).toEqual({ text: TEXT, hours: 24, node: 2, all: 3, span: { from: new Date(T0 - 2 * H).toISOString(), to: new Date(T0).toISOString() } });
  });

  it("counts only the starts of the last n hours with --hours", async () => {
    const out = output();
    expect(await startsCommand(["--match", TEXT, "--hours", "1", "--json"], path, out, { now: () => T0 })).toBe(0);
    expect(JSON.parse(out.lines.join("\n"))).toEqual({ text: TEXT, hours: 1, node: 1, all: 2, span: { from: new Date(T0 - H).toISOString(), to: new Date(T0).toISOString() } });
  });

  it("writes the counts and the span as text", async () => {
    const out = output();
    expect(await startsCommand(["--match", TEXT, "--hours", "1"], path, out, { now: () => T0 })).toBe(0);
    expect(out.lines.join("\n")).toBe(
      [
        'The starts whose command line holds "wrap-cli", over the last 1 h (2026-11-16 06:10 to 2026-11-16 07:10 UTC): 2 starts, 1 of them node starts.',
        "The log has only the processes of the start trace. An adoption is no start. The match is case-sensitive.",
      ].join("\n"),
    );
  });

  it("refuses wrong arguments, and says when the file is not there", async () => {
    for (const args of [["--match", ""], ["--match", TEXT, "--hours", "0"], ["--match", TEXT, "--hours", "25"], ["--match", TEXT, "--top"], ["--match", TEXT, "--daily"], ["--match", TEXT, "--owners"], ["--match", TEXT, "31368"]]) {
      const out = output();
      expect(await startsCommand(args, path, out, { now: () => T0 }), args.join(" ")).toBe(2);
      expect(out.errors.join("\n")).toContain("--match <text>");
    }
    const out = output();
    expect(await startsCommand(["--match", TEXT], join(folder, "none.db"), out, { now: () => T0 })).toBe(1);
    expect(out.errors.join("\n")).toContain("The start log is not there");
  });

  it("names the form in the usage line", () => {
    expect(STARTS_USAGE).toContain("headroom starts --match <text> [--hours <n>] [--json]");
  });
});

describe("the procedure starts.match", () => {
  /** This function calls the procedure as the host does: the parse of the input, then the handler. */
  const call = async (procedures: readonly AnyProcedure[], input: unknown): Promise<StartsMatchAnswer | null> => {
    const procedure = procedures.find((each) => each.path.join(".") === "starts.match");
    if (procedure === undefined) throw new Error("no procedure starts.match");
    const parsed = (procedure.input as unknown as { parse(value: unknown): unknown }).parse(input);
    return (procedure.handler as unknown as (value: unknown, context: unknown) => Promise<StartsMatchAnswer | null>)(parsed, {});
  };

  it("gives the answer of the command, from a worker thread", async () => {
    const answer = await call(startsProcedures(path, undefined, () => T0), { text: TEXT, hours: 1 });
    expect(answer).toEqual(readStartsMatch({ path, text: TEXT, hours: 1, now: T0 }));
    expect(answer).toMatchObject({ node: 1, all: 2 });
    expect(await call(startsProcedures(path, readStartsMatch, () => T0), { text: TEXT })).toMatchObject({ hours: 24, node: 2, all: 3 });
    expect(await call(startsProcedures(join(folder, "none.db"), undefined, () => T0), { text: TEXT })).toBeNull();
    await expect(call(startsProcedures(path), { text: "" })).rejects.toThrow();
    await expect(readStartsMatchInWorker({ path: join(folder, "none.db"), text: TEXT, hours: 1, now: T0 })).resolves.toBeNull();
  });

  it("keeps the kind of an error of the worker thread, and marks the span with it", async () => {
    const file = join(folder, "broken.db");
    writeFileSync(file, "this text is not a database".repeat(400));
    const failure = await readStartsMatchInWorker({ path: file, text: TEXT, hours: 1, now: T0 }).then(() => null, (error: unknown) => error);
    expect(failure).toMatchObject({ code: "ERR_SQLITE_ERROR", message: expect.stringContaining("not a database") });
    expect(errorKind(failure)).toEqual({ kind: "corrupt", action: "report" });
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

describe("the telemetry of starts.match", () => {
  function telemetry(): { readonly capture: TelemetryCapture; readonly reader: TestReader; readonly provider: MeterProvider } {
    const capture = captureTelemetry({ sdk: "external" });
    const context = startTelemetry({ version: "0.0.0-test", spanProcessors: [new SimpleSpanProcessor({ exporter: capture.spanExporter })], env: {} });
    stops.push(() => context.shutdown());
    const reader = new TestReader();
    const provider = new MeterProvider({ readers: [reader] });
    stops.push(() => provider.shutdown());
    return { capture, reader, provider };
  }

  it("makes a child span of each read with the counts and no text, and counts and times the reads by their outcome", async () => {
    const { capture, reader, provider } = telemetry();
    const meter = provider.getMeter("test");
    const caller = await trace.getTracer("test").startActiveSpan("caller", async (span) => {
      try {
        await tracedStartsMatch({ path, text: TEXT, hours: 1, now: T0 }, readStartsMatch, meter);
        await tracedStartsMatch({ path: join(folder, "none.db"), text: TEXT, hours: 1, now: T0 }, readStartsMatch, meter);
        await expect(tracedStartsMatch({ path, text: TEXT, hours: 1, now: T0 }, () => { throw new Error("the file is locked"); }, meter)).rejects.toThrow("the file is locked");
        return span.spanContext().spanId;
      } finally {
        span.end();
      }
    });
    const reads = (await capture.spans()).filter((span) => span.name === STARTS_MATCH_SPAN);
    expect(reads.map((span) => span.parentSpanContext?.spanId)).toEqual([caller, caller, caller]);
    expect(reads[0]?.attributes).toEqual({ "headroom.starts.match.hours": 1, "headroom.starts.match.outcome": "read", "headroom.starts.match.node": 1, "headroom.starts.match.all": 2 });
    expect(reads[1]?.attributes).toEqual({ "headroom.starts.match.hours": 1, "headroom.starts.match.outcome": "no_log" });
    expect(reads[2]?.status.code).toBe(2);
    expect(JSON.stringify(reads.map((span) => span.attributes))).not.toContain(TEXT);
    expect(await collect(reader)).toEqual({
      [`${STARTS_MATCH_READS_METRIC} read`]: 1,
      [`${STARTS_MATCH_READS_METRIC} no_log`]: 1,
      [`${STARTS_MATCH_READS_METRIC} error`]: 1,
      [`${STARTS_MATCH_DURATION_METRIC} read`]: 1,
      [`${STARTS_MATCH_DURATION_METRIC} no_log`]: 1,
      [`${STARTS_MATCH_DURATION_METRIC} error`]: 1,
    });
  });
});
