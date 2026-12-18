import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Engine, type Sampler } from "@headroom/core";
import { seedOf } from "@mark1russell7/rigor-generators";
import { captureTelemetry, type TelemetryCapture } from "@mark1russell7/rigor-testkit/otel";
import { formatPropagationReport, propagationGate } from "@mark1russell7/rigor-testkit/propagation";
import { context, createTraceState, ROOT_CONTEXT, SpanStatusCode, trace, TraceFlags } from "@opentelemetry/api";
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
import { isLocalAddress, isTailnetAddress, loadTailnetSettings, parseTailnetSettings, readTailnetSettings, TAILNET_BASE_PATH, TAILNET_FACE, TAILNET_REFUSALS_METRIC, TAILNET_REFUSED_SPAN, tailnetFace, withTailnet, type TailnetSettings } from "./tailnet.ts";
import { startTelemetry } from "./telemetry.ts";

const LOCAL_TOKEN = "local-token-of-the-daemon-for-the-tailnet-test";
const TAILNET_TOKEN = "tailnet-token-of-the-test-0123456789abcdef";
/** The key of the propagation gate: an entry of the W3C `tracestate`. */
const GATE_KEY = "headroomgate";

const READINGS: Readings = {
  host: "host-a",
  at: 0,
  memory: { totalMb: 32_000, availableMb: 12_000, commitMb: 20_000, commitLimitMb: 40_000 },
  pressure: null,
  starts: { perMinute: 0, exact: false },
  disks: [],
  leases: { granted: 0, waiting: 0, waitingForCondition: 0 },
  waits: { oldestMs: 0 },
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

/** This function gives the value of the count of the refusals in the reader of the capture, or null with no point. */
async function refusalCount(capture: TelemetryCapture): Promise<number | null> {
  const { resourceMetrics } = await capture.metricReader.collect();
  const metric = resourceMetrics.scopeMetrics.flatMap((scope) => scope.metrics).find((each) => each.descriptor.name === TAILNET_REFUSALS_METRIC);
  const point = metric?.dataPoints[0];
  return point === undefined ? null : (point.value as number);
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

  it("adds a listener on the tailnet address with only the face of the tailnet, and keeps the face of the tailnet off the other listeners", () => {
    const settings: TailnetSettings = { address: "100.64.0.7", port: 4732, token: TAILNET_TOKEN };
    const base = withFaces(
      peerHostOptions({ id: "test", transports: [{ type: "http", port: DEFAULT_PORT, host: "127.0.0.1", basePath: "/api" }], policy: daemonPolicy(LOCAL_TOKEN) }, "headroom"),
      { dashboard: () => ({}) },
    );
    const options = withTailnet(base, settings, LOCAL_TOKEN);
    const listeners = options.listen ?? [];
    expect(listeners).toHaveLength(2);
    expect(listeners[0]?.host).toBe("127.0.0.1");
    expect(listeners[0]?.faces).not.toContain(TAILNET_FACE);
    expect(listeners[1]).toMatchObject({ name: TAILNET_FACE, host: "100.64.0.7", port: 4732, faces: [TAILNET_FACE] });
    expect(Object.keys(options.faces ?? {})).toContain(TAILNET_FACE);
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
    expect(await refusalCount(capture)).toBe(6);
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
  /** This function gives the options of a host with the policy of the daemon and `readings.status` on 127.0.0.1, at a free port. */
  function localOptions(): ProcedureHostOptions {
    const base = peerHostOptions(
      { id: "headroom-start-test", transports: [{ type: "http", port: 0, host: "127.0.0.1", basePath: "/api" }], registry: daemonRegistry([readingsProcedure(() => READINGS)]), policy: daemonPolicy(LOCAL_TOKEN) },
      "headroom",
    );
    return { ...base, listen: [{ port: 0, host: "127.0.0.1", knobs: LOCAL_LISTENER_KNOBS }] };
  }

  it("starts on 127.0.0.1 when the address of a valid tailnet.json is not on this computer", async () => {
    const folder = mkdtempSync(join(tmpdir(), "headroom-tailnet-"));
    stops.push(() => rmSync(folder, { recursive: true, force: true }));
    writeFileSync(join(folder, "token"), TAILNET_TOKEN);
    // 100.64.0.7 is an address of a tailnet, but no network interface of this computer has it.
    writeFileSync(join(folder, "tailnet.json"), JSON.stringify({ address: "100.64.0.7", port: 4732, tokenFile: join(folder, "token") }));
    const lines: string[] = [];
    // The same steps as `serve` of the daemon, on a computer with only a loopback interface.
    const settings = readTailnetSettings(join(folder, "tailnet.json"), (line) => lines.push(line), { interfaces: () => ({ lo: [LOOPBACK] }) });
    const host = settings === null ? localOptions() : withTailnet(localOptions(), settings, LOCAL_TOKEN);
    const exits: number[] = [];
    const started = await runProcedureHost({
      name: "headroom-start-test",
      mode: "background",
      host,
      log: (line) => lines.push(line),
      run: { process: { on: () => () => undefined, exit: (code: number) => void exits.push(code) } },
    });
    stops.push(async () => {
      await started.life.shutdown("the end of the test", { code: 0 });
      await started.life.done;
    });
    expect(started.life.state, started.life.errors.map(String).join("; ")).toBe("running");
    const endpoints = started.host.info.endpoints().map((each) => each.address);
    const endpoint = endpoints.find((each) => each.startsWith("http://127.0.0.1:"));
    expect(endpoint, endpoints.join(", ")).toBeDefined();
    expect(await call<Readings>(endpoint ?? "", LOCAL_TOKEN, ["readings", "status"])).toEqual(READINGS);
    expect(exits).toEqual([]);
    expect(lines.join("\n")).toMatch(/serves no face on the tailnet: no network interface of this computer has the address 100\.64\.0\.7/);
  });
});
