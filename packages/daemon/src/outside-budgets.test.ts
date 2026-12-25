import { budgetWindow, OUTSIDE_READ_EVERY_MS, type OutsideBudgetReader, type OutsideBudgetSettings, type OutsideBudgetStatus } from "@headroom/core";
import { captureTelemetry, type TelemetryCapture } from "@mark1russell7/rigor-testkit/otel";
import { SpanStatusCode } from "@opentelemetry/api";
import { LoggerProvider, SimpleLogRecordProcessor } from "@opentelemetry/sdk-logs";
import { MeterProvider } from "@opentelemetry/sdk-metrics";
import { SimpleSpanProcessor } from "@opentelemetry/sdk-trace";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { actionsMinutesRead, fetchText, isOutsideBudget, lastStatuses, npmPackagesUrl, npmPackageUrl, npmPublishesRead, OUTSIDE_BUDGET_ATTRIBUTE, OUTSIDE_LEFT_METRIC, OUTSIDE_READ_SPAN, OUTSIDE_USED_METRIC, outsideChange, outsideConfigLines, outsideLoad, outsideMetrics, outsideProcedures, outsideReader } from "./outside-budgets.ts";
import { READ_FAILURES_METRIC, READ_SOURCE_ATTRIBUTE } from "./read-failures.ts";
import { startTelemetry } from "./telemetry.ts";

const NOW = Date.parse("2026-12-22T10:00:00Z");
const TODAY = budgetWindow("npm-publishes", NOW);
const NPM = { account: "lab", limit: 50 };
const SETTINGS: OutsideBudgetSettings = { "npm-publishes": NPM, "actions-minutes": { account: "lab", limit: 2000 } };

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

async function points(capture: TelemetryCapture, name: string): Promise<{ value: unknown; attributes: unknown }[]> {
  const { resourceMetrics } = await capture.metricReader.collect();
  return resourceMetrics.scopeMetrics.flatMap((scope) => scope.metrics.filter((metric) => metric.descriptor.name === name).flatMap((metric) => metric.dataPoints.map(({ value, attributes }) => ({ value, attributes }))));
}

/** A registry with some packages, each with the times of its versions. It records each URL. */
function registry(packages: Record<string, readonly string[]>, pageSize = 250) {
  const urls: string[] = [];
  const get = (url: string): Promise<string> => {
    urls.push(url);
    const { pathname, searchParams } = new URL(url);
    if (pathname === "/-/v1/search") {
      const from = Number(searchParams.get("from"));
      const all = Object.entries(packages).map(([name, times]) => ({ package: { name, date: times.at(-1) } }));
      return Promise.resolve(JSON.stringify({ total: all.length, objects: all.slice(from, from + pageSize) }));
    }
    const times = packages[decodeURIComponent(pathname.slice(1))] ?? [];
    return Promise.resolve(JSON.stringify({ time: Object.fromEntries(times.map((time, index) => [`1.0.${index}`, time])) }));
  };
  return { get, urls, packages };
}

/** The answers of gh: the usage report and the private repositories. It records the arguments. */
function github(minutes: number) {
  const calls: string[][] = [];
  const gh = (args: readonly string[]): Promise<string> => {
    calls.push([...args]);
    if (args.includes("--jq")) return Promise.resolve("lab/closed\nlab/other\n");
    return Promise.resolve(JSON.stringify({ usageItems: [{ product: "Actions", unitType: "Minutes", quantity: minutes, repositoryName: "lab/closed" }, { product: "Actions", unitType: "Minutes", quantity: 9000, repositoryName: "lab/open" }] }));
  };
  return { gh, calls };
}

