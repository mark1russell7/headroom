import { generateKeyPairSync, sign } from "node:crypto";
import { createServer as createTcpServer, type AddressInfo } from "node:net";
import { createServer } from "node:tls";
import type { Expiry, ExpiryRecords } from "@headroom/core";
import { captureTelemetry } from "@mark1russell7/rigor-testkit/otel";
import { afterEach, describe, expect, it } from "vitest";
import type { Connection } from "./client.ts";
import { CERTIFICATE_EVERY_MS, CERTIFICATE_RETRY_MS, CERTIFICATE_SPAN, certificateEnd, CertificateReader, EXPIRY_METRIC, expiryCommand, expiryLine, expiryLines, expiryMetrics, expiryTable } from "./expiry.ts";

const DAY = 86_400_000;
const NOW = Date.UTC(2026, 0, 10);

/** One DER value: the tag, the length and the content. */
function der(tag: number, ...parts: Uint8Array[]): Buffer {
  const body = Buffer.concat(parts);
  const size = body.length < 128 ? [body.length] : body.length < 256 ? [0x81, body.length] : [0x82, body.length >> 8, body.length & 255];
  return Buffer.concat([Buffer.from([tag, ...size]), body]);
}

/** A certificate that signs itself, with the end `end`. No key is in the repository. */
function selfSigned(end: Date): { key: string; cert: string } {
  const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const algorithm = der(0x30, Buffer.from("06082a8648ce3d040302", "hex"));
  const name = der(0x30, der(0x31, der(0x30, Buffer.from("0603550403", "hex"), der(0x0c, Buffer.from("localhost")))));
  const time = (at: Date): Buffer => der(0x18, Buffer.from(at.toISOString().replace(/[-:T]|\.\d+/g, "")));
  const body = der(
    0x30, der(0xa0, der(0x02, Buffer.from([2]))), der(0x02, Buffer.from([1])), algorithm, name, der(0x30, time(new Date(0)), time(end)), name,
    publicKey.export({ type: "spki", format: "der" }),
  );
  const whole = der(0x30, body, algorithm, der(0x03, Buffer.from([0]), sign("sha256", body, privateKey)));
  return { key: privateKey.export({ type: "pkcs8", format: "pem" }).toString(), cert: `-----BEGIN CERTIFICATE-----\n${whole.toString("base64")}\n-----END CERTIFICATE-----\n` };
}

const closers: (() => void)[] = [];
afterEach(() => {
  for (const close of closers.splice(0)) close();
});

describe("the read of a certificate", () => {
  /** This function starts a server on `host` with a certificate for localhost. It gives the address and the certificate. */
  async function serve(end: string, host = "localhost"): Promise<{ address: string; cert: string }> {
    const pair = selfSigned(new Date(end));
    const server = createServer(pair);
    server.on("tlsClientError", () => undefined);
    server.on("secureConnection", (socket) => socket.on("error", () => undefined));
    await new Promise<void>((resolve) => server.listen(0, host, resolve));
    closers.push(() => server.close());
    return { address: `https://${host}:${(server.address() as AddressInfo).port}`, cert: pair.cert };
  }

  it("gives the end of a certificate that a known authority signed", async () => {
    const { address, cert } = await serve("2099-05-06T07:08:09Z");
    expect(await certificateEnd(address, undefined, cert)).toBe(Date.parse("2099-05-06T07:08:09Z"));
  });

  it("refuses a certificate that no known authority signed, and a certificate of a different name", async () => {
    const unknown = await serve("2099-05-06T07:08:09Z");
    await expect(certificateEnd(unknown.address)).rejects.toMatchObject({ code: "DEPTH_ZERO_SELF_SIGNED_CERT" });
    const other = await serve("2099-05-06T07:08:09Z", "127.0.0.1");
    await expect(certificateEnd(other.address, undefined, other.cert)).rejects.toMatchObject({ code: "ERR_TLS_CERT_ALTNAME_INVALID" });
  });

  it("gives an end to a certificate that ended before the first read, so the alert starts", async () => {
    const { address, cert } = await serve("2020-01-02T03:04:05Z");
    let now = NOW;
    const reader = new CertificateReader({ records: () => ({ old: address }), now: () => now, read: (each) => certificateEnd(each, undefined, cert) });
    await reader.poll();
    expect(reader.last().get(address)).toEqual({ endsAt: NOW, checkedAt: NOW, error: "certificate has expired" });
    // The next read keeps the first end, so the time after the end grows.
    now += CERTIFICATE_RETRY_MS;
    await reader.poll();
    expect(reader.last().get(address)).toMatchObject({ endsAt: NOW, checkedAt: now });
  });

  it("rejects with a server that sends nothing, at the time limit", async () => {
    const server = createTcpServer(() => undefined);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    closers.push(() => server.close());
    await expect(certificateEnd(`https://127.0.0.1:${(server.address() as AddressInfo).port}`, 100)).rejects.toThrow("No certificate in 0.1 s");
  });

  it("rejects with a server that closes the connection, and with an address that is not https", async () => {
    const server = createTcpServer((socket) => socket.destroy());
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    closers.push(() => server.close());
    await expect(certificateEnd(`https://127.0.0.1:${(server.address() as AddressInfo).port}`)).rejects.toThrow();
    await expect(certificateEnd("http://127.0.0.1")).rejects.toThrow("not an https address");
  });
});

