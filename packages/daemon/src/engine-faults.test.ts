import { captureTelemetry } from "@mark1russell7/rigor-testkit/otel";
import { describe, expect, it } from "vitest";
import { ENGINE_FAULT_EVENT, ENGINE_FAULTS_METRIC, ENGINE_OPERATION_ATTRIBUTE, engineFaults } from "./engine-faults.ts";

describe("the telemetry of the faults of the engine", () => {
  it("counts each fault by its operation, and records the error of the first fault in a row", async () => {
    const capture = captureTelemetry();
    const record = engineFaults(capture.meterProvider.getMeter("test"), capture.loggerProvider.getLogger("test"));
    record({ operation: "reap.replay", error: new TypeError("the store is busy"), repeat: false });
    record({ operation: "reap.replay", error: new TypeError("the store is busy"), repeat: true });
    const points = (await capture.metricPoints()).filter((point) => point.name === ENGINE_FAULTS_METRIC);
    expect(points.map((point) => point.attributes)).toEqual([{ [ENGINE_OPERATION_ATTRIBUTE]: "reap.replay" }]);
    const records = await capture.logRecords();
    expect(records.map((each) => each.eventName)).toEqual([ENGINE_FAULT_EVENT]);
    expect(records[0]?.attributes).toMatchObject({ "exception.type": "TypeError", "exception.message": "the store is busy" });
    await capture.shutdown();
  });
});
