/**
 * The context gate of the daemon: the propagation gate of `@mark1russell7/rigor-testkit/propagation`.
 *
 * A caller sends one id of each common context key of `@mark1russell7/otel-ts` (`request.id`, `enduser.id` and the others)
 * to the daemon over HTTP, on the path `/api`. The read of `readings.status` runs the handler of the gate in the call. The gate
 * then reads the records of the call. The span and the log record of the handler have the id and the trace of the caller,
 * and no metric point has the id. The gate also runs a broken copy of the transport, which drops the context. That copy
 * must fail.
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
import { COMMON_CONTEXT_KEYS, contextValue, withContext } from "@mark1russell7/otel-ts/context";
import type { NodeLoggerProvider, NodeMeterProvider } from "@mark1russell7/otel-ts/node/context";
import { exportLoggerProvider, exportMeterProvider } from "@mark1russell7/otel-ts/node/export";
import { captureTelemetry } from "@mark1russell7/rigor-testkit/otel";
import { formatPropagationReport, propagationGate, type PropagationCapture, type PropagationReport } from "@mark1russell7/rigor-testkit/propagation";
import { AggregationTemporality, InMemoryMetricExporter } from "@opentelemetry/sdk-metrics";
import { SimpleSpanProcessor } from "@opentelemetry/sdk-trace";
import { Client, HttpTransport } from "@procedures/client";
import { createProcedureHost, peerHostOptions } from "@procedures/peer";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { DEFAULT_PORT, daemonPolicy, daemonRegistry } from "./daemon.ts";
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
  guests: null,
  guestsAt: null,
  book: null,
};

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
