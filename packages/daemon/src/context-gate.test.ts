/**
 * The context gate of the daemon: the propagation gate of `@mark1russell7/rigor-testkit/propagation`.
 *
 * A caller sends one id of each common context key of `@mark1russell7/otel-ts` (`request.id`, `enduser.id` and the others)
 * to the daemon over HTTP, on the path `/api`. The read of `readings.status` runs the handler of the gate in the call. The gate
 * then reads the records of the call. The span and the log record of the handler have the id and the trace of the caller,
 * and no metric point has the id. The gate also runs a broken copy of the transport, which drops the context. That copy
 * must fail.
 *
 * A second gate covers the two routes that a server on the same computer calls with a plain request: `/resources/peer` and
 * `/resources/status`. Its caller writes the headers of an internal call. Two broken callers must fail: one sends no context,
 * and one sends the trace with no baggage, because it does not mark its call as internal.
 *
 * The daemon takes the baggage only of a caller with its token. The face of the tailnet takes the trace context and no
 * baggage: its gate is in `tailnet.test.ts`.
 *
 * The report of each key goes to the summary of the CI job (`GITHUB_STEP_SUMMARY`), also when the gate fails.
 */
import { appendFileSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Engine, type Sampler } from "@headroom/core";
import { COMMON_CONTEXT_KEYS, contextValue, withContext, withInternalCall } from "@mark1russell7/otel-ts/context";
import type { NodeLoggerProvider, NodeMeterProvider } from "@mark1russell7/otel-ts/node/context";
import { exportLoggerProvider, exportMeterProvider } from "@mark1russell7/otel-ts/node/export";
import { captureTelemetry } from "@mark1russell7/rigor-testkit/otel";
import { formatPropagationReport, propagationGate, type PropagationCapture, type PropagationReport, type PropagationTransport } from "@mark1russell7/rigor-testkit/propagation";
import { context, propagation, ROOT_CONTEXT, SpanKind } from "@opentelemetry/api";
import { AggregationTemporality, InMemoryMetricExporter } from "@opentelemetry/sdk-metrics";
import { SimpleSpanProcessor } from "@opentelemetry/sdk-trace";
import { Client, HttpTransport } from "@procedures/client";
import { createProcedureHost, peerHostOptions } from "@procedures/peer";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { DEFAULT_PORT, daemonPolicy, daemonRegistry } from "./serve-parts.ts";
import { resourceProcedures } from "./procedures.ts";
import { readingsProcedure, type Readings } from "./readings.ts";
import { TracedStore } from "./spans.ts";
import { startTelemetry } from "./telemetry.ts";

const TOKEN = "context-gate-test-token";
const KEYS = [...COMMON_CONTEXT_KEYS.rules.keys()];

const READINGS: Readings = {
  format: "headroom-readings/1",
  host: "host-a",
  at: 0,
  memory: { totalMb: 32_000, availableMb: 12_000, commitMb: 20_000, commitLimitMb: 40_000 },
  pressure: null,
  starts: { perMinute: 0, exact: false },
  disks: [],
  leases: { granted: 0, waiting: 0, waitingForCondition: 0 },
  tree: [],
  waits: { oldestMs: 0 },
  startLog: null,
  guests: null,
  guestsAt: null,
  book: null,
};

/** The answer of `resources.peer` in this test. No process of the computer is read. */
const PEER: ReturnType<Engine["peer"]> = { pid: 1, exe: "node", via: [1] };

const sampler: Sampler = {
  memory: () => ({ totalMb: 28_000, availableMb: 20_000, commitMb: 30_000, commitLimitMb: 80_000, kernelPagedMb: 900, kernelNonpagedMb: 1000 }),
  processes: () => [],
  close: () => undefined,
};

/** The capture of rigor-testkit. The context of the daemon exports to it. */
const capture = captureTelemetry({ sdk: "external" });
/** The exporter of the metrics. The provider of the export has the rule that keeps an id out of each metric point. */
const metricExporter = new InMemoryMetricExporter(AggregationTemporality.DELTA);
let loggers: NodeLoggerProvider | undefined;
let meters: NodeMeterProvider | undefined;
const stops: (() => void | Promise<void>)[] = [];
/** The handler of the gate for the call in progress. The read of `readings.status` runs it on the side of the daemon. */
let handler: (() => Promise<void>) | undefined;
/** The end of the handler. The engine gives its answer with no wait, thus a call of a plain request waits for it. */
let handled: Promise<void> | undefined;
let baseUrl = "";