describe("the npm publishes of the day (H10)", () => {
  it("reads each page of the packages, and only the documents with a version of today", async () => {
    const { get, urls } = registry({ "@lab/a": ["2026-12-20T00:00:00Z", "2026-12-22T01:00:00Z", "2026-12-22T02:00:00Z"], b: ["2026-12-01T00:00:00Z"], c: ["2026-12-22T09:00:00Z"] }, 2);
    expect(await npmPublishesRead(get)(NPM, TODAY)).toBe(3);
    expect(urls).toEqual([npmPackagesUrl("lab", 0), npmPackagesUrl("lab", 2), npmPackageUrl("@lab/a"), npmPackageUrl("c")]);
    expect(npmPackagesUrl("lab", 250)).toBe("https://registry.npmjs.org/-/v1/search?text=maintainer%3Alab&size=250&from=250");
    expect(npmPackageUrl("@lab/a")).toBe("https://registry.npmjs.org/@lab%2Fa");
  });

  it("reads the document of a package again only after a new version", async () => {
    const { get, urls, packages } = registry({ a: ["2026-12-22T01:00:00Z"], b: ["2026-12-22T02:00:00Z"] });
    const read = npmPublishesRead(get);
    expect(await read(NPM, TODAY)).toBe(2);
    urls.length = 0;
    packages["b"] = ["2026-12-22T02:00:00Z", "2026-12-22T03:00:00Z"];
    expect(await read(NPM, TODAY)).toBe(3);
    expect(urls).toEqual([npmPackagesUrl("lab", 0), npmPackageUrl("b")]);
  });

  it("gives the status of a refused call, and the text of a good one", async () => {
    const server = createServer((request, response) => {
      response.statusCode = request.url === "/good" ? 200 : 429;
      response.end("{}");
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    stops.push(() => new Promise<void>((resolve) => void server.close(() => resolve())));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    expect(await fetchText(`${base}/good`)).toBe("{}");
    await expect(fetchText(`${base}/busy`)).rejects.toThrow("npm answered with the status 429");
  });
});

describe("the Actions minutes of the month (H10)", () => {
  it("counts the private repositories of a user and of an organization", async () => {
    const { gh, calls } = github(120);
    const month = budgetWindow("actions-minutes", NOW);
    expect(await actionsMinutesRead({ account: "lab", limit: 1 }, month, gh)).toBe(120);
    expect(await actionsMinutesRead({ account: "lab-org", limit: 1, organization: true }, month, gh)).toBe(120);
    expect(calls).toEqual([
      ["users/lab/settings/billing/usage?year=2026&month=12"],
      ["--paginate", "user/repos?visibility=private&affiliation=owner&per_page=100", "--jq", ".[].full_name"],
      ["organizations/lab-org/settings/billing/usage?year=2026&month=12"],
      ["--paginate", "orgs/lab-org/repos?type=private&per_page=100", "--jq", ".[].full_name"],
    ]);
  });
});

describe("resources.outside (H10)", () => {
  function call(reader: OutsideBudgetReader, settings: OutsideBudgetSettings): Promise<readonly OutsideBudgetStatus[]> {
    const [procedure] = outsideProcedures(reader, () => settings, () => NOW);
    expect(procedure?.path).toEqual(["resources", "outside"]);
    return (procedure?.handler as unknown as (value: unknown, context: unknown) => Promise<readonly OutsideBudgetStatus[]>)({}, {});
  }

  it("gives each budget with a setting after its read, and makes no call with no setting", async () => {
    const { get, urls } = registry({ a: ["2026-12-22T01:00:00Z"] });
    const { gh } = github(120);
    const load = outsideLoad(undefined, get, gh);
    expect(await call(outsideReader(() => SETTINGS, undefined, load, () => NOW), SETTINGS)).toEqual([
      { name: "npm-publishes", limit: 50, used: 1, left: 49, at: NOW, resetsAt: TODAY.to, error: null },
      { name: "actions-minutes", limit: 2000, used: 120, left: 1880, at: NOW, resetsAt: Date.parse("2027-01-01T00:00:00Z"), error: null },
    ]);
    urls.length = 0;
    expect(await call(outsideReader(() => ({}), undefined, load, () => NOW), {})).toEqual([]);
    expect(urls).toEqual([]);
  });
});

describe("the telemetry of the budgets (H10)", () => {
  it("each read is a span with its budget, and the gauges start no read", async () => {
    const capture = capturedContext();
    const { get, urls } = registry({ a: ["2026-12-22T01:00:00Z"] });
    const settings = { "npm-publishes": NPM };
    const reader = outsideReader(() => settings, undefined, outsideLoad(undefined, get), () => NOW);
    const gauges = outsideMetrics(() => lastStatuses(reader, () => settings, () => NOW));
    stops.push(() => gauges.stop());
    expect(await points(capture, OUTSIDE_USED_METRIC)).toEqual([]);
    expect(urls).toEqual([]);
    await reader.fresh("npm-publishes");
    const spans = (await capture.spans()).filter((span) => span.name === OUTSIDE_READ_SPAN);
    expect(spans.map((span) => span.attributes)).toEqual([{ "server.address": "registry.npmjs.org", [OUTSIDE_BUDGET_ATTRIBUTE]: "npm-publishes" }]);
    expect(await points(capture, OUTSIDE_USED_METRIC)).toEqual([{ value: 1, attributes: { [OUTSIDE_BUDGET_ATTRIBUTE]: "npm-publishes" } }]);
    expect(await points(capture, OUTSIDE_LEFT_METRIC)).toEqual([{ value: 49, attributes: { [OUTSIDE_BUDGET_ATTRIBUTE]: "npm-publishes" } }]);
  });

  it("a failed read is a span with an error, a count and one report", async () => {
    const capture = capturedContext();
    const reports: string[] = [];
    let now = NOW;
    const load = outsideLoad((record) => void reports.push(record.message), () => Promise.reject(new Error("npm answered with the status 503")));
    const reader = outsideReader(() => SETTINGS, undefined, load, () => now);
    await reader.fresh("npm-publishes");
    now += OUTSIDE_READ_EVERY_MS;
    expect(await reader.fresh("npm-publishes")).toEqual({ state: "failed", at: now, error: "npm answered with the status 503" });
    const spans = (await capture.spans()).filter((span) => span.name === OUTSIDE_READ_SPAN);
    expect(spans.map((span) => span.status.code)).toEqual([SpanStatusCode.ERROR, SpanStatusCode.ERROR]);
    expect(reports).toEqual(["npm answered with the status 503"]);
    expect(await points(capture, READ_FAILURES_METRIC)).toEqual([{ value: 2, attributes: { [READ_SOURCE_ATTRIBUTE]: "npm publishes of today", "error.type": "_OTHER" } }]);
  });
});

describe("headroom config npm-publishes and actions-minutes (H10)", () => {
  const none = { clear: false, organization: false };

  it("changes one budget and keeps the other", () => {
    expect(outsideChange({}, "npm-publishes", ["lab", "50"], none)).toEqual({ "npm-publishes": NPM });
    expect(outsideChange({ "npm-publishes": NPM }, "actions-minutes", ["lab-org", "3000"], { clear: false, organization: true })).toEqual({ "npm-publishes": NPM, "actions-minutes": { account: "lab-org", limit: 3000, organization: true } });
    expect(outsideChange(SETTINGS, "actions-minutes", [], { clear: true, organization: false })).toEqual({ "npm-publishes": NPM });
    expect(outsideChange({ "npm-publishes": NPM }, "npm-publishes", [], { clear: true, organization: false })).toBeNull();
  });

  it("refuses a wrong use", () => {
    for (const values of [[], ["lab"], ["lab", "many"], ["lab", "5", "more"]]) expect(outsideChange({}, "npm-publishes", values, none)).toBeUndefined();
    expect(outsideChange({}, "npm-publishes", ["lab", "5"], { clear: false, organization: true })).toBeUndefined();
    expect(outsideChange({}, "npm-publishes", ["lab"], { clear: true, organization: false })).toBeUndefined();
    expect([isOutsideBudget("npm-publishes"), isOutsideBudget("docker")]).toEqual([true, false]);
  });

  it("shows the two settings, and nothing for a daemon of an older version", () => {
    expect(outsideConfigLines({ outsideBudgets: { "npm-publishes": NPM } })).toEqual([
      "npm-publishes: 50 for the user lab. The condition npm-publishes>=N compares the room of today.",
      "actions-minutes: not set. A job with the condition actions-minutes>=N waits.",
    ]);
    expect(outsideConfigLines({})).toEqual([]);
  });
});
