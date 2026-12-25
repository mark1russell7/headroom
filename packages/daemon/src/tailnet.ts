/**
 * The face of the tailnet: the procedure `readings.status` for the other hosts of the tailnet. On a host that grants rooms,
 * the face also has `resources.boxReport` for the boxes of that host. The dashboard and all the other procedures stay on the
 * listener of `127.0.0.1`.
 *
 * - The settings file `tailnet.json` in the folder of headroom turns the face on. With no file, the daemon opens no listener
 *   on the network.
 * - The listener binds only an address of a tailnet: `100.64.0.0/10` or `fd7a:115c:a1e0::/48`. The daemon refuses an
 *   unspecified address, a loopback address and each other address.
 * - The auth check: each request sends the token of the tailnet as a bearer token. A request with no token or with a
 *   different token gets 401, a span with the status `error` and a count in `headroom.tailnet.refusals`. The token of the
 *   tailnet is not the token of the daemon, so a caller on the tailnet cannot use the other procedures.
 * - After the check, the face gives the request the token of the daemon, and the host makes a span for the call
 *   (`tracingInterceptor`). The span continues the trace of the caller.
 * - The face serves only `readings.status`. Another path gets `NOT_FOUND`.
 * - Each box has a token of its own (H334). With it, the face serves only `resources.boxReport`, and the procedure takes only
 *   a report of that box. Thus one box cannot give away or take the room of another box.
 * - The listener of the tailnet has only this face. It answers no probe of the host: another path gets 404.
 * - The listener has limits of its own (`TAILNET_LIMITS`), because other computers reach it. They limit the connections, the
 *   time for the headers, the time for a request and the size of a body.
 * - The listener is not a necessary part of the daemon. The service starts it as a part of the app (`declare` of
 *   `runProcedureHost`), and its start does not fail. When it cannot bind, the daemon records the failure and continues on
 *   `127.0.0.1`. The record is a span with the status `error`, a log record and a line in the log, all in one trace. The
 *   failure also adds 1 to the count `headroom.tailnet.listen.failures`.
 * - When no network interface of this computer has the address, the daemon logs the cause and makes no listener. For example,
 *   Tailscale starts after headroom at boot. Start `headroom service restart` after the tailnet is up.
 */
import { withErrorKind } from "@mark1russell7/otel-ts/error-kind";
import { BAD_SETTINGS } from "@headroom/core";
import { readFileSync } from "node:fs";
import { networkInterfaces } from "node:os";
import { BlockList, isIP, type AddressInfo } from "node:net";
import { createServer, type IncomingMessage } from "node:http";
import type { ServiceBuilder } from "@mark1russell7/service";
import { httpTransport } from "@mark1russell7/service/http";
import { errorMessage } from "@mark1russell7/text";
import { context, logs, metrics, SeverityNumber, SpanKind, SpanStatusCode, trace, type Counter, type Meter } from "@opentelemetry/api";
import { bearerOf, tokenMatches } from "@procedures/client";
import { httpFace, LOCAL_LISTENER_KNOBS, type HostFaceFactory, type ProcedureHost, type ProcedureHostOptions } from "@procedures/peer";
import { BOX_HEADER } from "./caller.ts";
import { READINGS_PATH } from "./readings.ts";
import { BOX_REPORT_PATH } from "./rooms.ts";
import { errorType, SERVICE_NAME } from "./spans.ts";

/** The name of the face and of the listener of the tailnet. */
export const TAILNET_FACE = "tailnet";
/** The path of the face of the tailnet on its listener. */
export const TAILNET_BASE_PATH = "/tailnet";
/** The name of the span of a request that the auth check refuses. */
export const TAILNET_REFUSED_SPAN = "headroom.tailnet.refused";
/** The requests that the auth check of the face of the tailnet refused, since the start of the daemon. */
export const TAILNET_REFUSALS_METRIC = "headroom.tailnet.refusals";
/** The name of the span of the start of the listener of the tailnet. */
export const TAILNET_LISTEN_SPAN = "headroom.tailnet.listen";
/** The failures of the listener of the tailnet, since the start of the daemon, with the attribute `error.type`. */
export const TAILNET_LISTEN_FAILURES_METRIC = "headroom.tailnet.listen.failures";
/** The connections that the listener closed above its count of connections, since the start of the daemon. */
export const TAILNET_DROPPED_METRIC = "headroom.tailnet.connections.dropped";
/** The event name of the log record of a failure of the listener. */
export const TAILNET_LISTEN_FAILED_EVENT = "headroom.tailnet.listen_failed";
/** The shortest token of the tailnet, in characters. */
export const TAILNET_TOKEN_MIN = 32;