describe("the reader of the certificates", () => {
  it("reads each address at its time, keeps the last end after a failure, and drops an address that left", async () => {
    const telemetry = captureTelemetry();
    closers.push(telemetry.register());
    let now = NOW;
    let fails = false;
    let records: ExpiryRecords = { phone: "https://a.test", trust: "2026-03-31" };
    const read: string[] = [];
    const reader = new CertificateReader({
      records: () => records,
      now: () => now,
      read: (address) => {
        read.push(address);
        return fails ? Promise.reject(new Error("no route")) : Promise.resolve(NOW + 30 * DAY);
      },
    });
    // Two polls at one time make one round, and a date has no read.
    await Promise.all([reader.poll(), reader.poll()]);
    expect(read).toEqual(["https://a.test"]);
    now += CERTIFICATE_EVERY_MS - 1;
    await reader.poll();
    expect(read).toHaveLength(1);
    now += 1;
    fails = true;
    await reader.poll();
    expect(read).toHaveLength(2);
    expect(reader.last().get("https://a.test")).toEqual({ endsAt: NOW + 30 * DAY, checkedAt: now, error: "no route" });
    // A read that failed is due again after 10 minutes, not after 6 hours.
    now += CERTIFICATE_RETRY_MS;
    await reader.poll();
    expect(read).toHaveLength(3);
    records = {};
    await reader.poll();
    expect(reader.last().size).toBe(0);
    const spans = (await telemetry.spans()).filter((span) => span.name === CERTIFICATE_SPAN);
    expect(spans).toHaveLength(3);
    expect(spans[0]?.attributes).toMatchObject({ "server.address": "a.test", "server.port": 443, "tls.server.not_after": new Date(NOW + 30 * DAY).toISOString() });
    // 2 is the status code of an error.
    expect(spans.map((span) => span.status.code)).toEqual([0, 2, 2]);
    expect(spans.slice(1).every((span) => typeof span.attributes["error.type"] === "string")).toBe(true);
  });
});

const LIST: readonly Expiry[] = [
  { name: "trust", source: "date", value: "2026-01-20", endsAt: NOW + 10 * DAY, daysLeft: 10, error: null },
  { name: "phone", source: "certificate", value: "https://a.test", endsAt: NOW + 20 * DAY, daysLeft: 20, error: "no route" },
  { name: "other", source: "certificate", value: "https://b.test", endsAt: null, daysLeft: null, error: null },
];

describe("the text and the metric of the ends", () => {
  it("shows one row for each thing, and the nearest end in the status", () => {
    const rows = expiryTable(LIST);
    expect(rows).toHaveLength(4);
    expect(rows[1]).toMatch(/^trust +2026-01-20 +in 10 days +the record$/);
    expect(rows[2]).toContain("The last read failed: no route");
    expect(rows[3]).toMatch(/not known +- /);
    expect(expiryTable([])[0]).toContain("headroom config expiry");
    expect(expiryLine(LIST)).toBe("Next end: trust ends in 10 days (2026-01-20). 1 more: headroom expiry.");
    expect(expiryLine(LIST.slice(2))).toBeNull();
    expect(expiryLines({ trust: "2026-01-20" })).toHaveLength(2);
  });

  it("gives the list of the daemon, and 1 with no daemon", async () => {
    const out: string[] = [];
    const err: string[] = [];
    const io = { out: (text: string) => void out.push(text), err: (text: string) => void err.push(text) };
    const connection = { call: (path: readonly string[]) => (expect(path).toEqual(["resources", "expiry"]), Promise.resolve(LIST)) } as unknown as Connection;
    expect(await expiryCommand(["--json"], connection, io)).toBe(0);
    expect(JSON.parse(out.join("\n"))).toEqual(LIST);
    expect(await expiryCommand([], null, io)).toBe(1);
    expect(err).toHaveLength(1);
  });

  it("observes the time that is left of each thing with a known end", async () => {
    const telemetry = captureTelemetry();
    closers.push(telemetry.register());
    const metric = expiryMetrics(() => LIST, () => NOW);
    const points = (await telemetry.metricPoints()).filter((point) => point.name === EXPIRY_METRIC);
    expect(points.map((point) => point.attributes["headroom.expiry.name"])).toEqual(["trust", "phone"]);
    metric.stop();
  });
});
