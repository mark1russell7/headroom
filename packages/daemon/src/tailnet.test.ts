import { randomBytes } from "node:crypto";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { Engine, type Sampler } from "@headroom/core";
import { seedOf } from "@mark1russell7/rigor-generators";
import { captureTelemetry, type TelemetryCapture } from "@mark1russell7/rigor-testkit/otel";
import { formatPropagationReport, propagationGate } from "@mark1russell7/rigor-testkit/propagation";
import { context, createTraceState, ROOT_CONTEXT, SpanStatusCode, trace, TraceFlags } from "@opentelemetry/api";
import { LoggerProvider, SimpleLogRecordProcessor } from "@opentelemetry/sdk-logs";
import { MeterProvider } from "@opentelemetry/sdk-metrics";
import { SimpleSpanProcessor } from "@opentelemetry/sdk-trace";
import { Client, HttpTransport } from "@procedures/client";
import { createProcedureHost, peerHostOptions } from "@procedures/peer";
import fc from "fast-check";
import { afterEach, describe, expect, it } from "vitest";
import { DEFAULT_PORT, daemonPolicy, daemonRegistry, withFaces } from "./daemon.ts";
import { resourceProcedures } from "./procedures.ts";
import { readingsProcedure, type Readings } from "./readings.ts";
import { TracedStore } from "./spans.ts";
import { isTailnetAddress, parseTailnetSettings, TAILNET_BASE_PATH, TAILNET_FACE, TAILNET_REFUSED_SPAN, tailnetFace, withTailnet, type TailnetSettings } from "./tailnet.ts";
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

  it("refuses a request with no token, a wrong token or the token of the daemon, with 401 and a span with the status error", async () => {
    const capture = capturedContext();
    const baseUrl = await startHost();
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