/** The limits of the listener of the tailnet. */
export interface TailnetLimits {
  /** The most open connections. The listener closes each connection above this count. */
  readonly maxConnections: number;
  /** The time for all the headers of a request, in milliseconds. It also applies to a connection that sends nothing. */
  readonly headersTimeoutMs: number;
  /** The time for a full request, with its body, in milliseconds. */
  readonly requestTimeoutMs: number;
  /** The time between two checks of the two times, in milliseconds. */
  readonly checkEveryMs: number;
  /** The largest body of a request, in bytes. */
  readonly bodyBytes: number;
}

/**
 * The limits of the listener in the daemon. A caller sends one small request with no input, so the limits are far below the
 * defaults. Node has no limit of the connections, and gives 60 s for the headers and 300 s for a request. The default body
 * of the face is 1 MiB.
 */
export const TAILNET_LIMITS: TailnetLimits = Object.freeze({ maxConnections: 32, headersTimeoutMs: 5_000, requestTimeoutMs: 10_000, checkEveryMs: 1_000, bodyBytes: 16 * 1024 });

/** The settings of the face of the tailnet. */
export interface TailnetSettings {
  /** The address of this computer on the tailnet. */
  readonly address: string;
  /** The port of the listener. */
  readonly port: number;
  /** The token that each caller sends as a bearer token. */
  readonly token: string;
}

/** The address ranges of a tailnet: the shared address space of RFC 6598 and the IPv6 prefix of Tailscale. */
const TAILNET_RANGES = new BlockList();
TAILNET_RANGES.addSubnet("100.64.0.0", 10, "ipv4");
TAILNET_RANGES.addSubnet("fd7a:115c:a1e0::", 48, "ipv6");

/** This function tells if `address` is an IP address of a tailnet. */
export function isTailnetAddress(address: string): boolean {
  const family = isIP(address);
  if (family === 0) return false;
  return TAILNET_RANGES.check(address, family === 4 ? "ipv4" : "ipv6");
}

/**
 * This function reads the settings of the face of the tailnet from the text of `tailnet.json`. The settings are `address`,
 * `port` and `tokenFile`, the absolute path of a file with the token. `readText` reads the token file. For bad settings, the
 * function gives an error with the cause.
 */
export function parseTailnetSettings(text: string, readText: (path: string) => string = (path) => readFileSync(path, "utf8")): TailnetSettings | Error {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch (error) {
    return withErrorKind(new Error(`the file is not JSON: ${errorMessage(error)}`), BAD_SETTINGS);
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) return withErrorKind(new Error("the file is not a JSON object"), BAD_SETTINGS);
  const { address, port, tokenFile } = value as Record<string, unknown>;
  if (typeof address !== "string" || !isTailnetAddress(address)) {
    return withErrorKind(new Error(`the address ${JSON.stringify(address)} is not an address of a tailnet (100.64.0.0/10 or fd7a:115c:a1e0::/48)`), BAD_SETTINGS);
  }
  if (typeof port !== "number" || !Number.isInteger(port) || port < 1 || port > 65_535) return withErrorKind(new Error(`the port ${JSON.stringify(port)} is not a port from 1 to 65535`), BAD_SETTINGS);
  if (typeof tokenFile !== "string" || tokenFile.length === 0) return withErrorKind(new Error("the settings have no tokenFile"), BAD_SETTINGS);
  let token: string;
  try {
    token = readText(tokenFile).trim();
  } catch (error) {
    return withErrorKind(new Error(`the token file cannot be read: ${errorMessage(error)}`), BAD_SETTINGS);
  }
  if (token.length < TAILNET_TOKEN_MIN) return withErrorKind(new Error(`the token has fewer than ${TAILNET_TOKEN_MIN} characters`), BAD_SETTINGS);
  return { address, port, token };
}

/** The network interfaces of this computer, as `networkInterfaces()` of `node:os` gives them. */
export type NetworkInterfaces = ReturnType<typeof networkInterfaces>;

