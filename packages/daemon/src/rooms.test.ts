import { Engine, roomTraceFindings, Store, type ReportAnswer, type RoomAnswer, type RoomReport, type RoomSharesView, type RoomState, type RoomTraceView, type Sampler, type ShareChange } from "@headroom/core";
import { captureTelemetry, type TelemetryCapture } from "@mark1russell7/rigor-testkit/otel";
import { trace } from "@opentelemetry/api";
import { LoggerProvider, SimpleLogRecordProcessor } from "@opentelemetry/sdk-logs";
import { MeterProvider } from "@opentelemetry/sdk-metrics";
import { SimpleSpanProcessor } from "@opentelemetry/sdk-trace";
import { afterEach, describe, expect, it } from "vitest";
import { READ_FAILURES_METRIC } from "./read-failures.ts";
import { resourceProcedures } from "./procedures.ts";
import {
  ROOM_BALANCED_ATTRIBUTE,
  ROOM_BOX_METRIC,
  ROOM_CHANGE_ATTRIBUTE,
  ROOM_CHANGE_SPAN,
  ROOM_CHANGES_METRIC,
  ROOM_FREE_METRIC,
  ROOM_LIMIT_METRIC,
  ROOM_MESSAGES_METRIC,
  ROOM_MOVE_AGE_METRIC,
  ROOM_MOVED_EVENT,
  ROOM_ORDER_SPAN,
  ROOM_REFUSED_EVENT,
  ROOM_REPORT_SPAN,
  ROOM_VERDICT_ATTRIBUTE,
  roomMetrics,
} from "./rooms.ts";
import { startTelemetry } from "./telemetry.ts";

// A host and its boxes through their procedures, with the spans, the metrics and the log records of each message.

const sampler: Sampler = {
  memory: () => ({ totalMb: 28_000, availableMb: 20_000, commitMb: 30_000, commitLimitMb: 80_000, kernelPagedMb: 900, kernelNonpagedMb: 700 }),
  processes: () => [],
  close: () => undefined,
};
const NOW = 10_000_000;

const stops: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  for (const stop of stops.splice(0).reverse()) await stop();
});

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

/** A broker with its procedures. Each call goes through the input schema, as in the daemon, in the span of a caller. */
function daemon(): { engine: Engine; call: <T>(path: string, input?: unknown) => Promise<T> } {
  const engine = new Engine({ sampler, store: new Store(":memory:"), now: () => NOW, sessionsDir: "/nowhere" });
  stops.push(() => engine.close());
  const procedures = resourceProcedures(engine);
  return {
    engine,
    call: async <T>(path: string, input: unknown = {}): Promise<T> => {
      const procedure = procedures.find((each) => each.path.join(".") === `resources.${path}`);
      if (procedure === undefined) throw new Error(`no procedure ${path}`);
      const parsed = (procedure.input as unknown as { parse(value: unknown): unknown }).parse(input);
      return trace.getTracer("test").startActiveSpan("caller", async (span) => {
        try {
          return await (procedure.handler as unknown as (value: unknown, context: unknown) => Promise<T>)(parsed, {});
        } finally {
          span.end();
        }
      });
    },
  };
}

/** This function gives the values of one metric at this time. */
async function valuesOf(capture: TelemetryCapture, name: string): Promise<unknown[]> {
  const { resourceMetrics } = await capture.metricReader.collect();
  return resourceMetrics.scopeMetrics.flatMap((scope) => scope.metrics.filter((metric) => metric.descriptor.name === name).flatMap((metric) => metric.dataPoints.map((point) => point.value)));
}

