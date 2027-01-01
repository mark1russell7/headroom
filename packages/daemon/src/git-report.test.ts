import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MISSING_FETCH, Store, type GitFill } from "@headroom/core";
import { createPrinter, type Printer } from "@mark1russell7/text/print";
import { captureTelemetry, type TelemetryCapture } from "@mark1russell7/rigor-testkit/otel";
import { LoggerProvider, SimpleLogRecordProcessor } from "@opentelemetry/sdk-logs";
import { MeterProvider } from "@opentelemetry/sdk-metrics";
import { SimpleSpanProcessor } from "@opentelemetry/sdk-trace";
import { callerOf, defineModule, tracingInterceptor } from "@procedures/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { GIT_FILL_FAILED_EVENT, GIT_FILL_OBJECTS_METRIC, GIT_FILL_SPAN, gitFillCommand, gitFillLine, gitFillProcedures, GIT_FILLS_METRIC } from "./git-fill.ts";
import { GIT_REPORT_READS_METRIC, GIT_REPORT_SPAN, gitReport, gitReportCommand, gitReportInput, gitReportLines, gitReportProcedures, type GitReport } from "./git-report.ts";
import { startTelemetry } from "./telemetry.ts";

const HOUR = 3_600_000;
const T0 = Date.UTC(2026, 0, 5, 20);
const row = { hour: T0, owner: "session:shop", caller: "node checks", nested: false, command: "git log", starts: 90 };
const ROWS = [
  row,
  { ...row, command: "git show", starts: 30 },
  { ...row, owner: "session:desk", caller: "bash", command: "git status", starts: 60 },
  { ...row, hour: T0 + HOUR, caller: "git grep", nested: true, command: MISSING_FETCH, starts: 1200 },
  { ...row, hour: T0 + HOUR, caller: "git grep", nested: true, command: "git index-pack", starts: 1200 },
  { ...row, hour: T0 + HOUR, caller: "git fetch", nested: true, command: "git-remote-http", starts: 12 },
];
const COUNTS = { minutes: 120, rows: ROWS };
const interceptors = [tracingInterceptor({ onSpan: () => undefined })];

let folder = "";
let path = "";
let capture: TelemetryCapture;
let telemetry: ReturnType<typeof startTelemetry>;
const out: string[] = [];
const err: string[] = [];
const printer: Printer = createPrinter({ out: { write: (text) => out.push(text) }, err: { write: (text) => err.push(text) } });
beforeEach(() => {
  out.length = 0;
  err.length = 0;
  folder = mkdtempSync(join(tmpdir(), "headroom-git-report-"));
  path = join(folder, "headroom.db");
  const store = new Store(path);
  store.addGitStarts(ROWS, { from: T0, to: T0 + 2 * HOUR });
  store.close();
  capture = captureTelemetry({ sdk: "external" });
  telemetry = startTelemetry({
    version: "0.0.0-test",
    spanProcessors: [new SimpleSpanProcessor({ exporter: capture.spanExporter })],
    meterProvider: (resource) => new MeterProvider({ resource, readers: [capture.metricReader] }),
    loggerProvider: (resource) => new LoggerProvider({ resource, processors: [new SimpleLogRecordProcessor({ exporter: capture.logExporter })] }),
    env: {},
  });
});
afterEach(async () => {
  await telemetry.shutdown();
  rmSync(folder, { recursive: true, force: true });
});

/** This function gives the outcomes of a counter, with the sum of each. */
async function outcomes(name: string): Promise<Record<string, unknown>> {
  const { resourceMetrics } = await capture.metricReader.collect();
  const metrics = resourceMetrics.scopeMetrics.flatMap((scope) => scope.metrics).filter((metric) => metric.descriptor.name === name);
  return Object.fromEntries(metrics.flatMap((metric) => metric.dataPoints.map((point) => [String(Object.values(point.attributes)[0] ?? ""), point.value])));
}

