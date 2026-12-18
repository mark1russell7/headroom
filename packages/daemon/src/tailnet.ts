/**
 * The face of the tailnet: the procedure `readings.status` for the other hosts of the tailnet. The dashboard and all the other
 * procedures stay on the listener of `127.0.0.1`.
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
 * - The listener of the tailnet also answers the probes of the host with no token: `/_probes/startup`, `/_probes/readiness`
 *   and `/_probes/liveness`. A probe gives only 200 or 503. The report of the probes, with the names of the checks, is not
 *   on a listener of the host. The option `probes` of the host is for all listeners, so the daemon cannot turn them off here.
 * - The listener of the tailnet is not a necessary part of the daemon. When no network interface of this computer has the
 *   address, the daemon logs the cause and starts with no listener on the network. For example, Tailscale starts after
 *   headroom at boot. Start `headroom service restart` after the tailnet is up.
 */
import { readFileSync } from "node:fs";
import { networkInterfaces } from "node:os";
import { BlockList, isIP } from "node:net";
import type { IncomingMessage } from "node:http";
import { metrics, SpanKind, SpanStatusCode, trace, type Counter, type Meter } from "@opentelemetry/api";
import { bearerOf, tokenMatches } from "@procedures/client";
import { httpFace, LOCAL_LISTENER_KNOBS, type HostFaceFactory, type ProcedureHostOptions } from "@procedures/peer";
import { READINGS_PATH } from "./readings.ts";
import { SERVICE_NAME } from "./spans.ts";

/** The name of the face and of the listener of the tailnet. */
export const TAILNET_FACE = "tailnet";
/** The path of the face of the tailnet on its listener. */
export const TAILNET_BASE_PATH = "/tailnet";
/** The name of the span of a request that the auth check refuses. */
export const TAILNET_REFUSED_SPAN = "headroom.tailnet.refused";
/** The requests that the auth check of the face of the tailnet refused, since the start of the daemon. */
export const TAILNET_REFUSALS_METRIC = "headroom.tailnet.refusals";
/** The shortest token of the tailnet, in characters. */
export const TAILNET_TOKEN_MIN = 32;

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
    return new Error(`the file is not JSON: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) return new Error("the file is not a JSON object");
  const { address, port, tokenFile } = value as Record<string, unknown>;
  if (typeof address !== "string" || !isTailnetAddress(address)) {
    return new Error(`the address ${JSON.stringify(address)} is not an address of a tailnet (100.64.0.0/10 or fd7a:115c:a1e0::/48)`);
  }
  if (typeof port !== "number" || !Number.isInteger(port) || port < 1 || port > 65_535) return new Error(`the port ${JSON.stringify(port)} is not a port from 1 to 65535`);
  if (typeof tokenFile !== "string" || tokenFile.length === 0) return new Error("the settings have no tokenFile");
  let token: string;
  try {
    token = readText(tokenFile).trim();
  } catch (error) {
    return new Error(`the token file cannot be read: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (token.length < TAILNET_TOKEN_MIN) return new Error(`the token has fewer than ${TAILNET_TOKEN_MIN} characters`);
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
    return new Error(`the settings file ${path} cannot be read: ${error instanceof Error ? error.message : String(error)}`);
  }
  const parsed = parseTailnetSettings(text, readText);
  if (parsed instanceof Error) return new Error(`the settings file ${path} is bad: ${parsed.message}`);
  let interfaces: NetworkInterfaces;
  try {
    interfaces = (readers.interfaces ?? networkInterfaces)();
  } catch (error) {
    return new Error(`the network interfaces of this computer cannot be read: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (!isLocalAddress(parsed.address, interfaces)) {
    return new Error(`no network interface of this computer has the address ${parsed.address} of ${path}. Start \`headroom service restart\` after the tailnet is up`);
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

/** The count of the refusals of each meter. */
const refusalCounters = new WeakMap<Meter, Counter>();

/**
 * This function adds 1 to the count of the refusals. It gets the meter at the time of the refusal. Thus the count uses the
 * meter provider of the telemetry, also when the face starts before the telemetry.
 */
export function recordTailnetRefusal(meter: Meter = metrics.getMeter(SERVICE_NAME)): void {
  let counter = refusalCounters.get(meter);
  if (counter === undefined) {
    counter = meter.createCounter(TAILNET_REFUSALS_METRIC, { description: "The requests that the auth check of the face of the tailnet refused", unit: "{request}" });
    refusalCounters.set(meter, counter);
  }
  counter.add(1);
}

/** The options of `tailnetFace`. */
export interface TailnetFaceOptions {
  /** The token of the tailnet: each caller sends it. */
  readonly token: string;
  /** The token of the daemon. The face gives it to a request after the auth check. */
  readonly localToken: string;
}

/** This function tells if a request is for the face of the tailnet. */
function underBase(request: IncomingMessage): boolean {
  const path = (request.url ?? "").split("?")[0] ?? "";
  return path === TAILNET_BASE_PATH || path.startsWith(`${TAILNET_BASE_PATH}/`);
}

/** This function gives the face of the tailnet: the auth check, then the HTTP face of `readings.status`. */
export function tailnetFace(options: TailnetFaceOptions): HostFaceFactory {
  if (options.token.length === 0 || options.token === options.localToken) throw new Error("the token of the tailnet is empty or the same as the token of the daemon");
  return (context) => {
    const inner = httpFace({ basePath: TAILNET_BASE_PATH, expose: [READINGS_PATH.join(".")] })(context);
    const handle = inner.handler;
    if (handle === undefined) throw new Error("the HTTP face gave no request handler");
    const handler = (request: IncomingMessage, response: Parameters<typeof handle>[1]): boolean => {
      if (!underBase(request)) return false;
      if (!tokenMatches(options.token, bearerOf(request.headers["authorization"]))) {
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
 * This function adds the face and the listener of the tailnet to the options of the host. Only the face of the tailnet mounts
 * on the listener of the tailnet, and the face of the tailnet mounts on no other listener.
 */
export function withTailnet(base: ProcedureHostOptions, settings: TailnetSettings, localToken: string): ProcedureHostOptions {
  const knobs = base.listen?.[0]?.knobs ?? LOCAL_LISTENER_KNOBS;
  return {
    ...base,
    faces: { ...base.faces, [TAILNET_FACE]: tailnetFace({ token: settings.token, localToken }) },
    listen: [
      ...(base.listen ?? []).map((listener) => ({ ...listener, faces: listener.faces ?? Object.keys(base.faces ?? { http: true }) })),
      { name: TAILNET_FACE, port: settings.port, host: settings.address, faces: [TAILNET_FACE], knobs },
    ],
  };
}
