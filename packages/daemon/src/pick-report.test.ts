import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readPoolHistory, Store, type Lease } from "@headroom/core";
import { createPrinter } from "@mark1russell7/text/print";
import { captureTelemetry, type TelemetryCapture } from "@mark1russell7/rigor-testkit/otel";
import { SimpleSpanProcessor } from "@opentelemetry/sdk-trace";
import { callerOf, defineModule, tracingInterceptor } from "@procedures/client";
import { afterEach, describe, expect, it } from "vitest";
import { equalPicks, switchGate, PICK_REPLAY_SPAN, pickReport, pickReportCommand, pickReportProcedures, readPickReport, type PickReport } from "./pick-report.ts";
import { startTelemetry } from "./telemetry.ts";

// The store of this file is synthetic: four leases on one local day. The computer has free room at each time.

const MINUTE = 60_000;
const START = new Date(2026, 0, 5, 8).getTime();
const UNTIL = START + 60 * MINUTE;

const stops: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  for (const stop of stops.splice(0).reverse()) await stop();
});

/** This function writes a store with one hour of samples, and gives its path. The lease `waited` started 5 minutes late for a cause that is not memory. */
function storeFile(): string {
  const folder = mkdtempSync(join(tmpdir(), "headroom-pick-report-"));
  stops.push(() => rmSync(folder, { recursive: true, force: true }));
  const path = join(folder, "headroom.db");
  const store = new Store(path);
  const memory = { totalMb: 32_000, availableMb: 24_000, commitMb: 20_000, commitLimitMb: 64_000, kernelPagedMb: 2000, kernelNonpagedMb: 1000 };
  for (let minute = -10; minute < 60; minute += 1) store.saveSample(START + minute * MINUTE, memory, []);
  const save = (id: string, requested: number, granted: number, parent?: string): void => {
    const lease: Lease = {
      id,
      holder: "shop",
      job: "vitest run",
      amounts: { memory: 1000 },
      priority: 0,
      state: "released",
      requestedAt: START + requested * MINUTE,
      grantedAt: START + granted * MINUTE,
      endedAt: START + (granted + 5) * MINUTE,
      heartbeatAt: START,
      pid: null,
      ttlMs: 1000,
      reason: "done",
      peakMb: 500,
      ...(parent === undefined ? {} : { parent }),
    };
    store.saveLease(lease);
  };
  save("one", 1, 1);
  save("two", 2, 2);
  save("waited", 3, 8);
  save("last", 20, 20);
  save("inner", 21, 22, "last");
  store.close();
  return path;
}

