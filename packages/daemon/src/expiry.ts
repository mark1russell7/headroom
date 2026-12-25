/**
 * The things that expire: the read of the certificates, the metric, the `headroom expiry` command and the setting.
 *
 * - The reader makes one TLS connection to each address of the setting `expiry`, reads the certificate and closes the
 *   connection. It sends no request. It verifies the certificate, because a program on the path can send a false end.
 * - A certificate that ended before the first read has no known end. Its end is then the time of that read, so the alert
 *   starts. The authority of a private server goes in `NODE_EXTRA_CA_CERTS`.
 * - A read is due each 6 hours, and each 10 minutes after a read that failed. The tick of the daemon starts it.
 */

import { withErrorKind } from "@mark1russell7/otel-ts/error-kind";
import { connect as tlsConnect } from "node:tls";
import { parseArgs } from "node:util";
import { BAD_ANSWER, certificateAddress, errorText, leftText, type CertificateRead, type Expiry, type ExpiryRecords } from "@headroom/core";
import { metrics, SpanKind, SpanStatusCode, trace, type Meter, type ObservableResult } from "@opentelemetry/api";
import type { Connection } from "./client.ts";
import { printerOutput } from "./print.ts";
import { SERVICE_NAME } from "./spans.ts";

/** The time between two good reads of a certificate. */
export const CERTIFICATE_EVERY_MS: number = 6 * 3_600_000;
/** The time to the next read after a read that failed. */
export const CERTIFICATE_RETRY_MS: number = 10 * 60_000;
/** The time limit of one read. */
export const CERTIFICATE_TIMEOUT_MS = 5000;

/** The name of the span of one read of a certificate. */
export const CERTIFICATE_SPAN = "certificate read";
/** The time that is left before the end of each thing that expires, in seconds. It is below 0 after the end. */
export const EXPIRY_METRIC = "headroom.expiry.time_left";

/**
 * This function gives the end of the certificate of an `https` address. An error, a certificate that is not valid or no
 * answer in the time limit rejects. `ca` replaces the authorities of Node.js.
 */
export function certificateEnd(address: string, timeoutMs: number = CERTIFICATE_TIMEOUT_MS, ca?: string): Promise<number> {
  const target = certificateAddress(address);
  if (target === null) return Promise.reject(withErrorKind(new Error("The address is not an https address"), "invalid"));
  return new Promise((resolve, reject) => {
    // SNI takes a name and not an IP address.
    const named = /[a-z]/i.test(target.host) && !target.host.includes(":");
    const socket = tlsConnect({ host: target.host, port: target.port, ...(ca === undefined ? {} : { ca }), ...(named ? { servername: target.host } : {}) });
    // One timer bounds the whole read: the name, the connection and the handshake.
    const limit = setTimeout(() => socket.destroy(withErrorKind(new Error(`No certificate in ${timeoutMs / 1000} s`), "timeout")), timeoutMs);
    socket.once("secureConnect", () => {
      const end = Date.parse(socket.getPeerCertificate().valid_to);
      if (Number.isNaN(end)) reject(withErrorKind(new Error("The server sent no certificate with an end"), BAD_ANSWER));
      else resolve(end);
      socket.destroy();
    });
    socket.once("error", reject);
    socket.once("close", () => {
      clearTimeout(limit);
      reject(withErrorKind(new Error("The server closed the connection before its certificate"), "unavailable"));
    });
  });
}

/** This function tells if a read failed because the certificate ended. */
function hasEnded(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === "CERT_HAS_EXPIRED";
}

/** The options of a certificate reader. The tests replace each one. */
export interface CertificateReaderOptions {
  /** This function gives the records of the setting `expiry` at this time. */
  readonly records: () => ExpiryRecords;
  readonly read?: ((address: string) => Promise<number>) | undefined;
  readonly now?: (() => number) | undefined;
}

/** The reader of the certificates. It has no timer: the tick of the daemon calls `poll`. */
export class CertificateReader {
  readonly #records: () => ExpiryRecords;
  readonly #read: (address: string) => Promise<number>;
  readonly #now: () => number;
  readonly #reads = new Map<string, CertificateRead>();
  #running: Promise<void> | null = null;

  constructor(options: CertificateReaderOptions) {
    this.#records = options.records;
    this.#read = options.read ?? certificateEnd;
    this.#now = options.now ?? Date.now;
  }

  /** This function gives the last read of each address. */
  last(): ReadonlyMap<string, CertificateRead> {
    return this.#reads;
  }

