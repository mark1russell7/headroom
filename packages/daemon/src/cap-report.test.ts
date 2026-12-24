import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { START_CAP_WAIT_START, Store, type Lease } from "@headroom/core";
import { createPrinter } from "@mark1russell7/text/print";
import { captureTelemetry, type TelemetryCapture } from "@mark1russell7/rigor-testkit/otel";
import { SimpleSpanProcessor } from "@opentelemetry/sdk-trace";
import { callerOf, defineModule, tracingInterceptor } from "@procedures/client";
import { afterEach, describe, expect, it } from "vitest";
import { CAP_REPLAY_SPAN, capReportCommand, capReportInput, capReportLines, capReportProcedures, derivedLines, readCapReport, type CapReport } from "./cap-report.ts";
import { startTelemetry } from "./telemetry.ts";

// The store of this file is synthetic: four pushes and two tests in one hour, with one hold of the cap.

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const START = Date.UTC(2026, 0, 5, 8);

const stops: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  for (const stop of stops.splice(0).reverse()) await stop();
});

/** This function writes a store with one hour of samples, and gives its path. With no counts, no job has a count of its starts. */
function storeFile(counts = true): string {
  const folder = mkdtempSync(join(tmpdir(), "headroom-cap-report-"));
  stops.push(() => rmSync(folder, { recursive: true, force: true }));
  const path = join(folder, "headroom.db");
  const store = new Store(path);
  for (let minute = -10; minute < 70; minute += 1) {
    const memory = { totalMb: 32_000, availableMb: 24_000, commitMb: 20_000, commitLimitMb: 64_000, kernelPagedMb: 2000, kernelNonpagedMb: 1000 };
    store.saveSample(START + minute * MINUTE, memory, [], undefined, [{ id: "procs", capacity: null, used: 400, free: null }] as unknown as Parameters<Store["saveSample"]>[4]);
  }
  const save = (id: string, job: string, at: number, waitMs: number): void =>
    store.saveLease({ id, holder: "shop", job, amounts: { memory: 1000 }, priority: 0, state: "released", requestedAt: START + at * MINUTE, grantedAt: START + at * MINUTE + waitMs, endedAt: START + (at + 5) * MINUTE, heartbeatAt: START, pid: null, ttlMs: 1000, reason: "done", peakMb: 500, ...(counts ? { processes: 200, peakStartsPerMin: 300 } : {}), spawn: { heavy: false, source: "history", perMinute: null, runs: 0 } } as unknown as Lease);
  for (const [index, at] of [2, 12, 22, 32].entries()) save(`p${index}`, "git push", at, index === 3 ? 2 * MINUTE : 0);
  for (const [index, at] of [5, 25].entries()) save(`t${index}`, "vitest run", at, 0);
  store.openCapHold({ leaseId: "p3", job: "git push", holder: "shop", since: START + 32.5 * MINUTE, reason: START_CAP_WAIT_START });
  store.closeCapHold("p3", START + 34 * MINUTE, "granted");
  store.close();
  return path;
}

