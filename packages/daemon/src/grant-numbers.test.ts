import { Engine, GrantGate, Store, type GrantAdmission, type GrantNumberView, type Lease, type Sampler } from "@headroom/core";
import { captureTelemetry, type TelemetryCapture } from "@mark1russell7/rigor-testkit/otel";
import { trace } from "@opentelemetry/api";
import { LoggerProvider, SimpleLogRecordProcessor } from "@opentelemetry/sdk-logs";
import { MeterProvider } from "@opentelemetry/sdk-metrics";
import { SimpleSpanProcessor } from "@opentelemetry/sdk-trace";
import type { AnyProcedure } from "@procedures/client";
import { afterEach, describe, expect, it } from "vitest";
import {
  GRANT_BEFORE_ATTRIBUTE,
  GRANT_EPOCH_METRIC,
  GRANT_MESSAGES_METRIC,
  GRANT_NEW_STORE_EVENT,
  GRANT_NUMBER_ATTRIBUTE,
  GRANT_REFUSED_EVENT,
  GRANT_SEQUENCE_METRIC,
  GRANT_SOURCE_ATTRIBUTE,
  GRANT_STORE_ATTRIBUTE,
  GRANT_VERDICT_ATTRIBUTE,
  grantNumberMetrics,
  recordAdmission,
  recordStoreStart,
  STORE_START_ATTRIBUTE,
  STORE_START_EVENT,
  STORE_STARTS_METRIC,
} from "./grant-numbers.ts";
import { resourceProcedures } from "./procedures.ts";
import { GRANT_ADMISSION_SPAN, LEASE_DECISION_SPAN } from "./spans.ts";
import { startTelemetry } from "./telemetry.ts";

// The numbers of the decisions as procedures, with their spans, metrics and log records. A box refuses a message with an
// older number, and the refusal is a count and a log record in the trace of its call.

const sampler: Sampler = {
  memory: () => ({ totalMb: 28_000, availableMb: 12_000, commitMb: 30_000, commitLimitMb: 80_000, kernelPagedMb: 900, kernelNonpagedMb: 700 }),
  processes: () => [],
  close: () => undefined,
};

const stops: (() => void | Promise<void>)[] = [];

afterEach(async () => {
  for (const stop of stops.splice(0).reverse()) await stop();
});

/** This function starts the context of the daemon with the span, metric and log exporters of a capture. */
function capturedContext(): TelemetryCapture {
  const capture = captureTelemetry({ sdk: "external" });
  const context = startTelemetry({
    version: "0.0.0-test",
    spanProcessors: [new SimpleSpanProcessor({ exporter: capture.spanExporter })],
    meterProvider: (resource) => new MeterProvider({ resource, readers: [capture.metricReader] }),
    loggerProvider: (resource) => new LoggerProvider({ resource, processors: [new SimpleLogRecordProcessor({ exporter: capture.logExporter })] }),
    env: {},
  });
  stops.push(() => context.shutdown());
  return capture;
}

/** This function calls a procedure through its schema, as the daemon does with the body of a request, in the span of a caller. */
async function call<T>(procedures: readonly AnyProcedure[], path: string, input: unknown): Promise<T> {
  const procedure = procedures.find((each) => each.path.join(".") === path);
  if (procedure === undefined) throw new Error(`no procedure ${path}`);
  const parsed = (procedure.input as unknown as { parse(value: unknown): unknown }).parse(input);
  return trace.getTracer("test").startActiveSpan("caller", async (span) => {
    try {
      return (await (procedure.handler as unknown as (value: unknown, context: unknown) => Promise<T>)(parsed, {})) as T;
    } finally {
      span.end();
    }
  });
}

/** This function gives an engine on a new store, and closes it after the test. */
function engineOn(store: Store): Engine {
  const engine = new Engine({ sampler, store, now: () => 10_000_000, sessionsDir: "/nowhere" });
  stops.push(() => engine.close());
  return engine;
}

