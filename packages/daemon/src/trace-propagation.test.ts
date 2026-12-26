import { spawn, spawnSync } from "node:child_process";
import { createRequire, syncBuiltinESMExports } from "node:module";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { Engine, STORE_NAMESPACE, type Lease, type Sampler } from "@headroom/core";
import { captureTelemetry, type TelemetryCapture } from "@mark1russell7/rigor-testkit/otel";
import { runInIncomingSpan } from "@mark1russell7/otel-ts/incoming-span";
import { SpanKind, trace } from "@opentelemetry/api";
import { SimpleSpanProcessor } from "@opentelemetry/sdk-trace";
import { createProcedureHost, peerHostOptions } from "@procedures/peer";
import { afterEach, describe, expect, it } from "vitest";
import { callerTraceparent, connectTo, jobTraceEnv, type AdmittedLease } from "./client.ts";
import { DEFAULT_PORT, daemonPolicy, daemonRegistry } from "./serve-parts.ts";
import { DeferredStarts, withTraceparent, type DeferredStart } from "./deferred.ts";
import { resourceProcedures } from "./procedures.ts";
import { HOOK_PATH, hookVerdict } from "./hook-face.ts";
import { HOOK_GATE_SPAN, HOOK_RATING_SPAN, JOB_START_SPAN, LEASE_DECISION_SPAN, TracedStore } from "./spans.ts";
import { startTelemetry } from "./telemetry.ts";

const TOKEN = "trace-propagation-test-token";
const TRACEPARENT_FORM = /^00-[0-9a-f]{32}-[0-9a-f]{16}-01$/;

const sampler: Sampler = {
  memory: () => ({ totalMb: 28_000, availableMb: 20_000, commitMb: 30_000, commitLimitMb: 80_000, kernelPagedMb: 900, kernelNonpagedMb: 1000 }),
  processes: () => [],
  close: () => undefined,
};

const stops: (() => void | Promise<void>)[] = [];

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

/** A span of a capture. */
type CapturedSpan = Awaited<ReturnType<TelemetryCapture["spans"]>>[number];

/** This function gives the names of the parent of `span`, of the parent of that parent, and so on to the root. */
function ancestors(spans: readonly CapturedSpan[], span: CapturedSpan | undefined): string[] {
  const byId = new Map(spans.map((each) => [each.spanContext().spanId, each]));
  const names: string[] = [];
  let parent = byId.get(span?.parentSpanContext?.spanId ?? "");
  while (parent !== undefined && names.length < spans.length) {
    names.push(parent.name);
    parent = byId.get(parent.parentSpanContext?.spanId ?? "");
  }
  return names;
}