describe("the procedures of the rooms", () => {
  it("moves room from one box to another one over the calls, and tells each step to the telemetry", async () => {
    const capture = capturedContext();
    const host = daemon();
    const gauges = roomMetrics(host.engine, () => NOW + 5000);
    stops.push(() => gauges.stop());
    const boxes = { agents: daemon(), pool: daemon() };
    for (const box of ["agents", "pool"] as const) {
      expect(await host.call<ShareChange>("boxSet", { do: "expect", box, mb: 8000 })).toEqual({ ok: true });
      const report = await boxes[box].call<RoomReport>("roomAttach", { parent: "host", box });
      await exchange(host, boxes[box], report);
      expect((await boxes[box].call<{ room: RoomState }>("room")).room).toMatchObject({ targetMb: 8000, limitMb: 8000 });
    }
    // A pool at half its size, so it has space for the move.
    await host.call("boxSet", { do: "limit", box: "pool", mb: 4000 });
    await exchange(host, boxes.pool, (await boxes.pool.call<{ report: RoomReport }>("roomReport")).report);

    expect(await host.call<ShareChange>("boxMove", { from: "agents", to: "pool", mb: 3000 })).toEqual({ ok: true });
    // The answer of `agents` is lost: the pool reports, and it gets nothing.
    await exchange(host, boxes.pool, (await boxes.pool.call<{ report: RoomReport }>("roomReport")).report);
    expect((await boxes.pool.call<{ room: RoomState }>("room")).room.targetMb).toBe(4000);
    expect(await valuesOf(capture, ROOM_MOVE_AGE_METRIC)).toEqual([5]);

    await exchange(host, boxes.agents, (await boxes.agents.call<{ report: RoomReport }>("roomReport")).report);
    await exchange(host, boxes.pool, (await boxes.pool.call<{ report: RoomReport }>("roomReport")).report);
    expect((await boxes.pool.call<{ room: RoomState }>("room")).room.targetMb).toBe(7000);
    expect(await host.call<RoomSharesView>("boxes")).toMatchObject({ countedMb: 12_000, moves: [] });

    const spans = await capture.spans();
    expect(spans.filter((span) => span.name === ROOM_CHANGE_SPAN)).toHaveLength(4);
    for (const name of [ROOM_ORDER_SPAN, ROOM_REPORT_SPAN]) for (const span of spans.filter((each) => each.name === name)) expect(span.parentSpanContext).toBeDefined();
    const points = await capture.metricPoints();
    expect(points.some((point) => point.name === ROOM_MESSAGES_METRIC && point.attributes[ROOM_VERDICT_ATTRIBUTE] === "settled")).toBe(true);
    expect(points.filter((point) => point.name === ROOM_BOX_METRIC)).toHaveLength(2 * 2);
    expect(points.some((point) => point.name === ROOM_FREE_METRIC)).toBe(true);
    const moved = (await capture.logRecords()).filter((each) => each.eventName === ROOM_MOVED_EVENT);
    expect(moved.map((each) => each.body)).toEqual(["3000 MB moved from agents to pool."]);
    expect(spans.map((span) => span.spanContext().spanId)).toContain(moved[0]?.spanContext?.spanId);
  });

  it("divides the memory by the policy fair, and gives the trace of each daemon", async () => {
    const capture = capturedContext();
    const host = daemon();
    const boxes = { agents: daemon(), pool: daemon() };
    expect(await host.call<ShareChange>("boxPolicy", { policy: "fair", floorMb: 1024 })).toEqual({ ok: true });
    for (const box of ["agents", "pool"] as const) {
      await host.call("boxSet", { do: "expect", box, mb: 8000 });
      await boxes[box].call("roomAttach", { parent: "host", box });
    }
    boxes.pool.engine.request({ holder: "shop", job: "tests", amounts: { memory: 6000 } });
    const round = async (): Promise<void> => {
      for (const box of ["agents", "pool"] as const) await exchange(host, boxes[box], (await boxes[box].call<{ report: RoomReport }>("roomReport")).report);
    };
    await round();
    await round();
    const limits = (await host.call<RoomSharesView>("boxes")).boxes.map((each) => [each.box, each.targetMb]);
    // The wish of the pool goes up to a multiple of 64 MB.
    expect(limits).toEqual([
      ["agents", 1024],
      ["pool", 6016],
    ]);
    expect(await host.call<ShareChange>("boxSet", { do: "limit", box: "pool", mb: 100 })).toEqual({ ok: false, reason: "the policy of the host sets the limits" });

    const view = await host.call<RoomTraceView>("roomTrace");
    const traces = [await boxes.agents.call<RoomTraceView>("roomTrace"), await boxes.pool.call<RoomTraceView>("roomTrace")];
    expect(new Set(view.events.map((event) => event.ev))).toEqual(new Set(["report", "order", "count"]));
    expect(traces.map((trace) => trace.events.some((event) => event.ev === "word" && event.applied))).toEqual([true, true]);
    expect(roomTraceFindings([view], traces)).toEqual([]);
    expect((await host.call<RoomTraceView>("roomTrace", { after: view.next })).events).toEqual([]);

    const balanced = (await capture.spans()).filter((span) => span.name === ROOM_REPORT_SPAN).map((span) => span.attributes[ROOM_BALANCED_ATTRIBUTE]);
    expect(balanced.every((count) => typeof count === "number")).toBe(true);
    const changes = (await capture.metricPoints()).filter((point) => point.name === ROOM_CHANGES_METRIC);
    expect(changes.map((point) => point.attributes[ROOM_CHANGE_ATTRIBUTE])).toEqual(expect.arrayContaining(["policy", "balance"]));
  });

  it("gives a log record and a count for a refused order and for a refused change", async () => {
    const capture = capturedContext();
    const box = daemon();
    const { attach } = await box.call<RoomReport>("roomAttach", { parent: "host", box: "a" });
    const order = (seq: number, name = attach) => box.call<RoomAnswer>("roomApply", { box: "a", attach: name, number: { epoch: 1, seq }, kind: "grow", limitMb: 1000 });
    expect((await order(4)).verdict).toBe("newer");
    expect((await order(3)).verdict).toBe("older");
    expect((await order(9, "an-earlier-life")).verdict).toBe("other");
    await expect(order(-1)).rejects.toThrow();
    expect(await box.call<ShareChange>("boxMove", { from: "x", to: "y", mb: 5 })).toEqual({ ok: false, reason: "no box has the name x" });
    expect((await box.call<ShareChange>("boxMoveCancel", { from: "x" })).ok).toBe(false);

    const records = (await capture.logRecords()).filter((each) => each.eventName === ROOM_REFUSED_EVENT);
    expect(records.map((each) => each.body)).toEqual([
      "The box refused the order 1.3 for a: it applied a newer order before.",
      "The box refused the order 1.9 for a: the order is for another box or an earlier life of the box.",
      "The host refused the change move of x: no box has the name x.",
      "The host refused the change cancel of x: no move takes room from x.",
    ]);
    const points = await capture.metricPoints();
    expect(points.filter((point) => point.name === ROOM_MESSAGES_METRIC).map((point) => point.attributes[ROOM_VERDICT_ATTRIBUTE]).sort()).toEqual(["newer", "older", "other"]);
    expect(points.filter((point) => point.name === ROOM_CHANGES_METRIC)).toHaveLength(2);
    expect((await box.call<{ room: null }>("roomDetach")).room).toBeNull();
  });
});