describe("headroom report git", () => {
  it("names the git commands and the programs that start git, with a count for each", () => {
    const report = gitReport(COUNTS, T0, T0 + 2 * HOUR);
    expect(report).toMatchObject({ minutes: 120, starts: 2592 });
    expect(report.byGit.map(({ caller, starts, missingFetches }) => [caller, starts, missingFetches])).toEqual([
      ["git grep", 2400, 1200],
      ["git fetch", 12, 0],
    ]);
    expect(report.byProgram[0]).toEqual({ caller: "node checks", starts: 120, missingFetches: 0, commands: [{ command: "git log", starts: 90 }, { command: "git show", starts: 30 }], owners: [{ owner: "session:shop", starts: 120 }] });
  });

  it("prints the callers of a window of the store, and names the repair of the missing objects", async () => {
    expect(await gitReportCommand(["--from", "2026-01-05T20:00Z", "--to", "2026-01-05T22:00Z"], printer, path)).toBe(0);
    const text = out.join("");
    expect(text).toContain("git grep: 2,400 starts, 20.0 a minute (git fetch (missing objects) 1,200, git index-pack 1,200). Most: session:shop 2,400.");
    expect(text).toContain("node checks: 120 starts, 1.0 a minute (git log 90, git show 30). Most: session:shop 120.");
    expect(text).toContain("One fetch gets them all: headroom git fill <folder>");
    out.length = 0;
    expect(await gitReportCommand(["--from", "2026-01-05T20:00Z", "--to", "2026-01-05T21:00Z", "--json"], printer, path)).toBe(0);
    expect(JSON.parse(out.join(""))).toMatchObject({ minutes: 60, starts: 180, byGit: [] });
  });

  it("gives the rate of the minutes with a count, and not of the full hour", () => {
    // The daemon started at 20:48, and the report comes at 21:00.
    const report = gitReport({ minutes: 12, rows: [{ ...row, starts: 2004 }] }, T0 + 48 * 60_000, T0 + HOUR);
    const text = gitReportLines(report).join("\n");
    expect(text).toContain("2,004 starts in 12 minutes with a count.");
    expect(text).toContain("node checks: 2,004 starts, 167.0 a minute");
    expect(report.from).toBe(T0);
  });

  it("tells that a store has no count, and where to look on Windows", () => {
    for (const none of [null, gitReport({ minutes: 0, rows: [] }, T0, T0 + HOUR)]) expect(gitReportLines(none)).toEqual([expect.stringContaining("headroom starts --top")]);
    expect(gitReportLines(gitReport({ minutes: 60, rows: [row] }, T0, T0 + HOUR)).join("\n")).not.toContain("headroom git fill");
  });

  it("reads the window of the command, and gives the code 2 for a wrong option", async () => {
    expect(gitReportInput({}, T0)).toEqual({ from: T0 - 24 * HOUR, to: T0 });
    expect(gitReportInput({ hours: "2" }, T0)).toEqual({ from: T0 - 2 * HOUR, to: T0 });
    for (const wrong of [{ hours: "0" }, { hours: "x" }, { to: "2026-01-05T09:00Z" }, { from: "soon" }, { hours: "2", from: "2026-01-05T08:00Z" }, { from: "2026-01-05T09:00Z", to: "2026-01-05T08:00Z" }]) expect(gitReportInput(wrong, T0), JSON.stringify(wrong)).toBeTypeOf("string");
    for (const wrong of [["--hours", "x"], ["--unknown"]]) expect(await gitReportCommand(wrong, printer, path)).toBe(2);
    expect(err.join("")).toContain("Usage: headroom report git");
  });

  it("runs as the procedure report.git, with a span, and counts the reads by their outcome", async () => {
    const answers = [() => COUNTS, () => null, () => { throw new Error("the file is not a database"); }];
    const call = callerOf(defineModule("test", gitReportProcedures(() => (answers.shift() ?? (() => null))())));
    const input = { from: T0, to: T0 + 2 * HOUR };
    expect((await call<GitReport>(["report", "git"], input, { interceptors })).starts).toBe(2592);
    expect(await call(["report", "git"], input, { interceptors })).toBeNull();
    await expect(call(["report", "git"], input, { interceptors })).rejects.toThrow("not a database");
    const spans = (await capture.spans()).filter((span) => span.name === GIT_REPORT_SPAN);
    expect(spans[0]?.attributes).toEqual({ "headroom.report.window": 7200, "headroom.report.outcome": "read", "headroom.report.git.starts": 2592, "headroom.report.git.nested": 2412 });
    expect(spans[2]?.attributes["error.type"]).toBeDefined();
    expect(await outcomes(GIT_REPORT_READS_METRIC)).toEqual({ read: 1, no_data: 1, error: 1 });
  });
});