/** This function starts a host of the lease procedures, with the policy and the store of the daemon. It gives its endpoint. */
async function startHost(): Promise<string> {
  const engine = new Engine({ sampler, store: new TracedStore(":memory:"), sessionsDir: "/nowhere" });
  const base = peerHostOptions(
    {
      id: "headroom-test",
      transports: [{ type: "http", port: DEFAULT_PORT, host: "127.0.0.1", basePath: "/api" }],
      registry: daemonRegistry(resourceProcedures(engine)),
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
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}/api`;
}

/**
 * This function counts the process starts of this process until its stop. It wraps each export of `node:child_process`
 * that starts a process, and the method that each asynchronous start goes through.
 */
function countStarts(): { readonly count: () => number } {
  const childProcess = createRequire(import.meta.url)("node:child_process") as Record<string, unknown> & { ChildProcess: { prototype: { spawn: (...args: unknown[]) => unknown } } };
  let count = 0;
  const restores: (() => void)[] = [];
  for (const name of ["spawnSync", "execSync", "execFileSync"]) {
    const real = childProcess[name] as (...args: unknown[]) => unknown;
    childProcess[name] = (...args: unknown[]) => {
      count++;
      return real(...args);
    };
    restores.push(() => {
      childProcess[name] = real;
    });
  }
  const prototype = childProcess.ChildProcess.prototype;
  const realSpawn = prototype.spawn;
  prototype.spawn = function (this: unknown, ...args: unknown[]) {
    count++;
    return realSpawn.apply(this, args);
  };
  restores.push(() => {
    prototype.spawn = realSpawn;
  });
  syncBuiltinESMExports();
  stops.push(() => {
    for (const restore of restores) restore();
    syncBuiltinESMExports();
  });
  return { count: () => count };
}

describe("the trace of a call to the daemon", () => {
  it("joins the caller, the span of the host, the lease decision, the job start and the write in one trace, with no process start", async () => {
    const capture = capturedContext();
    const endpoint = await startHost();
    // The caller is a session with a span. It gives its trace to the client in TRACEPARENT, as a session or a job does.
    const caller = trace.getTracer("test").startSpan("caller");
    const ids = caller.spanContext();
    caller.end();
    const env = { TRACEPARENT: `00-${ids.traceId}-${ids.spanId}-01` };
    const connection = connectTo({ pid: process.pid, endpoint, token: TOKEN, startedAt: new Date(0).toISOString() }, env);
    const starts = countStarts();
    const lease = await connection.call<AdmittedLease>(["resources", "lease"], { holder: "shop", job: "pnpm test", amounts: { memory: 512 }, ttlMs: 60_000, kind: "test-run" });
    await connection.call<Lease>(["resources", "release"], { id: lease.id, reason: "the job ended" });
    // Each process start leaks kernel memory on Windows. The trace context of a call starts no process.
    expect(starts.count()).toBe(0);
    expect(lease.state).toBe("granted");

    const spans = await capture.spans();
    expect(new Set(spans.map((span) => span.spanContext().traceId))).toEqual(new Set([ids.traceId]));
    const byId = new Map(spans.map((span) => [span.spanContext().spanId, span]));
    const parentOf = (name: string): string | undefined => byId.get(spans.find((span) => span.name === name)?.parentSpanContext?.spanId ?? "")?.name;
    const server = spans.find((span) => span.name === "resources.lease" && span.kind === SpanKind.SERVER);
    const client = spans.find((span) => span.name === "resources.lease" && span.kind === SpanKind.CLIENT);
    expect(client?.parentSpanContext?.spanId).toBe(ids.spanId);
    expect(server?.parentSpanContext?.spanId).toBe(client?.spanContext().spanId);
    const decision = spans.find((span) => span.name === LEASE_DECISION_SPAN);
    expect(decision?.parentSpanContext?.spanId).toBe(server?.spanContext().spanId);
    // h316: the decision span has the head wait in force, and tells that the lease has a kind.
    expect(decision?.attributes).toMatchObject({ "headroom.lease.id": lease.id, "headroom.lease.state": "granted", "headroom.queue.head_wait_ms": 60_000, "headroom.lease.kind_known": true });
    expect(parentOf(JOB_START_SPAN)).toBe(LEASE_DECISION_SPAN);
    expect(parentOf("upsert leases")).toBe(LEASE_DECISION_SPAN);
    expect(spans.find((span) => span.name === "upsert leases")?.attributes).toMatchObject({ "db.system.name": "sqlite", "db.collection.name": "leases" });
    // Under the span of the write, @mark1russell7/sqlite makes a span of the statement, with the name of the store.
    const statement = spans.find((span) => span.name === "INSERT leases");
    expect(statement?.kind).toBe(SpanKind.CLIENT);
    expect(statement?.attributes).toMatchObject({ "db.system.name": "sqlite", "db.namespace": STORE_NAMESPACE, "db.collection.name": "leases" });
    expect(ancestors(spans, statement)).toContain("upsert leases");
    // The job of the lease gets the span of its job start as TRACEPARENT.
    const jobStart = spans.find((span) => span.name === JOB_START_SPAN);
    expect(jobTraceEnv(lease)).toEqual({ TRACEPARENT: `00-${ids.traceId}-${jobStart?.spanContext().spanId}-01` });
  });

  it("gives a statement span to a store that opened before the SDK started, as serve() opens the store", async () => {
    // serve() opens the store before the host starts the SDK. From @mark1russell7/sqlite 0.9.0, a statement that is prepared
    // before the SDK starts gets no span at any time. The store prepares each statement when it runs the statement, so a
    // statement in a span gets its span. A statement that the store keeps from its open fails this test.
    expect(trace.getTracer("test").startSpan("no SDK").isRecording()).toBe(false);
    const store = new TracedStore(":memory:");
    stops.push(() => store.close());
    const capture = capturedContext();
    trace.getTracer("test").startActiveSpan("request", (request) => {
      store.activeLeases();
      request.end();
    });

    const spans = await capture.spans();
    const read = spans.find((span) => span.name === "SELECT leases");
    expect(read?.attributes).toMatchObject({ "db.system.name": "sqlite", "db.namespace": STORE_NAMESPACE, "db.collection.name": "leases" });
    expect(ancestors(spans, read)).toEqual(["request"]);
  });

  it("counts each process start, so a count of 0 is a real count", async () => {
    const starts = countStarts();
    spawnSync(process.execPath, ["-e", ""]);
    await new Promise((resolve) => spawn(process.execPath, ["-e", ""]).on("exit", resolve));
    expect(starts.count()).toBe(2);
  });

  it("gives the calls of a process with no TRACEPARENT one new root, and keeps a valid TRACEPARENT", () => {
    const own = callerTraceparent({});
    expect(own).toMatch(TRACEPARENT_FORM);
    expect(callerTraceparent({ TRACEPARENT: "not a traceparent" })).toBe(own);
    expect(callerTraceparent({ TRACEPARENT: `00-${"0".repeat(32)}-00f067aa0ba902b7-01` })).toBe(own);
    const given = "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01";
    expect(callerTraceparent({ TRACEPARENT: given })).toBe(given);
  });

  it("gives a job no TRACEPARENT when the lease has no valid one", () => {
    const lease = { state: "granted" } as AdmittedLease;
    expect(jobTraceEnv(lease)).toEqual({});
    expect(jobTraceEnv({ ...lease, traceparent: "00-bad" })).toEqual({});
  });
});

describe("the job start of a detached job", () => {
  const START: DeferredStart = { args: ["--", "pnpm", "test"], cwd: "/work", env: { PATH: "/bin", traceparent: "old" }, log: "/work/job.log", waitMs: 60_000 };

  it("starts the client with TRACEPARENT of a job start span below the span of its request", async () => {
    const capture = capturedContext();
    const lease = { id: "lease-1", state: "granted", priority: 0, heartbeatAt: 0, ttlMs: 60_000 } as unknown as Lease;
    const launched: DeferredStart[] = [];
    const queue = new DeferredStarts({
      leases: { get: () => lease, renew: () => lease, release: () => lease, holderRuns: () => null },
      launch: (_id, start) => launched.push(start),
      write: () => undefined,
    });
    const request = trace.getTracer("test").startActiveSpan("request", (span) => {
      queue.add(lease.id, START);
      span.end();
      return span.spanContext();
    });
    const jobStart = (await capture.spans()).find((span) => span.name === JOB_START_SPAN);
    expect(jobStart?.parentSpanContext?.spanId).toBe(request.spanId);
    expect(launched.map((start) => start.env)).toEqual([{ PATH: "/bin", TRACEPARENT: `00-${request.traceId}-${jobStart?.spanContext().spanId}-01` }]);
  });

  it("keeps the environment when no span gives a TRACEPARENT", () => {
    expect(withTraceparent(START.env, undefined)).toBe(START.env);
  });
});

describe("the trace of the hook route", () => {
  const body = JSON.stringify({ session_id: "s1", cwd: "/w", tool_name: "Bash", tool_input: { command: "pnpm install" } });

  it("gives the rating and each gate a child span of the span of the request", async () => {
    const capture = capturedContext();
    const verdict = await runInIncomingSpan(`POST ${HOOK_PATH}`, {}, () =>
      hookVerdict(body, { status: () => null, native: async () => null, links: async () => "the install breaks a link" }),
    );
    expect(verdict.json).toContain("deny");

    const spans = await capture.spans();
    const request = spans.find((span) => span.name === `POST ${HOOK_PATH}`);
    const children = spans.filter((span) => span.parentSpanContext?.spanId === request?.spanContext().spanId);
    expect(children.map((span) => span.name)).toEqual([HOOK_RATING_SPAN, HOOK_GATE_SPAN, HOOK_GATE_SPAN]);
    expect(children.slice(1).map((span) => span.attributes)).toEqual([
      { "headroom.hook.gate": "native-paths", "headroom.hook.refused": false },
      { "headroom.hook.gate": "links", "headroom.hook.refused": true },
    ]);
    expect(new Set(spans.map((span) => span.spanContext().traceId)).size).toBe(1);
  });

  it("marks a gate that throws as an error and lets the command go on", async () => {
    const capture = capturedContext();
    const verdict = await runInIncomingSpan(`POST ${HOOK_PATH}`, {}, () =>
      hookVerdict(body, {
        status: () => null,
        native: () => {
          throw new Error("no disk");
        },
      }),
    );
    expect(verdict.json).not.toContain("deny");
    const gate = (await capture.spans()).find((span) => span.name === HOOK_GATE_SPAN);
    expect(gate?.status.message).toBe("no disk");
    expect(gate?.attributes).toEqual({ "headroom.hook.gate": "native-paths", "error.type": "_OTHER", "exception.message": "no disk" });
  });

  it("starts no span with no active span", async () => {
    const capture = capturedContext();
    await hookVerdict(body, { status: () => null, native: async () => null });
    expect(await capture.spans()).toEqual([]);
  });
});
