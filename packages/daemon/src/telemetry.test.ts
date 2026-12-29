import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import { captureTelemetry, type TelemetryCapture } from "@mark1russell7/rigor-testkit/otel";
import { SpanKind, trace } from "@opentelemetry/api";
import { LoggerProvider, SimpleLogRecordProcessor } from "@opentelemetry/sdk-logs";
import { SimpleSpanProcessor } from "@opentelemetry/sdk-trace";
import { createProcedureHost, peerHostOptions } from "@procedures/peer";
import { afterEach, describe, expect, it } from "vitest";
import { connectTo } from "./client.ts";
import { withFaces } from "./daemon.ts";
import { DEFAULT_PORT, daemonPolicy, daemonRegistry } from "./serve-parts.ts";
import { HOOK_CLIENT, HOOK_HEADER, HOOK_PATH, hookFace } from "./hook-face.ts";
import { startTestSink } from "./fixtures/test-sink.ts";
import { diskProcedures } from "./procedures.ts";
import { HOOK_GATE_SPAN } from "./spans.ts";
import { MEMORY_TOTAL_METRIC, readingMetrics, readingsOf } from "./readings.ts";
import { traceWords, withTraceWords } from "@mark1russell7/otel-ts/trace-words";
import { COMMIT_ATTRIBUTE, daemonVersion, exportProcessors, HOST_NAME_ATTRIBUTE, SERVICE_NAME, startTelemetry, withDiagnostics } from "./telemetry.ts";

/** The trace of the caller, in the `traceparent` header of a call of the hook. */
const TRACE_ID = "4bf92f3577b34da6a3ce929d0e0e4736";
const CALLER_SPAN_ID = "00f067aa0ba902b7";
const TRACEPARENT = `00-${TRACE_ID}-${CALLER_SPAN_ID}-01`;
const TOKEN = "telemetry-test-token";

const stops: (() => Promise<void>)[] = [];

afterEach(async () => {
  for (const stop of stops.splice(0).reverse()) await stop();
});

/** This function starts the context of the traces with the exporter of a capture, and stops it after the test. */
function capturedContext(): TelemetryCapture {
  const capture = captureTelemetry({ sdk: "external" });
  const context = startTelemetry({ version: "0.0.0-test", spanProcessors: [new SimpleSpanProcessor({ exporter: capture.spanExporter })], env: {} });
  stops.push(() => context.shutdown());
  return capture;
}

/** This function starts the context with the span and the log exporters of a capture, and stops it after the test. */
function capturedLogContext(): TelemetryCapture {
  const capture = captureTelemetry({ sdk: "external" });
  const context = startTelemetry({
    version: "0.0.0-test",
    spanProcessors: [new SimpleSpanProcessor({ exporter: capture.spanExporter })],
    loggerProvider: (resource) => new LoggerProvider({ resource, processors: [new SimpleLogRecordProcessor({ exporter: capture.logExporter })] }),
    env: {},
  });
  stops.push(() => context.shutdown());
  return capture;
}

/**
 * This function starts the host as `serve()` makes it, with the policy of the daemon and the face of the hook. The gate of
 * links of the hook refuses each command, and it writes a line to `lines` through the log of the daemon.
 */
