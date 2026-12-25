import { Engine, Store, type ProcessInfo, type SafeStopRecord, type Sampler } from "@headroom/core";
import { captureTelemetry, type TelemetryCapture } from "@mark1russell7/rigor-testkit/otel";
import { SpanStatusCode, trace } from "@opentelemetry/api";
import { MeterProvider, MetricReader } from "@opentelemetry/sdk-metrics";
import { SimpleSpanProcessor } from "@opentelemetry/sdk-trace";
import { afterEach, describe, expect, it } from "vitest";
import { resourceProcedures } from "./procedures.ts";
import { SAFE_STOP_DECISION_SPAN, SAFE_STOP_DECISIONS_METRIC, SAFE_STOP_LIST_METRIC, SAFE_STOP_LIST_SPAN, SAFE_STOP_OUTCOMES_METRIC, SAFE_STOP_SPAN, safeStopListTelemetry, safeStopTelemetry } from "./safe-stop-telemetry.ts";
import { startTelemetry } from "./telemetry.ts";

const stops: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  for (const stop of stops.splice(0).reverse()) await stop();
});

/** A reader that collects when the test asks. */
class TestReader extends MetricReader {
  protected override async onShutdown(): Promise<void> {}
  protected override async onForceFlush(): Promise<void> {}
}

/** This function gives the sums of the two counters, by the metric and its last attribute. */
async function collect(reader: TestReader): Promise<Record<string, number>> {
  const { resourceMetrics } = await reader.collect();
  const values: Record<string, number> = {};
  for (const scope of resourceMetrics.scopeMetrics) {
    for (const metric of scope.metrics) for (const point of metric.dataPoints) values[`${metric.descriptor.name} ${Object.values(point.attributes).join(" ")}`] = point.value as number;
  }
  return values;
}

/** This function makes an engine with the telemetry on a computer with one Settings app and a full commit. */
function engineWith(stopProcess: (pid: number) => void) {
  const capture: TelemetryCapture = captureTelemetry({ sdk: "external" });
  const context = startTelemetry({ version: "0.0.0-test", spanProcessors: [new SimpleSpanProcessor({ exporter: capture.spanExporter })], env: {} });
  stops.push(() => context.shutdown());
  const reader = new TestReader();
  const provider = new MeterProvider({ readers: [reader] });
  stops.push(() => provider.shutdown());
  let now = 1_800_000_000_000;
  let handles = 1500;
  const app = (): ProcessInfo => ({ pid: 9120, ppid: 800, name: "SystemSettings.exe", privateMb: 60, workingMb: 60, startedAt: 1_799_000_000_000, handles });
  const sampler: Sampler = {
    memory: () => ({ totalMb: 32_000, availableMb: 9000, commitMb: 79_991, commitLimitMb: 80_000, kernelPagedMb: 900, kernelNonpagedMb: 1000 }),
    processes: () => [app()],
    processStart: () => app().startedAt,
    close: () => undefined,
  };
  const engine = new Engine({ sampler, store: new Store(":memory:"), now: () => now, sessionsDir: "/nowhere", stopProcess });
  stops.push(() => engine.close());
  engine.onSafeStop(safeStopTelemetry(provider.getMeter("test")));
  engine.onSafeStopList(safeStopListTelemetry(provider.getMeter("test")));
  const read = (count: number): void => {
    now += 10_000;
    handles = count;
    engine.tick();
  };
  return { engine, capture, reader, read };
}