/** This function tells if a network interface of this computer has the IP address `address`. */
export function isLocalAddress(address: string, interfaces: NetworkInterfaces = networkInterfaces()): boolean {
  const family = isIP(address);
  if (family === 0) return false;
  // The block list compares the addresses, not their text: `fd7a:115c:a1e0:0::1` is `fd7a:115c:a1e0::1`.
  const wanted = new BlockList();
  wanted.addAddress(address, family === 4 ? "ipv4" : "ipv6");
  return Object.values(interfaces).some((each) =>
    (each ?? []).some((info) => {
      const infoFamily = isIP(info.address);
      return infoFamily !== 0 && wanted.check(info.address, infoFamily === 4 ? "ipv4" : "ipv6");
    }),
  );
}

/** The readers of `loadTailnetSettings`. The tests give their own. */
export interface TailnetReaders {
  /** This function reads a text file. It throws when the file cannot be read. */
  readonly readText?: ((path: string) => string) | undefined;
  /** This function gives the network interfaces of this computer. */
  readonly interfaces?: (() => NetworkInterfaces) | undefined;
}

/** The code of a file that does not exist. */
function isMissing(error: unknown): boolean {
  return typeof error === "object" && error !== null && (error as { code?: unknown }).code === "ENOENT";
}

/**
 * This function reads the settings of the face of the tailnet from the file `path`. It gives null when the file does not
 * exist. It gives an error with the cause for a file that cannot be read and for bad settings. It also gives an error when
 * no network interface of this computer has the address. It does not throw.
 */
export function loadTailnetSettings(path: string, readers: TailnetReaders = {}): TailnetSettings | Error | null {
  const readText = readers.readText ?? ((file: string) => readFileSync(file, "utf8"));
  let text: string;
  try {
    text = readText(path);
  } catch (error) {
    if (isMissing(error)) return null;
    return withErrorKind(new Error(`the settings file ${path} cannot be read: ${errorMessage(error)}`), BAD_SETTINGS);
  }
  const parsed = parseTailnetSettings(text, readText);
  if (parsed instanceof Error) return withErrorKind(new Error(`the settings file ${path} is bad: ${parsed.message}`), BAD_SETTINGS);
  let interfaces: NetworkInterfaces;
  try {
    interfaces = (readers.interfaces ?? networkInterfaces)();
  } catch (error) {
    return withErrorKind(new Error(`the network interfaces of this computer cannot be read: ${errorMessage(error)}`), BAD_SETTINGS);
  }
  if (!isLocalAddress(parsed.address, interfaces)) {
    return withErrorKind(new Error(`no network interface of this computer has the address ${parsed.address} of ${path}. Start \`headroom service restart\` after the tailnet is up`), BAD_SETTINGS);
  }
  return parsed;
}

/**
 * This function gives the settings of the face of the tailnet from the file `path`, or null. It gives null when the file
 * does not exist, and it logs the cause and gives null when the daemon cannot use the settings. Thus the daemon then starts
 * on `127.0.0.1` with no listener on the network.
 */
export function readTailnetSettings(path: string, log: (line: string) => void, readers: TailnetReaders = {}): TailnetSettings | null {
  const settings = loadTailnetSettings(path, readers);
  if (settings instanceof Error) {
    log(`headroom serves no face on the tailnet: ${settings.message}.`);
    return null;
  }
  return settings;
}

/** The counters of each meter, by the name of the metric. The global meter changes at the start of the telemetry. */
const counters = new WeakMap<Meter, Map<string, Counter>>();

/**
 * This function gives the counter `name` of the meter of the telemetry at this time, and `make` makes it one time. Thus a
 * count uses the meter provider of the telemetry, also when the face starts before the telemetry.
 */
function counterOf(name: string, make: (meter: Meter) => Counter): Counter {
  const meter = metrics.getMeter(SERVICE_NAME);
  const ofMeter = counters.get(meter) ?? new Map<string, Counter>();
  counters.set(meter, ofMeter);
  const counter = ofMeter.get(name) ?? make(meter);
  ofMeter.set(name, counter);
  return counter;
}

/** This function adds 1 to the count of the refusals. */
export function recordTailnetRefusal(): void {
  counterOf(TAILNET_REFUSALS_METRIC, (meter) => meter.createCounter(TAILNET_REFUSALS_METRIC, { description: "The requests that the auth check of the face of the tailnet refused", unit: "{request}" })).add(1);
}

/** The token of one box of this host. */
export interface BoxToken {
  readonly box: string;
  readonly token: string;
}