async function startHost(lines: string[]): Promise<number> {
  const log = withDiagnostics(withTraceWords((line) => lines.push(line)));
  const base = peerHostOptions(
    {
      id: "headroom-test",
      transports: [{ type: "http", port: DEFAULT_PORT, host: "127.0.0.1", basePath: "/api" }],
      registry: daemonRegistry(diskProcedures(() => null)),
      policy: daemonPolicy(TOKEN),
    },
    "headroom",
  );
  const links = async (command: string): Promise<string> => {
    log(`The hook refused the command ${command}.`);
    return "The test refuses each command.";
  };
  // With no listener, the host serves its faces on its handler.
  const host = createProcedureHost({ ...withFaces(base, { hook: hookFace({ status: () => null, links }) }), listen: undefined });
  const server = createServer((req, res) => {
    if (!host.handler(req, res)) {
      res.statusCode = 404;
      res.end();
    }
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  stops.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
  return (server.address() as AddressInfo).port;
}

describe("the traces of the daemon", () => {
  it("makes a span of a call of the hook in the trace of its caller, and the log line of the call has the ids of the span", async () => {
    const capture = capturedContext();
    const lines: string[] = [];
    const port = await startHost(lines);
    const response = await fetch(`http://127.0.0.1:${port}${HOOK_PATH}`, {
      method: "POST",
      headers: { [HOOK_HEADER]: HOOK_CLIENT, traceparent: TRACEPARENT, "content-type": "application/json" },
      body: JSON.stringify({ tool_name: "Bash", tool_input: { command: "ls" } }),
    });
    expect(response.status).toBe(200);
    expect(await response.text()).toContain("The test refuses each command.");
    const spans = await capture.spans();
    const hook = spans.find((span) => span.name === `POST ${HOOK_PATH}`);
    expect(hook).toBeDefined();
    expect(hook!.kind).toBe(SpanKind.SERVER);
    expect(hook!.instrumentationScope.name).toBe(SERVICE_NAME);
    // With no name from the options, the resource has the host name of the operating system.
    expect(hook!.resource.attributes).toMatchObject({ "service.name": SERVICE_NAME, "service.version": "0.0.0-test", [HOST_NAME_ATTRIBUTE]: hostname() });
    // With no known commit, the resource has no attribute for it.
    expect(COMMIT_ATTRIBUTE in hook!.resource.attributes).toBe(false);
    expect(hook!.spanContext().traceId).toBe(TRACE_ID);
    expect(hook!.parentSpanContext?.spanId).toBe(CALLER_SPAN_ID);
    // The line of the refusal has the ids of the span of the gate that refused, a child of the span of the request.
    const gate = spans.find((span) => span.name === HOOK_GATE_SPAN);
    expect(gate?.parentSpanContext?.spanId).toBe(hook!.spanContext().spanId);
    expect(lines).toEqual([`The hook refused the command ls. trace_id=${TRACE_ID} span_id=${gate!.spanContext().spanId}`]);
  });

  it("sends each line of the log of a call of the hook as a log record in the trace of its gate", async () => {
    const capture = capturedLogContext();
    const lines: string[] = [];
    const port = await startHost(lines);
    const response = await fetch(`http://127.0.0.1:${port}${HOOK_PATH}`, {
      method: "POST",
      headers: { [HOOK_HEADER]: HOOK_CLIENT, traceparent: TRACEPARENT, "content-type": "application/json" },
      body: JSON.stringify({ tool_name: "Bash", tool_input: { command: "ls" } }),
    });
    expect(response.status).toBe(200);
    const gate = (await capture.spans()).find((span) => span.name === HOOK_GATE_SPAN);
    const records = await capture.logRecords();
    expect(records).toHaveLength(1);
    // The record has the text of the line with no trace words, and the ids of the span in its context.
    expect(records[0]?.body).toBe("The hook refused the command ls.");
    expect(records[0]?.severityText).toBe("INFO");
    expect(records[0]?.spanContext?.traceId).toBe(TRACE_ID);
    expect(records[0]?.spanContext?.spanId).toBe(gate!.spanContext().spanId);
    expect(records[0]?.instrumentationScope.name).toBe("headroom");
    // The line of the text file has not changed.
    expect(lines).toEqual([`The hook refused the command ls. trace_id=${TRACE_ID} span_id=${gate!.spanContext().spanId}`]);
  });

  it("gives the severity warn to a line that tells a failure, and the line of a call with no span has no trace id", async () => {
    const capture = capturedLogContext();
    const lines: string[] = [];
    const log = withDiagnostics((line) => lines.push(line));
    log("The tick failed: the store is read-only.");
    log("headroom runs at http://127.0.0.1:1/api (process 1)");
    const records = await capture.logRecords();
    expect(records.map((record) => [record.severityText, record.body])).toEqual([
      ["WARN", "The tick failed: the store is read-only."],
      ["INFO", "headroom runs at http://127.0.0.1:1/api (process 1)"],
    ]);
    expect(records[0]?.spanContext).toBeUndefined();
    expect(lines).toHaveLength(2);
  });

  it("keeps the line when no logger provider is set", () => {
    capturedContext();
    const lines: string[] = [];
    withDiagnostics((line) => lines.push(line))("The daemon starts.");
    expect(lines).toEqual(["The daemon starts."]);
  });

  it("makes a span of the host for each procedure call, in the trace of the caller", async () => {
    const capture = capturedContext();
    const port = await startHost([]);
    const connection = connectTo({ pid: process.pid, endpoint: `http://127.0.0.1:${port}/api`, token: TOKEN, startedAt: new Date(0).toISOString() });
    const traceId = await trace.getTracer("test").startActiveSpan("caller", async (caller) => {
      try {
        await connection.call(["procedure", "manifest"], { namespace: "disk" });
        return caller.spanContext().traceId;
      } finally {
        caller.end();
      }
    });
    const spans = await capture.spans();
    const host = spans.filter((span) => span.kind === SpanKind.SERVER);
    expect(host.map((span) => span.name)).toEqual(["procedure.manifest"]);
    expect(host[0]!.spanContext().traceId).toBe(traceId);
    expect(host[0]!.parentSpanContext?.isRemote).toBe(true);
  });

  it("leaves a line with no span as it is", () => {
    capturedContext();
    const lines: string[] = [];
    withTraceWords((line) => lines.push(line))("The daemon starts.");
    expect(lines).toEqual(["The daemon starts."]);
    expect(traceWords()).toBe("");
  });

  it("gives the version of the daemon package", () => {
    expect(daemonVersion()).toMatch(/^[0-9]+\.[0-9]+\.[0-9]+/);
  });
});

/** The variables that the settings file of a test sets in `process.env`. The test removes them after it. */
const EXPORT_VARIABLES = ["OTEL_EXPORTER_OTLP_ENDPOINT", "OTEL_EXPORTER_OTLP_PROTOCOL", "OTEL_TRACES_EXPORTER"] as const;

describe("the export of the spans", () => {
  it("gives no processor with no settings file", async () => {
    const folder = mkdtempSync(join(tmpdir(), "headroom-otel-"));
    stops.push(async () => rmSync(folder, { recursive: true, force: true }));
    expect(await exportProcessors(join(folder, "otel.env"), {})).toEqual({ spanProcessors: [], endpoint: undefined });
  });

  it("gives no processor and the cause when the settings file is bad", async () => {
    // A folder at the path of the settings file: the read fails with a cause other than a missing file.
    const folder = mkdtempSync(join(tmpdir(), "headroom-otel-"));
    stops.push(async () => rmSync(folder, { recursive: true, force: true }));
    const env: NodeJS.ProcessEnv = {};
    const exporting = await exportProcessors(folder, env);
    expect(exporting.spanProcessors).toEqual([]);
    expect(exporting.endpoint).toBeUndefined();
    expect(exporting.problem).toMatch(/EISDIR|illegal operation on a directory/);
    expect(env).toEqual({});
  });

  it("gives the sink of the metrics when the metrics have an endpoint of their own", async () => {
    const env = { OTEL_EXPORTER_OTLP_PROTOCOL: "http/json", OTEL_EXPORTER_OTLP_ENDPOINT: "http://127.0.0.1:9", OTEL_EXPORTER_OTLP_METRICS_ENDPOINT: "http://127.0.0.1:19/v1/metrics" };
    const missing = join(tmpdir(), "headroom-no-such-file.env");
    expect((await exportProcessors(missing, env)).metricsSink).toBe("http://127.0.0.1:19");
  });

  it("gives no processor and the name of the package when the settings name an exporter that the daemon does not install", async () => {
    // The daemon installs only the exporters as OTLP JSON. A settings file with protobuf must not stop the daemon.
    const folder = mkdtempSync(join(tmpdir(), "headroom-otel-"));
    stops.push(async () => rmSync(folder, { recursive: true, force: true }));
    const settings = join(folder, "otel.env");
    writeFileSync(settings, "OTEL_EXPORTER_OTLP_ENDPOINT=http://127.0.0.1:9\nOTEL_EXPORTER_OTLP_PROTOCOL=http/protobuf\n");
    const exporting = await exportProcessors(settings, {});
    expect(exporting.spanProcessors).toEqual([]);
    expect(exporting.endpoint).toBeUndefined();
    expect(exporting.meterProvider).toBeUndefined();
    expect(exporting.problem).toMatch(/needs the package @opentelemetry\/exporter-(metrics|trace)-otlp-proto/);
  });

  it("sends the spans, the runtime metrics and the readings to the endpoint of the settings file, as OTLP JSON with the resource of the daemon", async () => {
    for (const name of EXPORT_VARIABLES) expect(process.env[name], `the environment of the test has ${name}`).toBeUndefined();
    const sink = await startTestSink();
    stops.push(sink.stop);
    const { endpoint, posts } = sink;
    const folder = mkdtempSync(join(tmpdir(), "headroom-otel-"));
    stops.push(async () => {
      for (const name of EXPORT_VARIABLES) delete process.env[name];
      rmSync(folder, { recursive: true, force: true });
    });
    const settings = join(folder, "otel.env");
    writeFileSync(settings, `OTEL_EXPORTER_OTLP_ENDPOINT=${endpoint}\nOTEL_EXPORTER_OTLP_PROTOCOL=http/json\nHEADROOM_OTHER=1\n`);

    // The exporters read their endpoint from `process.env`, so the daemon gives `process.env`.
    const exporting = await exportProcessors(settings);
    expect(exporting.endpoint).toBe(endpoint);
    expect(exporting.metricsSink).toBe(endpoint);
    expect(process.env["HEADROOM_OTHER"]).toBeUndefined();
    expect(exporting.meterProvider).toBeTypeOf("function");
    expect(exporting.loggerProvider).toBeTypeOf("function");
    // The runtime metrics start with `import()`. A load before the start makes that import resolve at once.
    await import("@opentelemetry/instrumentation-runtime-node");
    const context = startTelemetry({
      version: "0.0.0-test",
      hostName: "readings-test-host",
      spanProcessors: exporting.spanProcessors,
      ...(exporting.meterProvider === undefined ? {} : { meterProvider: exporting.meterProvider }),
      ...(exporting.loggerProvider === undefined ? {} : { loggerProvider: exporting.loggerProvider }),
      env: {},
    });
    // The readings use the global meter provider, as in the daemon.
    const readings = readingMetrics(() =>
      readingsOf(
        {
          at: 0,
          memory: { totalMb: 32_000, availableMb: 12_000, commitMb: 20_000, commitLimitMb: 40_000, kernelPagedMb: 0, kernelNonpagedMb: 0 },
          starts: { perMinute: 0, exact: false, spanMs: 0, owners: [], jobs: [] },
          disks: [],
          leases: [],
        },
        "readings-test-host",
      ),
    );
    trace.getTracer(SERVICE_NAME).startActiveSpan("export probe", (span) => {
      withDiagnostics(() => undefined)("A line of the probe.");
      span.end();
    });
    await new Promise((resolve) => setTimeout(resolve, 200));
    await context.shutdown();
    readings.stop();

    // The stop of the meter provider exports the last reading. The use of the event loop has a value at each reading.
    const metrics = posts.filter((post) => post.path === "/v1/metrics");
    expect(metrics.length).toBeGreaterThan(0);
    expect(metrics.map((post) => post.body).join("")).toContain("nodejs.eventloop.utilization");
    // The readings go to the sink with the name of the computer in the resource, so the sink keeps each host apart.
    const metricBodies = metrics.map((post) => JSON.parse(post.body) as { resourceMetrics: { resource: { attributes: { key: string; value: { stringValue?: string } }[] }; scopeMetrics: { metrics: { name: string }[] }[] }[] });
    const withReadings = metricBodies.flatMap((body) => body.resourceMetrics).filter((each) => each.scopeMetrics.some((scope) => scope.metrics.some((metric) => metric.name === MEMORY_TOTAL_METRIC)));
    expect(withReadings.length).toBeGreaterThan(0);
    for (const each of withReadings) expect(each.resource.attributes.find((attribute) => attribute.key === HOST_NAME_ATTRIBUTE)?.value.stringValue).toBe("readings-test-host");

    // The stop of the logger provider exports the last record, with the trace id of the span of the probe.
    const logs = posts.filter((post) => post.path === "/v1/logs");
    expect(logs).toHaveLength(1);
    expect(logs[0]?.type).toContain("application/json");
    const logBody = JSON.parse(logs[0]?.body ?? "{}") as {
      resourceLogs: { resource: { attributes: { key: string; value: { stringValue?: string } }[] }; scopeLogs: { logRecords: { body: { stringValue?: string }; traceId?: string }[] }[] }[];
    };
    const [resourceLogs] = logBody.resourceLogs;
    expect(resourceLogs?.resource.attributes.find((attribute) => attribute.key === "service.name")?.value.stringValue).toBe(SERVICE_NAME);
    const sent = resourceLogs?.scopeLogs.flatMap((scope) => scope.logRecords) ?? [];
    expect(sent.map((record) => record.body.stringValue)).toEqual(["A line of the probe."]);
    expect(sent[0]?.traceId).toMatch(/^[0-9a-f]{32}$/);

    const traces = posts.filter((post) => post.path === "/v1/traces");
    expect(traces).toHaveLength(1);
    expect(traces[0]?.type).toContain("application/json");
    const body = JSON.parse(traces[0]?.body ?? "{}") as {
      resourceSpans: { resource: { attributes: { key: string; value: { stringValue?: string } }[] }; scopeSpans: { spans: { name: string }[] }[] }[];
    };
    const [resourceSpans] = body.resourceSpans;
    expect(resourceSpans?.resource.attributes.find((attribute) => attribute.key === "service.name")?.value.stringValue).toBe(SERVICE_NAME);
    expect(resourceSpans?.resource.attributes.find((attribute) => attribute.key === HOST_NAME_ATTRIBUTE)?.value.stringValue).toBe("readings-test-host");
    expect(resourceSpans?.scopeSpans.flatMap((scope) => scope.spans.map((span) => span.name))).toEqual(["export probe"]);
  });
});
