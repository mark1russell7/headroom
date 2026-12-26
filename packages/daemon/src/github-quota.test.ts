import { COMMAND_FAILED, GithubQuotaReader, type GithubFacts, type ProgramOwnerStarts } from "@headroom/core";
import { withErrorKind } from "@mark1russell7/otel-ts/error-kind";
import { captureTelemetry, type TelemetryCapture } from "@mark1russell7/rigor-testkit/otel";
import { createPrinter } from "@mark1russell7/text/print";
import { SpanStatusCode } from "@opentelemetry/api";
import { LoggerProvider, SimpleLogRecordProcessor } from "@opentelemetry/sdk-logs";
import { MeterProvider } from "@opentelemetry/sdk-metrics";
import { SimpleSpanProcessor } from "@opentelemetry/sdk-trace";
import { afterEach, describe, expect, it } from "vitest";
import type { Connection } from "./client.ts";
import { GITHUB_BUDGET_ATTRIBUTE, GITHUB_LEFT_METRIC, GITHUB_READ_SPAN, githubCommand, githubMetrics, githubProcedures, githubReader, githubView, ghRateLimit, ghStartsOf, type GithubView } from "./github-quota.ts";
import { READ_FAILURES_METRIC, READ_SOURCE_ATTRIBUTE } from "./read-failures.ts";
import { startTelemetry } from "./telemetry.ts";

const NOW = Date.parse("2026-12-22T10:00:00Z");
const HOUR = 3_600_000;
const RESET = NOW + HOUR / 2;
const ANSWER = JSON.stringify({ resources: { core: { limit: 5000, remaining: 4200, reset: RESET / 1000 }, graphql: { limit: 5000, remaining: 90, reset: RESET / 1000 } } });
const STARTS: readonly ProgramOwnerStarts[] = [
  { holder: "session:client", holderKind: "session", starts: 1200 },
  { holder: null, holderKind: null, starts: 3 },
];

const stops: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  for (const stop of stops.splice(0).reverse()) await stop();
});

function capturedContext(): TelemetryCapture {
  const capture = captureTelemetry({ sdk: "external" });
  const context = startTelemetry({
    version: "0.0.0-test",
    spanProcessors: [new SimpleSpanProcessor({ exporter: capture.spanExporter })],
    meterProvider: (resource) => new MeterProvider({ resource, readers: [capture.metricReader] }),
    loggerProvider: (resource) => new LoggerProvider({ resource, processors: [new SimpleLogRecordProcessor({ exporter: capture.logExporter })] }),
    env: {},
  });
  stops.push(() => context.shutdown());
  return capture;
}

/** This function gives the points of a metric as its value and its attributes. */
async function points(capture: TelemetryCapture, name: string): Promise<{ value: unknown; attributes: unknown }[]> {
  const { resourceMetrics } = await capture.metricReader.collect();
  return resourceMetrics.scopeMetrics.flatMap((scope) => scope.metrics.filter((metric) => metric.descriptor.name === name).flatMap((metric) => metric.dataPoints.map(({ value, attributes }) => ({ value, attributes }))));
}

/** This function calls `resources.github` with its handler. */
function call(reader: Pick<GithubQuotaReader, "fresh">, starts: (from: number) => readonly ProgramOwnerStarts[] | null): Promise<GithubView> {
  const [procedure] = githubProcedures(reader, starts, () => NOW);
  expect(procedure?.path).toEqual(["resources", "github"]);
  return (procedure?.handler as unknown as (value: unknown, context: unknown) => Promise<GithubView>)({}, {});
}

describe("resources.github (H40)", () => {
  it("gives the budgets and the starts of gh in the window of the lower budget", async () => {
    const asked: number[] = [];
    const view = await call(githubReader(undefined, () => Promise.resolve(ANSWER), () => NOW), (from) => (asked.push(from), STARTS));
    expect(view).toEqual({
      at: NOW,
      error: null,
      budgets: [
        { name: "core", limit: 5000, left: 4200, resetsAt: RESET },
        { name: "graphql", limit: 5000, left: 90, resetsAt: RESET },
      ],
      from: RESET - HOUR,
      ghStarts: STARTS,
    });
    expect(asked).toEqual([RESET - HOUR]);
  });

  it("gives the reason of a failed read, with the users of the last hour", async () => {
    const view = await call(githubReader(undefined, () => Promise.reject(new Error("no login")), () => NOW), () => STARTS);
    expect(view).toEqual({ at: NOW, error: "no login", budgets: [], from: NOW - HOUR, ghStarts: STARTS });
  });

  it("starts the window at the reset after the reset", async () => {
    const reader = githubReader(undefined, () => Promise.resolve(ANSWER), () => NOW);
    expect(githubView(await reader.fresh(), () => null, RESET + 5)).toMatchObject({ from: RESET, budgets: [{ left: 5000 }, { left: 5000 }], ghStarts: null });
  });

  it("gives null for a start log that is not there", () => {
    expect(ghStartsOf("/nowhere/starts.db", NOW)).toBeNull();
  });

  it("names a program that the daemon does not find", async () => {
    await expect(ghRateLimit({ PATH: "/nowhere", Path: "/nowhere" })).rejects.toThrow("the daemon does not find the program gh");
  });
});