/** The records of a call, after a flush of the providers of the export. */
const records: PropagationCapture = {
  spans: () => capture.spans(),
  logRecords: async () => {
    await loggers?.forceFlush();
    return capture.logRecords();
  },
  metricPoints: async () => {
    await meters?.forceFlush();
    return metricExporter
      .getMetrics()
      .flatMap((resource) => resource.scopeMetrics.flatMap((scope) => scope.metrics.flatMap((metric) => metric.dataPoints.map((point) => ({ name: metric.descriptor.name, attributes: point.attributes })))));
  },
  reset: async () => {
    await loggers?.forceFlush();
    await meters?.forceFlush();
    metricExporter.reset();
    capture.spanExporter.reset();
    capture.logExporter.reset();
  },
};

beforeAll(async () => {
  // The daemon makes these two providers from its settings file (`exportProcessors`). The test gives them its own exporters.
  const loggerFactory = exportLoggerProvider({ env: {}, exporter: capture.logExporter });
  const meterFactory = exportMeterProvider({ env: {}, exporter: metricExporter });
  const telemetry = startTelemetry({
    version: "0.0.0-test",
    hostName: "host-a",
    spanProcessors: [new SimpleSpanProcessor({ exporter: capture.spanExporter })],
    ...(meterFactory === undefined ? {} : { meterProvider: (resource) => (meters = meterFactory(resource)) }),
    ...(loggerFactory === undefined ? {} : { loggerProvider: (resource) => (loggers = loggerFactory(resource)) }),
    env: {},
  });
  stops.push(() => telemetry.shutdown());
  const engine = new Engine({ sampler, store: new TracedStore(":memory:"), sessionsDir: "/nowhere" });
  stops.push(() => engine.close());
  // The two reads of the engine run the handler in the call, and then they do their own work.
  const status = engine.status.bind(engine);
  vi.spyOn(engine, "status").mockImplementation(() => {
    handled = handler?.();
    return status();
  });
  vi.spyOn(engine, "peer").mockImplementation(() => {
    handled = handler?.();
    return PEER;
  });
  const read = async (): Promise<Readings> => {
    await handler?.();
    return READINGS;
  };
  const base = peerHostOptions(
    {
      id: "headroom-test",
      transports: [{ type: "http", port: DEFAULT_PORT, host: "127.0.0.1", basePath: "/api" }],
      registry: daemonRegistry([...resourceProcedures(engine), readingsProcedure(read)]),
      policy: daemonPolicy(TOKEN),
    },
    "headroom",
  );
  const host = createProcedureHost({ ...base, listen: undefined });
  const server = createServer((req, res) => {
    if (!host.handler(req, res)) {
      res.statusCode = 404;
      res.end();
    }
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  stops.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api`;
});

afterAll(async () => {
  for (const stop of stops.splice(0).reverse()) await stop();
});

/** This function runs the gate of one key: one call of `readings.status` with the bearer token `token`. */
const gate = (key: string, token: string): Promise<PropagationReport> => {
  const client = new Client({ transport: new HttpTransport({ baseUrl, defaultHeaders: { Authorization: `Bearer ${token}` } }) });
  return propagationGate({
    key,
    capture: records,
    withValue: (name, value, fn) => withContext({ [name]: value }, fn),
    readValue: (name) => contextValue(name),
    transports: [
      {
        name: "local http",
        call: async (run) => {
          handler = run;
          try {
            await client.call({ service: "readings", operation: "status" }, {});
          } finally {
            handler = undefined;
          }
        },
      },
    ],
  });
};

/** This function adds the report of one key to the summary of the CI job. With no summary file it does nothing. */
const summarize = (report: PropagationReport): void => {
  const file = process.env["GITHUB_STEP_SUMMARY"];
  if (file) appendFileSync(file, `${formatPropagationReport(report)}\n\n`);
};

describe("the context gate of the daemon", () => {
  it("has a gate for each common key of the person, the session, the request and the record", () => {
    expect(KEYS).toEqual(expect.arrayContaining(["enduser.id", "session.id", "request.id", "record.id"]));
  });

  it.each(KEYS)("carries %s of a caller with the token to the spans and the logs of a call, and to no metric point", async (key) => {
    const report = await gate(key, TOKEN);
    summarize(report);
    expect(report.lines.map((line) => [line.transport, line.verdict]), formatPropagationReport(report)).toEqual([["local http", "pass"]]);
    expect(report.ok).toBe(true);
  });

  it("fails for a caller with a bad token: the call gets no handler", async () => {
    const report = await gate("request.id", "not-the-token");
    expect(report.ok).toBe(false);
  });

  it("writes the report of a key to the summary of the CI job, with the faults of a gate that fails", async () => {
    const folder = mkdtempSync(join(tmpdir(), "context-gate-"));
    const file = join(folder, "summary.md");
    vi.stubEnv("GITHUB_STEP_SUMMARY", file);
    try {
      const passed = await gate("enduser.id", TOKEN);
      const failed = await gate("request.id", "not-the-token");
      summarize(passed);
      summarize(failed);
      expect(readFileSync(file, "utf8")).toBe(`${formatPropagationReport(passed)}\n\n${formatPropagationReport(failed)}\n\n`);
    } finally {
      vi.unstubAllEnvs();
      rmSync(folder, { recursive: true, force: true });
    }
  });
});

/** The two routes that a server on the same computer calls, with the body of each. */
const ROUTES = [
  { route: "/resources/peer", body: { localPort: 4000, remotePort: 50_000 } },
  { route: "/resources/status", body: {} },
] as const;

/** The headers of the active context on a call that has the mark of an internal call: the trace and the baggage. */
const internalHeaders = (): Record<string, string> => {
  const headers: Record<string, string> = {};
  withInternalCall(() => propagation.inject(context.active(), headers));
  return headers;
};

/** The headers of the active context on a call with no mark: the trace, and no baggage. */
const unmarkedHeaders = (): Record<string, string> => {
  const headers: Record<string, string> = {};
  propagation.inject(context.active(), headers);
  return headers;
};

/** This function makes the transport of each route: one plain request with the token and with the headers of `headersOf`. */
const plainCalls = (headersOf: () => Record<string, string>): PropagationTransport[] =>
  ROUTES.map(({ route, body }) => ({
    name: route,
    call: async (run) => {
      handler = run;
      handled = undefined;
      try {
        const headers = { ...headersOf(), "content-type": "application/json", authorization: `Bearer ${TOKEN}` };
        const reply = await fetch(`${baseUrl}${route}`, { method: "POST", headers, body: JSON.stringify(body) });
        const text = await reply.text();
        if (reply.status !== 200) throw new Error(`the route gave ${String(reply.status)}: ${text}`);
        if (handled === undefined) throw new Error("the call did not reach the engine");
        await handled;
      } finally {
        handler = undefined;
      }
    },
  }));

const routeGate = (key: string, transports: readonly PropagationTransport[], flip?: false): Promise<PropagationReport> =>
  propagationGate({ key, transports, capture: records, withValue: (name, value, fn) => withContext({ [name]: value }, fn), readValue: (name) => contextValue(name), ...(flip === undefined ? {} : { flip }) });

describe("the context gate of the routes for a server on the same computer", () => {
  it.each(KEYS)("carries %s of an internal call to the spans and the logs of each route", async (key) => {
    const report = await routeGate(key, plainCalls(internalHeaders));
    summarize(report);
    expect(report.lines.map((line) => [line.transport, line.verdict]), formatPropagationReport(report)).toEqual(ROUTES.map(({ route }) => [route, "pass"]));
    expect(report.ok).toBe(true);
  });

  it.each(KEYS)("fails for %s when the caller drops the context of its call", async (key) => {
    const report = await routeGate(key, plainCalls(() => context.with(ROOT_CONTEXT, internalHeaders)), false);
    expect(report.lines.map((line) => line.verdict)).toEqual(["fail", "fail"]);
    for (const line of report.lines) {
      expect(line.faults.join("\n")).toContain(key);
      expect(line.faults.join("\n")).toContain("not in the trace");
    }
  });

  it.each(KEYS)("fails for %s, and keeps the trace, when the caller does not mark its call as internal", async (key) => {
    const report = await routeGate(key, plainCalls(unmarkedHeaders), false);
    expect(report.lines.map((line) => line.verdict)).toEqual(["fail", "fail"]);
    for (const line of report.lines) {
      expect(line.faults.join("\n")).toContain(key);
      expect(line.faults.join("\n")).not.toContain("not in the trace");
    }
  });

  it.each(KEYS)("puts %s on the server span of each route, and on no metric point of the daemon", async (key) => {
    await records.reset();
    await withContext({ [key]: "gate-value" }, async () => {
      for (const { call } of plainCalls(internalHeaders)) await call?.(() => Promise.resolve());
    });
    const servers = (await capture.spans()).filter((span) => span.kind === SpanKind.SERVER);
    expect(servers.map((span) => [span.name, span.attributes[key]])).toEqual([
      ["resources.peer", "gate-value"],
      ["resources.status", "gate-value"],
    ]);
    const points = await records.metricPoints();
    expect(points.length).toBeGreaterThan(0);
    expect(points.filter((point) => key in point.attributes || Object.values(point.attributes).includes("gate-value"))).toEqual([]);
  });
});
