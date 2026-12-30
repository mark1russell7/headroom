import { RUN_REPORT_VERSION, type RunReport } from "@headroom/core";
import { captureTelemetry } from "@mark1russell7/rigor-testkit/otel";
import type { JobCall } from "@procedures/client";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { startLeasedCall } from "./telemetry.ts";

const REPORT: RunReport = { version: RUN_REPORT_VERSION, outcome: "ran", exitCode: 0, lease: "l1", reason: null, kind: "test", rung: "job", runs: 3, predictedMb: 1100, predictedLowMb: 400, predictedHighMb: 900, leaseMb: 1100, peakMb: 800, waitMs: 5, stop: null };
const CALL = { procedure: "vitest.run", kind: "test", input: {} } as unknown as JobCall;

const capture = captureTelemetry();
let unregister: () => void = () => undefined;
beforeAll(() => {
  unregister = capture.register();
});
beforeEach(async () => {
  await capture.reset();
});
afterAll(async () => {
  unregister();
  await capture.shutdown();
});

/** This function ends a call with a report, and gives the attributes of its span. */
async function attributesOf(report: RunReport): Promise<Readonly<Record<string, unknown>>> {
  startLeasedCall(CALL).end({ outcome: "ran", report });
  return (await capture.spans()).at(-1)?.attributes ?? {};
}

describe("the span of a call under a lease", () => {
  it("has the prediction with the low and the high end of its interval", async () => {
    expect(await attributesOf(REPORT)).toMatchObject({
      "headroom.memory.suggested_mb": 1100,
      "headroom.memory.interval_low_mb": 400,
      "headroom.memory.interval_high_mb": 900,
      "headroom.lease.peak_mb": 800,
    });
  });

  it("has no interval when the run had no prediction", async () => {
    const attributes = await attributesOf({ ...REPORT, predictedMb: null, predictedLowMb: null, predictedHighMb: null });
    expect(Object.keys(attributes).filter((name) => /interval|suggested/.test(name))).toEqual([]);
  });
});
