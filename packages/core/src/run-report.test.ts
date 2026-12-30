import { seedOf } from "@mark1russell7/rigor-generators";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { parseRunReport, RUN_OUTCOMES, RUN_REPORT_VERSION, RUN_STOPS, type RunReport } from "./run-report.ts";

const seed = seedOf("@headroom/core run report");
const orNull = <T>(each: fc.Arbitrary<T>): fc.Arbitrary<T | null> => fc.option(each, { nil: null });
const amount = orNull(fc.nat());
// The texts of a run have no space at their ends, and a run writes `null` for no text.
const text = orNull(fc.string().map((each) => each.trim()).filter((each) => each !== ""));

const reports: fc.Arbitrary<RunReport> = fc.record({
  version: fc.constant(RUN_REPORT_VERSION),
  outcome: fc.constantFrom(...RUN_OUTCOMES),
  exitCode: fc.nat(255),
  lease: orNull(fc.uuid()),
  reason: text,
  kind: text,
  rung: text,
  runs: amount,
  predictedMb: amount,
  predictedLowMb: amount,
  predictedHighMb: amount,
  leaseMb: amount,
  peakMb: amount,
  waitMs: amount,
  stop: orNull(fc.constantFrom(...RUN_STOPS)),
});

describe("parseRunReport", () => {
  it("reads each report that a run writes", () => {
    fc.assert(
      fc.property(reports, (report) => {
        expect(parseRunReport(JSON.stringify(report))).toEqual(report);
      }),
      { seed },
    );
  });

  it.each([
    ["a text that is not JSON", "{"],
    ["a list", "[]"],
    ["another version", JSON.stringify({ version: 2, outcome: "ran", exitCode: 0 })],
    ["an outcome that does not exist", JSON.stringify({ version: 1, outcome: "done", exitCode: 0 })],
    ["no exit code", JSON.stringify({ version: 1, outcome: "ran" })],
  ])("gives null for %s", (_name, text) => {
    expect(parseRunReport(text)).toBeNull();
  });

  it("gives no value for a field of a wrong type", () => {
    const text = JSON.stringify({ version: 1, outcome: "ran", exitCode: 0, peakMb: "9", stop: "x" });
    expect(parseRunReport(text)).toMatchObject({ peakMb: null, stop: null, lease: null });
  });
});