describe("the procedures of the numbers", () => {
  it("gives the epoch and the number of the last decision, and the number of each lease, in the decision span", async () => {
    const capture = capturedContext();
    const engine = engineOn(new Store(":memory:"));
    const procedures = resourceProcedures(engine);
    const numberMetrics = grantNumberMetrics(() => engine.grantNumber());
    stops.push(() => numberMetrics.stop());
    expect(await call<GrantNumberView>(procedures, "resources.grantNumber", {})).toEqual({ epoch: 1, last: null, store: expect.any(String) as string, storeStart: "new" });
    const lease = await call<Lease>(procedures, "resources.lease", { holder: "a", job: "test", amounts: { memory: 500 } });
    expect(lease.state).toBe("granted");
    expect(lease.number).toEqual({ epoch: 1, seq: 2 });
    expect(await call<GrantNumberView>(procedures, "resources.grantNumber", {})).toEqual({ epoch: 1, last: { epoch: 1, seq: 2 }, store: expect.any(String) as string, storeStart: "new" });
    const decision = (await capture.spans()).find((span) => span.name === LEASE_DECISION_SPAN);
    expect(decision?.attributes[GRANT_NUMBER_ATTRIBUTE]).toBe("1.2");
    const points = await capture.metricPoints();
    expect(points.filter((point) => point.name === GRANT_EPOCH_METRIC || point.name === GRANT_SEQUENCE_METRIC).map((point) => point.name).sort()).toEqual([GRANT_EPOCH_METRIC, GRANT_SEQUENCE_METRIC]);
  });

  it("applies a newer number, does not apply a copy, and refuses an older number with a span, a count and a log record", async () => {
    const capture = capturedContext();
    const engine = engineOn(new Store(":memory:"));
    const procedures = resourceProcedures(engine);
    const admit = (epoch: number, seq: number) => call<GrantAdmission>(procedures, "resources.admitGrant", { source: "rack", epoch, seq });
    expect((await admit(2, 5)).verdict).toBe("newer");
    expect(await admit(2, 5)).toMatchObject({ verdict: "same", applied: false });
    expect(await admit(1, 9)).toEqual({ source: "rack", number: { epoch: 1, seq: 9 }, verdict: "older", applied: false, before: { epoch: 2, seq: 5 }, newStore: false });
    expect((await admit(3, 1)).applied).toBe(true);
    await expect(admit(-1, 0)).rejects.toThrow();

    const spans = (await capture.spans()).filter((span) => span.name === GRANT_ADMISSION_SPAN);
    expect(spans.map((span) => span.attributes[GRANT_VERDICT_ATTRIBUTE])).toEqual(["newer", "same", "older", "newer"]);
    expect(spans[2]?.attributes).toMatchObject({ [GRANT_SOURCE_ATTRIBUTE]: "rack", [GRANT_NUMBER_ATTRIBUTE]: "1.9", [GRANT_BEFORE_ATTRIBUTE]: "2.5" });

    const counts = (await capture.metricPoints()).filter((point) => point.name === GRANT_MESSAGES_METRIC).map((point) => point.attributes[GRANT_VERDICT_ATTRIBUTE]);
    expect(counts.sort()).toEqual(["newer", "older", "same"]);

    const records = await capture.logRecords();
    expect(records.map((record) => record.eventName)).toEqual([GRANT_REFUSED_EVENT]);
    const refused = records[0];
    expect(refused?.attributes).toMatchObject({ [GRANT_VERDICT_ATTRIBUTE]: "older", [GRANT_NUMBER_ATTRIBUTE]: "1.9" });
    // The log record is in the trace of the span of its admission.
    expect(refused?.spanContext?.spanId).toBe(spans[2]?.spanContext().spanId);
    expect(refused?.spanContext?.traceId).toBe(spans[2]?.spanContext().traceId);
  });

  it("keeps the gate of the box and raises the epoch across a restart of the engine", async () => {
    const store = new Store(":memory:");
    const first = new Engine({ sampler, store, now: () => 10_000_000, sessionsDir: "/nowhere" });
    expect(first.admitGrant("rack", { epoch: 4, seq: 2 }).applied).toBe(true);
    const lease = first.request({ holder: "a", job: "test", amounts: { memory: 500 } });
    // A second engine on the same store is a restart of the daemon.
    const second = engineOn(store);
    expect(second.grantNumber().epoch).toBe(2);
    expect(second.admitGrant("rack", { epoch: 4, seq: 1 }).verdict).toBe("older");
    expect(second.grantSources()).toEqual([{ source: "rack", number: { epoch: 4, seq: 2 }, pastStores: [] }]);
    const later = second.request({ holder: "b", job: "build", amounts: { memory: 500 } });
    expect(later.number?.epoch).toBe(2);
    expect(second.grantNumber().last?.epoch).toBe(2);
    expect(lease.number?.epoch).toBe(1);
  });
});

describe("the store of a source and of this daemon", () => {
  it("gives a log record for the first message of a new store, and names the store in the attributes", async () => {
    const capture = captureTelemetry();
    const gate = new GrantGate();
    gate.admit("rack", { epoch: 9, seq: 1, store: "a" });
    const admission = gate.admit("rack", { epoch: 1, seq: 1, store: "b" });
    recordAdmission(admission, capture.meterProvider.getMeter("test"), capture.loggerProvider.getLogger("test"));
    const records = await capture.logRecords();
    expect(records.map((record) => record.eventName)).toEqual([GRANT_NEW_STORE_EVENT]);
    expect(records[0]?.attributes).toMatchObject({ [GRANT_STORE_ATTRIBUTE]: "b", [GRANT_VERDICT_ATTRIBUTE]: "newer", [GRANT_BEFORE_ATTRIBUTE]: "9.1" });
    await capture.shutdown();
  });

  it("counts each start of the daemon by its store, and gives a log record for a new and a restored store", async () => {
    const capture = captureTelemetry();
    const view = (storeStart: "kept" | "new" | "restored"): GrantNumberView => ({ epoch: 1, last: null, store: "a", storeStart });
    for (const start of ["kept", "new", "restored"] as const) recordStoreStart(view(start), capture.meterProvider.getMeter("test"), capture.loggerProvider.getLogger("test"));
    const points = (await capture.metricPoints()).filter((point) => point.name === STORE_STARTS_METRIC);
    expect(points.map((point) => point.attributes[STORE_START_ATTRIBUTE]).sort()).toEqual(["kept", "new", "restored"]);
    expect((await capture.logRecords()).map((record) => [record.eventName, record.severityText])).toEqual([[STORE_START_EVENT, "INFO"], [STORE_START_EVENT, "WARN"]]);
    await capture.shutdown();
  });
});

describe("the metrics of the numbers", () => {
  it("observes the epoch and the sequence of this epoch, 0 for a restored number of an older epoch, and stops", async () => {
    const capture = captureTelemetry();
    let view: GrantNumberView = { epoch: 3, last: { epoch: 2, seq: 40 } };
    const metrics = grantNumberMetrics(() => view, capture.meterProvider.getMeter("test"));
    const values = async (): Promise<number[]> => {
      const { resourceMetrics } = await capture.metricReader.collect();
      return resourceMetrics.scopeMetrics.flatMap((scope) => scope.metrics.map((metric) => metric.dataPoints[0]?.value as number));
    };
    expect(await values()).toEqual([3, 0]);
    view = { epoch: 3, last: { epoch: 3, seq: 7 } };
    expect(await values()).toEqual([3, 7]);
    metrics.stop();
    await capture.shutdown();
  });
});
