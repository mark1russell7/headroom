import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RECENT_STARTS_SAMPLE, START_CAP_WAIT_START, Store, type Lease } from "@headroom/core";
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

/**
 * This function writes a store with one hour of samples, and gives its path. With no counts, no job has a count of its
 * starts. The samples have the start rate of the last 2 minutes from the minute `recentFrom`.
 */
function storeFile(counts = true, recentFrom = Number.POSITIVE_INFINITY): string {
  const folder = mkdtempSync(join(tmpdir(), "headroom-cap-report-"));
  stops.push(() => rmSync(folder, { recursive: true, force: true }));
  const path = join(folder, "headroom.db");
  const store = new Store(path);
  for (let minute = -10; minute < 70; minute += 1) {
    const memory = { totalMb: 32_000, availableMb: 24_000, commitMb: 20_000, commitLimitMb: 64_000, kernelPagedMb: 2000, kernelNonpagedMb: 1000 };
    store.saveSample(START + minute * MINUTE, memory, [], undefined, [{ id: "procs", capacity: null, used: 400, free: null }, ...(minute >= recentFrom ? [{ id: RECENT_STARTS_SAMPLE, capacity: null, used: 400, free: null }] : [])] as unknown as Parameters<Store["saveSample"]>[4]);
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

/**
 * This function writes a store of two hours, and gives its path. The computer starts 900 a minute with a cap of 1,000. In
 * the first hour, no job has a count of its starts, and one job waited with no record of a hold. In the second hour, each
 * job has a count, and one job waited 5 minutes for the cap.
 */
function lateCounts(): string {
  const folder = mkdtempSync(join(tmpdir(), "headroom-cap-counts-"));
  stops.push(() => rmSync(folder, { recursive: true, force: true }));
  const path = join(folder, "headroom.db");
  const store = new Store(path);
  store.setConfig("startCap", JSON.stringify([{ afterMs: 0, perMinute: 1000 }]));
  for (let minute = -10; minute < 130; minute += 1) {
    const memory = { totalMb: 32_000, availableMb: 24_000, commitMb: 20_000, commitLimitMb: 64_000, kernelPagedMb: 2000, kernelNonpagedMb: 1000 };
    store.saveSample(START + minute * MINUTE, memory, [], undefined, [{ id: "procs", capacity: null, used: 900, free: null }] as unknown as Parameters<Store["saveSample"]>[4]);
  }
  const save = (id: string, at: number, waitMs: number, counts: boolean): void =>
    store.saveLease({ id, holder: "shop", job: "git push", amounts: { memory: 1000 }, priority: 0, state: "released", requestedAt: START + at * MINUTE, grantedAt: START + at * MINUTE + waitMs, endedAt: START + (at + 9) * MINUTE, heartbeatAt: START, pid: null, ttlMs: 1000, reason: "done", peakMb: 500, ...(counts ? { processes: 200, peakStartsPerMin: 300 } : {}), spawn: { heavy: false, source: "history", perMinute: counts ? 300 : null, runs: counts ? 5 : 0 } } as unknown as Lease);
  // An earlier run of the job, before the window: 200 starts are 100 a minute over the 2 minutes of the cap.
  save("past", -9, 0, true);
  save("old", 10, 8 * MINUTE, false);
  save("new", 80, 5 * MINUTE, true);
  // Probes with no memory are not in the replay, so they do not change the time of the first count.
  for (let probe = 0; probe < 5; probe += 1) store.saveLease({ id: `probe${probe}`, holder: "shop", job: "probe", amounts: {}, priority: 0, state: "released", requestedAt: START + (90 + probe) * MINUTE, grantedAt: START + (90 + probe) * MINUTE, endedAt: START + (90 + probe) * MINUTE + 1000, heartbeatAt: START, pid: null, ttlMs: 1000, reason: "done", peakMb: null } as unknown as Lease);
  store.openCapHold({ leaseId: "new", job: "git push", holder: "shop", since: START + 80 * MINUTE, reason: START_CAP_WAIT_START });
  store.closeCapHold("new", START + 85 * MINUTE, "passed");
  store.close();
  return path;
}

describe("headroom report cap", () => {
  it("fails the gate of the cap share over hours with no counts, and passes it with --counted", async () => {
    const path = lateCounts();
    const window = { from: START, to: START + 2 * HOUR };
    const all = readCapReport(path, window);
    expect(all).toMatchObject({ from: START, counted: 1, countsFrom: START + HOUR, real: { leases: 2, total: 13 }, share: { passed: false, replayShare: 1 } });
    expect(all.share.realShare).toBeCloseTo(5 / 13);
    expect(capReportLines(all).join("\n")).toContain("The counts of the process starts begin at 2026-01-05T09:00:00.000Z. Give --counted to start the window there.");
    const counted = readCapReport(path, { ...window, counted: true });
    expect(counted).toMatchObject({ from: START + HOUR, counted: 1, countsFrom: START + HOUR, real: { leases: 1, total: 5 }, share: { passed: true, realShare: 1, replayShare: 1, tolerance: 0.1 } });
    expect(capReportLines(counted).join("\n")).not.toContain("Give --counted");
    // With no counted hour, the switch does not move the window, and the gate has no read.
    expect(readCapReport(storeFile(false), { from: START, to: START + HOUR, counted: true })).toMatchObject({ from: START, countsFrom: null, share: { passed: null } });
    const out: string[] = [];
    const printer = createPrinter({ out: { write: (text) => out.push(text) }, err: { write: () => true } });
    expect(await capReportCommand(["--from", "2026-01-05T08:00Z", "--to", "2026-01-05T10:00Z", "--counted"], printer, path)).toBe(0);
    expect(out.join("")).toContain("Gate of the cap share, rule peak: pass.");
  });

  it("compares the real share with the replay of the rule of the setting", () => {
    const path = lateCounts();
    const window = { from: START, to: START + 2 * HOUR, counted: true };
    const before = readCapReport(path, window);
    // With the rule window, the job adds 100 a minute: the sum is the cap, so the replay has no wait for it.
    expect(before.waits.map((each) => [each.rule, each.capHold > 0])).toEqual([["peak", true], ["window", false]]);
    expect([before.rateRule, before.rateRuleSince, before.share.passed]).toEqual(["peak", null, true]);
    /** The report after a change of the rule at this minute. */
    const changedAt = (minute: number, rule: "peak" | "window"): CapReport => {
      const store = new Store(path);
      store.setStartRateRule(rule, START + minute * MINUTE);
      store.close();
      return readCapReport(path, window);
    };
    const after = changedAt(0, "window");
    expect([after.rateRule, after.rateRuleSince, after.share.passed]).toEqual(["window", null, false]);
    // After a change in the window, the real waits before it come from the other rule: there is no read, and no pass or fail.
    const mixed = changedAt(100, "peak");
    expect([mixed.rateRule, mixed.rateRuleSince, mixed.share.passed]).toEqual(["peak", START + 100 * MINUTE, null]);
    expect(capReportLines(mixed).join("\n")).toContain("The rule of the start rate changed at 2026-01-05T09:40:00.000Z.");
  });

  it("reads the real waits, their part under a hold, the two rules and the gates from a store", () => {
    const report = readCapReport(storeFile(), { from: START, to: START + HOUR });
    expect(report.real).toEqual({ leases: 6, total: 2, capHold: 1.5, held: 1 });
    expect(report.waits.map((each) => each.rule)).toEqual(["peak", "window"]);
    // The computer of this store is quiet, so the replay has no wait for the cap. The gate sees the difference.
    expect(report.share).toMatchObject({ realShare: 0.75, passed: false });
    expect(report.pools).toMatchObject({ passed: true, passedLevel: [] });
    const [peak, window] = report.rates.all;
    expect(peak?.mean).toBeGreaterThan(window?.mean ?? Number.POSITIVE_INFINITY);
    // The largest use of memory of the computer, and of each replay. The memory of the computer is 32,000 MB, and 24,000 MB is free.
    expect(report.memory).toEqual({ totalMb: 32_000, leastAvailableMb: 24_000 });
    expect(report.waits.map((each) => each.leastAvailableMb)).toEqual([expect.any(Number), expect.any(Number)]);
    const lines = capReportLines({ ...report, waits: report.waits.map((each) => ({ ...each, leastAvailableMb: 12_000 })) });
    expect(lines.filter((line) => line.includes("Largest use of memory:")).map((line) => line.replace(/^.*Largest/, "Largest"))).toEqual(["Largest use of memory: 7.8 GB of 31.3 GB.", "Largest use of memory: 19.5 GB of 31.3 GB.", "Largest use of memory: 19.5 GB of 31.3 GB."]);
    expect(capReportLines({ ...report, memory: null }).join("\n")).not.toContain("Largest use of memory");
    // With a kind, the report counts only the jobs of that kind.
    expect(readCapReport(storeFile(), { from: START, to: START + HOUR, kind: "test" }).real).toEqual({ leases: 2, total: 0, capHold: 0, held: 0 });
  });

  it("derives the cap of the window with --derive, and tells that one hour is not enough (H200)", async () => {
    const path = storeFile();
    // The computer starts 400 a minute, and a job adds up to 300. Thus each job waits at 500, and 1,000 passes.
    const report = readCapReport(path, { from: START, to: START + HOUR, derive: true });
    expect(report.derived).toMatchObject({ enough: false, medianPerMinute: 400, cap: [{ afterMs: 0, perMinute: 500 }, { afterMs: HOUR, perMinute: 1000 }], tries: [{ perMinute: 500, stopped: true }, { perMinute: 1000, leases: 6 }, { perMinute: 2500 }, { perMinute: 5000 }] });
    expect(readCapReport(path, { from: START, to: START + HOUR }).derived).toBeNull();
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

  it("replays the waits with fewer starts outside the leases (--fewer-starts)", async () => {
    const path = lateCounts();
    const window = ["--from", "2026-01-05T09:00Z", "--to", "2026-01-05T10:00Z"];
    // The computer starts 900 a minute of a cap of 1,000, and the job adds 100 or more. So the job waits for the cap.
    const report = readCapReport(path, { from: START + HOUR, to: START + 2 * HOUR, fewerStarts: 400 });
    const [peak] = report.waits;
    expect(peak?.cap).toBeGreaterThan(0);
    expect(report.fewer).toMatchObject({ perMinute: 400, waits: { rule: "peak", leases: 1, cap: 0, capHold: 0 } });
    // The option changes no other number of the report.
    expect({ ...report, fewer: null }).toEqual(readCapReport(path, { from: START + HOUR, to: START + 2 * HOUR }));
    const out: string[] = [];
    const err: string[] = [];
    const printer = createPrinter({ out: { write: (text) => out.push(text) }, err: { write: (text) => err.push(text) } });
    expect(await capReportCommand([...window, "--fewer-starts", "400"], printer, path)).toBe(0);
    expect(out.join("")).toContain("Replay, rule peak, with 400 fewer starts a minute outside the leases: 0.0 min.");
    expect(await capReportCommand([...window, "--fewer-starts", "-5"], printer, path)).toBe(2);
    expect(await capReportCommand([...window, "--fewer-starts=0"], printer, path)).toBe(2);
    expect(err.join("")).toContain("--fewer-starts takes a number above 0");
  });

  it("gives no read for a window with no lease", () => {
    const report = readCapReport(storeFile(), { from: START + 50 * MINUTE, to: START + HOUR });
    expect(report).toMatchObject({ real: { leases: 0 }, share: { passed: null }, rates: { all: [], firsts: [] }, forecast: null });
  });

  it("tells how many samples have the start rate of the last 2 minutes", () => {
    const window = { from: START, to: START + HOUR };
    const part = readCapReport(storeFile(true, 20), window);
    expect(part.samples).toEqual({ total: 60, recent: 40 });
    expect(capReportLines(part)).toContain("Samples with the start rate of the last 2 minutes: 40 of 60. For the others, the replay uses the average of 10 minutes, so its minutes are not exact.");
    const all = readCapReport(storeFile(true, -10), window);
    expect(capReportLines(all)).toContain("Samples with the start rate of the last 2 minutes: 60 of 60.");
  });

  it("gives no read of the cap share for a store with no count of the process starts", () => {
    // The real share is 75% and the replay has none, as in the store with the counts. But here the replay has no starts of the jobs.
    const report = readCapReport(storeFile(false), { from: START, to: START + HOUR });
    expect(report).toMatchObject({ counted: 0, real: { leases: 6 }, share: { realShare: 0.75, passed: null }, rates: { all: [], firsts: [] } });
    const lines = capReportLines(report).join("\n");
    expect(lines).toContain("Gate of the cap share, rule peak: no read.");
    expect(lines).toContain("Leases with a count of their process starts: 0 of 6. The replay has no starts of the jobs");
    expect(lines).toContain("The expected start rate of a lease: no read.");
    // With the counts, the same difference is a fail.
    const full = readCapReport(storeFile(), { from: START, to: START + HOUR });
    expect(full).toMatchObject({ counted: 6, share: { passed: false } });
    expect(capReportLines(full).join("\n")).toContain("Leases with a count of their process starts: 6 of 6.\n");
  });

  it("reads the window of the command, and refuses a wrong option", () => {
    const now = START + 10 * 24 * HOUR;
    expect(capReportInput({}, now)).toEqual({ from: now - 7 * 24 * HOUR, to: now });
    expect(capReportInput({ days: "0.5", kind: "push" }, now)).toEqual({ from: now - 12 * HOUR, to: now, kind: "push" });
    expect(capReportInput({ counted: true, derive: true }, now)).toEqual({ from: now - 7 * 24 * HOUR, to: now, counted: true, derive: true });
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
    expect(out.join("")).toContain("Gate of the cap share, rule peak: fail.");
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
    const call = callerOf(defineModule("test", capReportProcedures((input) => readCapReport(path, input))));
    const interceptors = [tracingInterceptor({ onSpan: () => undefined })];
    const report = await call<CapReport>(["report", "cap"], { from: START, to: START + HOUR }, { interceptors });
    expect(report.real.leases).toBe(6);
    const spans = await capture.spans();
    const replay = spans.filter((span) => span.name === CAP_REPLAY_SPAN);
    expect(replay.length).toBe(1);
    expect(replay[0]?.attributes).toEqual({ "headroom.report.window": 3600, "headroom.report.leases": 6, "headroom.report.leases.counted": 6, "headroom.report.counted_window": false, "headroom.report.samples": 60, "headroom.report.samples.recent": 0, "headroom.start_cap.rate.rule": "peak", "headroom.report.cap_share.gate": "fail", "headroom.report.kernel_pools.gate": "pass" });
    // The parent is the span of the call of the procedure.
    const parent = spans.find((span) => span.spanContext().spanId === replay[0]?.parentSpanContext?.spanId);
    expect(parent?.name).toContain("report.cap");
    // A window that does not go up stops at the input.
    await expect(call(["report", "cap"], { from: 5, to: 5 }, { interceptors })).rejects.toThrow();
  });
});