  /** This function starts the reads that are due, one after the other. While a read runs, it starts none. */
  poll(): Promise<void> {
    this.#running ??= this.#round().finally(() => {
      this.#running = null;
    });
    return this.#running;
  }

  async #round(): Promise<void> {
    const addresses = new Set(Object.values(this.#records()).filter((value) => certificateAddress(value) !== null));
    // An address that left the setting has no read.
    for (const address of this.#reads.keys()) if (!addresses.has(address)) this.#reads.delete(address);
    for (const address of addresses) {
      const last = this.#reads.get(address);
      if (last !== undefined && this.#now() - last.checkedAt < (last.error === null ? CERTIFICATE_EVERY_MS : CERTIFICATE_RETRY_MS)) continue;
      this.#reads.set(address, await this.#one(address, last));
    }
  }

  /** This function makes one read in a span. A read that fails keeps the last end. */
  #one(address: string, last: CertificateRead | undefined): Promise<CertificateRead> {
    const target = certificateAddress(address);
    const attributes = target === null ? {} : { "server.address": target.host, "server.port": target.port };
    return trace.getTracer(SERVICE_NAME).startActiveSpan(CERTIFICATE_SPAN, { kind: SpanKind.CLIENT, attributes }, async (span) => {
      try {
        const endsAt = await this.#read(address);
        span.setAttribute("tls.server.not_after", new Date(endsAt).toISOString());
        return { endsAt, checkedAt: this.#now(), error: null };
      } catch (error) {
        span.recordException(error instanceof Error ? error : String(error));
        span.setStatus({ code: SpanStatusCode.ERROR, message: errorText(error) });
        const checkedAt = this.#now();
        return { endsAt: last?.endsAt ?? (hasEnded(error) ? checkedAt : null), checkedAt, error: errorText(error) };
      } finally {
        span.end();
      }
    });
  }
}

/** This function starts the metric. The setting bounds the count of the names. A read that throws gives no observation. */
export function expiryMetrics(read: () => readonly Expiry[], now: () => number = Date.now, meter: Meter = metrics.getMeter(SERVICE_NAME)): { stop(): void } {
  const gauge = meter.createObservableGauge(EXPIRY_METRIC, { description: "The time that is left before the end of a certificate, a trust, a token or a key", unit: "s" });
  const observe = (result: ObservableResult): void => {
    let list: readonly Expiry[];
    try {
      list = read();
    } catch {
      return;
    }
    for (const each of list) {
      if (each.endsAt !== null) result.observe((each.endsAt - now()) / 1000, { "headroom.expiry.name": each.name, "headroom.expiry.source": each.source });
    }
  };
  gauge.addCallback(observe);
  return { stop: () => gauge.removeCallback(observe) };
}

export const EXPIRY_USAGE = "headroom expiry [--json]";
export const EXPIRY_CONFIG_USAGE =
  "Usage: headroom config expiry, headroom config expiry <name> <date or https address>, headroom config expiry <name> --clear, or headroom config expiry --clear";

/** The outputs of the command. The tests replace them. */
export interface ExpiryOutput {
  readonly out: (text: string) => void;
  readonly err: (text: string) => void;
}

const CONSOLE: ExpiryOutput = printerOutput;

/** This function gives the end of a thing as text: its day, or why it is unknown. */
function endText(expiry: Expiry): string {
  return expiry.endsAt === null ? "not known" : new Date(expiry.endsAt).toISOString().slice(0, 10);
}

/** This function gives the table of `headroom expiry`: one row for each thing, the nearest end first. */
export function expiryTable(list: readonly Expiry[]): string[] {
  if (list.length === 0) return ["No record of a thing that expires. Add one with: headroom config expiry <name> <date or https address>"];
  const rows = [`${"NAME".padEnd(28)} ${"ENDS (UTC)".padEnd(11)} ${"LEFT".padEnd(14)} SOURCE`];
  for (const each of list) {
    const left = each.daysLeft === null ? "-" : leftText(each.daysLeft);
    const source = each.source === "date" ? "the record" : `the certificate of ${each.value}`;
    rows.push(`${each.name.slice(0, 28).padEnd(28)} ${endText(each).padEnd(11)} ${left.padEnd(14)} ${source}${each.error === null ? "" : `. The last read failed: ${each.error}`}`);
  }
  return rows;
}

/** This function gives the line of `headroom status`: the nearest end, or `null` when no thing has a known end. */
export function expiryLine(list: readonly Expiry[]): string | null {
  const [first, ...rest] = list.filter((each) => each.daysLeft !== null);
  if (first === undefined) return null;
  const more = rest.length === 0 ? "" : ` ${rest.length} more: headroom expiry.`;
  const verb = (first.daysLeft ?? 0) < 0 ? "ended" : "ends";
  return `Next end: ${first.name} ${verb} ${leftText(first.daysLeft ?? 0)} (${endText(first)}).${more}`;
}

/** This function runs `headroom expiry [--json]`. */
export async function expiryCommand(argv: readonly string[], connection: Connection | null, io: ExpiryOutput = CONSOLE): Promise<number> {
  const { values } = parseArgs({ args: [...argv], options: { json: { type: "boolean" } } });
  if (!connection) return (io.err("headroom does not run. Start it with: headroom service install"), 1);
  const list = await connection.call<Expiry[]>(["resources", "expiry"], {});
  if (values.json) io.out(JSON.stringify(list, null, 2));
  else for (const row of expiryTable(list)) io.out(row);
  return 0;
}

/** This function gives the lines of the setting `expiry` for `headroom config`. */
export function expiryLines(records: ExpiryRecords): string[] {
  const entries = Object.entries(records);
  if (entries.length === 0) return ["expiry: (none: headroom knows no thing that expires)"];
  return ["expiry:", ...entries.map(([name, value]) => `  ${name.padEnd(20)} ${value}`)];
}