describe("headroom git fill", () => {
  const filled: GitFill = { outcome: "filled", remote: "origin", missing: 191 };

  it("fills the folder and the revision of the command, and prints one line or the JSON", async () => {
    const calls: unknown[] = [];
    const procedures = gitFillProcedures((...args) => (calls.push(args), filled));
    expect(await gitFillCommand(["fill", folder, "--rev", "origin/main"], printer, procedures)).toBe(0);
    expect(calls).toEqual([[folder, "origin/main"]]);
    expect(out.join("")).toBe("One fetch got 191 missing files of origin/main from origin.\n");
    out.length = 0;
    expect(await gitFillCommand(["fill", "--json"], printer, procedures)).toBe(0);
    expect(calls[1]).toEqual([process.cwd(), "HEAD"]);
    expect(JSON.parse(out.join(""))).toEqual(filled);
    expect(gitFillLine({ outcome: "whole", remote: null, missing: 0 }, "HEAD")).toContain("not a partial clone");
    expect(gitFillLine({ outcome: "complete", remote: "origin", missing: 0 }, "HEAD")).toContain("all the files of HEAD");
  });

  it("gives the code 2 for a wrong option, and the code 1 for a fill that failed", async () => {
    for (const wrong of [[], ["full"], ["fill", "a", "b"], ["fill", "--unknown"]]) expect(await gitFillCommand(wrong, printer, []), JSON.stringify(wrong)).toBe(2);
    expect(err.join("")).toContain("Usage: headroom git fill");
    // The temporary folder is not a clone, so the real fill fails.
    expect(await gitFillCommand(["fill", folder], printer)).toBe(1);
  });

  it("makes a span, counts the objects, and records a failed fill with its trace and with no address", async () => {
    const answers = [() => filled, () => { throw new Error("git fetch failed (128): https://user:hunter2@example.com"); }];
    const call = callerOf(defineModule("test", gitFillProcedures(() => (answers.shift() ?? (() => filled))())));
    const input = { folder, revision: "HEAD" };
    await call(["git", "fill"], input, { interceptors });
    await expect(call(["git", "fill"], input, { interceptors })).rejects.toThrow("git fetch failed");
    const spans = (await capture.spans()).filter((span) => span.name === GIT_FILL_SPAN);
    expect(spans[0]?.attributes).toEqual({ "headroom.git.fill.outcome": "filled", "headroom.git.fill.objects": 191 });
    // Each read of the metrics gives the counts after the last read.
    expect(Object.values(await outcomes(GIT_FILL_OBJECTS_METRIC))).toEqual([191]);
    await call(["git", "fill"], input, { interceptors });
    expect(await outcomes(GIT_FILLS_METRIC)).toEqual({ filled: 1 });
    const [record] = await capture.logRecords();
    expect(record).toMatchObject({ eventName: GIT_FILL_FAILED_EVENT, severityText: "ERROR" });
    expect(record?.spanContext?.traceId).toBe(spans[1]?.spanContext().traceId);
    expect(JSON.stringify(record?.body)).not.toContain("hunter2");
  });
});