describe("the telemetry of the safe stop", () => {
  it("gives a trace for each new decision, with a child span for the stop, and counts them", async () => {
    const { engine, capture, reader, read } = engineWith(() => undefined);
    for (const count of [1500, 1500, 8_500_000, 8_500_000]) read(count);
    const spans = (await capture.spans()).filter((span) => span.name === SAFE_STOP_DECISION_SPAN || span.name === SAFE_STOP_SPAN);
    const decisions = spans.filter((span) => span.name === SAFE_STOP_DECISION_SPAN);
    // The repeated decisions give no span.
    expect(decisions.map((span) => span.attributes["headroom.safe_stop.basis"])).toEqual(["handles", "all"]);
    expect(decisions[1]?.attributes).toMatchObject({
      "process.pid": 9120,
      "process.executable.name": "SystemSettings.exe",
      "headroom.safe_stop.action": "stop",
      "headroom.safe_stop.handles": 8_500_000,
      "headroom.safe_stop.free_commit_mb": 9,
      "headroom.safe_stop.outcome": "stopped",
    });
    const calls = spans.filter((span) => span.name === SAFE_STOP_SPAN);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.parentSpanContext?.spanId).toBe(decisions[1]?.spanContext().spanId);
    // Each decision is the root of a trace of its own.
    expect(decisions.map((span) => span.parentSpanContext)).toEqual([undefined, undefined]);
    expect(await collect(reader)).toEqual({
      [`${SAFE_STOP_DECISIONS_METRIC} keep handles`]: 1,
      [`${SAFE_STOP_DECISIONS_METRIC} stop all`]: 1,
      [`${SAFE_STOP_OUTCOMES_METRIC} stopped`]: 1,
    });
    // The procedure gives the same record.
    const procedure = resourceProcedures(engine).find((each) => each.path.join(".") === "resources.safeStops");
    const records = await (procedure?.handler as unknown as (input: unknown, context: unknown) => Promise<SafeStopRecord[]>)({}, {});
    expect(records).toMatchObject([{ image: "SystemSettings.exe", pid: 9120, outcome: "stopped", freeCommitMb: 9 }]);
  });

  it("gives a span and a count for each change of the list and for each refusal, in the trace of the call", async () => {
    const { engine, capture, reader } = engineWith(() => undefined);
    const set = resourceProcedures(engine).find((each) => each.path.join(".") === "config.set")?.handler as unknown as (input: unknown, context: unknown) => Promise<unknown>;
    await trace.getTracer("test").startActiveSpan("the call", async (call) => {
      await expect(set({ safeStopImages: ["Widgets.exe"], by: "shop", ask: "absent" }, {})).rejects.toMatchObject({ code: "SAFE_STOP_ASK_REQUIRED" });
      await set({ safeStopImages: [], by: "shop" }, {});
      call.end();
    });
    const spans = await capture.spans();
    const changes = spans.filter((span) => span.name === SAFE_STOP_LIST_SPAN);
    expect(changes.map((span) => [span.attributes["headroom.safe_stop.list.result"], span.status.code])).toEqual([["refused", SpanStatusCode.ERROR], ["kept", SpanStatusCode.UNSET]]);
    expect(changes.map((span) => span.attributes["error.type"])).toEqual(["refused", undefined]);
    expect(changes[0]?.attributes).toMatchObject({ "headroom.safe_stop.list.by": "shop", "headroom.safe_stop.list.ask": "absent", "headroom.safe_stop.list.added": ["Widgets.exe"] });
    const parent = spans.find((span) => span.name === "the call")?.spanContext().spanId;
    expect(parent).toBeDefined();
    expect(changes.map((span) => span.parentSpanContext?.spanId)).toEqual([parent, parent]);
    expect(await collect(reader)).toEqual({ [`${SAFE_STOP_LIST_METRIC} refused`]: 1, [`${SAFE_STOP_LIST_METRIC} kept`]: 1 });
  });

  it("gives the status error to the spans of a failed stop", async () => {
    const { capture, reader, read } = engineWith(() => {
      throw new Error("access denied");
    });
    read(8_500_000);
    const spans = (await capture.spans()).filter((span) => span.name === SAFE_STOP_DECISION_SPAN || span.name === SAFE_STOP_SPAN);
    expect(spans.map((span) => span.status.code)).toEqual([SpanStatusCode.ERROR, SpanStatusCode.ERROR]);
    expect(spans.map((span) => span.attributes["error.type"])).toEqual(["system-call", "system-call"]);
    expect(await collect(reader)).toMatchObject({ [`${SAFE_STOP_OUTCOMES_METRIC} failed`]: 1 });
  });
});