describe("headroom report cap", () => {
  it("reads the real waits, their part under a hold, the two rules and the gates from a store", () => {
    const report = readCapReport(storeFile(), START, START + HOUR);
    expect(report.real).toEqual({ leases: 6, total: 2, capHold: 1.5, held: 1 });
    expect(report.waits.map((each) => each.rule)).toEqual(["peak", "window"]);
    // The computer of this store is quiet, so the replay has no wait for the cap. The gate sees the difference.
    expect(report.share).toMatchObject({ realShare: 0.75, passed: false });
    expect(report.pools).toMatchObject({ passed: true, passedLevel: [] });
    const [peak, window] = report.rates.all;
    expect(peak?.mean).toBeGreaterThan(window?.mean ?? Number.POSITIVE_INFINITY);
    // With a kind, the report counts only the jobs of that kind.
    expect(readCapReport(storeFile(), START, START + HOUR, "test").real).toEqual({ leases: 2, total: 0, capHold: 0, held: 0 });
  });

  it("derives the cap of the window with --derive, and tells that one hour is not enough (H200)", async () => {
    const path = storeFile();
    // The computer starts 400 a minute, and a job adds up to 300. Thus each job waits at 500, and 1,000 passes.
    const report = readCapReport(path, START, START + HOUR, undefined, true);
    expect(report.derived).toMatchObject({ enough: false, medianPerMinute: 400, cap: [{ afterMs: 0, perMinute: 500 }, { afterMs: HOUR, perMinute: 1000 }], tries: [{ perMinute: 500, stopped: true }, { perMinute: 1000, leases: 6 }, { perMinute: 2500 }, { perMinute: 5000 }] });
    expect(readCapReport(path, START, START + HOUR).derived).toBeNull();
    const out: string[] = [];
    const printer = createPrinter({ out: { write: (text) => out.push(text) }, err: { write: () => true } });
    expect(await capReportCommand(["--from", "2026-01-05T08:00Z", "--to", "2026-01-05T09:00Z", "--derive"], printer, path)).toBe(0);
    expect(out.join("")).toContain("The cap from this window (0.0 days of samples): 500@0,1000@60m.");
    expect(out.join("")).toContain("  500 a minute: more than 1% of the light and middle jobs wait 2 minutes or more. The replay stopped there.");
    expect(out.join("")).toContain("Do not set it: a new cap needs 7 days of samples.");
    if (report.derived === null) throw new Error("no derived cap");
    expect(derivedLines({ ...report.derived, enough: true }, true).at(-1)).toBe("To set it: headroom config start-cap 500@0,1000@60m");
    // A replay that does not give the real share is no proof of a cap.
    for (const passed of [false, null]) expect(derivedLines({ ...report.derived, enough: true }, passed).at(-1)).toContain("Do not set it: the gate of the cap share");
    expect(derivedLines({ ...report.derived, cap: null, tries: [] }, true)).toEqual([expect.stringContaining("no read")]);
  });

  it("gives no read for a window with no lease", () => {
    const report = readCapReport(storeFile(), START + 50 * MINUTE, START + HOUR);
    expect(report).toMatchObject({ real: { leases: 0 }, share: { passed: null }, rates: { all: [], firsts: [] }, forecast: null });
  });

  it("gives no read of the cap share for a store with no count of the process starts", () => {
    // The real share is 75% and the replay has none, as in the store with the counts. But here the replay has no starts of the jobs.
    const report = readCapReport(storeFile(false), START, START + HOUR);
    expect(report).toMatchObject({ counted: 0, real: { leases: 6 }, share: { realShare: 0.75, passed: null }, rates: { all: [], firsts: [] } });
    const lines = capReportLines(report).join("\n");
    expect(lines).toContain("Gate of the cap share: no read.");
    expect(lines).toContain("Leases with a count of their process starts: 0 of 6. The replay has no starts of the jobs");
    expect(lines).toContain("The expected start rate of a lease: no read.");
    // With the counts, the same difference is a fail.
    const full = readCapReport(storeFile(), START, START + HOUR);
    expect(full).toMatchObject({ counted: 6, share: { passed: false } });
    expect(capReportLines(full).join("\n")).toContain("Leases with a count of their process starts: 6 of 6.\n");
  });

  it("reads the window of the command, and refuses a wrong option", () => {
    const now = START + 10 * 24 * HOUR;
    expect(capReportInput({}, now)).toEqual({ from: now - 7 * 24 * HOUR, to: now });
    expect(capReportInput({ days: "0.5", kind: "push" }, now)).toEqual({ from: now - 12 * HOUR, to: now, kind: "push" });
    expect(capReportInput({ from: "2026-01-05T08:00Z", to: "2026-01-05T09:00Z" }, now)).toEqual({ from: START, to: START + HOUR });
    for (const wrong of [{ days: "0" }, { days: "x" }, { to: "2026-01-05T09:00Z" }, { from: "soon" }, { days: "2", from: "2026-01-05T08:00Z" }, { from: "2026-01-05T09:00Z", to: "2026-01-05T08:00Z" }]) expect(capReportInput(wrong, now), JSON.stringify(wrong)).toBeTypeOf("string");
  });

  it("prints the report or its JSON, and gives the code 2 with the usage for a wrong option", async () => {
    const path = storeFile();
    const out: string[] = [];
    const err: string[] = [];
    const printer = createPrinter({ out: { write: (text) => out.push(text) }, err: { write: (text) => err.push(text) } });
    const window = ["--from", "2026-01-05T08:00Z", "--to", "2026-01-05T09:00Z"];
    expect(await capReportCommand(window, printer, path)).toBe(0);
    expect(out.join("")).toContain("Real waits: 2.0 min, 1.5 min under a hold of the cap (16.7% of the leases).");
    expect(out.join("")).not.toContain("The cap from this window");
    expect(out.join("")).toContain("Gate of the cap share: fail.");
    out.length = 0;
    expect(await capReportCommand([...window, "--json"], printer, path)).toBe(0);
    expect(JSON.parse(out.join(""))).toMatchObject({ real: { leases: 6 }, kind: null });
    for (const wrong of [["--days", "x"], ["--unknown"]]) expect(await capReportCommand(wrong, printer, path)).toBe(2);
    expect(err.join("")).toContain("Usage: headroom report cap");
  });

  it("runs as the procedure report.cap, with a span of the replay under the span of the call", async () => {
    const path = storeFile();
    const capture: TelemetryCapture = captureTelemetry({ sdk: "external" });
    const context = startTelemetry({ version: "0.0.0-test", spanProcessors: [new SimpleSpanProcessor({ exporter: capture.spanExporter })], env: {} });
    stops.push(() => context.shutdown());
    const call = callerOf(defineModule("test", capReportProcedures((input) => readCapReport(path, input.from, input.to, input.kind))));
    const interceptors = [tracingInterceptor({ onSpan: () => undefined })];
    const report = await call<CapReport>(["report", "cap"], { from: START, to: START + HOUR }, { interceptors });
    expect(report.real.leases).toBe(6);
    const spans = await capture.spans();
    const replay = spans.filter((span) => span.name === CAP_REPLAY_SPAN);
    expect(replay.length).toBe(1);
    expect(replay[0]?.attributes).toEqual({ "headroom.report.window": 3600, "headroom.report.leases": 6, "headroom.report.leases.counted": 6, "headroom.report.cap_share.gate": "fail", "headroom.report.kernel_pools.gate": "pass" });
    // The parent is the span of the call of the procedure.
    const parent = spans.find((span) => span.spanContext().spanId === replay[0]?.parentSpanContext?.spanId);
    expect(parent?.name).toContain("report.cap");
    // A window that does not go up stops at the input.
    await expect(call(["report", "cap"], { from: 5, to: 5 }, { interceptors })).rejects.toThrow();
  });
});
