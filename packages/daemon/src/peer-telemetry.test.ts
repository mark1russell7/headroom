import { Engine, Store, type Peer, type PeerErrorCode, type PeerRefusal, type Sampler, type TcpEndpoints } from "@headroom/core";
import { captureTelemetry } from "@mark1russell7/rigor-testkit/otel";
import { trace } from "@opentelemetry/api";
import { MeterProvider } from "@opentelemetry/sdk-metrics";
import { SimpleSpanProcessor } from "@opentelemetry/sdk-trace";
import { afterEach, describe, expect, it } from "vitest";
import { EXPECTED_REFUSAL_ATTRIBUTE, PEER_REFUSAL_ATTRIBUTE, PEER_REFUSALS_METRIC } from "./peer-telemetry.ts";
import { resourceProcedures } from "./procedures.ts";
import { startTelemetry } from "./telemetry.ts";

const START = 1_800_000_000_000;
const PORTS = { localPort: 4731, remotePort: 50_123 };

const stops: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  for (const stop of stops.splice(0).reverse()) await stop();
});

const row = (pid: number, startedAt?: number | null): TcpEndpoints => ({
  localAddress: "127.0.0.1",
  localPort: PORTS.remotePort,
  remoteAddress: "127.0.0.1",
  remotePort: PORTS.localPort,
  state: "established",
  pid,
  ...(startedAt === undefined ? {} : { startedAt }),
});

/** This function makes a sampler with one `node` process (12) or none, the rows of a connection and the live start of the process. */
function samplerOf(rows: readonly TcpEndpoints[] | null, live: number | null = START): Sampler {
  return {
    memory: () => ({ totalMb: 28_000, availableMb: 20_000, commitMb: 30_000, commitLimitMb: 80_000, kernelPagedMb: 900, kernelNonpagedMb: 1000 }),
    processes: () => (live === null ? [] : [{ pid: 12, ppid: 1, name: "node", startedAt: live, privateMb: 10, workingMb: 10 }]),
    processStart: (pid) => (pid === 12 && live !== null ? live : undefined),
    ...(rows === null ? {} : { tcpEndpoints: () => [...rows] }),
    close: () => undefined,
  };
}

/** Each reason, with the facts that give it and the error code of the caller. */
const REFUSALS: Readonly<Record<PeerRefusal, { readonly sampler: Sampler; readonly code: PeerErrorCode }>> = {
  "no-row": { sampler: samplerOf([]), code: "NO_CONNECTION" },
  "two-holders": { sampler: samplerOf([row(12), row(13)]), code: "NO_CONNECTION" },
  "ended-during-read": { sampler: samplerOf([row(12, null)]), code: "PEER_GONE" },
  "new-process": { sampler: samplerOf([row(12, START - 60_000)]), code: "PEER_GONE" },
  "ended-before-walk": { sampler: samplerOf([row(12, START)], null), code: "PEER_GONE" },
  "not-supported": { sampler: samplerOf(null), code: "NOT_SUPPORTED" },
};

/** The error kind of each code. */
const KINDS: Readonly<Record<PeerErrorCode, string>> = { NO_CONNECTION: "not-found", PEER_GONE: "conflict", NOT_SUPPORTED: "not-supported" };

/** This function calls `resources.peer` of an engine on the sampler, in a span of its own, as the host does. */
async function callPeer(sampler: Sampler): Promise<Peer> {
  const engine = new Engine({ sampler, store: new Store(":memory:"), sessionsDir: "/nowhere", now: () => START + 60_000 });
  stops.push(() => engine.close());
  engine.tick();
  const procedure = resourceProcedures(engine).find((each) => each.path.join(".") === "resources.peer");
  const handler = procedure?.handler as unknown as (value: unknown, context: unknown) => Promise<Peer>;
  return trace.getTracer("test").startActiveSpan("call", async (span) => {
    try {
      return await handler(PORTS, {});
    } finally {
      span.end();
    }
  });
}

describe("the telemetry of resources.peer", () => {
  it("counts each refusal by its reason, and the span of the call has the reason and the mark of an expected refusal", async () => {
    const capture = captureTelemetry({ sdk: "external" });
    const context = startTelemetry({
      version: "0.0.0-test",
      spanProcessors: [new SimpleSpanProcessor({ exporter: capture.spanExporter })],
      meterProvider: (resource) => new MeterProvider({ resource, readers: [capture.metricReader] }),
      env: {},
    });
    stops.push(() => context.shutdown());
    const words = Object.entries(REFUSALS).map(([reason, { code }]) => ({ [PEER_REFUSAL_ATTRIBUTE]: reason, "error.type": KINDS[code] }));
    for (const [reason, { sampler, code }] of Object.entries(REFUSALS)) await expect(callPeer(sampler), reason).rejects.toMatchObject({ code, reason });
    // A lookup that finds the peer adds nothing.
    await expect(callPeer(samplerOf([row(12, START)]))).resolves.toMatchObject({ pid: 12 });

    const spans = (await capture.spans()).filter((span) => span.name === "call");
    // Only the two reasons of NO_CONNECTION are a usual answer. The other reasons stay errors with no mark.
    const marks = Object.values(REFUSALS).map(({ code }) => (code === "NO_CONNECTION" ? { [EXPECTED_REFUSAL_ATTRIBUTE]: true } : {}));
    expect(marks.filter((mark) => EXPECTED_REFUSAL_ATTRIBUTE in mark)).toHaveLength(2);
    expect(spans.map((span) => span.attributes)).toEqual([...words.map((each, index) => ({ ...each, ...marks[index] })), {}]);
    // The labels are only the reason and the code: no port, no process ID and no mark. Each refusal adds 1.
    const { resourceMetrics } = await capture.metricReader.collect();
    const metric = resourceMetrics.scopeMetrics.flatMap((scope) => scope.metrics).find(({ descriptor }) => descriptor.name === PEER_REFUSALS_METRIC);
    const points = metric?.dataPoints ?? [];
    expect(points.map((point) => point.attributes)).toEqual(words);
    expect(points.map((point) => point.value)).toEqual(words.map(() => 1));
  });
});
