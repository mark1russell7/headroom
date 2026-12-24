import { randomBytes } from "node:crypto";
import { subscribe, unsubscribe } from "node:diagnostics_channel";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { connect, type AddressInfo, type Server } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Engine, type Sampler } from "@headroom/core";
import { seedOf } from "@mark1russell7/rigor-generators";
import { captureTelemetry, type TelemetryCapture } from "@mark1russell7/rigor-testkit/otel";
import { formatPropagationReport, propagationGate } from "@mark1russell7/rigor-testkit/propagation";
import { context, createTraceState, ROOT_CONTEXT, SpanKind, SpanStatusCode, trace, TraceFlags } from "@opentelemetry/api";
import { LoggerProvider, SimpleLogRecordProcessor } from "@opentelemetry/sdk-logs";
import { MeterProvider } from "@opentelemetry/sdk-metrics";
import { SimpleSpanProcessor } from "@opentelemetry/sdk-trace";
import { Client, HttpTransport } from "@procedures/client";
import { createProcedureHost, LOCAL_LISTENER_KNOBS, peerHostOptions, type ProcedureHostOptions } from "@procedures/peer";
import { runProcedureHost } from "@procedures/server";
import fc from "fast-check";
import { afterEach, describe, expect, it } from "vitest";
import { DEFAULT_PORT, daemonPolicy, daemonRegistry, withFaces } from "./daemon.ts";
import { resourceProcedures } from "./procedures.ts";
import { readingsProcedure, type Readings } from "./readings.ts";
import { TracedStore } from "./spans.ts";
import { isLocalAddress, isTailnetAddress, loadTailnetSettings, parseTailnetSettings, readTailnetSettings, TAILNET_BASE_PATH, TAILNET_DROPPED_METRIC, TAILNET_FACE, TAILNET_LIMITS, TAILNET_LISTEN_FAILED_EVENT, TAILNET_LISTEN_FAILURES_METRIC, TAILNET_LISTEN_SPAN, TAILNET_REFUSALS_METRIC, TAILNET_REFUSED_SPAN, tailnetFace, tailnetListener, withTailnet, type TailnetLimits, type TailnetListener, type TailnetReaders, type TailnetSettings } from "./tailnet.ts";
import { startTelemetry, withTraceIds } from "./telemetry.ts";

const LOCAL_TOKEN = "local-token-of-the-daemon-for-the-tailnet-test";
const TAILNET_TOKEN = "tailnet-token-of-the-test-0123456789abcdef";
/** The key of the propagation gate: an entry of the W3C `tracestate`. */
const GATE_KEY = "headroomgate";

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

/** The loopback interface of a computer, as `networkInterfaces()` gives it. */
const LOOPBACK = { address: "127.0.0.1", netmask: "255.0.0.0", family: "IPv4" as const, mac: "00:00:00:00:00:00", internal: true, cidr: "127.0.0.1/8" };

const sampler: Sampler = {
  memory: () => ({ totalMb: 28_000, availableMb: 20_000, commitMb: 30_000, commitLimitMb: 80_000, kernelPagedMb: 900, kernelNonpagedMb: 1000 }),
  processes: () => [],
  close: () => undefined,
};

const stops: (() => void | Promise<void>)[] = [];

afterEach(async () => {
  for (const stop of stops.splice(0).reverse()) await stop();
});

/** This function starts the telemetry of the daemon with the exporters and the reader of a capture, and stops it after the test. */
function capturedContext(): TelemetryCapture {
  const capture = captureTelemetry({ sdk: "external" });
  const context = startTelemetry({
    version: "0.0.0-test",
    hostName: "host-a",
    spanProcessors: [new SimpleSpanProcessor({ exporter: capture.spanExporter })],
    meterProvider: (resource) => new MeterProvider({ resource, readers: [capture.metricReader] }),
    loggerProvider: (resource) => new LoggerProvider({ resource, processors: [new SimpleLogRecordProcessor({ exporter: capture.logExporter })] }),
    env: {},
  });
  stops.push(() => context.shutdown());
  return capture;
}

