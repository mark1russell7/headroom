import { Engine, Store, type InnerStop, type Lease, type Sampler } from "@headroom/core";
import { captureTelemetry } from "@mark1russell7/rigor-testkit/otel";
import { SpanStatusCode, trace } from "@opentelemetry/api";
import { MeterProvider, MetricReader } from "@opentelemetry/sdk-metrics";
import { SimpleSpanProcessor } from "@opentelemetry/sdk-trace";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  INNER_STOP_OUTCOME_ATTRIBUTE,
  INNER_STOP_SPAN,
  INNER_STOPPED_PROCESSES_METRIC,
  INNER_STOPS_METRIC,
  innerStopTelemetry,
  innerStopText,
  LEASELESS_MEMORY_METRIC,
  LEASELESS_PROCESSES_METRIC,
} from "./inner-stop-telemetry.ts";
import { resourceProcedures } from "./procedures.ts";
import { startTelemetry } from "./telemetry.ts";

const stops: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const stop of stops.splice(0).reverse()) await stop();
});

/** A reader that collects when the test asks. */
class TestReader extends MetricReader {
  protected override async onShutdown(): Promise<void> {}
  protected override async onForceFlush(): Promise<void> {}
}

/** This function gives the value of each point, by the metric and its attributes. */
async function collect(reader: TestReader): Promise<Record<string, number>> {
  const { resourceMetrics } = await reader.collect();
  const values: Record<string, number> = {};
  for (const scope of resourceMetrics.scopeMetrics) {
    for (const metric of scope.metrics) for (const point of metric.dataPoints) values[[metric.descriptor.name, ...Object.values(point.attributes)].join(" ")] = point.value as number;
  }
  return values;
}

const OUTER = 920_001;
const INNER = 920_002;
const CHILD = 920_003;
const START = 1_800_000_000_000;

/** This function makes an engine with the telemetry, on a computer with an outer job and an inner job of two processes. */
function engineWith(treeFails = false) {
  const capture = captureTelemetry({ sdk: "external" });
  const context = startTelemetry({ version: "0.0.0-test", spanProcessors: [new SimpleSpanProcessor({ exporter: capture.spanExporter })], env: {} });
  stops.push(() => context.shutdown());
  const reader = new TestReader();
  const provider = new MeterProvider({ readers: [reader] });
  stops.push(() => provider.shutdown());
  const clock = { now: START };
  const process_ = (pid: number, ppid: number, privateMb: number) => ({ pid, ppid, name: "node", privateMb, workingMb: privateMb, startedAt: START - 1000 });
  let processes = [process_(OUTER, 1, 40), process_(INNER, OUTER, 30), process_(CHILD, INNER, 200)];
  vi.spyOn(process, "kill").mockImplementation((pid) => {
    if (processes.some((each) => each.pid === pid)) return true;
    throw Object.assign(new Error("no such process"), { code: "ESRCH" });
  });
  const sampler: Sampler = {
    memory: () => ({ totalMb: 28_000, availableMb: 20_000, commitMb: 30_000, commitLimitMb: 80_000, kernelPagedMb: 900, kernelNonpagedMb: 1000 }),
    processes: () => processes,
    processTree: () => {
      if (treeFails) throw new Error("no read");
      return processes;
    },
    close: () => undefined,
  };
  const engine = new Engine({ sampler, store: new Store(":memory:"), now: () => clock.now, sessionsDir: "/nowhere", stopProcess: (pid) => void (processes = processes.filter((each) => each.pid !== pid)) });
  stops.push(() => engine.close());
  const telemetry = innerStopTelemetry(() => engine.leaseless(), provider.getMeter("test"));
  stops.push(() => telemetry.stop());
  engine.onInnerStop(telemetry.record);
  const ask = (job: string, pid: number, parent?: string): Lease =>
    engine.request({ holder: "worker-24", job, amounts: { memory: 300 }, ttlMs: 600_000, pid, ...(parent === undefined ? {} : { parent }) });
  const outer = ask("claude", OUTER);
  const inner = ask("vitest related", INNER, outer.id);
  engine.tick();
  return { clock, engine, capture, reader, outer, inner, end: (pid: number) => (processes = processes.filter((each) => each.pid !== pid)) };
}

