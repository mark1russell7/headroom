import type { ReapResult } from "@headroom/core";
import { captureTelemetry } from "@mark1russell7/rigor-testkit/otel";
import { trace } from "@opentelemetry/api";
import { LoggerProvider, SimpleLogRecordProcessor } from "@opentelemetry/sdk-logs";
import { MeterProvider } from "@opentelemetry/sdk-metrics";
import { SimpleSpanProcessor } from "@opentelemetry/sdk-trace";
import { afterEach, describe, expect, it } from "vitest";
import { REAP_FAILED_EVENT, REAP_KEPT_ATTRIBUTE, REAP_OUTCOME_ATTRIBUTE, REAP_REQUESTS_METRIC, recordReap } from "./reap-telemetry.ts";
import { startTelemetry } from "./telemetry.ts";

const stops: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const stop of stops.splice(0)) await stop();
});

describe("the telemetry of headroom reap", () => {
  it("counts each request by its outcome and its class, in the span of the call, and records a failed stop", async () => {
    const capture = captureTelemetry({ sdk: "external" });
    const context = startTelemetry({
      version: "0.0.0-test",
      spanProcessors: [new SimpleSpanProcessor({ exporter: capture.spanExporter })],
      meterProvider: (resource) => new MeterProvider({ resource, readers: [capture.metricReader] }),
      loggerProvider: (resource) => new LoggerProvider({ resource, processors: [new SimpleLogRecordProcessor({ exporter: capture.logExporter })] }),
      env: {},
    });
    stops.push(() => context.shutdown());
    const results: ReapResult[] = [
      { pid: 7, outcome: "kept", process: null, message: "kept", notice: null, kept: { class: "user-app", reason: "it is a program of OneDrive, a known user app" } },
      { pid: 8, outcome: "failed", process: null, message: "The stop of grep.exe (pid 8) failed: access denied", notice: null },
    ];
    for (const result of results) {
      trace.getTracer("test").startActiveSpan("call", (span) => {
        recordReap(result);
        span.end();
      });
    }
    const points = (await capture.metricPoints()).filter((point) => point.name === REAP_REQUESTS_METRIC).map((point) => point.attributes);
    expect(points).toEqual([{ [REAP_OUTCOME_ATTRIBUTE]: "kept", [REAP_KEPT_ATTRIBUTE]: "user-app" }, { [REAP_OUTCOME_ATTRIBUTE]: "failed" }]);
    const spans = await capture.spans();
    expect(spans.map((span) => span.attributes["process.pid"])).toEqual([7, 8]);
    const records = await capture.logRecords();
    expect(records.map((record) => record.eventName)).toEqual([REAP_FAILED_EVENT]);
    expect(records[0]?.spanContext?.spanId).toBe(spans[1]?.spanContext().spanId);
  });
});
