import type { AutoReapEvent, ReapGate } from "@headroom/core";
import { Engine, Store, type Sampler } from "@headroom/core";
import { captureTelemetry } from "@mark1russell7/rigor-testkit/otel";
import { SpanStatusCode, trace } from "@opentelemetry/api";
import { MeterProvider, MetricReader } from "@opentelemetry/sdk-metrics";
import { SimpleSpanProcessor } from "@opentelemetry/sdk-trace";
import { afterEach, describe, expect, it } from "vitest";
import { resourceProcedures } from "./procedures.ts";
import { AUTO_REAP_METRIC, AUTO_REAP_SPAN, REAP_CASES_METRIC, REAP_GATE_METRIC, reapTelemetry } from "./reap-telemetry.ts";
import { startTelemetry } from "./telemetry.ts";

const T0 = 1_800_000_000_000;
const MATCH: AutoReapEvent["match"] = {
  pid: 27308, created: T0 - 12_600_000, name: "grep.exe", privateMb: 1536, ageMs: 12_600_000, owner: "session:kestrel", session: "kestrel", sessionId: "6f1c-kestrel",
  command: "grep secret-text", aboveSince: T0 - 1_900_000, stdout: "pipe",
};
const GATE: ReapGate = { open: true, firstAt: T0, cases: 4, right: 3, wrong: 0, unread: 0, spanMs: 1, needMs: 1, reason: "ok" };

/** A reader that collects when the test asks. */
class TestReader extends MetricReader {
  protected override async onShutdown(): Promise<void> {}
  protected override async onForceFlush(): Promise<void> {}
}

const stops: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  for (const stop of stops.splice(0).reverse()) await stop();
});

/** This function starts the telemetry of the daemon with a capture of its spans. */
function capture() {
  const made = captureTelemetry({ sdk: "external" });
  const context = startTelemetry({ version: "0.0.0-test", spanProcessors: [new SimpleSpanProcessor({ exporter: made.spanExporter })], env: {} });
  stops.push(() => context.shutdown());
  return made;
}

describe("the telemetry of the automatic reap", () => {
  it("gives a span and a count for each result, and the gate with its cases", async () => {
    const spans = capture();
    const reader = new TestReader();
    const provider = new MeterProvider({ readers: [reader] });
    stops.push(() => provider.shutdown());
    let gate = (): ReapGate => GATE;
    const telemetry = reapTelemetry({ reapGate: () => gate() }, provider.getMeter("test"));
    telemetry.record({ at: T0, match: MATCH, outcome: "stopped", reason: "ok", call: { from: T0, to: T0 + 40 } });
    telemetry.record({ at: T0, match: MATCH, outcome: "failed", reason: "the stop failed: access denied", call: { from: T0, to: T0 } });
    telemetry.record({ at: T0, match: MATCH, outcome: "kept", reason: "a guard", call: null });
    const made = (await spans.spans()).filter((span) => span.name === AUTO_REAP_SPAN);
    expect(made.map((span) => [span.attributes["headroom.reap.outcome"], span.status.code])).toEqual([["stopped", SpanStatusCode.UNSET], ["failed", SpanStatusCode.ERROR], ["kept", SpanStatusCode.UNSET]]);
    expect(made[0]?.attributes).toMatchObject({ "process.pid": 27308, "process.executable.name": "grep.exe", "headroom.reap.private_mb": 1536 });
    // A command line can hold private text, so no span has it.
    expect(JSON.stringify(made.map((span) => span.attributes))).not.toContain("secret-text");
    const read = async (): Promise<Record<string, unknown>> => {
      const { resourceMetrics } = await reader.collect();
      return Object.fromEntries(resourceMetrics.scopeMetrics.flatMap((scope) => scope.metrics.flatMap((metric) => metric.dataPoints.map((point) => [[metric.descriptor.name, ...Object.values(point.attributes)].join(" "), point.value]))));
    };
    const counts = { [`${AUTO_REAP_METRIC} stopped`]: 1, [`${AUTO_REAP_METRIC} failed`]: 1, [`${AUTO_REAP_METRIC} kept`]: 1 };
    const all = { ...counts, [`${REAP_CASES_METRIC} right`]: 3, [`${REAP_CASES_METRIC} wrong`]: 0, [`${REAP_CASES_METRIC} none`]: 0, [REAP_GATE_METRIC]: 1 };
    expect(await read()).toEqual(all);
    // A gate that throws does not stop the read of the other metrics, and the gauges keep their last values.
    gate = () => {
      throw new Error("the store is closed");
    };
    expect(await read()).toEqual(all);
  });

  it("puts the verdict and the gate on the span of the procedure call", async () => {
    const spans = capture();
    const sampler: Sampler = {
      memory: () => ({ totalMb: 32_000, availableMb: 9000, commitMb: 30_000, commitLimitMb: 80_000, kernelPagedMb: 900, kernelNonpagedMb: 1000 }),
      processes: () => [],
      close: () => undefined,
    };
    const store = new Store(":memory:");
    store.saveShadow(T0, [MATCH]);
    const engine = new Engine({ sampler, store, now: () => T0, sessionsDir: "/nowhere" });
    stops.push(() => engine.close());
    const handler = resourceProcedures(engine).find((each) => each.path.join(".") === "resources.reapVerdict")?.handler as unknown as (input: unknown, context: unknown) => Promise<unknown>;
    const result = await trace.getTracer("test").startActiveSpan("call", async (span) => {
      const value = await handler({ pid: 27308, verdict: "wrong", caller: null }, {});
      span.end();
      return value;
    });
    expect(result).toMatchObject({ outcome: "saved", gate: { open: false, wrong: 1 } });
    const call = (await spans.spans()).find((span) => span.name === "call");
    expect(call?.attributes).toEqual({ "process.pid": 27308, "headroom.reap.verdict": "wrong", "headroom.reap.verdict_outcome": "saved", "headroom.reap.gate_open": false });
  });
});