describe("the telemetry of the GitHub quota (H40)", () => {
  it("each read is a span, and the gauge gives the calls left of each budget with no read of its own", async () => {
    const capture = capturedContext();
    let reads = 0;
    const reader = githubReader(undefined, () => (reads++, Promise.resolve(ANSWER)), () => NOW);
    const gauge = githubMetrics(() => reader.last, () => NOW);
    stops.push(() => gauge.stop());
    expect(await points(capture, GITHUB_LEFT_METRIC)).toEqual([]);
    expect(reads).toBe(0);
    await reader.fresh();
    expect((await capture.spans()).map((span) => span.name)).toEqual([GITHUB_READ_SPAN]);
    expect(await points(capture, GITHUB_LEFT_METRIC)).toEqual([
      { value: 4200, attributes: { [GITHUB_BUDGET_ATTRIBUTE]: "core" } },
      { value: 90, attributes: { [GITHUB_BUDGET_ATTRIBUTE]: "graphql" } },
    ]);
  });

  it("a failed read is a span with an error, a count and one report", async () => {
    const capture = capturedContext();
    const reports: string[] = [];
    let now = NOW;
    const reader = githubReader((record) => void reports.push(record.message), () => Promise.reject(withErrorKind(new Error("no login"), COMMAND_FAILED)), () => now);
    await reader.fresh();
    now += HOUR;
    await reader.fresh();
    expect((await capture.spans()).filter((span) => span.name === GITHUB_READ_SPAN).map((span) => span.status)).toEqual([
      { code: SpanStatusCode.ERROR, message: "no login" },
      { code: SpanStatusCode.ERROR, message: "no login" },
    ]);
    for (const span of (await capture.spans()).filter((each) => each.name === GITHUB_READ_SPAN)) expect(span.attributes["error.type"]).toBe("command-failed");
    expect(reports).toEqual(["no login"]);
    expect(await points(capture, READ_FAILURES_METRIC)).toEqual([{ value: 2, attributes: { [READ_SOURCE_ATTRIBUTE]: "github quota", "error.type": "command-failed" } }]);
  });
});

describe("headroom github (H40)", () => {
  async function run(facts: GithubFacts | null, argv: string[] = [], starts: readonly ProgramOwnerStarts[] | null = STARTS): Promise<{ code: number; out: string; err: string }> {
    let out = "";
    let err = "";
    const printer = createPrinter({ out: { write: (text: string) => void (out += text) }, err: { write: (text: string) => void (err += text) } });
    const connection = facts === null ? null : ({ call: () => Promise.resolve(githubView(facts, () => starts, NOW)) } as unknown as Connection);
    return { code: await githubCommand(argv, connection, printer), out, err };
  }
  const read = (): Promise<GithubFacts> => new GithubQuotaReader(() => Promise.resolve(ANSWER), () => NOW).fresh();

  it("shows the budgets and the owners of the starts of gh", async () => {
    const { code, out } = await run(await read());
    expect(code).toBe(0);
    expect(out).toMatch(/^REST calls +4.?200 of 5.?000 +left, all at /);
    expect(out).toMatch(/GraphQL points +90 of 5.?000 +left/);
    expect(out).toMatch(/1.?200 {2}session:client/);
    expect(out).toContain("(no owner)");
    expect(JSON.parse((await run(await read(), ["--json"])).out)).toMatchObject({ budgets: [{ left: 4200 }, { left: 90 }] });
  });

  it("gives exit 1 with no quota and with no daemon", async () => {
    expect(await run({ state: "failed", at: NOW, error: "no login" }, [], [])).toMatchObject({ code: 1, out: expect.stringContaining("The GitHub quota is not known: no login.") as unknown });
    expect(await run(null)).toMatchObject({ code: 1, err: expect.stringContaining("headroom does not run") as unknown });
  });
});