/**
 * This function starts a host with the policy of the daemon, the lease procedures, `readings.status` and the face of the
 * tailnet. It gives the base URL of the host.
 */
async function startHost(read: () => Readings | Promise<Readings> = () => READINGS): Promise<string> {
  const engine = new Engine({ sampler, store: new TracedStore(":memory:"), sessionsDir: "/nowhere" });
  stops.push(() => engine.close());
  const base = peerHostOptions(
    {
      id: "headroom-test",
      transports: [{ type: "http", port: DEFAULT_PORT, host: "127.0.0.1", basePath: "/api" }],
      registry: daemonRegistry([...resourceProcedures(engine), readingsProcedure(read)]),
      policy: daemonPolicy(LOCAL_TOKEN),
    },
    "headroom",
  );
  const host = createProcedureHost({ ...base, listen: undefined, faces: { ...base.faces, [TAILNET_FACE]: tailnetFace({ token: TAILNET_TOKEN, localToken: LOCAL_TOKEN }) } });
  const server = createServer((req, res) => {
    if (!host.handler(req, res)) {
      res.statusCode = 404;
      res.end();
    }
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  stops.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

/** This function gives the value and the attributes of the first point of the metric `name` in the reader of the capture, or null with no point. */
async function firstPoint(capture: TelemetryCapture, name: string): Promise<{ value: number; attributes: Record<string, unknown> } | null> {
  const { resourceMetrics } = await capture.metricReader.collect();
  const metric = resourceMetrics.scopeMetrics.flatMap((scope) => scope.metrics).find((each) => each.descriptor.name === name);
  const point = metric?.dataPoints[0];
  return point === undefined ? null : { value: point.value as number, attributes: { ...point.attributes } };
}

/** This function calls `path` at `baseUrl` with the bearer token `token`, and gives the last item of the answer. */
async function call<T>(baseUrl: string, token: string | undefined, path: readonly string[]): Promise<T> {
  const client = new Client({ transport: new HttpTransport({ baseUrl, defaultHeaders: token === undefined ? {} : { Authorization: `Bearer ${token}` } }) });
  let last: { value: unknown } | undefined;
  for await (const item of client.stream({ service: path.slice(0, -1).join("."), operation: path.at(-1) ?? "" }, {})) last = { value: item };
  if (last === undefined) throw new Error("no answer");
  return last.value as T;
}

describe("the addresses of a tailnet", () => {
  it("accepts the shared address space and the IPv6 prefix of Tailscale, and refuses the other addresses", () => {
    for (const address of ["100.64.0.1", "100.100.100.100", "100.127.255.254", "fd7a:115c:a1e0::1", "fd7a:115c:a1e0:ab12::42"]) {
      expect(isTailnetAddress(address), address).toBe(true);
    }
    for (const address of ["0.0.0.0", "::", "127.0.0.1", "::1", "192.168.1.10", "10.0.0.1", "100.63.255.255", "100.128.0.0", "fd7a:115c:a1e1::1", "tailnet", ""]) {
      expect(isTailnetAddress(address), address).toBe(false);
    }
  });

  it("accepts an IPv4 address if and only if its first 10 bits are those of 100.64.0.0 (seeded property)", () => {
    fc.assert(
      fc.property(fc.integer({ min: 0, max: 0xffff_ffff }), (value) => {
        const address = [24, 16, 8, 0].map((shift) => (value >>> shift) & 0xff).join(".");
        expect(isTailnetAddress(address)).toBe(value >>> 22 === 0x6440_0000 >>> 22);
      }),
      { seed: seedOf("headroom tailnet ipv4 range"), numRuns: 1000 },
    );
  });
});

describe("the settings of the face of the tailnet", () => {
  const token = (path: string): string => {
    if (path === "/token") return `${TAILNET_TOKEN}\n`;
    if (path === "/short") return "short";
    throw new Error(`ENOENT: ${path}`);
  };

  it("reads the address, the port and the token", () => {
    expect(parseTailnetSettings(JSON.stringify({ address: "100.64.0.7", port: 4732, tokenFile: "/token" }), token)).toEqual({ address: "100.64.0.7", port: 4732, token: TAILNET_TOKEN });
  });

  it("gives the cause of each bad setting", () => {
    const cause = (value: unknown): string => {
      const parsed = parseTailnetSettings(typeof value === "string" ? value : JSON.stringify(value), token);
      return parsed instanceof Error ? parsed.message : "no error";
    };
    expect(cause("{")).toMatch(/not JSON/);
    expect(cause([])).toMatch(/not a JSON object/);
    expect(cause({ address: "0.0.0.0", port: 4732, tokenFile: "/token" })).toMatch(/not an address of a tailnet/);
    expect(cause({ address: "127.0.0.1", port: 4732, tokenFile: "/token" })).toMatch(/not an address of a tailnet/);
    expect(cause({ address: "100.64.0.7", port: 0, tokenFile: "/token" })).toMatch(/not a port/);
    expect(cause({ address: "100.64.0.7", port: 4732 })).toMatch(/no tokenFile/);
    expect(cause({ address: "100.64.0.7", port: 4732, tokenFile: "/missing" })).toMatch(/cannot be read/);
    expect(cause({ address: "100.64.0.7", port: 4732, tokenFile: "/short" })).toMatch(/fewer than 32/);
  });

  it("finds an address on the network interfaces of this computer, also in another text form", () => {
    const interfaces = { lo: [LOOPBACK], tailscale0: [{ ...LOOPBACK, address: "100.64.0.7", cidr: "100.64.0.7/32", internal: false }, { ...LOOPBACK, address: "fd7a:115c:a1e0::7", family: "IPv6" as const, cidr: "fd7a:115c:a1e0::7/128", internal: false, scopeid: 0 }] };
    expect(isLocalAddress("100.64.0.7", interfaces)).toBe(true);
    expect(isLocalAddress("fd7a:115c:a1e0:0:0::7", interfaces)).toBe(true);
    expect(isLocalAddress("100.64.0.8", interfaces)).toBe(false);
    expect(isLocalAddress("100.64.0.7", { lo: [LOOPBACK] })).toBe(false);
    expect(isLocalAddress("not an address", interfaces)).toBe(false);
  });

  it("gives null with no file, and the cause for a file that cannot be read or an address that is not on this computer", () => {
    const files: Record<string, string> = { "/tailnet.json": JSON.stringify({ address: "100.64.0.7", port: 4732, tokenFile: "/token" }), "/token": TAILNET_TOKEN };
    const readText = (path: string): string => {
      if (path === "/locked") throw Object.assign(new Error("EACCES: permission denied"), { code: "EACCES" });
      const text = files[path];
      if (text === undefined) throw Object.assign(new Error(`ENOENT: ${path}`), { code: "ENOENT" });
      return text;
    };
    const on = { interfaces: () => ({ lo: [LOOPBACK], tailscale0: [{ ...LOOPBACK, address: "100.64.0.7", internal: false }] }), readText };
    const off = { interfaces: () => ({ lo: [LOOPBACK] }), readText };
    expect(loadTailnetSettings("/missing", on)).toBeNull();
    expect(loadTailnetSettings("/tailnet.json", on)).toEqual({ address: "100.64.0.7", port: 4732, token: TAILNET_TOKEN });
    expect(String(loadTailnetSettings("/locked", on))).toMatch(/\/locked cannot be read: EACCES/);
    expect(String(loadTailnetSettings("/tailnet.json", off))).toMatch(/no network interface of this computer has the address 100\.64\.0\.7/);
    const broken = { readText, interfaces: () => { throw new Error("no interfaces"); } };
    expect(String(loadTailnetSettings("/tailnet.json", broken))).toMatch(/network interfaces of this computer cannot be read/);
    const lines: string[] = [];
    expect(readTailnetSettings("/tailnet.json", (line) => lines.push(line), off)).toBeNull();
    expect(readTailnetSettings("/missing", (line) => lines.push(line), off)).toBeNull();
    expect(lines).toHaveLength(1);
  });

  it("refuses a token of the tailnet that is the token of the daemon", () => {
    expect(() => tailnetFace({ token: LOCAL_TOKEN, localToken: LOCAL_TOKEN })).toThrow(/same as the token of the daemon/);
  });

  it("adds the face of the tailnet to no listener of the host, and keeps the other faces on their listeners", () => {
    const settings: TailnetSettings = { address: "100.64.0.7", port: 4732, token: TAILNET_TOKEN };
    const base = withFaces(
      peerHostOptions({ id: "test", transports: [{ type: "http", port: DEFAULT_PORT, host: "127.0.0.1", basePath: "/api" }], policy: daemonPolicy(LOCAL_TOKEN) }, "headroom"),
      { dashboard: () => ({}) },
    );
    const options = withTailnet(base, settings, LOCAL_TOKEN);
    expect(Object.keys(options.faces ?? {})).toContain(TAILNET_FACE);
    expect(options.listen).toHaveLength(1);
    expect(options.listen?.[0]?.host).toBe("127.0.0.1");
    expect(options.listen?.[0]?.faces).toContain("dashboard");
    expect(options.listen?.[0]?.faces).not.toContain(TAILNET_FACE);
    // A listener with no list of faces gets the faces that the host had before, not the face of the tailnet.
    const open = withTailnet({ listen: [{ port: 0, knobs: LOCAL_LISTENER_KNOBS }] }, settings, LOCAL_TOKEN);
    expect(open.listen?.[0]?.faces).toEqual(["http"]);
  });
});

describe("the face of the tailnet", () => {
  it("gives the readings to a caller with the token of the tailnet, in a span of the host in the trace of the caller", async () => {
    const capture = capturedContext();
    const baseUrl = await startHost();
    const caller = trace.getTracer("test").startSpan("caller");
    const readings = await trace.getTracer("test").startActiveSpan("caller", async (span) => {
      try {
        return await call<Readings>(`${baseUrl}${TAILNET_BASE_PATH}`, TAILNET_TOKEN, ["readings", "status"]);
      } finally {
        span.end();
      }
    });
    caller.end();
    expect(readings).toEqual(READINGS);
    const spans = await capture.spans();
    const callerSpan = spans.find((span) => span.name === "caller" && span.parentSpanContext === undefined && spans.some((child) => child.parentSpanContext?.spanId === span.spanContext().spanId));
    const hostSpan = spans.find((span) => span.name.includes("readings.status") && span.spanContext().traceId === callerSpan?.spanContext().traceId && span.kind === 1);
    expect(hostSpan, spans.map((span) => `${span.name} ${span.kind}`).join(", ")).toBeDefined();
    expect(hostSpan?.resource.attributes["host.name"]).toBe("host-a");
  });

  it("refuses a request with no token, a wrong token or the token of the daemon, with 401, a span with the status error and a count", async () => {
    // The daemon makes its host before it starts the telemetry. Thus the test does the same: the count of the refusals then
    // uses the meter provider of the telemetry only if the face gets its counter at the time of a request.
    const baseUrl = await startHost();
    const capture = capturedContext();
    for (const token of [undefined, "wrong-token", LOCAL_TOKEN]) {
      await expect(call(`${baseUrl}${TAILNET_BASE_PATH}`, token, ["readings", "status"]), String(token)).rejects.toThrow();
      const response = await fetch(`${baseUrl}${TAILNET_BASE_PATH}/readings/status`, {
        method: "POST",
        headers: { "content-type": "application/json", ...(token === undefined ? {} : { authorization: `Bearer ${token}` }) },
        body: "{}",
      });
      expect(response.status, String(token)).toBe(401);
    }
    const refused = (await capture.spans()).filter((span) => span.name === TAILNET_REFUSED_SPAN);
    expect(refused).toHaveLength(6);
    expect(refused.every((span) => span.status.code === SpanStatusCode.ERROR)).toBe(true);
    expect((await firstPoint(capture, TAILNET_REFUSALS_METRIC))?.value).toBe(6);
  });

  it("serves only readings.status: the token of the tailnet reaches no other procedure and does not open the local face", async () => {
    capturedContext();
    const baseUrl = await startHost();
    await expect(call(`${baseUrl}${TAILNET_BASE_PATH}`, TAILNET_TOKEN, ["resources", "status"])).rejects.toThrow(/no handler found for resources\.status/i);
    await expect(call(`${baseUrl}/api`, TAILNET_TOKEN, ["resources", "status"])).rejects.toThrow();
    await expect(call(`${baseUrl}/api`, TAILNET_TOKEN, ["readings", "status"])).rejects.toThrow();
    // The local face still answers with the token of the daemon.
    expect(await call<Readings>(`${baseUrl}/api`, LOCAL_TOKEN, ["readings", "status"])).toEqual(READINGS);
  });

  it("carries the context of the caller to the handler of readings.status (propagation gate)", async () => {
    const capture = capturedContext();
    let handler: (() => Promise<void>) | null = null;
    const baseUrl = await startHost(async () => {
      await handler?.();
      return READINGS;
    });
    // The daemon takes only the trace context from a caller on the network, not its baggage. Thus the gate carries its value in
    // the `tracestate` of the trace context. The value is one of a few gate values, so it has a low cardinality.
    const report = await propagationGate({
      key: GATE_KEY,
      capture,
      cardinality: "low",
      withValue: (key, value, fn) => {
        const ids = { traceId: randomBytes(16).toString("hex"), spanId: randomBytes(8).toString("hex"), traceFlags: TraceFlags.SAMPLED, isRemote: true };
        return context.with(trace.setSpanContext(ROOT_CONTEXT, { ...ids, traceState: createTraceState(`${key}=${value}`) }), fn);
      },
      readValue: (key) => trace.getSpanContext(context.active())?.traceState?.get(key),
      transports: [
        {
          name: "tailnet",
          call: async (run) => {
            handler = run;
            try {
              await call(`${baseUrl}${TAILNET_BASE_PATH}`, TAILNET_TOKEN, ["readings", "status"]);
            } finally {
              handler = null;
            }
          },
        },
      ],
    });
    // The daemon copies no key of the context to the attributes of its spans and its log records: that copy is for baggage,
    // and the daemon takes no baggage from the network. Thus only these two claims of the gate do not apply. Each other
    // claim holds: the handler reads the value, its span and its log record are in the trace of the client, its metric
    // point is there, and the broken copy of the transport fails.
    const notApplicable = [`the span of the handler has no attribute ${GATE_KEY}=`, `the log record of the handler has no attribute ${GATE_KEY}=`];
    const faults = report.lines.flatMap((line) => line.faults).filter((fault) => !notApplicable.some((text) => fault.startsWith(text)));
    expect(report.lines.map((line) => line.transport)).toEqual(["tailnet"]);
    expect(faults, formatPropagationReport(report)).toEqual([]);
  });
});

describe("the start of the daemon with the settings of a tailnet", () => {
  /** A started host: the URL of the procedures on 127.0.0.1, the listener of the tailnet, the lines of the log and the exit codes. */
  interface Started {
    readonly local: string;
    readonly tailnet: TailnetListener | null;
    readonly lines: readonly string[];
    readonly exits: readonly number[];
    readonly stop: () => Promise<void>;
  }

  /** This function does the steps of `serve` of the daemon: the host on 127.0.0.1 at a free port, and the listener of the tailnet for `settings`. */
  async function start(settings: TailnetSettings | null, options: { lines?: string[]; limits?: TailnetLimits } = {}): Promise<Started> {
    const lines = options.lines ?? [];
    const exits: number[] = [];
    const log = withTraceIds((line) => void lines.push(line));
    const peer = peerHostOptions(
      { id: "headroom-start-test", transports: [{ type: "http", port: 0, host: "127.0.0.1", basePath: "/api" }], registry: daemonRegistry([readingsProcedure(() => READINGS)]), policy: daemonPolicy(LOCAL_TOKEN) },
      "headroom",
    );
    const base: ProcedureHostOptions = { ...peer, listen: [{ port: 0, host: "127.0.0.1", knobs: LOCAL_LISTENER_KNOBS }] };
    const tailnet = settings === null ? null : tailnetListener(settings, log, options.limits);
    const started = await runProcedureHost({
      name: "headroom-start-test",
      mode: "background",
      host: settings === null ? base : withTailnet(base, settings, LOCAL_TOKEN),
      declare: (svc, host) => tailnet?.declare(svc, host),
      log,
      run: { process: { on: () => () => undefined, exit: (code: number) => void exits.push(code) } },
    });
    const stop = async (): Promise<void> => {
      await started.life.shutdown("the end of the test", { code: 0 });
      await started.life.done;
    };
    stops.push(stop);
    expect(started.life.state, started.life.errors.map(String).join("; ")).toBe("running");
    const endpoints = started.host.info.endpoints().map((each) => each.address);
    const local = endpoints.find((each) => each.startsWith("http://127.0.0.1:"));
    expect(local, endpoints.join(", ")).toBeDefined();
    return { local: local ?? "", tailnet, lines, exits, stop };
  }

  /** This function writes a valid `tailnet.json` for 100.64.0.7 and reads it as the daemon does. */
  function settingsFromFile(port: number, lines: string[], interfaces: NonNullable<TailnetReaders["interfaces"]>): TailnetSettings | null {
    const folder = mkdtempSync(join(tmpdir(), "headroom-tailnet-"));
    stops.push(() => rmSync(folder, { recursive: true, force: true }));
    writeFileSync(join(folder, "token"), TAILNET_TOKEN);
    writeFileSync(join(folder, "tailnet.json"), JSON.stringify({ address: "100.64.0.7", port, tokenFile: join(folder, "token") }));
    return readTailnetSettings(join(folder, "tailnet.json"), (line) => lines.push(line), { interfaces });
  }

  /** This function checks that the daemon answers on 127.0.0.1, has no listener on the network and gave one full record of the failure `code`. */
  async function expectFailedBind(started: Started, capture: TelemetryCapture, code: string): Promise<void> {
    expect(await call<Readings>(started.local, LOCAL_TOKEN, ["readings", "status"])).toEqual(READINGS);
    expect(started.exits).toEqual([]);
    expect(started.tailnet?.endpoint()).toBeNull();
    // The span, the log record and the line in the log are in one trace.
    const span = (await capture.spans()).find((each) => each.name === TAILNET_LISTEN_SPAN);
    expect(span?.status.code).toBe(SpanStatusCode.ERROR);
    expect(span?.attributes["error.type"]).toBe(code);
    const record = capture.logExporter.getFinishedLogRecords().find((each) => each.eventName === TAILNET_LISTEN_FAILED_EVENT);
    expect(record?.severityText).toBe("ERROR");
    expect(record?.spanContext).toMatchObject({ traceId: span?.spanContext().traceId, spanId: span?.spanContext().spanId });
    const line = started.lines.find((each) => each.includes("the listener cannot bind"));
    expect(line).toContain(code);
    expect(line).toContain(`trace_id=${span?.spanContext().traceId}`);
    expect(started.lines.join("\n")).not.toMatch(/serves readings\.status/);
    expect(await firstPoint(capture, TAILNET_LISTEN_FAILURES_METRIC)).toEqual({ value: 1, attributes: { "error.type": code } });
    // A listener that did not bind does not hold the stop.
    await started.stop();
    expect(started.exits).toEqual([0]);
  }

  it("starts on 127.0.0.1 when the address of a valid tailnet.json is not on this computer", async () => {
    const lines: string[] = [];
    // 100.64.0.7 is an address of a tailnet, but no network interface of this computer has it.
    const started = await start(settingsFromFile(4732, lines, () => ({ lo: [LOOPBACK] })), { lines });
    expect(await call<Readings>(started.local, LOCAL_TOKEN, ["readings", "status"])).toEqual(READINGS);
    expect(started.exits).toEqual([]);
    expect(lines.join("\n")).toMatch(/serves no face on the tailnet: no network interface of this computer has the address 100\.64\.0\.7/);
  });

  it("starts on 127.0.0.1 when another process has the port of the tailnet, and records the failure in one trace", async () => {
    const capture = capturedContext();
    const other = createServer();
    await new Promise<void>((resolve) => other.listen(0, "127.0.0.1", resolve));
    stops.push(() => new Promise<void>((resolve) => other.close(() => resolve())));
    const started = await start({ address: "127.0.0.1", port: (other.address() as AddressInfo).port, token: TAILNET_TOKEN });
    await expectFailedBind(started, capture, "EADDRINUSE");
  });

  it("starts on 127.0.0.1 when the address leaves between the check of the interfaces and the bind", async () => {
    const capture = capturedContext();
    const lines: string[] = [];
    const settings = settingsFromFile(4732, lines, () => ({ tailscale0: [{ ...LOOPBACK, address: "100.64.0.7", internal: false }] }));
    expect(settings).not.toBeNull();
    await expectFailedBind(await start(settings, { lines }), capture, "EADDRNOTAVAIL");
  });

  it("serves only the face of the tailnet on its listener, and the listener of 127.0.0.1 does not serve that face", async () => {
    const started = await start({ address: "127.0.0.1", port: 0, token: TAILNET_TOKEN });
    const url = started.tailnet?.endpoint() ?? "";
    expect(await call<Readings>(url, TAILNET_TOKEN, ["readings", "status"])).toEqual(READINGS);
    expect(started.lines.join("\n")).toContain(`headroom serves readings.status at ${url}`);
    for (const path of ["/", "/api/readings/status", "/_probes/startup", "/_probes/readiness", "/_probes/liveness", "/_probes/report", "/tailnets"]) {
      expect((await fetch(new URL(path, url), { headers: { authorization: `Bearer ${LOCAL_TOKEN}` } })).status, path).toBe(404);
    }
    expect((await fetch(new URL(`${TAILNET_BASE_PATH}/readings/status`, started.local), { method: "POST", body: "{}", headers: { authorization: `Bearer ${TAILNET_TOKEN}` } })).status).toBe(404);
    await started.stop();
    expect(started.tailnet?.endpoint()).toBeNull();
    expect(started.exits).toEqual([0]);
  });

  it("records a span for each request on its listener, also for a path that no face has", async () => {
    const capture = capturedContext();
    const started = await start({ address: "127.0.0.1", port: 0, token: TAILNET_TOKEN });
    const url = started.tailnet?.endpoint() ?? "";
    expect((await fetch(new URL("/wp-login.php", url))).status).toBe(404);
    await started.stop();
    // The transport makes this span with the call context of its part. Without the part, a scan of the port leaves no trace.
    const spans = (await capture.spans()).filter((each) => each.attributes["url.path"] === "/wp-login.php");
    expect(spans.map((each) => [each.kind, each.attributes["http.response.status_code"]])).toEqual([[SpanKind.SERVER, 404]]);
  });

  it("records an error of the listener after the bind, and continues to answer", async () => {
    const capture = capturedContext();
    const started = await start({ address: "127.0.0.1", port: 0, token: TAILNET_TOKEN });
    const url = started.tailnet?.endpoint() ?? "";
    // Node tells each accepted connection on this channel, and the connection has its server.
    const servers: Server[] = [];
    const onSocket = (message: unknown): void => void servers.push((message as { socket: { server: Server } }).socket.server);
    subscribe("net.server.socket", onSocket);
    stops.push(() => void unsubscribe("net.server.socket", onSocket));
    expect(await call<Readings>(url, TAILNET_TOKEN, ["readings", "status"])).toEqual(READINGS);
    expect(servers).toHaveLength(1);
    // A failed accept gives this event, for example when the process has no free file descriptor.
    servers[0]?.emit("error", Object.assign(new Error("accept EMFILE"), { code: "EMFILE" }));
    expect(await firstPoint(capture, TAILNET_LISTEN_FAILURES_METRIC)).toEqual({ value: 1, attributes: { "error.type": "EMFILE" } });
    expect(started.lines.join("\n")).toMatch(/had an error: accept EMFILE/);
    expect(await call<Readings>(url, TAILNET_TOKEN, ["readings", "status"])).toEqual(READINGS);
  });

  it("refuses a body above the limit, and closes a connection that does not send its headers in time", async () => {
    const started = await start({ address: "127.0.0.1", port: 0, token: TAILNET_TOKEN }, { limits: { ...TAILNET_LIMITS, headersTimeoutMs: 100, checkEveryMs: 20 } });
    const url = new URL(started.tailnet?.endpoint() ?? "");
    const send = async (bytes: number): Promise<number> => {
      const headers = { "content-type": "application/json", authorization: `Bearer ${TAILNET_TOKEN}` };
      return (await fetch(`${url.href}/readings/status`, { method: "POST", headers, body: `{}${" ".repeat(bytes - 2)}` })).status;
    };
    expect(await send(TAILNET_LIMITS.bodyBytes)).toBe(200);
    expect(await send(TAILNET_LIMITS.bodyBytes + 1)).toBe(413);
    // The client starts a request and does not end its headers. With the default of Node, the close comes after 60 s.
    const answer = await new Promise<string>((resolve, reject) => {
      let text = "";
      const socket = connect(Number(url.port), url.hostname, () => socket.write("POST /tailnet/readings/status HTTP/1.1\r\nhost: a\r\n"));
      socket.on("data", (chunk) => (text += String(chunk)));
      socket.on("close", () => resolve(text));
      socket.on("error", reject);
    });
    expect(answer).toMatch(/^HTTP\/1\.1 408 /);
  });

  it("closes each connection above the count of connections, counts it, and answers again after a connection ends", async () => {
    const capture = capturedContext();
    const started = await start({ address: "127.0.0.1", port: 0, token: TAILNET_TOKEN }, { limits: { ...TAILNET_LIMITS, maxConnections: 1 } });
    const url = started.tailnet?.endpoint() ?? "";
    const first = connect(Number(new URL(url).port), "127.0.0.1");
    stops.push(() => void first.destroy());
    await new Promise<void>((resolve) => first.once("connect", () => resolve()));
    await expect(call(url, TAILNET_TOKEN, ["readings", "status"])).rejects.toThrow();
    expect((await firstPoint(capture, TAILNET_DROPPED_METRIC))?.value).toBeGreaterThanOrEqual(1);
    // The cap of the network listener does not touch the listener of 127.0.0.1.
    expect(await call<Readings>(started.local, LOCAL_TOKEN, ["readings", "status"])).toEqual(READINGS);
    first.destroy();
    await expect.poll(() => call<Readings>(url, TAILNET_TOKEN, ["readings", "status"]).catch(() => null), { timeout: 4000 }).toEqual(READINGS);
  });
});