/** The options of `tailnetFace`. */
export interface TailnetFaceOptions {
  /** The token of the tailnet: each caller sends it. */
  readonly token: string;
  /** The token of the daemon. The face gives it to a request after the auth check. */
  readonly localToken: string;
  /** The largest body of a request, in bytes. The default is the size of `TAILNET_LIMITS`. */
  readonly bodyBytes?: number | undefined;
  /** The boxes of this host that report over the tailnet. The default is no box. */
  readonly boxes?: readonly BoxToken[] | undefined;
}

/** This function tells if a request is for the face of the tailnet. */
function underBase(request: IncomingMessage): boolean {
  const path = (request.url ?? "").split("?")[0] ?? "";
  return path === TAILNET_BASE_PATH || path.startsWith(`${TAILNET_BASE_PATH}/`);
}

/** This function gives the box whose token a request has, or `null`. It compares each token, so the time does not name the box. */
function boxOfToken(boxes: readonly BoxToken[], bearer: string | undefined): string | null {
  let found: string | null = null;
  for (const each of boxes) if (tokenMatches(each.token, bearer)) found = each.box;
  return found;
}

/** This function gives the face of the tailnet: the auth check, then the HTTP face of `readings.status` or of the reports of the boxes. */
export function tailnetFace(options: TailnetFaceOptions): HostFaceFactory {
  if (options.token.length === 0 || options.token === options.localToken) throw withErrorKind(new Error("the token of the tailnet is empty or the same as the token of the daemon"), BAD_SETTINGS);
  const boxes = options.boxes ?? [];
  const tokens = [options.token, options.localToken, ...boxes.map((each) => each.token)];
  if (tokens.includes("") || new Set(tokens).size !== tokens.length) throw withErrorKind(new Error("the token of a box is empty or the same as another token"), BAD_SETTINGS);
  return (faceContext) => {
    const faceOf = (path: readonly string[]): ReturnType<HostFaceFactory> => httpFace({ basePath: TAILNET_BASE_PATH, expose: [path.join(".")], bodyLimit: options.bodyBytes ?? TAILNET_LIMITS.bodyBytes })(faceContext);
    const inner = faceOf(READINGS_PATH);
    const handle = inner.handler;
    const handleBox = boxes.length === 0 ? undefined : faceOf(BOX_REPORT_PATH).handler;
    if (handle === undefined || (boxes.length > 0 && handleBox === undefined)) throw withErrorKind(new Error("the HTTP face gave no request handler"), "bug");
    const handler = (request: IncomingMessage, response: Parameters<typeof handle>[1]): boolean => {
      if (!underBase(request)) return false;
      // Only this face writes the header, so a caller cannot take the name of a box.
      delete request.headers[BOX_HEADER];
      const bearer = bearerOf(request.headers["authorization"]);
      const box = boxOfToken(boxes, bearer);
      if (box !== null && handleBox !== undefined) {
        request.headers[BOX_HEADER] = encodeURIComponent(box);
        request.headers["authorization"] = `Bearer ${options.localToken}`;
        return handleBox(request, response);
      }
      if (!tokenMatches(options.token, bearer)) {
        const span = trace.getTracer(SERVICE_NAME).startSpan(TAILNET_REFUSED_SPAN, {
          kind: SpanKind.SERVER,
          attributes: { "http.request.method": request.method ?? "", "url.path": TAILNET_BASE_PATH, "http.response.status_code": 401 },
        });
        span.setStatus({ code: SpanStatusCode.ERROR, message: "the request has no valid token of the tailnet" });
        span.end();
        recordTailnetRefusal();
        response.statusCode = 401;
        response.setHeader("www-authenticate", "Bearer");
        response.setHeader("content-type", "application/json");
        response.end(JSON.stringify({ error: { code: "UNAUTHORIZED", message: "Send the token of the tailnet as a bearer token." } }));
        return true;
      }
      request.headers["authorization"] = `Bearer ${options.localToken}`;
      return handle(request, response);
    };
    return { ...inner, handler: Object.assign(handler, { until: (handle as { until?: unknown }).until }) };
  };
}

/**
 * This function adds the face of the tailnet to the options of the host. The face mounts on no listener of the host: each
 * listener keeps the faces that it had. The listener of `tailnetListener` serves it.
 */
export function withTailnet(base: ProcedureHostOptions, settings: TailnetSettings, localToken: string, boxes: readonly BoxToken[] = []): ProcedureHostOptions {
  return {
    ...base,
    faces: { ...(base.faces ?? { http: true }), [TAILNET_FACE]: tailnetFace({ token: settings.token, localToken, boxes }) },
    listen: (base.listen ?? []).map((listener) => ({ ...listener, faces: listener.faces ?? Object.keys(base.faces ?? { http: true }) })),
  };
}