describe("the telemetry of the stop of inner jobs", () => {
  it("gives a span in the trace of the release, and counts the stop, its processes and the processes with no lease", async () => {
    const { clock, engine, capture, reader, outer, inner } = engineWith();
    const release = resourceProcedures(engine).find((each) => each.path.join(".") === "resources.release");
    await trace.getTracer("test").startActiveSpan("caller", async (span) => {
      await (release?.handler as unknown as (input: unknown, context: unknown) => Promise<Lease>)({ id: outer.id, reason: "released by hand" }, {});
      span.end();
    });
    const spans = await capture.spans();
    const caller = spans.find((span) => span.name === "caller");
    const stop = spans.filter((span) => span.name === INNER_STOP_SPAN);
    expect(stop).toHaveLength(1);
    expect(stop[0]?.attributes).toEqual({
      "headroom.lease.id": inner.id,
      "headroom.lease.parent": outer.id,
      [INNER_STOP_OUTCOME_ATTRIBUTE]: "stopped",
      "headroom.lease.inner.stop.processes": 2,
      "headroom.lease.inner.stop.missed": 0,
    });
    expect(stop[0]?.spanContext().traceId).toBe(caller?.spanContext().traceId);
    // The outer job itself runs on after the hand release of its lease.
    clock.now += 10_000;
    engine.tick();
    expect(await collect(reader)).toEqual({ [`${INNER_STOPS_METRIC} stopped`]: 1, [INNER_STOPPED_PROCESSES_METRIC]: 2, [LEASELESS_PROCESSES_METRIC]: 1, [LEASELESS_MEMORY_METRIC]: 40 });
    const status = resourceProcedures(engine).find((each) => each.path.join(".") === "resources.status");
    expect(await (status?.handler as unknown as (input: unknown, context: unknown) => Promise<unknown>)({}, {})).toMatchObject({ leaseless: { processes: 1, mb: 40, jobs: [{ lease: outer.id }] } });
  });

  it("starts a trace of its own for a stop in a tick, with the status error for a failed stop", async () => {
    const { clock, engine, capture, reader, end } = engineWith(true);
    end(OUTER);
    clock.now += 10_000;
    engine.tick();
    const stop = (await capture.spans()).filter((span) => span.name === INNER_STOP_SPAN);
    expect(stop.map((span) => [span.parentSpanContext, span.status])).toEqual([[undefined, { code: SpanStatusCode.ERROR, message: "no read" }]]);
    expect(stop.map((span) => span.attributes["error.type"])).toEqual(["system-call"]);
    expect(await collect(reader)).toMatchObject({ [`${INNER_STOPS_METRIC} failed`]: 1 });
  });
});

describe("the line of the log for the stop of an inner job", () => {
  const event = (more: Partial<InnerStop>): InnerStop => ({ at: 0, until: 0, lease: { id: "4a4f", job: "vitest related", holder: "worker-24" } as Lease, outcome: "stopped", pids: [1, 2], missed: [], ...more });

  it("tells what the stop did for each outcome, and is absent for a job with no process", () => {
    expect(innerStopText(event({}))).toBe("The outer lease ended, so headroom stopped 2 processes of the inner job vitest related of worker-24 (lease 4a4f).");
    expect(innerStopText(event({ outcome: "partial", pids: [1], missed: [{ pid: 2, name: "sh", reason: "access is denied" }] }))).toBe(
      "The outer lease ended, so headroom stopped 1 process of the inner job vitest related of worker-24 (lease 4a4f). Not stopped: sh (2, access is denied).",
    );
    expect(innerStopText(event({ outcome: "kept", pids: [] }))).toMatch(/^The outer lease ended\. Nothing of the inner job vitest related/);
    expect(innerStopText(event({ outcome: "failed", pids: [], error: "no read" }))).toMatch(/failed: no read\.$/);
    expect(innerStopText(event({ outcome: "gone", pids: [] }))).toBeNull();
  });
});
