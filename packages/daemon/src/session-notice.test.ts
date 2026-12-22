import { captureTelemetry } from "@mark1russell7/rigor-testkit/otel";
import { describe, expect, it } from "vitest";
import { memOption } from "./run-options.ts";
import { OVER_NOTICES_METRIC, REAP_NOTICES_METRIC, sessionNotice } from "./session-notice.ts";

describe("the notice for a session", () => {
  it("gives the start cap first, then the job over its lease, and counts the second", async () => {
    const capture = captureTelemetry();
    const meter = capture.meterProvider.getMeter("test");
    const lines: string[] = [];
    const engine = (cap: string | null, over: string | null) => ({ startCapNotice: () => cap, overNotice: () => over, reapRequestNotice: () => null });
    const read = (cap: string | null, over: string | null) => sessionNotice(engine(cap, over), "s-shop", (line) => lines.push(line), meter);
    expect(read(null, null)).toBeNull();
    expect(read("cap", "over")).toEqual({ kind: "start-cap", text: "cap" });
    expect(await capture.metricPoints()).toEqual([]);
    expect(read(null, "over")).toEqual({ kind: "over-lease", text: "over" });
    expect((await capture.metricPoints()).map((point) => point.name)).toEqual([OVER_NOTICES_METRIC]);
    expect(lines).toEqual([
      "The hook gave the notice of the start cap to the session s-shop (H294).",
      "The hook gave the notice of a job over its lease to the session s-shop.",
    ]);
    await capture.shutdown();
  });
});

describe("the notice of a reap request (H183)", () => {
  it("comes after a job over its lease, and has its own count and its own line of the log", async () => {
    const capture = captureTelemetry();
    const meter = capture.meterProvider.getMeter("test");
    const lines: string[] = [];
    const asked: string[] = [];
    const engine = (over: string | null) => ({ startCapNotice: () => null, overNotice: () => over, reapRequestNotice: (id: string) => (asked.push(id), "stop grep") });
    expect(sessionNotice(engine("over"), "s-shop", () => {}, meter)?.kind).toBe("over-lease");
    // The request keeps its place for the next command.
    expect(asked).toEqual([]);
    expect(sessionNotice(engine(null), "s-shop", (line) => lines.push(line), meter)).toEqual({ kind: "reap-request", text: "stop grep" });
    expect(asked).toEqual(["s-shop"]);
    expect((await capture.metricPoints()).map((point) => point.name)).toContain(REAP_NOTICES_METRIC);
    expect(lines).toEqual(["The hook gave the notice of a reap request to the session s-shop (H183)."]);
    await capture.shutdown();
  });
});

describe("the --mem option of a run", () => {
  it("refuses an amount below 16 MB as a wrong unit, and names the amount in GB", () => {
    expect(() => memOption("2")).toThrow("--mem 2 is 2 MB, and that is too small for a job. A number with no unit is in MB. For GB, write --mem 2g.");
    expect(() => memOption("1.5")).toThrow("write --mem 1.5g");
    expect(() => memOption("15m")).toThrow("too small");
    expect(() => memOption("0.4")).toThrow("too small");
  });

  it("keeps each amount from 16 MB, and 0", () => {
    expect([memOption("16"), memOption("2g"), memOption("700"), memOption("0")]).toEqual([16, 2048, 700, 0]);
    expect(() => memOption("lots")).toThrow(/Not a memory amount/);
  });
});