describe("headroom report picks", () => {
  it("compares the real picks with the picks of the replay, with no inner lease", () => {
    const report = readPickReport(storeFile(), 1, UNTIL);
    expect(report.real).toMatchObject({ leases: 4, same: 3, earlier: 1, later: 0, lost: 0, waited: 1, passed: true, first: { id: "waited", beforeAt: START + 8 * MINUTE, afterAt: START + 3 * MINUTE } });
    expect(report.noise).toMatchObject({ leases: 4, same: 4, waited: 0, first: null, passed: null });
    expect(report.engine).toMatchObject({ leases: 4, same: 4, earlier: 0, later: 0, lost: 0, gained: 0, first: null, toleranceMs: 0 });
    expect(report.engineStarts).toBe(4);
    expect(report.samples).toBe(70);
  });

  it("gates the switch of the engine on equal picks, and gives no read when no lease waited", () => {
    const { engine } = readPickReport(storeFile(), 1, UNTIL);
    if (engine === null) throw new Error("the report has no comparison of the engines");
    expect(equalPicks(engine)).toBeNull();
    expect(equalPicks({ ...engine, waited: 1 })).toBe(true);
    expect(equalPicks({ ...engine, waited: 1, same: 3, neither: 1 })).toBe(true);
    for (const change of [{ earlier: 1 }, { later: 1 }, { lost: 1 }, { gained: 1 }]) expect(equalPicks({ ...engine, ...change, waited: 1, same: 3 }), JSON.stringify(change)).toBe(false);
  });

  it("fails the gate of the switch for a difference or a fault, also with equal picks", () => {
    const { engine, engineDifferences, engineFaults } = readPickReport(storeFile(), 1, UNTIL);
    if (engine === null) throw new Error("the report has no comparison of the engines");
    expect({ engineDifferences, engineFaults }).toEqual({ engineDifferences: 0, engineFaults: 0 });
    const equal = { engine: { ...engine, waited: 1 }, engineDifferences: 0, engineFaults: 0 };
    expect([switchGate(equal), switchGate({ ...equal, engineDifferences: 1 }), switchGate({ ...equal, engineFaults: 1 })]).toEqual([true, false, false]);
    expect([switchGate({ ...equal, engine }), switchGate({ ...equal, engine: null })]).toEqual([null, null]);
  });

  it("counts the differences of a silent engine and the faults of a broken engine, whose picks are equal", () => {
    const { history, reserveMb } = readPoolHistory(storeFile(), UNTIL);
    const folds = [START - 60 * MINUTE, UNTIL];
    const silent = pickReport(history, folds, reserveMb ?? 0, { pickNext: () => null });
    expect(silent).toMatchObject({ engine: { leases: 4, same: 4 }, engineStarts: 0, engineDifferences: 4, engineFaults: 0 });
    const broken = pickReport(history, folds, reserveMb ?? 0, {
      pickNext: () => {
        throw new Error("the engine is broken");
      },
    });
    expect(broken).toMatchObject({ engine: { leases: 4, same: 4 }, engineStarts: 0, engineDifferences: 0, engineFaults: 4 });
    expect([switchGate(silent), switchGate(broken)]).toEqual([false, false]);
  });

  it("prints the report, its JSON or no read, and gives the code 2 with the usage for a wrong option", async () => {
    const path = storeFile();
    const out: string[] = [];
    const err: string[] = [];
    const printer = createPrinter({ out: { write: (text) => out.push(text) }, err: { write: (text) => err.push(text) } });
    expect(await pickReportCommand(["--days", "1"], printer, path, () => UNTIL)).toBe(0);
    expect(out.join("")).toContain("Real queue against the replay: 3 of 4 picks are the same to 15 s. 1 earlier, 0 later, 0 lost, 0 gained. Leases that waited: 1.");
    expect(out.join("")).toContain("Gate (each lease that started before starts after): pass.");
    expect(out.join("")).toContain("Broker against the scheduler engine: 4 of 4 picks are the same to 0 s.");
    expect(out.join("")).toContain("Gate of the switch (each pick of the scheduler engine is the pick of the broker): no read. The scheduler engine started 4 leases, with 0 differences from the rules of the broker and 0 faults.");
    out.length = 0;
    expect(await pickReportCommand(["--days", "1", "--json"], printer, path, () => UNTIL)).toBe(0);
    expect(JSON.parse(out.join(""))).toMatchObject({ real: { leases: 4, same: 3 } });
    out.length = 0;
    expect(await pickReportCommand(["--days", "1"], printer, path, () => UNTIL + 3 * 24 * 60 * MINUTE)).toBe(0);
    expect(out.join("")).toContain("no read");
    // Before the request of the lease that waited, no lease waited.
    out.length = 0;
    expect(await pickReportCommand(["--days", "1"], printer, path, () => START + 2.5 * MINUTE)).toBe(0);
    expect(out.join("")).toContain("no read. No lease waited, so this history tests no pick of the queue.");
    for (const wrong of [["--days", "x"], ["--days", "0"], ["--days", "91"], ["--unknown"]]) expect(await pickReportCommand(wrong, printer, path), wrong.join(" ")).toBe(2);
    expect(err.join("")).toContain("Usage: headroom report picks");
  });

  it("runs as the procedure report.picks, with a span of the replay under the span of the call", async () => {
    const path = storeFile();
    const capture: TelemetryCapture = captureTelemetry({ sdk: "external" });
    const context = startTelemetry({ version: "0.0.0-test", spanProcessors: [new SimpleSpanProcessor({ exporter: capture.spanExporter })], env: {} });
    stops.push(() => context.shutdown());
    const call = callerOf(defineModule("test", pickReportProcedures((input) => readPickReport(path, input.days, input.until))));
    const interceptors = [tracingInterceptor({ onSpan: () => undefined })];
    const report = await call<PickReport>(["report", "picks"], { days: 1, until: UNTIL }, { interceptors });
    expect(report.real?.leases).toBe(4);
    const spans = await capture.spans();
    const replay = spans.filter((span) => span.name === PICK_REPLAY_SPAN);
    expect(replay.length).toBe(1);
    expect(replay[0]?.attributes).toEqual({ "headroom.report.days": 1, "headroom.report.leases": 4, "headroom.report.picks.same": 3, "headroom.report.picks.waited": 1, "headroom.report.picks.lost": 0, "headroom.report.picks.gate": "pass", "headroom.report.picks.engine.same": 4, "headroom.report.picks.engine.starts": 4, "headroom.report.picks.engine.differences": 0, "headroom.report.picks.engine.faults": 0, "headroom.report.picks.engine.gate": "no read" });
    const parent = spans.find((span) => span.spanContext().spanId === replay[0]?.parentSpanContext?.spanId);
    expect(parent?.name).toContain("report.picks");
    // A window with no day stops at the input.
    await expect(call(["report", "picks"], { days: 0, until: UNTIL }, { interceptors })).rejects.toThrow();
  });
});