/** The listener of the tailnet as a part of the service of the daemon. */
export interface TailnetListener {
  /** This method adds the listener to the service. It is for the option `declare` of `runProcedureHost`. */
  declare(svc: ServiceBuilder, host: Pick<ProcedureHost, "handler">): void;
  /** This method gives the URL of the face, or null when the listener does not listen. */
  endpoint(): string | null;
}

/**
 * This function makes the listener of the tailnet. The service starts and stops it with the other parts, but its start does
 * not fail. A bind can fail after the check of the network interfaces: another process has the port, or the address leaves.
 * Then the daemon records the failure and continues with no listener on the network.
 */
export function tailnetListener(settings: Pick<TailnetSettings, "address" | "port">, log: (line: string) => void, limits: TailnetLimits = TAILNET_LIMITS): TailnetListener {
  const server = createServer({ headersTimeout: limits.headersTimeoutMs, requestTimeout: limits.requestTimeoutMs, connectionsCheckingInterval: limits.checkEveryMs });
  server.maxConnections = limits.maxConnections;
  const knobs = {
    ...LOCAL_LISTENER_KNOBS,
    server_max_connections: { value: limits.maxConnections, unit: "count" },
    server_headers_timeout: { value: limits.headersTimeoutMs, unit: "ms" },
    server_request_timeout: { value: limits.requestTimeoutMs, unit: "ms" },
  } as const;
  const transport = httpTransport(server, knobs, { listen: { host: settings.address, port: settings.port } });
  const shown = settings.address.includes(":") ? `[${settings.address}]` : settings.address;
  const address = { "server.address": settings.address, "server.port": settings.port };

  /** This function records a failure: a count, a log record and a line in the log. */
  const failed = (what: string, error: unknown): void => {
    const type = errorType(error);
    counterOf(TAILNET_LISTEN_FAILURES_METRIC, (meter) => meter.createCounter(TAILNET_LISTEN_FAILURES_METRIC, { description: "The failures of the listener of the tailnet", unit: "{failure}" })).add(1, { "error.type": type });
    const body = `${what}: ${errorMessage(error)}`;
    logs.getLogger(SERVICE_NAME).emit({ eventName: TAILNET_LISTEN_FAILED_EVENT, severityNumber: SeverityNumber.ERROR, severityText: "ERROR", body, attributes: { ...address, "error.type": type } });
    log(`${body}.`);
  };

  // An error event with no listener stops the process. Before the bind, the start of the transport gets the error.
  server.on("error", (error) => {
    if (server.listening) failed(`The listener of the tailnet at ${shown}:${settings.port} had an error`, error);
  });

  server.on("drop", () =>
    counterOf(TAILNET_DROPPED_METRIC, (meter) =>
      meter.createCounter(TAILNET_DROPPED_METRIC, { description: "The connections that the listener of the tailnet closed above its count of connections", unit: "{connection}" }),
    ).add(1),
  );

  const endpoint = (): string | null => (server.listening ? `http://${shown}:${(server.address() as AddressInfo).port}${TAILNET_BASE_PATH}` : null);

  return {
    endpoint,
    declare(svc, host) {
      // The host gives each face that is on no listener in `host.handler`. The check of the path keeps the other faces out.
      transport.mount((request, response) => underBase(request) && host.handler(request, response));
      svc.server(`headroom.listen.${TAILNET_FACE}`, transport.knobs, {
        // The service library gives its part: the name of the listener and the call context for the spans of its requests.
        start: async (signal, life, part) => {
          const span = trace.getTracer(SERVICE_NAME).startSpan(TAILNET_LISTEN_SPAN, { attributes: address });
          await context.with(trace.setSpan(context.active(), span), async () => {
            try {
              await transport.start(signal, life, part);
              log(`headroom serves readings.status at ${endpoint()}`);
            } catch (error) {
              span.recordException(error instanceof Error ? error : String(error));
              span.setAttribute("error.type", errorType(error));
              span.setStatus({ code: SpanStatusCode.ERROR, message: errorMessage(error) });
              failed(`headroom serves no face on the tailnet, because the listener cannot bind ${shown}:${settings.port}`, error);
            } finally {
              span.end();
            }
          });
        },
        stopIntake: () => transport.stopIntake(),
        drain: (deadline, signal) => transport.drain(deadline, signal),
        inFlight: () => transport.inFlight(),
        close: () => transport.close(),
      });
    },
  };
}