describe("the gauges of the rooms", () => {
  it("gives the limit of a box in a shrink, nothing for a broker alone, and a failure count for a broken read", async () => {
    const capture = captureTelemetry();
    let room: RoomState | null = null;
    let broken = false;
    const alone: RoomSharesView = { memoryMb: 1000, countedMb: 0, freeMb: 1000, last: null, boxes: [], moves: [] };
    const reader = {
      room: () => {
        if (broken) throw new Error("the store is closed");
        return room;
      },
      rooms: () => alone,
    };
    const gauges = roomMetrics(reader, () => NOW, capture.meterProvider.getMeter("test"));
    expect(await capture.metricPoints()).toEqual([]);
    room = { parent: "host", box: "a", attach: "a-1", number: { epoch: 1, seq: 1 }, targetMb: 1000, limitMb: 3000 };
    expect(await valuesOf(capture, ROOM_LIMIT_METRIC)).toEqual([1000, 3000]);
    broken = true;
    await capture.metricPoints();
    expect((await capture.metricPoints()).some((point) => point.name === READ_FAILURES_METRIC)).toBe(true);
    gauges.stop();
    await capture.shutdown();
  });
});

/** This function takes a report to the host and its order to the box, until the host has no more order. */
async function exchange(host: ReturnType<typeof daemon>, box: ReturnType<typeof daemon>, first: RoomReport): Promise<void> {
  let report = first;
  for (let turn = 0; turn < 5; turn += 1) {
    const { order } = await host.call<ReportAnswer>("boxReport", report);
    if (order === null) return;
    ({ report } = await box.call<RoomAnswer>("roomApply", order));
  }
  throw new Error("the host gives orders without an end");
}
